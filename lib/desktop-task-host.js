/**
 * Desktop-side entry of the ACP -> Desktop evolution control channel.
 *
 * This entry is installed only into the `desktop` profile. It owns the task
 * state machine and executes each accepted task through the *real* official
 * tool registry: the same `evolution_*` kernel that Desktop agents use. It
 * never implements a second Evolution engine, never calls a model, and never
 * approves a promotion on its own — a task that reaches the owner gate waits
 * for an `experimentId + sourceSha256`-bound approval written by the ACP side
 * after the owner confirmed in conversation.
 *
 * The host is the only writer of `state/` and `host.json`; the ACP client only
 * writes validated requests and bound approvals. Everything runs in one
 * process (the official Desktop Electron host) and one task at a time, because
 * the Evolution runtime can hold only one Trial. The channel is the shared
 * `$DSH_HOME/storages/evolution/desktop-tasks/` directory.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { resolveEvolutionPaths } from './evolution-paths.js';
import { safeErrorDto } from './error-boundary.js';
import { PTC_WRAPPED_VALUE, ptcDirectCallRefusal, ptcKernelCallProgram, ptcWrappedEnvelope } from './ptc-transport.js';
import { withVerificationCall } from './verification-call.js';
import { normalizeCanaryVerification } from './canary-verification.js';
import { normalizeTaskText, taskAnswersDigest } from './task-answer-contract.js';
import { isForbiddenTaskTool } from './task-tool-policy.js';
import { readSharedIndex, SHARED_CONSUMER_PROFILES } from './promoted-sharing.js';
import {
  MAX_OBSERVATIONS,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  TASK_ID_PATTERN,
  candidateSourceDigest,
  canTransition,
  createTaskState,
  isTerminalPhase,
  listJsonFiles,
  pidAlive,
  projectTaskState,
  readJson,
  readTaskClaim,
  removeFile,
  taskChannelPaths,
  transitionTaskState,
  validateApproval,
  validateTaskRequest,
  writeJson,
} from './desktop-task-protocol.js';

export const name = 'dsh-evolution-desktop-task-host';
export const inject = ['agents', 'tools'];

const DEFAULTS = Object.freeze({
  scanIntervalMs: 1500,
  approvalPollMs: 500,
  approvalTimeoutMs: 30 * 60 * 1000,
  toolTimeoutMs: 60_000,
  // One cleanup retry shares a 15s AbortSignal.timeout across its revert and
  // canary tool calls; allow that bounded attempt to settle before shutdown.
  shutdownCleanupWaitMs: 16_000,
  settleSamples: 4,
  settlePollMs: 250,
  settleMaxPolls: 240,
});

// A PTC agent preset exposes every non-run_code tool only from inside a
// run_code program. The kernel's own calls must use that official transport
// instead of treating the refusal as a failed task. The refusal rule, the
// sentinel and the envelope reader are shared with the probe's workload steps
// (lib/ptc-transport.js), so both call sites recognize the same executor.

function boundedText(value, limit = 500) {
  const text = typeof value === 'string' ? value : '';
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function errorProjection(error) {
  const detail = safeErrorDto(error, 'desktop-task');
  return {
    code: typeof detail.errorCode === 'string' ? detail.errorCode : null,
    category: detail.errorCategory,
    digest: detail.errorDigest,
    message: boundedText(detail.errorSummary),
  };
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

const PIPELINE_NO_RESULT_CODE = 'E_DESKTOP_TOOL_NO_RESULT';
const PIPELINE_TIMEOUT_CODES = new Set(['TOOL_TIMEOUT', 'E_DESKTOP_TOOL_TIMEOUT']);
const PIPELINE_ABORT_CODES = new Set(['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'ABORTED_DURING_EXECUTION']);
// Official read-only core tools that predate the concurrency-safety method.
// The candidate's own tool is also allowed without the method because the
// Trial/Canary sampler verifies it directly; every other existing definition
// must prove `isConcurrencySafe(args) === true` before a workload step may run.
const WORKLOAD_READONLY_CORE_TOOLS = new Set(['read', 'glob', 'grep']);

// Only errors that actually crossed the evolution_canary_observe call boundary
// may be classified as kernel canary-state refusals. Ordinary candidate tool
// errors can contain the same words and must keep their normal failure path.
const CANARY_OBSERVATION_ERROR = Symbol('desktopTaskCanaryObservationError');
const CANARY_ROLLED_BACK_REFUSAL = /experiment [A-Za-z0-9][A-Za-z0-9._-]* is rolled-back; canary observation requires canary-observing state\b/;
const CANARY_STABLE_REFUSAL = /experiment [A-Za-z0-9][A-Za-z0-9._-]* is stable; canary observation requires canary-observing state\b/;
const CANARY_ALREADY_ROLLED_BACK_REFUSAL = /Evolution canary [A-Za-z0-9][A-Za-z0-9._-]* already rolled back; its journal is awaiting cleanup after a crash; restart the entry\b/;

function markCanaryObservationError(error) {
  if (error && typeof error === 'object') {
    try { error[CANARY_OBSERVATION_ERROR] = true; } catch {}
  }
  return error;
}

function isCanaryObservationError(error) {
  return Boolean(error && typeof error === 'object' && error[CANARY_OBSERVATION_ERROR] === true);
}

function canaryObservationRefusal(error) {
  if (!isCanaryObservationError(error)) return null;
  const message = String(error.message ?? '');
  if (CANARY_ROLLED_BACK_REFUSAL.test(message) || CANARY_ALREADY_ROLLED_BACK_REFUSAL.test(message)) return 'rolled-back';
  if (CANARY_STABLE_REFUSAL.test(message)) return 'stable';
  return null;
}

function markPipelineUnavailable(error, reason) {
  if (error && typeof error === 'object') {
    try { error.pipelineUnavailable = reason; } catch {}
  }
  return error;
}

/** True only for an error the host itself classified as a pipeline absence or timeout. */
function isPipelineVerificationUnavailable(error) {
  return error?.pipelineUnavailable === 'no-result' || error?.pipelineUnavailable === 'timeout';
}

/**
 * Stable key-ordered text for the runtime-settling fingerprint only. It is a
 * comparison key between consecutive polls, not an evidence value: do not use
 * it to judge whether a sample matched, because it folds undefined into null,
 * holes into null and -0 into 0.
 */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Lossless structural equality for trial/canary acceptance values. Two values
 * are equal only when they have the same JSON shape and the same leaf values:
 * undefined is not null, a hole is not null, NaN/Infinity and -0 are not
 * ordinary JSON numbers, and only plain objects/dense arrays are measured.
 * Cycles return false instead of recursing until the stack overflows. Ordinary
 * JSON equality is unchanged: object key order is irrelevant and array order
 * matters. Object keys are read through descriptors so an own `__proto__` data
 * key stays identity-bearing data rather than becoming a prototype lookup.
 */
function losslessEqual(left, right, seenLeft, seenRight) {
  if (typeof left === 'number' && !Number.isFinite(left)) return false;
  if (typeof right === 'number' && !Number.isFinite(right)) return false;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object'
    || Array.isArray(left) !== Array.isArray(right)) return Object.is(left, right);
  if (seenLeft.has(left) || seenRight.has(right)) return false;
  if (!Array.isArray(left)) {
    const leftProto = Object.getPrototypeOf(left);
    const rightProto = Object.getPrototypeOf(right);
    if ((leftProto !== Object.prototype && leftProto !== null)
      || (rightProto !== Object.prototype && rightProto !== null)) return false;
  }
  seenLeft.add(left);
  seenRight.add(right);
  try {
    if (Array.isArray(left)) {
      if (left.length !== right.length) return false;
      for (let index = 0; index < left.length; index += 1) {
        const leftProperty = Object.getOwnPropertyDescriptor(left, index);
        const rightProperty = Object.getOwnPropertyDescriptor(right, index);
        if (!leftProperty || !rightProperty || leftProperty.get || leftProperty.set
          || rightProperty.get || rightProperty.set) return false;
        if (!losslessEqual(leftProperty.value, rightProperty.value, seenLeft, seenRight)) return false;
      }
      return true;
    }
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length) return false;
    for (let index = 0; index < leftKeys.length; index += 1) {
      if (leftKeys[index] !== rightKeys[index]) return false;
      const leftProperty = Object.getOwnPropertyDescriptor(left, leftKeys[index]);
      const rightProperty = Object.getOwnPropertyDescriptor(right, rightKeys[index]);
      if (!leftProperty || !rightProperty || leftProperty.get || leftProperty.set
        || rightProperty.get || rightProperty.set) return false;
      if (!losslessEqual(leftProperty.value, rightProperty.value, seenLeft, seenRight)) return false;
    }
    return true;
  } finally {
    seenLeft.delete(left);
    seenRight.delete(right);
  }
}

export function sameValue(actual, expected) {
  return losslessEqual(actual, expected, new Set(), new Set());
}

// Typed prefixes keep the canonical text injective across JSON and non-JSON
// values. The old `"[undefined]"` / `"[unavailable]"` spellings could also be
// produced by an ordinary string, so a tool body could share a digest with a
// missing or unsupported value.
const UNAVAILABLE_VALUE_MARKER = 'x';

/**
 * Lossless canonical text used only to digest a tool value for canary
 * evidence. It never carries the value itself into the journal. Every shape
 * has a disjoint prefix, so a string cannot forge a nullish/unsupported marker.
 * Unsupported shapes (cycles, accessors, class instances) get a fixed marker
 * so the digest stays computable and diagnostics can never throw into a task
 * outcome.
 */
export function losslessCanonicalText(value, seen = new Set()) {
  if (value === null) return 'n';
  if (value === undefined) return 'u';
  if (typeof value === 'string') return `s${JSON.stringify(value)}`;
  if (typeof value === 'boolean') return `b${String(value)}`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return `d${String(value)}`;
    if (Object.is(value, -0)) return 'd-0';
    return `d${String(value)}`;
  }
  if (typeof value !== 'object' || seen.has(value)) return UNAVAILABLE_VALUE_MARKER;
  if (!Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return UNAVAILABLE_VALUE_MARKER;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index);
        items.push(descriptor && !descriptor.get && !descriptor.set
          ? losslessCanonicalText(descriptor.value, seen) : UNAVAILABLE_VALUE_MARKER);
      }
      return `a[${items.join(',')}]`;
    }
    return `o{${Object.keys(value).sort().map((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      const text = descriptor && !descriptor.get && !descriptor.set
        ? losslessCanonicalText(descriptor.value, seen) : UNAVAILABLE_VALUE_MARKER;
      return `${JSON.stringify(key)}:${text}`;
    }).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * The task mode is part of the evidence claim. A measured efficiency gain cannot
 * substantiate a declared repair, and an artifact without an explicit mode
 * describes the default (efficiency) contract.
 */
export function assertTaskEvidenceModeBinding(declared, taskBenefit) {
  const declaredMode = declared.mode ?? 'efficiency';
  const artifactMode = taskBenefit.task?.mode ?? 'efficiency';
  if (artifactMode !== declaredMode) {
    throw codedError('E_DESKTOP_TASK_EVIDENCE_MISMATCH', 'the task evidence does not match the plan: mode');
  }
}

/** Body-free projection of one tool value: digest and canonical length only. */
function valueEvidence(value) {
  let text;
  try {
    text = losslessCanonicalText(value);
  } catch {
    // A hostile shape must not turn a diagnostic into a task failure. 'x' is
    // the typed unsupported marker, not a string a value could spell.
    text = UNAVAILABLE_VALUE_MARKER;
  }
  return {
    resultSha256: crypto.createHash('sha256').update(text).digest('hex'),
    resultCharacters: text.length,
  };
}

/** Bounded canary evidence: which sample changed, never the tool body itself. */
function sampleEvidence(sample) {
  return { label: sample.label, ...valueEvidence(sample.actual) };
}

/** Compact, body-free rendering used inside an error message. */
function evidenceText(evidence) {
  return `resultSha256=${evidence.resultSha256} resultCharacters=${evidence.resultCharacters}`;
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

function isDirectory(file) {
  try { return fs.statSync(file).isDirectory(); } catch { return false; }
}

/**
 * Create the host executor. `apply()` mounts it; tests construct it directly
 * with injected services and no timers left running.
 */
export function createDesktopTaskHost(ctx, config = {}) {
  const paths = resolveEvolutionPaths({ dshHome: config.dshHome, dataRoot: config.dataRoot });
  const channel = taskChannelPaths(paths.dshHome);
  const options = { ...DEFAULTS, ...Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined)) };
  const instanceId = crypto.randomUUID();
  const abort = new AbortController();
  const now = () => new Date().toISOString();
  let watcher = null;
  let interval = null;
  let queue = Promise.resolve();
  let active = null;
  let disposed = false;
  // Unlike `disposed`, this flips only after shutdown cleanup has finished so
  // queued tasks can still persist their interrupted/failed terminal state.
  let closed = false;
  let foreignHost = null;
  let ownsReady = false;
  let publishLockRelease = null;
  let disposePromise = null;
  // One failed task may leave the kernel in `revert-failed` / a still-mounted
  // Trial. That runtime is unusable for later tasks, so the host keeps the
  // owner identity and retries the official revert until recovery is proven
  // instead of finalizing the task and disposing the only handle that can
  // retry it.
  let pendingCleanup = null;
  let cleanupRetry = null;
  // Claim tokens this host instance is actively creating or holding, keyed by
  // task for release. A claim with this instance's id is only live while its
  // token is in the active set; older own-instance entries are leftovers.
  const claimTokens = new Map();
  const activeClaimTokens = new Set();

  function assertWritable(label) {
    if (!closed) return;
    throw codedError('E_DESKTOP_HOST_CLOSED', `${label}: the Desktop host has shut down; channel writes are refused`);
  }

  async function writeChannel(file, value, label) {
    assertWritable(label);
    await writeJson(file, value);
  }

  const warn = (label, error) => {
    try {
      const detail = errorProjection(error);
      Promise.resolve(ctx.logger?.warn?.(`[evolution] ${label}: ${detail.message} (${detail.category}, ${detail.digest})`)).catch(() => {});
    } catch {
      // Diagnostics must never change a task outcome.
    }
  };

  function hostDocument() {
    return {
      schemaVersion: SCHEMA_VERSION,
      protocol: PROTOCOL_VERSION,
      instanceId,
      pid: process.pid,
      startedAt: now(),
      profile: 'desktop',
      host: {
        node: process.versions.node,
        electron: process.versions.electron ?? null,
        platform: process.platform,
        arch: process.arch,
      },
    };
  }

  async function readReadyHost() {
    const ready = await readJson(channel.ready);
    if (ready === null || ready.schemaVersion !== SCHEMA_VERSION || ready.protocol !== PROTOCOL_VERSION) return null;
    if (!Number.isInteger(ready.pid) || ready.pid <= 0 || typeof ready.instanceId !== 'string') return null;
    return pidAlive(ready.pid) ? ready : null;
  }

  async function ensureDirectories() {
    assertWritable('ensureDirectories');
    for (const directory of [channel.root, channel.inbox, channel.state, channel.approvals, channel.claims, channel.taskEvidence]) {
      await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    }
  }

  const publishLockPath = path.join(channel.root, '.host-publish.lock');
  const publishLockReclaimPath = `${publishLockPath}.reclaim`;

  async function readPublishLockOwner() {
    try { return JSON.parse(await fsp.readFile(publishLockPath, 'utf8')); } catch { return null; }
  }

  function publishLockOwnerLive(owner) {
    return owner !== null && typeof owner === 'object'
      && Number.isInteger(owner.pid) && owner.pid > 0
      && typeof owner.instanceId === 'string'
      && owner.instanceId !== instanceId
      && pidAlive(owner.pid);
  }

  async function reclaimStalePublishLock() {
    let guard;
    try {
      guard = await fsp.open(publishLockReclaimPath, 'wx', 0o600);
    } catch (error) {
      if (error?.code === 'EEXIST') {
        try {
          const stat = await fsp.stat(publishLockReclaimPath);
          if (Date.now() - stat.mtimeMs > 10_000) await removeFile(publishLockReclaimPath);
        } catch {}
      }
      return false;
    }
    try {
      const owner = await readPublishLockOwner();
      if (!publishLockOwnerLive(owner)) await removeFile(publishLockPath);
    } finally {
      try { await guard.close(); } catch {}
      await removeFile(publishLockReclaimPath).catch(() => {});
    }
    return true;
  }

  /**
   * Serialize ready-document publication across host instances sharing one
   * channel. The lock is created complete and atomically linked into place, and
   * a dead owner's leftover can be reclaimed with the same cross-process rules
   * as task claims. Holding it across the ready write and the final disposed
   * check makes the owner election and the publication one decision.
   */
  async function acquirePublishLock({ allowDisposed = false } = {}) {
    const token = crypto.randomBytes(16).toString('hex');
    for (;;) {
      if (!allowDisposed && disposed) return null;
      const temporary = path.join(channel.root, `.host-publish.${process.pid}.${token}.tmp`);
      try {
        const handle = await fsp.open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(`${JSON.stringify({ pid: process.pid, instanceId, token, at: now() })}\n`, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (!allowDisposed && disposed) return null;
        await fsp.link(temporary, publishLockPath);
        return { token };
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const owner = await readPublishLockOwner();
        if (publishLockOwnerLive(owner)) {
          if (!allowDisposed && disposed) return null;
          await new Promise((resolve) => { setTimeout(resolve, 5); });
          continue;
        }
        await reclaimStalePublishLock();
      } finally {
        await removeFile(temporary).catch(() => {});
      }
    }
  }

  async function releasePublishLock(lock) {
    if (lock === null) return;
    try {
      const owner = await readPublishLockOwner();
      if (owner?.instanceId === instanceId && owner?.token === lock.token) {
        await removeFile(publishLockPath);
      }
    } catch {
      // A failed release leaves a lock with this instance's live pid; the next
      // start's stale-path rules remain conservative about deleting it.
    }
  }

  async function removeReadyIfOwned() {
    try {
      const current = await readJson(channel.ready);
      if (current === null || current.instanceId !== instanceId) return false;
      await removeFile(channel.ready);
      return true;
    } catch {
      return false;
    }
  }

  async function removeOwnedReadyWithLock() {
    const lock = await acquirePublishLock({ allowDisposed: true });
    try {
      return await removeReadyIfOwned();
    } finally {
      await releasePublishLock(lock);
    }
  }

  function statePath(taskId) {
    return path.join(channel.state, `${taskId}.json`);
  }

  /**
   * Read one host-owned state document without ever guessing about its
   * contents. `present` separates "there is no state file" from "there is a
   * document this host cannot use": an unreadable, foreign-identity or
   * unknown-version state is preserved (never re-run and never overwritten),
   * while only a missing file makes a task pending.
   */
  async function readStateEntry(taskId) {
    const file = statePath(taskId);
    let value;
    try {
      value = await readJson(file);
    } catch (error) {
      return { state: null, present: true, issue: `state file is unreadable (${errorProjection(error).code ?? 'invalid'})` };
    }
    if (value === null) {
      const present = await fsp.lstat(file).then(() => true, (error) => error?.code !== 'ENOENT');
      return present
        ? { state: null, present: true, issue: 'state file is empty or null' }
        : { state: null, present: false, issue: null };
    }
    if (!isRecord(value) || value.schemaVersion !== SCHEMA_VERSION
      || value.protocol !== PROTOCOL_VERSION || value.taskId !== taskId) {
      return { state: null, present: true, issue: 'state file does not match this task, schema and protocol' };
    }
    return { state: value, present: true, issue: null };
  }

  async function readState(taskId) {
    const entry = await readStateEntry(taskId);
    return entry.state;
  }

  // One state document, one channel write. There is no per-task write queue or
  // compare-and-set here, and this function does not claim either.
  async function writeState(state) {
    assertWritable('writeState');
    await writeChannel(statePath(state.taskId), state, 'writeState');
    return state;
  }

  async function updateState(state, phase, patch) {
    const next = transitionTaskState(state, phase, patch, now());
    await writeState(next);
    return next;
  }

  /** Patch a state document without changing its phase. */
  async function patchState(state, patch) {
    return writeState({ ...state, ...patch, updatedAt: now() });
  }

  /** Recover leftover non-terminal tasks from a previous host process. */
  async function recoverPreviousTasks() {
    const recovered = [];
    for (const file of await listJsonFiles(channel.state)) {
      // A host that is shutting down must not take on new recovery work. A
      // claim already inside its own directory creation is beyond this check;
      // its state write is refused by the write gate unless that write already
      // passed the gate before shutdown began.
      if (disposed) break;
      const taskId = path.basename(file, '.json');
      if (!TASK_ID_PATTERN.test(taskId)) continue;
      let state;
      try {
        state = await readJson(file);
      } catch (error) {
        warn(`unreadable task state ${taskId}`, error);
        continue;
      }
      if (!isRecord(state) || state.schemaVersion !== SCHEMA_VERSION || state.protocol !== PROTOCOL_VERSION || state.taskId !== taskId) continue;
      if (isTerminalPhase(state.phase)) continue;
      // Never take over a task that another live host still owns. This is
      // defence in depth: Electron's single-instance lock normally prevents a
      // second Desktop profile host, but a differently keyed launch must not
      // let one host mark the other's in-flight task as interrupted.
      const ownerPid = state.host?.pid;
      if (Number.isInteger(ownerPid) && ownerPid !== process.pid && pidAlive(ownerPid)) continue;
      // A second Host instance in this same process has a live pid, so the check
      // above cannot see it. Its task claim is the proof of ownership: claim()
      // writes it before the state and releases it only when the task settles,
      // so a live same-pid claim means another live instance is still running
      // this task.
      if (ownerPid === process.pid) {
        const claim = await readClaim(taskId);
        if (claim !== null && claim.instanceId !== instanceId
          && Number.isInteger(claim.pid) && pidAlive(claim.pid)) continue;
      }
      let claimed = false;
      try {
        // Take the task claim before deciding or writing. The previous owner
        // releases its claim only after its final state write, so a successful
        // claim proves no other live instance is mid-write; a live claim makes
        // us back off. This closes the read-then-overwrite window where a stale
        // "running" snapshot overwrote a newer "failed".
        claimed = await claim(taskId, path.join(channel.inbox, `${taskId}.json`));
        if (!claimed) continue;
        // Re-read under the claim: only the latest, still non-terminal state may
        // be recovered. A peer that finished while we were deciding has already
        // written its terminal phase and released the claim we now hold.
        const latest = await readJson(file).catch(() => null);
        if (!isRecord(latest) || latest.schemaVersion !== SCHEMA_VERSION || latest.protocol !== PROTOCOL_VERSION || latest.taskId !== taskId) continue;
        if (isTerminalPhase(latest.phase)) continue;
        // A crash between the kernel's durable stable commit and this task
        // state write must not turn a real stable outcome into "interrupted":
        // the durable evidence is the authority, so adopt it when it proves a
        // benefit commit and the current phase can legally enter stable.
        const adopted = await adoptDurableStable(latest).catch(() => null);
        if (adopted !== null) {
          await writeChannel(file, adopted, 'recover durable stable state');
          recovered.push(taskId);
          continue;
        }
        // A promotion interrupted in canary with a functional obligation needs
        // that check replayed. Health-only startup observations cannot clear
        // the obligation, and leaving the task merely "interrupted" would keep
        // a candidate mounted with no legal way to advance or revert it.
        // `promoting` is included because the descriptor is persisted before the
        // kernel write; a crash in between leaves that state on disk. If no
        // promotion journal exists the kernel refuses the observation and we
        // fall through to the normal interrupted transition.
        let rollbackProof = null;
        if ((latest.phase === 'canary-observing' || latest.phase === 'promoting') && latest.canaryVerification) {
          let resumed = false;
          let replayPending = false;
          try { resumed = await resumeCanaryObservation(taskId, latest); }
          catch (error) {
            if (error?.verificationUnavailable !== true) {
              warn(`could not replay the canary verification for ${taskId}`, error);
            }
            // Only a proven kernel rollback (or a stable commit) may close the
            // task. A failed submission, an unavailable pipeline verification
            // or an unproven receipt leaves the replayable phase on disk so the
            // next start can try again.
            rollbackProof = provenCanaryRollbackError(error);
            replayPending = error?.canaryReplayPending === true && rollbackProof === null;
          }
          if (resumed) { recovered.push(taskId); continue; }
          if (replayPending) continue;
        }
        const recoveredState = transitionTaskState(latest, 'interrupted', {
          error: { code: 'E_DESKTOP_HOST_LOST', category: 'environment', digest: null, message: 'The Desktop host stopped before this task reached a terminal phase; it was not re-run.' },
          result: null,
          ...(rollbackProof === null ? {} : { revert: rollbackProof }),
        }, now());
        await writeChannel(file, recoveredState, 'recover interrupted state');
        recovered.push(taskId);
      } catch (error) {
        // A state whose phase is not on a legal interrupted edge (for example a
        // state written by a newer build) is preserved untouched.
        if (error?.code !== 'E_DESKTOP_HOST_CLOSED') warn(`could not mark task ${taskId} interrupted`, error);
      } finally {
        if (claimed) await releaseClaim(taskId);
      }
    }
    return recovered;
  }

  /**
   * Replay a canary verification obligation after a host restart. The task
   * channel is a transport, not an authorization boundary; this replays only
   * the read-only check or the declared candidate verification the owner
   * already approved, never Trial or promotion. Without it a canary with an
   * obligation could only be advanced by a startup health observation, which
   * must not satisfy that obligation.
   */
  function isDefinitiveNoCanary(error) {
    return /no live promotion journal|canary journal is missing|not known in this session|refusing to advance the canary/i.test(String(error?.message ?? ''));
  }

  function provenCanaryRollbackError(error) {
    if (error?.kernelRollback?.ok === true) {
      return { ok: true, status: typeof error.kernelRollback.status === 'string' ? error.kernelRollback.status : 'last-known-good' };
    }
    if (canaryObservationRefusal(error) === 'rolled-back' || canaryObservationRefusal(error?.replayError) === 'rolled-back') {
      return { ok: true, status: 'last-known-good' };
    }
    return null;
  }

  function provenCanaryRollbackReceipt(receipt) {
    if (receipt?.phase === 'rolled-back' || receipt?.rollback === 'last-known-good') {
      return { ok: true, status: 'last-known-good' };
    }
    return provenCanaryRollbackError(receipt);
  }

  function isStableCanaryRefusal(error) {
    return canaryObservationRefusal(error) === 'stable' || canaryObservationRefusal(error?.replayError) === 'stable';
  }

  function isExistingOwnerSessionError(error) {
    return error?.name === 'SessionAlreadyExistsError' || error?.code === 'SESSION_ALREADY_EXISTS';
  }

  /**
   * Acquire the original task owner identity for canary replay. Desktop persists
   * a session under `desktop-task-<taskId>`; after a crash that session still
   * exists, so create reports SessionAlreadyExistsError. Resume that same
   * official persisted session (with the same preset composition) instead of
   * minting a different identity, which the kernel owner check would refuse.
   */
  async function acquireReplayAgent(taskId, request) {
    const presets = ctx.get?.('agentPresets') ?? null;
    const preset = presets ? await presets.resolve().catch(() => null) : null;
    const setupFor = () => (preset ? async (agentCtx) => { await presets.mount(agentCtx, preset.id); } : null);
    const sessionId = `desktop-task-${taskId}`;
    try {
      const setup = setupFor();
      return await ctx.agents.create({
        sessionId,
        meta: { cwd: resolveCwd(request), ...(preset ? { agentPreset: preset.id } : {}) },
        ...(setup ? { setup } : {}),
      });
    } catch (error) {
      if (!isExistingOwnerSessionError(error) || typeof ctx.agents.resume !== 'function') throw error;
      const setup = setupFor();
      return await ctx.agents.resume({
        resumeSessionId: sessionId,
        ...(setup ? { setup } : {}),
      });
    }
  }

  async function resumeCanaryObservation(taskId, state) {
    const obligation = state.canaryVerification;
    if (!obligation) return false;
    // Re-read and validate the durable inbox request on every replay. The task
    // request is the only place the declared improvement/workload lives; a
    // missing, damaged or mismatched request must not let a context-policy
    // repair skip its recorded workload steps. Keep the canary replayable
    // instead of closing or promoting from partial evidence.
    const canaryPending = (message) => {
      const error = codedError('E_DESKTOP_CANARY_REQUEST_INVALID', message);
      error.canaryReplayPending = true;
      return error;
    };
    if (!isRecord(obligation) || !isRecord(obligation.kernel)
      || !obligation.kernel.bindingDigest || !state.approval?.experimentId) {
      throw canaryPending(`the restarting canary task ${taskId} has no verifiable obligation binding and owner identity`);
    }
    const workloadObligation = obligation.kernel.kind === 'candidate-workload';
    const samplesObligation = obligation.kernel.kind === 'candidate-samples';
    const functionalObligation = obligation.kernel.kind === 'functional-check' || obligation.kernel.kind === 'functional-check-set';
    let request = null;
    try {
      request = await readJson(path.join(channel.inbox, `${taskId}.json`));
    } catch {
      request = null;
    }
    const requestValidation = validateTaskRequest(request);
    if (!requestValidation.ok || request === null || request.taskId !== taskId) {
      throw canaryPending(`the durable request for a restarting canary task ${taskId} is missing, invalid or does not match its filename`);
    }
    const replayPlan = request.plan;
    const replayImprovement = replayPlan.proposal.improvement ?? 'tool';
    const declaredWorkload = isRecord(replayPlan.verification.workload) ? replayPlan.verification.workload : null;
    // A measured workflow candidate leaves its bounded scenario projection in
    // state.workload. It is corroborating evidence that the task did declare a
    // workload: a request that no longer declares one is mismatched, not an
    // ordinary functional-only task that may skip the workload replay.
    const recordedWorkload = isRecord(state.workload) ? state.workload : null;
    const recordedWorkloadId = typeof recordedWorkload?.scenarioId === 'string' && recordedWorkload.scenarioId !== ''
      ? recordedWorkload.scenarioId : null;
    let repairWorkloadDescriptor = null;
    if (replayImprovement === 'context-policy') {
      if (!functionalObligation) throw canaryPending(`a context-policy canary task ${taskId} has an unexpected persisted obligation kind`);
      if (declaredWorkload !== null) {
        if (replayPlan.verification.task?.mode !== 'repair') {
          throw canaryPending(`a context-policy canary task ${taskId} declares a workload without repair mode`);
        }
        if (recordedWorkloadId !== null && recordedWorkloadId !== declaredWorkload.id) {
          throw canaryPending(`the declared workload for task ${taskId} does not match its recorded workflow scenario`);
        }
        repairWorkloadDescriptor = workloadDescriptorForPlan(replayPlan);
        if (repairWorkloadDescriptor === null) throw canaryPending(`the repair workload for task ${taskId} cannot be derived from its request`);
      } else if (recordedWorkload !== null) {
        throw canaryPending(`task ${taskId} recorded a workflow scenario but its request no longer declares the workload`);
      }
    } else if (functionalObligation) {
      throw canaryPending(`task ${taskId} has a functional canary obligation but its request does not declare a context-policy improvement`);
    } else if (declaredWorkload !== null) {
      if (!workloadObligation) throw canaryPending(`task ${taskId} declares a workload but its persisted canary obligation is not a workload`);
      const planned = normalizeCanaryVerification({
        workload: workloadDescriptorForPlan(replayPlan),
        observations: replayPlan.verification.observations,
      });
      if (!planned || planned.kind !== 'candidate-workload'
        || planned.bindingDigest !== obligation.kernel.bindingDigest
        || planned.targetTool !== obligation.kernel.targetTool
        || (recordedWorkloadId !== null && recordedWorkloadId !== replayPlan.verification.workload.id)) {
        throw canaryPending(`the declared workload for task ${taskId} does not match its persisted canary obligation`);
      }
    } else if (workloadObligation) {
      throw canaryPending(`task ${taskId} has a persisted workload obligation but its request declares no workload`);
    } else if (samplesObligation) {
      const plannedSamples = samplesDescriptorForPlan(replayPlan, replayImprovement);
      const planned = plannedSamples === null ? null : normalizeCanaryVerification({
        ...plannedSamples,
        observations: replayPlan.verification.observations,
      });
      if (!planned || planned.kind !== 'candidate-samples'
        || planned.bindingDigest !== obligation.kernel.bindingDigest
        || planned.targetTool !== obligation.kernel.targetTool) {
        throw canaryPending(`the declared samples for task ${taskId} do not match its persisted canary obligation`);
      }
    }
    let workloadDescriptor = null;
    let samplesDescriptor = null;
    let replayMode;
    let replayDescriptors;
    if (workloadObligation) {
      const declaredObservations = Number(obligation.observations);
      if (!Number.isSafeInteger(declaredObservations) || declaredObservations < 1 || declaredObservations > MAX_OBSERVATIONS
        || declaredObservations !== obligation.kernel.requiredObservations) {
        throw canaryPending(`the restarting workload canary task ${taskId} has an observations count that does not match its persisted obligation`);
      }
      if (!isRecord(obligation.workload)) throw canaryPending(`the restarting workload canary task ${taskId} has no durable descriptor`);
      const verified = normalizeCanaryVerification({ workload: obligation.workload, observations: declaredObservations });
      if (!verified || verified.kind !== 'candidate-workload'
        || verified.bindingDigest !== obligation.kernel.bindingDigest
        || verified.targetTool !== obligation.kernel.targetTool) {
        throw canaryPending(`the restarting workload descriptor for task ${taskId} does not match its persisted binding`);
      }
      workloadDescriptor = verified.descriptor;
    } else if (samplesObligation) {
      const declaredObservations = Number(obligation.observations);
      if (!Number.isSafeInteger(declaredObservations) || declaredObservations < 1 || declaredObservations > MAX_OBSERVATIONS
        || declaredObservations !== obligation.kernel.requiredObservations) {
        throw canaryPending(`the restarting samples canary task ${taskId} has an observations count that does not match its persisted obligation`);
      }
      const stored = obligation.samples;
      if (!isRecord(stored) || !Array.isArray(stored.samples)) throw canaryPending(`the restarting samples canary task ${taskId} has no durable descriptor`);
      const verified = normalizeCanaryVerification({
        tool: stored.targetTool,
        samples: stored.samples,
        observations: declaredObservations,
      });
      if (!verified || verified.kind !== 'candidate-samples'
        || verified.bindingDigest !== obligation.kernel.bindingDigest
        || verified.targetTool !== obligation.kernel.targetTool) {
        throw canaryPending(`the restarting samples descriptor for task ${taskId} does not match its persisted binding`);
      }
      samplesDescriptor = verified.descriptor;
    } else {
      // Re-validate and recompute the binding from the stored descriptor(s). A
      // cached digest alone could bind a lossy or tampered check to an unrelated
      // journal obligation; the same normalizer the kernel uses decides identity.
      // Replay the exact validated descriptors the kernel bound, never raw cached
      // objects (an invalid resultPath would otherwise be ignored for the digest
      // but still drive a different tool call).
      const isSetObligation = obligation.kernel.kind === 'functional-check-set';
      let verified;
      if (isSetObligation) {
        const replayChecks = Array.isArray(obligation.checks)
          ? obligation.checks
          : (Array.isArray(obligation.kernel.checks) ? obligation.kernel.checks.map((entry) => entry?.descriptor).filter(isRecord) : null);
        if (!Array.isArray(replayChecks) || replayChecks.length === 0) {
          throw canaryPending(`the restarting functional canary task ${taskId} has no durable descriptor set`);
        }
        verified = normalizeCanaryVerification({ checks: replayChecks, observations: obligation.observations });
        if (!verified || verified.kind !== 'functional-check-set' || verified.bindingDigest !== obligation.kernel.bindingDigest) {
          throw canaryPending(`the restarting functional descriptor set for task ${taskId} does not match its persisted binding`);
        }
        replayMode = 'set';
        replayDescriptors = verified.checks.map((entry) => entry.descriptor);
      } else {
        if (obligation.kernel.kind !== 'functional-check') {
          throw canaryPending(`the restarting canary task ${taskId} has an unknown persisted obligation kind`);
        }
        const replayCheck = obligation.kernel.descriptor ?? obligation.check;
        if (!isRecord(replayCheck)) throw canaryPending(`the restarting functional canary task ${taskId} has no durable descriptor`);
        verified = normalizeCanaryVerification({ ...replayCheck, observations: obligation.observations });
        if (!verified || verified.kind !== 'functional-check' || verified.bindingDigest !== obligation.kernel.bindingDigest) {
          throw canaryPending(`the restarting functional descriptor for task ${taskId} does not match its persisted binding`);
        }
        replayMode = 'single';
        replayDescriptors = [verified.descriptor];
      }
    }
    // The kernel binds the promotion record to its owner Agent id, which is
    // the session id of the original task agent. A new identity would be
    // refused at the canary barrier; resume the SAME owner identity.
    let created;
    try {
      created = await acquireReplayAgent(taskId, request);
    } catch (error) {
      warn(`could not acquire the original owner agent for restarting canary task ${taskId}`, error);
      throw canaryPending(`the original owner agent for restarting canary task ${taskId} could not be acquired`);
    }
    const agent = created?.agent ?? created;
    if (!agent) throw canaryPending(`the original owner agent for restarting canary task ${taskId} was unavailable`);
    try {
      return await resumeWithAgent(agent);
    } finally {
      try { await created?.dispose?.(); } catch (error) { warn('could not dispose the canary replay agent', error); }
    }

    async function adoptReplayedStable(activeState) {
      const adopted = await adoptDurableStable(activeState).catch(() => null);
      if (adopted === null) return false;
      try {
        await writeChannel(path.join(channel.state, `${taskId}.json`), adopted, 'recover replayed stable state');
        return true;
      } catch (writeError) {
        if (writeError && typeof writeError === 'object') writeError.canaryReplayPending = true;
        throw writeError;
      }
    }

    async function handleStableRefusal(activeState, value) {
      if (!isStableCanaryRefusal(value)) return false;
      if (await adoptReplayedStable(activeState)) return true;
      const pending = codedError('E_DESKTOP_CANARY_STABLE_PENDING',
        'the kernel reports the promotion is already stable; its durable stable evidence is not available yet');
      pending.canaryReplayPending = true;
      throw pending;
    }

    async function resumeWithAgent(activeAgent) {
      if (workloadObligation) return resumeWorkloadWithAgent(activeAgent);
      if (samplesObligation) return resumeSamplesWithAgent(activeAgent);
      const experimentId = state.approval.experimentId;
      const wanted = Math.min(MAX_OBSERVATIONS, Math.max(1, Number(obligation.observations) || 1));
      for (let index = 1; index <= Math.max(wanted, 16); index += 1) {
        const barrier = { id: `${taskId}-resume-${index}`, reached: true };
        if (repairWorkloadDescriptor !== null) {
          let workloadFailure = null;
          try {
            await runCandidateVerification(activeAgent, repairWorkloadDescriptor, `restart-${index}`, true);
          } catch (error) {
            if (isPipelineVerificationUnavailable(error)) {
              await recordVerificationUnavailable(state, 'workload', error);
              const pending = codedError('E_DESKTOP_CANARY_VERIFICATION_UNAVAILABLE',
                `restarted workload verification is unavailable on observation ${index}`);
              pending.canaryReplayPending = true;
              pending.verificationUnavailable = true;
              throw pending;
            }
            workloadFailure = error;
          }
          if (workloadFailure !== null) {
            const rolled = await callTool(activeAgent, 'evolution_canary_observe', {
              experimentId: state.approval.experimentId,
              startupVerified: false,
              componentHealth: 'failed',
              dependenciesPresent: true,
              metricRegression: true,
              verificationKind: 'workload',
              barrier,
              evidence: {
                ...(workloadFailure.sample ? { actualToolOutput: [sampleEvidence(workloadFailure.sample)] } : {}),
                workloadCheck: { bindingDigest: obligation.kernel.bindingDigest, matched: false },
              },
            }, `restart canary workload regression ${index}`).catch((error) => {
              warn(`could not submit the canary workload replay regression for ${taskId}`, error);
              return { replayError: error };
            });
            if (await handleStableRefusal(state, rolled)) return true;
            const proved = provenCanaryRollbackReceipt(rolled);
            const error = codedError('E_DESKTOP_CANARY_REPLAY_REGRESSION',
              `restarted workload verification failed on observation ${index}; the kernel was asked to roll the promotion back`);
            error.kernelRollback = proved;
            error.canaryReplayPending = proved === null && !isDefinitiveNoCanary(rolled?.replayError);
            throw error;
          }
        }
        let check = null;
        let failure = null;
        try {
          check = await runFunctionalReplay(activeAgent, replayDescriptors, replayMode, `restart-${index}`);
          requireFunctionalMatch(check, `restart-${index}`);
        } catch (error) {
          if (isPipelineVerificationUnavailable(error)) {
            await recordVerificationUnavailable(state, 'functional', error);
            const pending = codedError('E_DESKTOP_CANARY_VERIFICATION_UNAVAILABLE',
              `restarted functional check is unavailable on observation ${index}`);
            pending.canaryReplayPending = true;
            pending.verificationUnavailable = true;
            throw pending;
          }
          failure = error;
        }
        if (failure) {
          // A failed replay is a measured canary regression. Send it through the
          // kernel's own rollback path; never mark the task terminal and leave
          // the candidate mounted because a local check failed.
          const rolled = await callTool(activeAgent, 'evolution_canary_observe', {
            experimentId, startupVerified: false, componentHealth: 'failed',
            dependenciesPresent: true, metricRegression: true, verificationKind: 'functional',
            barrier,
            evidence: functionalClaimsFor(obligation.kernel, check, safeErrorDto(failure, 'canary').errorSummary),
          }, `restart canary regression ${index}`).catch((error) => {
            warn(`could not submit the canary replay regression for ${taskId}`, error);
            return { replayError: error };
          });
          if (await handleStableRefusal(state, rolled)) return true;
          const proved = provenCanaryRollbackReceipt(rolled);
          const error = codedError('E_DESKTOP_CANARY_REPLAY_REGRESSION',
            `restarted functional check failed on observation ${index}; the kernel was asked to roll the promotion back`);
          error.kernelRollback = proved;
          error.canaryReplayPending = proved === null && !isDefinitiveNoCanary(rolled?.replayError);
          error.functionalCheck = check;
          throw error;
        }
        if (state.verificationPending) state = await patchState(state, { verificationPending: null }).catch(() => state);
        let observed;
        try {
          observed = await callTool(activeAgent, 'evolution_canary_observe', {
            experimentId,
            startupVerified: true,
            componentHealth: 'active',
            dependenciesPresent: true,
            metricRegression: false,
            barrier,
            verificationKind: 'functional',
            evidence: functionalClaimsFor(obligation.kernel, check),
          }, `restart canary observation ${index}`);
        } catch (error) {
          // A stable refusal means the kernel already committed stable: adopt
          // its durable evidence, or keep the task replayable if that evidence
          // is not available yet. Never close it as an unproved interrupted task.
          if (await handleStableRefusal(state, error)) return true;
          // A definitive "there is no canary journal" is evidence that the
          // crash happened before the kernel wrote one: retrying on every
          // start would loop forever, so close this task normally. A rolled-back
          // refusal proves the kernel already ended the canary and must carry
          // that proof into the terminal state. Any other failure (timeout,
          // transport) leaves the outcome unknown and must keep the replayable
          // state for the next start.
          const rollbackProof = provenCanaryRollbackError(error);
          if (rollbackProof !== null) {
            error.kernelRollback = rollbackProof;
            error.canaryReplayPending = false;
          } else {
            error.canaryReplayPending = !isDefinitiveNoCanary(error);
          }
          throw error;
        }
        if (observed?.stable === true) {
          const adopted = await adoptDurableStable(state).catch(() => null);
          if (adopted) await writeChannel(path.join(channel.state, `${taskId}.json`), adopted, 'recover replayed stable state');
          return true;
        }
        const observedRollback = provenCanaryRollbackReceipt(observed);
        if (observedRollback !== null) {
          const error = codedError('E_DESKTOP_CANARY_REPLAY_ROLLED_BACK',
            `restarted functional observation ${index} confirmed the kernel rolled the promotion back`);
          error.kernelRollback = observedRollback;
          error.canaryReplayPending = false;
          throw error;
        }
      }
      throw canaryPending(`the restart canary replay for task ${taskId} did not reach a proven stable or rolled-back outcome within the observation ceiling`);
    }

    async function resumeWorkloadWithAgent(activeAgent) {
      const experimentId = state.approval.experimentId;
      const wanted = Math.min(MAX_OBSERVATIONS, Math.max(1, Number(obligation.observations) || 1));
      for (let index = 1; index <= Math.max(wanted, 16); index += 1) {
        const barrier = { id: `${taskId}-resume-workload-${index}`, reached: true };
        let sampleResults = null;
        let failure = null;
        try {
          sampleResults = await runCandidateVerification(activeAgent, workloadDescriptor, `restart-${index}`, true);
        } catch (error) {
          if (isPipelineVerificationUnavailable(error)) {
            await recordVerificationUnavailable(state, 'workload', error);
            const pending = codedError('E_DESKTOP_CANARY_VERIFICATION_UNAVAILABLE',
              `restarted workload verification is unavailable on observation ${index}`);
            pending.canaryReplayPending = true;
            pending.verificationUnavailable = true;
            throw pending;
          }
          failure = error;
        }
        if (failure) {
          const rolled = await callTool(activeAgent, 'evolution_canary_observe', {
            experimentId, startupVerified: false, componentHealth: 'failed',
            dependenciesPresent: true, metricRegression: true, verificationKind: 'workload',
            barrier,
            evidence: {
              ...(failure.sample ? { actualToolOutput: [sampleEvidence(failure.sample)] } : {}),
              workloadCheck: { bindingDigest: obligation.kernel.bindingDigest, matched: false },
            },
          }, `restart canary workload regression ${index}`).catch((error) => {
            warn(`could not submit the canary workload replay regression for ${taskId}`, error);
            return { replayError: error };
          });
          if (await handleStableRefusal(state, rolled)) return true;
          const proved = provenCanaryRollbackReceipt(rolled);
          const error = codedError('E_DESKTOP_CANARY_REPLAY_REGRESSION',
            `restarted workload verification failed on observation ${index}; the kernel was asked to roll the promotion back`);
          error.kernelRollback = proved;
          error.canaryReplayPending = proved === null && !isDefinitiveNoCanary(rolled?.replayError);
          throw error;
        }
        if (state.verificationPending) state = await patchState(state, { verificationPending: null }).catch(() => state);
        let observed;
        try {
          observed = await callTool(activeAgent, 'evolution_canary_observe', {
            experimentId,
            startupVerified: true,
            componentHealth: 'active',
            dependenciesPresent: true,
            metricRegression: false,
            barrier,
            verificationKind: 'workload',
            evidence: {
              actualToolOutput: sampleResults.map(sampleEvidence),
              workloadCheck: { bindingDigest: obligation.kernel.bindingDigest, matched: true },
            },
          }, `restart canary workload observation ${index}`);
        } catch (error) {
          if (await handleStableRefusal(state, error)) return true;
          const rollbackProof = provenCanaryRollbackError(error);
          if (rollbackProof !== null) {
            error.kernelRollback = rollbackProof;
            error.canaryReplayPending = false;
          } else {
            error.canaryReplayPending = !isDefinitiveNoCanary(error);
          }
          throw error;
        }
        if (observed?.stable === true) {
          const adopted = await adoptDurableStable(state).catch(() => null);
          if (adopted) await writeChannel(path.join(channel.state, `${taskId}.json`), adopted, 'recover replayed stable state');
          return true;
        }
        const observedRollback = provenCanaryRollbackReceipt(observed);
        if (observedRollback !== null) {
          const error = codedError('E_DESKTOP_CANARY_REPLAY_ROLLED_BACK',
            `restarted workload observation ${index} confirmed the kernel rolled the promotion back`);
          error.kernelRollback = observedRollback;
          error.canaryReplayPending = false;
          throw error;
        }
      }
      throw canaryPending(`the restart canary replay for task ${taskId} did not reach a proven stable or rolled-back outcome within the observation ceiling`);
    }

    async function resumeSamplesWithAgent(activeAgent) {
      const experimentId = state.approval.experimentId;
      const wanted = Math.min(MAX_OBSERVATIONS, Math.max(1, Number(obligation.observations) || 1));
      for (let index = 1; index <= Math.max(wanted, 16); index += 1) {
        const barrier = { id: `${taskId}-resume-samples-${index}`, reached: true };
        let sampleResults = null;
        let failure = null;
        try {
          sampleResults = await runCandidateVerification(activeAgent, samplesDescriptor, `restart-${index}`, false);
        } catch (error) {
          if (isPipelineVerificationUnavailable(error)) {
            await recordVerificationUnavailable(state, 'samples', error);
            const pending = codedError('E_DESKTOP_CANARY_VERIFICATION_UNAVAILABLE',
              `restarted sample verification is unavailable on observation ${index}`);
            pending.canaryReplayPending = true;
            pending.verificationUnavailable = true;
            throw pending;
          }
          failure = error;
        }
        if (failure) {
          const rolled = await callTool(activeAgent, 'evolution_canary_observe', {
            experimentId, startupVerified: false, componentHealth: 'failed',
            dependenciesPresent: true, metricRegression: true, verificationKind: 'samples',
            barrier,
            evidence: {
              ...(failure.sample ? { actualToolOutput: [sampleEvidence(failure.sample)] } : {}),
              samplesCheck: { bindingDigest: obligation.kernel.bindingDigest, matched: false },
            },
          }, `restart canary samples regression ${index}`).catch((error) => {
            warn(`could not submit the canary sample replay regression for ${taskId}`, error);
            return { replayError: error };
          });
          if (await handleStableRefusal(state, rolled)) return true;
          const proved = provenCanaryRollbackReceipt(rolled);
          const error = codedError('E_DESKTOP_CANARY_REPLAY_REGRESSION',
            `restarted sample verification failed on observation ${index}; the kernel was asked to roll the promotion back`);
          error.kernelRollback = proved;
          error.canaryReplayPending = proved === null && !isDefinitiveNoCanary(rolled?.replayError);
          throw error;
        }
        if (state.verificationPending) state = await patchState(state, { verificationPending: null }).catch(() => state);
        let observed;
        try {
          observed = await callTool(activeAgent, 'evolution_canary_observe', {
            experimentId,
            startupVerified: true,
            componentHealth: 'active',
            dependenciesPresent: true,
            metricRegression: false,
            barrier,
            verificationKind: 'samples',
            evidence: {
              actualToolOutput: sampleResults.map(sampleEvidence),
              samplesCheck: { bindingDigest: obligation.kernel.bindingDigest, matched: true },
            },
          }, `restart canary samples observation ${index}`);
        } catch (error) {
          if (await handleStableRefusal(state, error)) return true;
          const rollbackProof = provenCanaryRollbackError(error);
          if (rollbackProof !== null) {
            error.kernelRollback = rollbackProof;
            error.canaryReplayPending = false;
          } else {
            error.canaryReplayPending = !isDefinitiveNoCanary(error);
          }
          throw error;
        }
        if (observed?.stable === true) {
          const adopted = await adoptDurableStable(state).catch(() => null);
          if (adopted) await writeChannel(path.join(channel.state, `${taskId}.json`), adopted, 'recover replayed stable state');
          return true;
        }
        const observedRollback = provenCanaryRollbackReceipt(observed);
        if (observedRollback !== null) {
          const error = codedError('E_DESKTOP_CANARY_REPLAY_ROLLED_BACK',
            `restarted sample observation ${index} confirmed the kernel rolled the promotion back`);
          error.kernelRollback = observedRollback;
          error.canaryReplayPending = false;
          throw error;
        }
      }
      throw canaryPending(`the restart canary replay for task ${taskId} did not reach a proven stable or rolled-back outcome within the observation ceiling`);
    }
  }

  /** Tasks whose request exists but that have no state yet are queued. */
  async function pendingRequests() {
    if (disposed) return [];
    const requests = [];
    // State existence is decided from one directory listing per call. The
    // listing is only an existence snapshot: a name in it counts as present
    // regardless of the document's shape, and a miss re-checks with lstat so a
    // case-insensitive filesystem or a concurrent create still matches the old
    // per-task lstat fallback. A non-ENOENT listing failure keeps the original
    // readStateEntry decision path (and its warnings) for every task.
    let stateListingAttempted = false;
    let stateNames = null;
    let stateListingFailed = false;
    for (const file of await listJsonFiles(channel.inbox)) {
      if (disposed) return [];
      const taskId = path.basename(file, '.json');
      if (!TASK_ID_PATTERN.test(taskId)) continue;
      if (!stateListingAttempted) {
        stateListingAttempted = true;
        try {
          stateNames = new Set(await fsp.readdir(channel.state));
        } catch (error) {
          if (error?.code === 'ENOENT') stateNames = new Set();
          else stateListingFailed = true;
        }
        if (disposed) return [];
      }
      // A task that already has a state file is not pending, whatever the
      // request says — including an unreadable or unknown-version document that
      // must stay untouched instead of being re-run or overwritten. This check
      // comes before any write: a scan must never overwrite the terminal phase
      // of a task another live host is finishing, and one damaged file must not
      // abort the scan of unrelated pending tasks.
      let present;
      if (stateListingFailed) {
        present = (await readStateEntry(taskId)).present;
      } else if (stateNames.has(`${taskId}.json`)) {
        present = true;
      } else {
        present = await fsp.lstat(statePath(taskId)).then(() => true, (error) => error?.code !== 'ENOENT');
      }
      if (present) continue;
      if (disposed) return [];
      // Reading is only used to order the queue. Validation and identity checks
      // happen inside runTask, under the task claim, so a malformed request is
      // recorded once by its owner rather than by every scanning process.
      let createdAt = 0;
      try {
        const request = await readJson(file);
        createdAt = Date.parse(request?.createdAt) || 0;
      } catch (error) {
        // A malformed request is still pending; runTask will claim it and write
        // a durable failed state.
        warn(`unreadable task request ${taskId}`, error);
      }
      if (disposed) return [];
      requests.push({ file, taskId, createdAt });
    }
    requests.sort((left, right) => left.createdAt - right.createdAt || left.taskId.localeCompare(right.taskId));
    return requests;
  }

  function assertClaimable() {
    assertWritable('claim');
    if (disposed) throw codedError('E_DESKTOP_HOST_CLOSED', 'claim: the Desktop host is shutting down; new tasks are refused');
  }

  async function readClaimFile(file) {
    try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return null; }
  }

  function claimOwnerLive(owner) {
    if (owner === null || typeof owner !== 'object') return false;
    if (!Number.isInteger(owner.pid) || owner.pid <= 0 || !pidAlive(owner.pid)) return false;
    // Another instance — including another live instance in this same process —
    // still owns the claim. A claim written by this instance is live only while
    // its token is one this host is actively creating or holding; an older token
    // from this instance is a leftover and may be reclaimed.
    if (owner.instanceId !== instanceId) return true;
    return typeof owner.token === 'string' && activeClaimTokens.has(owner.token);
  }

  async function acquireClaimReclaimGuard(guardPath) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await fsp.open(guardPath, 'wx', 0o600);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        try {
          const stat = await fsp.stat(guardPath);
          if (Date.now() - stat.mtimeMs <= 10_000) return null;
          await removeFile(guardPath);
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  /**
   * Reclaim one stale claim under a per-task reclaim guard and re-read the
   * owner while holding it. Deleting only after that second check keeps two
   * concurrent reclaimers from unlinking a successor's newly linked claim.
   */
  async function reclaimStaleClaim(file) {
    const guardPath = `${file}.reclaim`;
    const guard = await acquireClaimReclaimGuard(guardPath);
    if (guard === null) return false;
    try {
      const owner = await readClaimFile(file);
      if (claimOwnerLive(owner)) return false;
      try { await fsp.unlink(file); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      return true;
    } finally {
      try { await guard.close(); } catch {}
      await removeFile(guardPath).catch(() => {});
    }
  }

  async function removeOwnedClaim(file, token) {
    const owner = await readClaimFile(file);
    if (owner !== null && owner.instanceId === instanceId && owner.token === token) {
      try { await fsp.unlink(file); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
  }

  async function claim(taskId, requestPath) {
    assertClaimable();
    await fsp.mkdir(channel.claims, { recursive: true, mode: 0o700 });
    if (disposed) throw codedError('E_DESKTOP_HOST_CLOSED', 'claim: the Desktop host is shutting down; new tasks are refused');
    const file = path.join(channel.claims, `${taskId}.lock`);
    const token = crypto.randomBytes(16).toString('hex');
    activeClaimTokens.add(token);
    let acquired = false;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (disposed) throw codedError('E_DESKTOP_HOST_CLOSED', 'claim: the Desktop host is shutting down; new tasks are refused');
        // Publish the claim only after its complete content is durable: a reader
        // must never observe an empty half-written lock and mistake a live owner
        // for a dead one. `link()` is the atomic create-if-absent step.
        const temporary = path.join(channel.claims, `.${taskId}.${process.pid}.${token}.${attempt}.tmp`);
        try {
          const handle = await fsp.open(temporary, 'wx', 0o600);
          try { await handle.writeFile(`${JSON.stringify({ pid: process.pid, instanceId, token, at: now(), request: path.basename(requestPath) })}\n`, 'utf8'); await handle.sync(); } finally { await handle.close(); }
          if (disposed) throw codedError('E_DESKTOP_HOST_CLOSED', 'claim: the Desktop host is shutting down; new tasks are refused');
          await fsp.link(temporary, file);
          if (disposed) {
            await removeOwnedClaim(file, token).catch(() => {});
            return false;
          }
          const previous = claimTokens.get(taskId);
          if (previous !== undefined) activeClaimTokens.delete(previous);
          claimTokens.set(taskId, token);
          acquired = true;
          return true;
        } catch (error) {
          if (error?.code !== 'EEXIST') throw error;
          const owner = await readClaimFile(file);
          if (claimOwnerLive(owner)) return false;
          if (!await reclaimStaleClaim(file)) return false;
        } finally {
          // The temporary name is never the lock; only the link is.
          await removeFile(temporary).catch(() => {});
        }
      }
      return false;
    } finally {
      if (!acquired) activeClaimTokens.delete(token);
    }
  }

  async function releaseClaim(taskId) {
    const token = claimTokens.get(taskId);
    if (token === undefined) return;
    claimTokens.delete(taskId);
    const file = path.join(channel.claims, `${taskId}.lock`);
    try {
      const owner = await readClaimFile(file);
      if (owner === null || owner.instanceId !== instanceId || owner.token !== token) return;
      await removeFile(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') warn(`could not release claim ${taskId}`, error);
    } finally {
      activeClaimTokens.delete(token);
    }
  }

  /** The claim record of one task, or null when there is none (or it is unreadable). */
  const readClaim = (taskId) => readTaskClaim(paths.dshHome, taskId);

  function getTool(agent, toolName) {
    if (!toolName || typeof toolName !== 'string') throw codedError('E_DESKTOP_TOOL_NAME', 'task names an invalid tool');
    return ctx.tools.get(toolName, agent) ?? null;
  }

  /**
   * Execute one tool call through the official tools pipeline when the host
   * provides it (`ctx.tools.execute`): the descriptor, argument validation,
   * pre-execute policy, monotonic guards, post-execute policies and canonical
   * output checks all run exactly as they do for an agent step. The direct
   * `definition.execute` fallback exists only for older hosts and unit tests.
   */
  async function executeToolWithSignal(agent, toolName, args, label, signal) {
    const tool = getTool(agent, toolName);
    if (tool === null) throw codedError('E_DESKTOP_TOOL_UNAVAILABLE', `${label}: tool ${toolName} is not registered`);
    if (typeof ctx.tools.execute === 'function') {
      const callId = `desktop-task-${crypto.randomUUID()}`;
      const batch = await withVerificationCall(agent, callId, () => ctx.tools.execute({
        calls: [{ id: callId, name: toolName, arguments: JSON.stringify(args ?? {}) }],
        signal,
        agent,
        maxParallelToolCalls: 1,
      }));
      const settled = Array.isArray(batch?.results) ? batch.results.find((row) => row?.callId === callId) : undefined;
      if (settled === undefined) {
        throw markPipelineUnavailable(codedError(PIPELINE_NO_RESULT_CODE, `${label}: the tools pipeline returned no result for ${toolName}`), 'no-result');
      }
      if (settled.result?.isError === true) {
        const detail = settled.result.error;
        const message = boundedText(detail?.message ?? detail?.info?.message ?? 'tool error', 400);
        if (toolName !== 'run_code' && ptcDirectCallRefusal(settled.result, toolName) !== null) {
          return callToolThroughRunCode(agent, toolName, args, label, signal);
        }
        const error = codedError(detail?.info?.code ?? detail?.code ?? 'E_DESKTOP_TOOL_FAILED', `${label} refused: ${message}`);
        error.fromToolResult = true;
        throw error;
      }
      return settled.result?.value;
    }
    return tool.execute(args, { agent, signal });
  }

  async function callToolWithSignal(agent, toolName, args, label, signal) {
    try {
      return await executeToolWithSignal(agent, toolName, args, label, signal);
    } catch (error) {
      if (toolName === 'evolution_canary_observe') markCanaryObservationError(error);
      throw error;
    }
  }

  /**
   * Execute one kernel tool call through the official run_code transport.
   *
   * A PTC preset makes run_code the only directly callable tool; the transport
   * returns its own `{ logs, result? }` envelope, while the caller expects the
   * inner tool's value exactly as the direct pipeline returns it. The wrapper
   * program carries the value under one sentinel property so no tool payload
   * can be confused with that envelope.
   */
  async function callToolThroughRunCode(agent, toolName, args, label, signal) {
    const program = ptcKernelCallProgram(toolName, args);
    const callId = `desktop-task-${crypto.randomUUID()}`;
    const batch = await withVerificationCall(agent, callId, () => ctx.tools.execute({
      calls: [{
        id: callId,
        name: 'run_code',
        arguments: JSON.stringify({ code: program, description: `evolution desktop task: ${toolName}`.slice(0, 200) }),
      }],
      signal,
      agent,
      maxParallelToolCalls: 1,
    }));
    const settled = Array.isArray(batch?.results) ? batch.results.find((row) => row?.callId === callId) : undefined;
    if (settled === undefined) {
      throw markPipelineUnavailable(codedError(PIPELINE_NO_RESULT_CODE, `${label}: the run_code transport returned no result for ${toolName}`), 'no-result');
    }
    if (settled.result?.isError === true) {
      const detail = settled.result.error;
      const error = codedError(detail?.info?.code ?? detail?.code ?? 'E_DESKTOP_TOOL_FAILED',
        `${label} refused through run_code: ${boundedText(detail?.message ?? detail?.info?.message ?? 'tool error', 400)}`);
      error.fromToolResult = true;
      throw error;
    }
    const wrapped = ptcWrappedEnvelope(settled.result?.value);
    if (wrapped === null) {
      throw codedError('E_DESKTOP_TOOL_RESULT', `${label}: the run_code transport returned no wrapped value for ${toolName}`);
    }
    return wrapped[PTC_WRAPPED_VALUE];
  }

  async function callTool(agent, toolName, args, label) {
    const timeoutSignal = AbortSignal.timeout(options.toolTimeoutMs);
    const combined = AbortSignal.any([abort.signal, timeoutSignal]);
    try {
      return await callToolWithSignal(agent, toolName, args, label, combined);
    } catch (error) {
      if (error && typeof error === 'object') {
        const code = typeof error.code === 'string' ? error.code : null;
        if (code === PIPELINE_NO_RESULT_CODE && error.fromToolResult !== true) markPipelineUnavailable(error, 'no-result');
        const timedOut = !abort.signal.aborted && timeoutSignal.aborted
          && (timeoutSignal.reason === error || timeoutSignal.reason?.name === 'TimeoutError');
        if (timedOut && (error.name === 'TimeoutError'
          || PIPELINE_TIMEOUT_CODES.has(code)
          || (error.fromToolResult === true && PIPELINE_ABORT_CODES.has(code))
          || (!error.fromToolResult && PIPELINE_ABORT_CODES.has(code)))) {
          markPipelineUnavailable(error, 'timeout');
        }
      }
      throw error;
    }
  }

  async function waitForRuntime(agent) {
    let previous = null;
    let stable = 0;
    for (let poll = 0; poll < options.settleMaxPolls; poll += 1) {
      const runtime = await callTool(agent, 'evolution_runtime_inspect', {}, 'runtime inspection');
      const fingerprint = canonical({
        components: Array.isArray(runtime?.components) ? runtime.components : null,
        services: Array.isArray(runtime?.services) ? runtime.services : null,
        events: Array.isArray(runtime?.events) ? runtime.events : null,
      });
      stable = fingerprint === previous ? stable + 1 : 0;
      previous = fingerprint;
      if (stable >= options.settleSamples) return runtime;
      await sleep(options.settlePollMs, abort.signal);
    }
    throw codedError('E_DESKTOP_RUNTIME_UNSETTLED', 'the Desktop runtime did not settle before the trial deadline');
  }

  function resolveCwd(request) {
    if (typeof request.cwd === 'string' && path.isAbsolute(request.cwd) && isDirectory(request.cwd)) return path.resolve(request.cwd);
    return os.homedir();
  }

  /**
   * Execute one complete candidate-side verification descriptor: every sample
   * first, then the workload steps in their declared order. Both the live
   * canary and the restart replay use this one implementation so a replay
   * cannot quietly drop a sample/step or call a different tool.
   */
  async function runCandidateVerification(agent, descriptor, label, includeWorkload) {
    const samples = [];
    if (!isRecord(descriptor)) return samples;
    const targetTool = descriptor.targetTool;
    if (targetTool !== undefined && isForbiddenTaskTool(targetTool)) {
      throw codedError('E_DESKTOP_SAMPLE_TOOL', `${label} target tool is reserved for kernel, write, shell or background entry points`);
    }
    const sampleList = Array.isArray(descriptor.samples) ? descriptor.samples : [];
    for (const sample of sampleList) {
      if (abort.signal.aborted) throw codedError('E_DESKTOP_HOST_STOPPED', 'the Desktop host stopped during sample execution');
      // Defence in depth: the protocol already binds every sample to the
      // candidate's own tool, so a plan cannot drive an existing host tool.
      if (sample.tool !== undefined && sample.tool !== targetTool) {
        throw codedError('E_DESKTOP_SAMPLE_TOOL', `sample ${boundedText(sample.label, 80)} calls ${sample.tool} instead of the candidate tool`);
      }
      const actual = await callTool(agent, targetTool, sample.arguments ?? {}, `${label} sample ${boundedText(sample.label, 80)}`);
      if (!sameValue(actual, sample.expected)) {
        const actualEvidence = valueEvidence(actual);
        const expectedEvidence = valueEvidence(sample.expected);
        // The body stays only in the in-memory `sample` below, where the canary
        // regression path can digest it. An error message is persisted into
        // state/*.json and reaches logger.warn, so it carries digests and
        // lengths only - never the tool's actual text.
        const error = codedError('E_DESKTOP_SAMPLE_MISMATCH',
          `${label} sample ${boundedText(sample.label, 8)} actual ${evidenceText(actualEvidence)} expected ${evidenceText(expectedEvidence)}`);
        error.sample = { label: boundedText(sample.label, 80), actual, expected: sample.expected };
        throw error;
      }
      samples.push({ label: boundedText(sample.label, 80), actual });
    }
    if (includeWorkload) {
      const steps = Array.isArray(descriptor.steps) ? descriptor.steps : [];
      const repetitions = Number.isSafeInteger(descriptor.repetitions) && descriptor.repetitions >= 1
        ? descriptor.repetitions : 1;
      // Match the paired workload contract: every repetition runs the complete
      // declared step order (outer repetition, inner steps). Samples stay the
      // per-observation candidate self-test and are not multiplied here.
      for (let repetition = 0; repetition < repetitions; repetition += 1) {
        for (const step of steps) {
          if (abort.signal.aborted) throw codedError('E_DESKTOP_HOST_STOPPED', 'the Desktop host stopped during workload verification');
          const toolName = step.candidateName ?? step.name;
          const declaredName = step.name;
          if (isForbiddenTaskTool(toolName) || isForbiddenTaskTool(declaredName)) {
            throw codedError('E_DESKTOP_WORKLOAD_TOOL_FORBIDDEN',
              `${label} workload step names a tool the task channel must not drive`);
          }
          // Re-apply the probe's concurrency-safety preflight before any step
          // call. The candidate's own tool and the official read-only core
          // tools are callable when they predate the method; every other
          // existing definition must expose `isConcurrencySafe` and prove it.
          const definition = getTool(agent, toolName);
          if (definition === null) {
            throw codedError('E_DESKTOP_TOOL_UNAVAILABLE', `${label} workload: tool ${toolName} is not registered`);
          }
          let concurrencyCheck = null;
          try { concurrencyCheck = definition.isConcurrencySafe; } catch { concurrencyCheck = null; }
          if (typeof concurrencyCheck === 'function') {
            let safe = false;
            try { safe = concurrencyCheck.call(definition, step.arguments ?? {}) === true; } catch { safe = false; }
            if (!safe) {
              throw codedError('E_DESKTOP_WORKLOAD_TOOL_UNSAFE',
                `${label} workload step ${boundedText(toolName, 80)} does not prove the official concurrency-safe contract`);
            }
          } else if (toolName !== targetTool && !WORKLOAD_READONLY_CORE_TOOLS.has(toolName)) {
            throw codedError('E_DESKTOP_WORKLOAD_TOOL_UNSAFE',
              `${label} workload step ${boundedText(toolName, 80)} does not expose the official concurrency-safe contract`);
          }
          const actual = await callTool(agent, toolName, step.arguments, `${label} workload`);
          let selected = actual;
          for (const key of step.resultPath ?? []) selected = selected !== null && typeof selected === 'object' && Object.hasOwn(selected, key) ? selected[key] : undefined;
          if (!sameValue(selected, step.expected)) {
            throw codedError('E_DESKTOP_WORKLOAD_REGRESSION', `${label} workload no longer meets its shared acceptance criterion`);
          }
        }
      }
    }
    return samples;
  }

  async function runSamples(agent, plan, experimentId, kind) {
    const verification = plan.verification ?? {};
    const descriptor = {
      targetTool: verification.targetTool,
      samples: Array.isArray(verification.samples) ? verification.samples : [],
      repetitions: verification.workload?.repetitions,
      steps: Array.isArray(verification.workload?.steps) ? verification.workload.steps : [],
    };
    return runCandidateVerification(agent, descriptor, kind, kind === 'canary' && Boolean(verification.workload));
  }

  async function recordVerificationUnavailable(state, kind, error) {
    const detail = errorProjection(error);
    const pending = {
      status: 'unavailable',
      kind,
      reason: error?.pipelineUnavailable === 'no-result' ? 'no-result' : 'timeout',
      code: detail.code,
      category: detail.category,
      digest: detail.digest,
      message: detail.message,
      at: now(),
    };
    const next = await patchState(state, { verificationPending: pending }).catch(() => state);
    return { state: next, pending };
  }

  function workloadDescriptorForPlan(plan) {
    const verification = plan?.verification;
    if (!isRecord(verification) || !isRecord(verification.workload)) return null;
    return {
      targetTool: verification.targetTool,
      samples: (Array.isArray(verification.samples) ? verification.samples : []).map((sample) => ({
        label: sample.label,
        arguments: sample.arguments ?? {},
        expected: sample.expected,
      })),
      id: verification.workload.id,
      repetitions: verification.workload.repetitions,
      steps: verification.workload.steps,
    };
  }

  function samplesDescriptorForPlan(plan, improvement) {
    if (improvement === 'context-policy') return null;
    const verification = plan?.verification;
    if (!isRecord(verification) || isRecord(verification.workload)) return null;
    if (!Array.isArray(verification.samples) || verification.samples.length === 0) return null;
    return {
      tool: verification.targetTool,
      samples: verification.samples.map((sample) => ({
        label: sample.label,
        arguments: sample.arguments ?? {},
        expected: sample.expected,
      })),
    };
  }

  function functionalCheckSpec(plan) {
    const verification = plan?.verification;
    if (isRecord(verification) && Array.isArray(verification.functionalChecks)) {
      return { mode: 'set', checks: verification.functionalChecks };
    }
    if (isRecord(verification) && isRecord(verification.functionalCheck)) {
      return { mode: 'single', checks: [verification.functionalCheck] };
    }
    return { mode: 'none', checks: [] };
  }

  /** Package one check result into the kernel evidence shape for its obligation. */
  function functionalClaimsFor(kernelVerification, result, errorSummary = null, label = 'restart') {
    const isSet = kernelVerification?.kind === 'functional-check-set';
    if (isSet) {
      const checks = Array.isArray(kernelVerification.checks) ? kernelVerification.checks : [];
      if (Array.isArray(result)) {
        return {
          functionalChecks: result.map((entry, index) => ({
            ...entry,
            bindingDigest: checks[index]?.bindingDigest ?? null,
            ...(errorSummary !== null && entry?.matched !== true ? { error: errorSummary } : {}),
          })),
        };
      }
      return {
        functionalChecks: checks.map((check) => ({
          tool: check.tool,
          label,
          present: false,
          matched: false,
          ...(errorSummary === null ? {} : { error: errorSummary }),
          bindingDigest: check.bindingDigest,
        })),
      };
    }
    if (isRecord(result)) {
      return {
        functionalCheck: {
          ...result,
          ...(errorSummary === null ? {} : { error: errorSummary }),
          ...(typeof kernelVerification?.bindingDigest === 'string' ? { bindingDigest: kernelVerification.bindingDigest } : {}),
        },
      };
    }
    return {
      functionalCheck: {
        tool: kernelVerification?.descriptor?.tool ?? kernelVerification?.tool ?? null,
        label,
        present: false,
        matched: false,
        ...(errorSummary === null ? {} : { error: errorSummary }),
        ...(typeof kernelVerification?.bindingDigest === 'string' ? { bindingDigest: kernelVerification.bindingDigest } : {}),
      },
    };
  }

  /**
   * A context-policy candidate registers no tool, so samples cannot prove it is
   * active. The plan instead declares deterministic call(s) to existing
   * read-only tool(s) whose outputs the policy transforms. Running them after
   * the Trial mount and on every canary observation is what makes "the
   * candidate is installed" different from "the candidate actually takes
   * effect".
   */
  async function runOneFunctionalCheck(agent, check, label) {
    const actual = await callTool(agent, check.tool, check.arguments ?? {}, `${label} functional check`);
    let selected = actual;
    let present = actual !== undefined;
    for (const key of check.resultPath ?? []) {
      if (selected === null || typeof selected !== 'object' || !Object.hasOwn(selected, key)) {
        present = false;
        selected = undefined;
        break;
      }
      selected = selected[key];
    }
    if (selected === undefined) present = false;
    const canonical = JSON.stringify(selected) ?? '';
    return {
      label: boundedText(label, 80),
      tool: boundedText(check.tool, 120),
      // A missing field is not the same as an expected null: deleting the
      // field must not satisfy the check.
      present,
      matched: present && sameValue(selected, check.expected),
      resultSha256: crypto.createHash('sha256').update(canonical).digest('hex'),
      resultCharacters: canonical.length,
    };
  }

  async function runFunctionalChecks(agent, plan, label) {
    const spec = functionalCheckSpec(plan);
    if (spec.checks.length === 0) return null;
    if (spec.mode === 'single') return runOneFunctionalCheck(agent, spec.checks[0], label);
    const results = [];
    for (let index = 0; index < spec.checks.length; index += 1) {
      results.push(await runOneFunctionalCheck(agent, spec.checks[index], `${label} #${index + 1}`));
    }
    return results;
  }

  async function runFunctionalReplay(agent, descriptors, mode, label) {
    if (mode === 'set') {
      const results = [];
      for (let index = 0; index < descriptors.length; index += 1) {
        results.push(await runOneFunctionalCheck(agent, descriptors[index], `${label} #${index + 1}`));
      }
      return results;
    }
    return runOneFunctionalCheck(agent, descriptors[0], label);
  }

  /** The mounted candidate must produce every declared effect. */
  function requireFunctionalMatch(check, label) {
    if (check === null) return;
    const list = Array.isArray(check) ? check : [check];
    const failed = list.find((entry) => entry?.matched !== true);
    if (!failed) return;
    const error = codedError('E_DESKTOP_FUNCTIONAL_CHECK',
      `${label} functional check: ${boundedText(failed.tool, 80)} did not transform the declared result; the candidate is not active`);
    error.functionalCheck = check;
    throw error;
  }

  /**
   * The same call must fail every declared effect before the Trial mounts the
   * candidate. Without this a check whose baseline already matches would let an
   * empty plugin pass both the Trial and every canary observation.
   */
  function requireFunctionalMismatch(check, label) {
    if (check === null) return;
    const list = Array.isArray(check) ? check : [check];
    const matched = list.find((entry) => entry?.matched === true);
    if (!matched) return;
    const error = codedError('E_DESKTOP_FUNCTIONAL_CHECK',
      `${label} functional check already matches before the candidate is mounted; it cannot prove that the candidate takes effect`);
    error.functionalCheck = check;
    throw error;
  }

  /** The owner-approved publication scope, or null when the state cannot prove it. */
  function publicationScope(state) {
    const raw = state?.approval?.targetProfiles;
    if (!Array.isArray(raw)) return null;
    if (raw.length > SHARED_CONSUMER_PROFILES.length) return null;
    if (raw.some((profile) => typeof profile !== 'string' || !SHARED_CONSUMER_PROFILES.includes(profile))) return null;
    if (new Set(raw).size !== raw.length) return null;
    return SHARED_CONSUMER_PROFILES.filter((profile) => raw.includes(profile));
  }

  function sameApprovedProfiles(left, right) {
    if (!Array.isArray(right) || right.length === 0) return false;
    if (right.some((profile) => !SHARED_CONSUMER_PROFILES.includes(profile))) return false;
    const rightSet = new Set(right);
    if (left.length !== rightSet.size) return false;
    return left.every((profile) => rightSet.has(profile));
  }

  function publicationFact(status, reason, record = null) {
    if (status === 'published' && record !== null) {
      return {
        status: 'published',
        id: bookmark(record.id),
        pluginName: bookmark(record.pluginName),
        sourceSha256: typeof record.sourceSha256 === 'string' ? record.sourceSha256 : null,
        approvedProfiles: [...record.approvedProfiles],
        reason: null,
      };
    }
    return { status, id: null, pluginName: null, sourceSha256: null, approvedProfiles: [], reason };
  }

  function approvedProfileLabel(profiles) {
    const present = new Set(Array.isArray(profiles) ? profiles : []);
    const ordered = SHARED_CONSUMER_PROFILES.filter((profile) => present.has(profile));
    if (ordered.length === 0 || ordered.length !== present.size) return null;
    if (ordered.length === 2) return 'ACP and Web';
    return ordered[0] === 'acp' ? 'ACP' : 'Web';
  }

  /** One summary helper for normal completion and durable-stable recovery. */
  function stableSummary(publication, recovered) {
    const unknown = recovered
      ? 'Desktop recovered the stable commit, but its publication scope could not be verified.'
      : 'Desktop committed the promotion as stable, but its publication scope could not be verified.';
    if (publication?.status === 'published') {
      const target = approvedProfileLabel(publication.approvedProfiles);
      if (target === null) return unknown;
      return recovered
        ? `Desktop recovered the stable commit and confirmed publication to ${target}.`
        : `Desktop committed the promotion as stable and published it to ${target}.`;
    }
    if (publication?.status === 'desktop-only') {
      return recovered
        ? 'Desktop recovered the stable commit as a Desktop-only plugin.'
        : 'Desktop committed the promotion as a Desktop-only stable plugin.';
    }
    if (publication?.status === 'not-published') {
      return recovered
        ? 'Desktop recovered the stable commit, but the approved shared publication was not found.'
        : 'Desktop committed the promotion as stable, but the approved shared publication was not found.';
    }
    return unknown;
  }

  async function readStableFacts(experimentId, state) {
    const evidence = await readJson(path.join(paths.archiveDir, `${experimentId}.evidence.json`)).catch(() => null);
    const scope = publicationScope(state);
    let shared;
    try {
      shared = await readSharedIndex({ dataRoot: paths.dataRoot, pluginRoot: paths.pluginRoot });
    } catch {
      shared = { status: 'unreadable', index: null, records: [], invalid: [] };
    }
    let record = null;
    let publication;
    if (shared.status === 'unreadable') {
      publication = publicationFact('unknown', 'index-unreadable');
    } else if (shared.status === 'invalid') {
      publication = publicationFact('unknown', 'index-invalid');
    } else if (shared.status === 'absent') {
      if (scope === null) publication = publicationFact('unknown', 'approval-missing');
      else if (scope.length === 0) publication = publicationFact('desktop-only', 'desktop-only');
      else publication = publicationFact('unknown', 'index-missing');
    } else if (shared.status === 'ok') {
      const rawPlugins = Array.isArray(shared.index?.plugins) ? shared.index.plugins : [];
      const validRecords = Array.isArray(shared.records) ? shared.records : [];
      const matches = validRecords.filter((candidate) => isRecord(candidate) && candidate.experimentId === experimentId);
      const invalid = Array.isArray(shared.invalid) ? shared.invalid : [];
      let issue = null;
      for (const entry of invalid) {
        const raw = Number.isInteger(entry?.index) ? rawPlugins[entry.index] : undefined;
        const relevant = (isRecord(raw) && raw.experimentId === experimentId)
          || (typeof entry?.id === 'string' && matches.some((candidate) => candidate.id === entry.id))
          || (isRecord(raw) && typeof raw.id === 'string' && matches.some((candidate) => candidate.id === raw.id));
        if (relevant) {
          issue = entry.reason === 'duplicate-id' ? 'record-conflict' : 'record-invalid';
          break;
        }
      }
      if (issue !== null) {
        publication = publicationFact('unknown', issue);
      } else if (matches.length > 1) {
        publication = publicationFact('unknown', 'record-conflict');
      } else if (matches.length === 1) {
        const candidate = matches[0];
        record = candidate;
        const evidenceSha = typeof evidence?.publication?.sourceSha256 === 'string' ? evidence.publication.sourceSha256 : null;
        // The index record alone is not proof that this task's owner confirmed
        // that scope, and a published identity must be bound to the task's own
        // stable evidence digest.
        if (scope === null) {
          publication = publicationFact('unknown', 'approval-missing');
        } else if (evidenceSha === null) {
          publication = publicationFact('unknown', 'evidence-missing');
        } else if (evidenceSha !== candidate.sourceSha256
          || !sameApprovedProfiles(scope, candidate.approvedProfiles)) {
          publication = publicationFact('unknown', 'record-mismatch');
        } else {
          publication = publicationFact('published', null, candidate);
        }
      } else if (scope === null) {
        publication = publicationFact('unknown', 'approval-missing');
      } else if (scope.length === 0) {
        publication = publicationFact('desktop-only', 'desktop-only');
      } else {
        publication = publicationFact('not-published', 'no-publication-record');
      }
    } else {
      publication = publicationFact('unknown', 'index-unreadable');
    }
    const rawMatch = shared.status === 'ok' && Array.isArray(shared.index?.plugins)
      ? shared.index.plugins.find((row) => isRecord(row) && row.experimentId === experimentId) ?? null
      : null;
    const fallbackRecord = record ?? rawMatch;
    const kernelSourceSha256 = typeof evidence?.publication?.sourceSha256 === 'string' ? evidence.publication.sourceSha256
      : typeof fallbackRecord?.sourceSha256 === 'string' ? fallbackRecord.sourceSha256 : null;
    return {
      evidence,
      record: fallbackRecord,
      kernelSourceSha256,
      publication,
    };
  }

  /**
   * Adopt a durable stable commit when the host crashed after the kernel
   * committed it but before the task state was updated. Only evidence that
   * proves a benefit commit with runtime recovery may move a legal phase to
   * stable; everything else stays interrupted.
   */
  async function adoptDurableStable(state) {
    if (!canTransition(state.phase, 'stable')) return null;
    if (typeof state.experimentId !== 'string' || state.experimentId === '') return null;
    const evidence = await readJson(path.join(paths.archiveDir, `${state.experimentId}.evidence.json`)).catch(() => null);
    if (evidence === null) return null;
    if (evidence?.decision?.kind !== 'benefit' || evidence.runtimeRecovered !== true || typeof evidence.stableCommittedAt !== 'string') return null;
    const facts = await readStableFacts(state.experimentId, state);
    return transitionTaskState(state, 'stable', {
      verificationPending: null,
      experimentId: state.experimentId,
      kernelSourceSha256: facts.kernelSourceSha256,
      gates: evidence.gateEvidence?.gates ?? state.gates,
      decision: evidence.decision,
      publication: facts.publication,
      result: { stable: true, summary: stableSummary(facts.publication, true), observations: 0 },
      error: null,
    }, now());
  }

  function bookmark(value) {
    return typeof value === 'string' ? boundedText(value, 200) : null;
  }

  async function waitForApproval(state) {
    const deadline = Date.now() + options.approvalTimeoutMs;
    for (;;) {
      if (abort.signal.aborted) throw codedError('E_DESKTOP_HOST_STOPPED', 'the Desktop host stopped while waiting for the owner approval');
      let raw = null;
      try { raw = await readJson(path.join(channel.approvals, `${state.taskId}.json`)); } catch (error) { warn(`unreadable approval ${state.taskId}`, error); }
      if (raw !== null) {
        const validation = validateApproval(raw);
        if (!validation.ok) {
          throw codedError('E_DESKTOP_APPROVAL_INVALID', `the approval file was rejected: ${validation.issues.slice(0, 4).join('; ')}`);
        }
        if (raw.taskId !== state.taskId || raw.experimentId !== state.experimentId || raw.sourceSha256 !== state.candidateSourceSha256) {
          throw codedError('E_DESKTOP_APPROVAL_MISMATCH', 'the approval identity does not match the pending candidate; the trial is reverted and the approval file is preserved');
        }
        return raw;
      }
      if (Date.now() >= deadline) throw codedError('E_DESKTOP_APPROVAL_TIMEOUT', 'no bound owner approval arrived before the task deadline; the trial is reverted');
      await sleep(options.approvalPollMs, abort.signal);
    }
  }

  async function executeTask(agent, request, state) {
    if (disposed) throw codedError('E_DESKTOP_HOST_STOPPED', 'the Desktop host stopped before executing the task');
    const plan = request.plan;
    const startedAt = now();
    const improvement = plan.proposal.improvement ?? 'tool';
    await waitForRuntime(agent);

    // A tool-form candidate must add a capability that does not exist yet. A
    // context-policy candidate has no target tool at all.
    if (improvement !== 'context-policy' && getTool(agent, plan.verification.targetTool) !== null) {
      throw codedError('E_DESKTOP_TARGET_EXISTS', `target tool ${plan.verification.targetTool} already exists before the trial`);
    }

    // Optional strategy/rootCause were authored by the ACP side and validated
    // by the shared protocol; they are forwarded unchanged and never
    // synthesized here (the kernel records them as the experiment's own
    // hypothesis and applicability identity).
    const proposed = await callTool(agent, 'evolution_propose', {
      why: plan.proposal.why,
      target: plan.proposal.target,
      impactScope: plan.proposal.impactScope,
      successMetrics: plan.proposal.successMetrics,
      ...(plan.proposal.strategy === undefined ? {} : { strategy: plan.proposal.strategy }),
      ...(plan.proposal.rootCause === undefined ? {} : { rootCause: plan.proposal.rootCause }),
      ...(plan.proposal.lossKinds === undefined ? {} : { lossKinds: plan.proposal.lossKinds }),
      ...(improvement === 'tool' ? {} : { improvement }),
      // A paired workload is a workflow before/after, so the proposal must carry
      // the workflow model that activates the workflowBenefit promotion gate.
      // The caller's declaration is forwarded only when there is no workload:
      // an earlier second spread here silently overrode this one and let a
      // caller-supplied `kind: 'capability'` downgrade the gate on a real
      // workload experiment. There is no legitimate case for both.
      ...(plan.verification.workload
        ? { benefitModel: { kind: 'workflow' } }
        : plan.proposal.benefitModel === undefined ? {} : { benefitModel: plan.proposal.benefitModel }),
    }, 'propose');
    const experimentId = proposed?.experimentId;
    if (typeof experimentId !== 'string' || experimentId === '') throw codedError('E_DESKTOP_PROPOSE_FAILED', 'evolution_propose returned no experiment identity');
    state = await patchState(state, { experimentId, startedAt });

    // Capture the unmodified behavior first: a functional effect that already
    // holds before the candidate is mounted cannot attribute anything to it.
    const baselineFunctionalCheck = await runFunctionalChecks(agent, plan, 'baseline');
    if (baselineFunctionalCheck !== null) {
      requireFunctionalMismatch(baselineFunctionalCheck, 'baseline');
      state = await patchState(state, { functionalCheck: {
        ...(isRecord(state.functionalCheck) ? state.functionalCheck : {}),
        baseline: baselineFunctionalCheck,
      } });
    }

    if (plan.verification.workload) await callTool(agent, 'evolution_probe', {
      experimentId, phase: 'baseline', scenario: plan.verification.workload,
    }, 'workflow baseline');

    await callTool(agent, 'evolution_trial', {
      experimentId,
      composition: {
        name: plan.composition.name,
        purpose: plan.composition.purpose,
        code: { host: plan.composition.code.host },
      },
    }, 'trial');

    const samples = await runSamples(agent, plan, experimentId, 'trial');
    const trialFunctionalCheck = await runFunctionalChecks(agent, plan, 'trial');
    if (trialFunctionalCheck !== null) {
      requireFunctionalMatch(trialFunctionalCheck, 'trial');
      state = await patchState(state, { functionalCheck: {
        ...(isRecord(state.functionalCheck) ? state.functionalCheck : {}),
        trial: trialFunctionalCheck,
      } });
    }
    const workload = plan.verification.workload ? await callTool(agent, 'evolution_probe', {
      experimentId, phase: 'candidate', scenario: plan.verification.workload,
    }, 'workflow candidate') : null;
    if (workload) state = await patchState(state, { workload: {
      scenarioId: workload.scenarioId, scenarioDigest: workload.scenarioDigest, versions: workload.versions,
      comparison: workload.comparison,
    } });
    // Task-coupled evidence is produced before the task is delegated: the
    // acceptance harness runs the same natural task with and without this exact
    // candidate source and writes the artifact under the channel by taskId. The
    // host never accepts a path from the plan, only this derived name.
    let taskBenefit = null;
    if (plan.verification.task) {
      // The state's taskId is the verified filename identity, not the request
      // body: the evidence is looked up by the task this host is running.
      const file = path.join(channel.taskEvidence, `${state.taskId}.json`);
      try {
        taskBenefit = await readJson(file);
      } catch (error) {
        throw codedError('E_DESKTOP_TASK_EVIDENCE_INVALID', `the task evidence could not be read: ${boundedText(error?.message ?? 'unknown', 200)}`);
      }
      if (taskBenefit === null) {
        const exists = await fsp.access(file).then(() => true, () => false);
        if (!exists) {
          throw codedError('E_DESKTOP_TASK_EVIDENCE_MISSING',
            `no paired real-session evidence for task ${request.taskId}; a context-policy candidate cannot be measured from capability samples`);
        }
      }
      if (taskBenefit === null || typeof taskBenefit !== 'object' || Array.isArray(taskBenefit) || taskBenefit.complete !== true) {
        throw codedError('E_DESKTOP_TASK_EVIDENCE_INCOMPLETE',
          'the task evidence is incomplete; an unfinished paired run is unknown evidence and cannot be measured or promoted');
      }
      // The plan declares *which* task this evidence belongs to. Without these
      // checks, a benefit measured on another task (or for another candidate
      // source) could be attributed to this one: the artifact is a file on a
      // shared channel, so the host must match it field by field.
      const declared = plan.verification.task;
      const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
      const mismatch = (label) => codedError('E_DESKTOP_TASK_EVIDENCE_MISMATCH',
        `the task evidence does not match the plan: ${label}`);
      if (taskBenefit.taskId !== state.taskId) throw mismatch('taskId');
      if (taskBenefit.candidateHostSha256 !== digest(plan.composition.code.host)) throw mismatch('candidate source');
      if (taskBenefit.task?.id !== declared.id) throw mismatch('task id');
      if (taskBenefit.task?.promptSha256 !== digest(normalizeTaskText(declared.prompt))) throw mismatch('prompt');
      if (taskBenefit.task?.expectSha256 !== digest(normalizeTaskText(declared.expect))) throw mismatch('expect');
      // The structured answer contract is part of what the paired sessions were
      // scored against: a plan that declares one may only consume an artifact
      // bound to that exact mapping, and an artifact produced for a mapping may
      // not be replayed as a legacy substring task.
      const declaredAnswersSha256 = declared.answers === undefined ? null : taskAnswersDigest(declared.answers);
      const artifactAnswersSha256 = taskBenefit.task && Object.prototype.hasOwnProperty.call(taskBenefit.task, 'answersSha256')
        ? taskBenefit.task.answersSha256 : null;
      if (declaredAnswersSha256 === null) {
        if (artifactAnswersSha256 !== null) throw mismatch('answer contract');
      } else if (artifactAnswersSha256 !== declaredAnswersSha256) {
        throw mismatch('answer contract');
      }
      if (declared.runs !== undefined && (taskBenefit.runs?.baseline !== declared.runs || taskBenefit.runs?.candidate !== declared.runs)) {
        throw mismatch('declared run count');
      }
      assertTaskEvidenceModeBinding(declared, taskBenefit);
    }

    const measured = await callTool(agent, 'evolution_measure', {
      experimentId,
      taskId: state.taskId,
      observation: {
        // Capability samples prove only that the candidate tool returns the
        // values the plan declared. They do not measure a workflow before/after,
        // so the host must not claim one: this block used to hardcode
        // solvesProblem/before/after (1 error -> 0 errors), which made the
        // promotion gates read a benefit the host never measured.
        solvesProblem: false,
        orphanResources: ['none'],
        evidenceKind: taskBenefit !== null ? 'task-coupled' : workload ? 'comparative-workload' : 'capability-self-test',
        metrics: { capabilitySamples: samples.length },
        sampleCount: samples.length,
        observationWindow: `capability samples only: ${samples.map((sample) => sample.label).join(', ')}`.slice(0, 500),
        benefitEvidence: `the candidate tool matched ${samples.length} deterministic samples; no workflow before/after was measured`.slice(0, 500),
        repeatable: false,
        regressionPassed: workload !== null,
        reversible: true,
        cleanupEvidence: 'promotion must dispose the real Trial and prove the captured runtime baseline before any stable commit',
        ...(taskBenefit === null ? {} : { taskBenefit }),
      },
    }, 'measure');
    if (measured?.ok === false) throw codedError('E_DESKTOP_MEASURE_FAILED', `evolution_measure refused the evidence: ${boundedText(measured?.reason ?? 'unknown reason', 200)}`);

    // A capability self-test is not a benefit claim. Stop before asking the owner
    // to approve evidence the promotion gate already rejects, and name the
    // missing gates instead of turning this into a generic task failure.
    if (measured?.gates && measured.gates.eligible === false) {
      // Derive missing gates from the set itself (eligible is the verdict, not a
      // gate); runtimeRecovered is false at measure time by design, so excluded.
      const missing = Object.keys(measured.gates).filter(
        (key) => key !== 'eligible' && key !== 'runtimeRecovered' && typeof measured.gates[key] === 'boolean' && measured.gates[key] !== true,
      );
      state = await patchState(state, { gates: measured.gates, decision: measured.decision ?? null });
      throw codedError('E_DESKTOP_BENEFIT_UNPROVEN', `the measured evidence is not eligible (missing: ${missing.join(', ')}); nothing was promoted`);
    }

    const gate = await callTool(agent, 'evolution_promote', {
      experimentId,
      ...(plan.requestedTargetProfiles === undefined ? {} : { targetProfiles: plan.requestedTargetProfiles }),
    }, 'promotion gate');
    if (gate?.phase !== 'awaiting-owner-confirmation') {
      throw codedError('E_DESKTOP_OWNER_GATE_MISSING', `promotion without confirmation did not stop at the owner gate (phase ${bookmark(gate?.phase)}); nothing was promoted`);
    }

    const candidateSourceSha256 = candidateSourceDigest(plan.composition.code.host);
    state = await updateState(state, 'awaiting-owner-confirmation', {
      experimentId,
      candidateSourceSha256,
      requestedTargetProfiles: [...(plan.requestedTargetProfiles === undefined ? ['acp'] : plan.requestedTargetProfiles)],
      gates: gate.gates ?? null,
      decision: gate.decision ?? null,
    });

    const approval = await waitForApproval(state);
    // The plan requested a specific publication scope; the owner confirms the
    // candidate, not a different set of entries. The client defaults an omitted
    // targetProfiles to ["acp"], which can silently narrow a plan that asked for
    // "web" or widen one that asked for "acp". Fail closed on any difference.
    const requestedProfiles = plan.requestedTargetProfiles === undefined ? ['acp'] : plan.requestedTargetProfiles;
    const sameProfiles = (left, right) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
    if (!Array.isArray(approval.targetProfiles) || !sameProfiles(approval.targetProfiles, requestedProfiles)) {
      throw codedError('E_DESKTOP_APPROVAL_MISMATCH',
        `the approval's targetProfiles do not match the task's requestedTargetProfiles (${requestedProfiles.join(', ')}); nothing was promoted`);
    }
    const functionalSpec = functionalCheckSpec(plan);
    const descriptorFor = (check) => ({
      tool: check.tool,
      arguments: check.arguments ?? {},
      ...(check.resultPath === undefined ? {} : { resultPath: check.resultPath }),
      expected: check.expected,
    });
    // A tool-form plan with a paired workload must keep its complete candidate
    // verification as a kernel obligation. Health-only startup observations
    // must never be able to finish the canary window after a host restart.
    const workloadDescriptor = improvement !== 'context-policy' ? workloadDescriptorForPlan(plan) : null;
    const samplesDescriptor = workloadDescriptor === null ? samplesDescriptorForPlan(plan, improvement) : null;
    const canaryVerificationRequest = workloadDescriptor !== null
      ? { workload: workloadDescriptor, observations: plan.verification.observations }
      : samplesDescriptor !== null
        ? { ...samplesDescriptor, observations: plan.verification.observations }
        : functionalSpec.mode === 'single'
          ? { ...descriptorFor(functionalSpec.checks[0]), observations: plan.verification.observations }
          : functionalSpec.mode === 'set'
            ? { checks: functionalSpec.checks.map(descriptorFor), observations: plan.verification.observations }
            : null;
    const workloadVerification = canaryVerificationRequest?.workload !== undefined;
    const samplesVerification = canaryVerificationRequest !== null && canaryVerificationRequest?.samples !== undefined;
    // Persist the replay descriptors BEFORE the kernel write. A crash between a
    // successful promotion and the canary state write must not leave a mounted
    // candidate whose verification obligation the host can no longer replay.
    const canaryVerification = canaryVerificationRequest === null ? null : normalizeCanaryVerification(canaryVerificationRequest);
    if (canaryVerificationRequest !== null && canaryVerification === null) {
      throw codedError(samplesVerification ? 'E_DESKTOP_SAMPLES_VERIFICATION'
        : workloadVerification ? 'E_DESKTOP_WORKLOAD_VERIFICATION' : 'E_DESKTOP_FUNCTIONAL_CHECK',
      `${samplesVerification ? 'the sample verification' : workloadVerification ? 'the workload verification' : 'the functional check'} cannot be bound to a durable obligation; nothing was promoted`);
    }
    state = await updateState(state, 'promoting', {
      ...(canaryVerification ? {
        canaryVerification: workloadVerification
          ? {
            kernel: canaryVerification,
            workload: canaryVerification.descriptor,
            observations: plan.verification.observations,
          }
          : samplesVerification
            ? {
              kernel: canaryVerification,
              samples: canaryVerification.descriptor,
              observations: plan.verification.observations,
            }
            : {
              kernel: canaryVerification,
              ...(functionalSpec.mode === 'set' ? { checks: functionalSpec.checks } : { check: functionalSpec.checks[0] }),
              observations: plan.verification.observations,
            },
      } : {}),
      approval: {
        experimentId: approval.experimentId,
        sourceSha256: approval.sourceSha256,
        targetProfiles: [...approval.targetProfiles],
        confirmedAt: approval.confirmedAt,
        confirmationTextDigest: crypto.createHash('sha256').update(approval.confirmationText).digest('hex'),
      },
    });

    let promoted;
    try {
      promoted = await callTool(agent, 'evolution_promote', {
        experimentId,
        confirmation: true,
        targetProfiles: [...approval.targetProfiles],
        // The kernel only ever raises this floor; tool-form tasks get their
        // requested observation count honored instead of silently using default 2.
        canaryWindow: plan.verification.observations,
        ...(canaryVerification ? { canaryVerification: canaryVerificationRequest } : {}),
      }, 'confirmed promotion');
    } catch (error) {
      // A structured kernel refusal can arrive as a thrown tool error (for
      // example when the Trial disposer throws during promotion). That is still
      // a pre-canary failure and must take the ordinary revert/retry path;
      // an unclassified timeout keeps the replayable canary semantics.
      const code = String(error?.code ?? '');
      const message = String(error?.message ?? '');
      if (error?.promotionCleanupFailed === true || code.startsWith('E_EVOLUTION_')
        || /revert-failed|promotion-failed|promotion-inspection|not recovered/i.test(message)) {
        error.promotionRefused = true;
      }
      throw error;
    }
    if (promoted?.phase !== 'canary-observing') {
      const rollbackFailed = promoted?.ok === false && promoted?.rollbackFailed === true;
      const error = codedError(rollbackFailed ? 'E_DESKTOP_PROMOTION_ROLLBACK_FAILED' : 'E_DESKTOP_PROMOTION_FAILED',
        `confirmed promotion did not reach canary (phase ${bookmark(promoted?.phase)}; ${boundedText(promoted?.reason ?? '', 200)})`);
      // No canary journal exists on this path. The Trial may still be mounted
      // (for example `revert-failed`), so the ordinary revert/retry path must
      // run; only a kernel that actually entered canary is replayable.
      error.promotionRefused = true;
      // The kernel's package-inspection branch disposes the Trial, proves runtime
      // recovery, and still refuses the durable commit. Its receipt is a normal
      // tool value carrying that proof; flattening it into a generic error made
      // the cleanup path retry `evolution_revert` on a terminal `promotion-failed`
      // record and keep `pendingCleanup` forever, which blocked every later task.
      // Carry the proof to the terminal path: no second revert, no pending retry.
      if (rollbackFailed) {
        // The promotion rollback itself failed and preserved its journal. The
        // record is terminal, so `evolution_revert` cannot clean it, but runtime
        // recovery is unproven: terminalize without claiming a successful revert.
        error.kernelRollback = { ok: false, status: 'rollback-failed', reason: boundedText(promoted.reason ?? '', 200) || null };
      } else if (promoted?.ok === false && promoted?.runtimeRecovered === true) {
        error.kernelRollback = { ok: true, status: promoted.phase, reason: boundedText(promoted.reason ?? '', 200) || null };
      }
      throw error;
    }
    state = await updateState(state, 'canary-observing', {});
    if (canaryVerification && (canaryVerification.kind === 'candidate-workload' || canaryVerification.kind === 'candidate-samples')) {
      const recorded = promoted.canaryVerification;
      if (recorded?.kind !== canaryVerification.kind
        || recorded.bindingDigest !== canaryVerification.bindingDigest
        || recorded.targetTool !== canaryVerification.targetTool) {
        throw await rejectCanaryBinding(agent, experimentId, state, canaryVerification,
          `the kernel did not record the ${canaryVerification.kind === 'candidate-samples' ? 'sample' : 'workload'} canary obligation the task declared`);
      }
    }
    if (promoted.canaryVerification && promoted.canaryVerification.bindingDigest !== canaryVerification?.bindingDigest) {
      throw await rejectCanaryBinding(agent, experimentId, state, canaryVerification,
        'the kernel recorded a different canary verification binding than the task declared');
    }

    // The kernel owns the required canary window (`healthObservationWindow`),
    // which may be larger than the plan's requested observations. Keep
    // observing until the kernel says stable, bounded by a hard ceiling; the
    // plan only controls how many sample replays the owner asked for.
    const requestedObservations = Math.min(MAX_OBSERVATIONS, Math.max(1, plan.verification.observations));
    const maxObservations = Math.max(requestedObservations, 16);
    const workloadObligation = state.canaryVerification?.kernel?.kind === 'candidate-workload'
      ? state.canaryVerification : null;
    const samplesObligation = state.canaryVerification?.kernel?.kind === 'candidate-samples'
      ? state.canaryVerification : null;
    let stable = false;
    let observations = 0;
    for (let index = 1; index <= maxObservations; index += 1) {
      observations = index;
      let sampleResults;
      let functionalCheck = null;
      let workloadCheck = null;
      let samplesCheck = null;
      let regression = false;
      try {
        sampleResults = await runSamples(agent, plan, experimentId, 'canary');
        functionalCheck = await runFunctionalChecks(agent, plan, `canary-${index}`);
        requireFunctionalMatch(functionalCheck, `canary-${index}`);
        if (workloadObligation) {
          workloadCheck = { bindingDigest: workloadObligation.kernel.bindingDigest, matched: true };
        }
        if (samplesObligation) {
          samplesCheck = { bindingDigest: samplesObligation.kernel.bindingDigest, matched: true };
        }
      } catch (error) {
        if (isPipelineVerificationUnavailable(error)) {
          // The verification did not execute to a result. Keep the candidate
          // replayable without submitting an observation, counting it, rolling
          // it back or learning a strategy failure from it.
          const pending = await recordVerificationUnavailable(state,
            workloadObligation ? 'workload' : samplesObligation ? 'samples' : (state.canaryVerification ? 'functional' : null), error);
          state = pending.state;
          return state;
        }
        // Any measured canary verification failure — a wrong value, a missing
        // tool, or a throwing body — must travel through the kernel's own
        // regression observation. A generic revert cannot clean up a
        // `canary-observing` promotion, so leaving this path generic would keep
        // the candidate mounted in production.
        regression = true;
        functionalCheck = error?.functionalCheck ?? null;
        if (workloadObligation) {
          workloadCheck = { bindingDigest: workloadObligation.kernel.bindingDigest, matched: false };
        }
        if (samplesObligation) {
          samplesCheck = { bindingDigest: samplesObligation.kernel.bindingDigest, matched: false };
        }
        sampleResults = [error?.sample ?? { label: 'sample', actual: null, error: errorProjection(error) }];
      }
      if (functionalCheck !== null) {
        const checks = [...(Array.isArray(state.functionalCheck?.canary) ? state.functionalCheck.canary : []), functionalCheck];
        state = await patchState(state, { functionalCheck: {
          ...(isRecord(state.functionalCheck) ? state.functionalCheck : {}),
          canary: checks,
        } }).catch(() => state);
      }
      if (state.verificationPending) state = await patchState(state, { verificationPending: null }).catch(() => state);
      const verificationKind = functionalCheck !== null ? 'functional'
        : workloadCheck !== null ? 'workload' : samplesCheck !== null ? 'samples' : null;
      const observed = await callTool(agent, 'evolution_canary_observe', {
        experimentId,
        startupVerified: !regression,
        componentHealth: regression ? 'failed' : 'active',
        dependenciesPresent: true,
        metricRegression: regression,
        // `reached: true` describes this observation barrier itself; a
        // regression is expressed through metricRegression/startupVerified,
        // never by omitting the barrier (the kernel refuses that before it can
        // roll back).
        barrier: { id: `${state.taskId}-${index}`, reached: true },
        ...(verificationKind === null ? {} : { verificationKind }),
        evidence: {
          // Tool values may contain user files or session data. The journal and
          // stable sidecar get digests and lengths only; the raw body stays in
          // the host's in-memory sample record and never crosses this boundary.
          actualToolOutput: sampleResults.map(sampleEvidence),
          ...(functionalCheck === null ? {} : functionalClaimsFor(state.canaryVerification?.kernel ?? null, functionalCheck)),
          ...(workloadCheck === null ? {} : { workloadCheck }),
          ...(samplesCheck === null ? {} : { samplesCheck }),
        },
      }, `canary observation ${index}`);
      if (regression) {
        const error = codedError('E_DESKTOP_CANARY_REGRESSION', `canary sample verification failed on observation ${index}; the kernel was asked to roll the promotion back`);
        error.kernelRollback = observed?.rollback === 'last-known-good' || observed?.phase === 'rolled-back'
          ? { ok: true, status: 'last-known-good' } : null;
        throw error;
      }
      stable = observed?.stable === true;
      if (stable) break;
    }
    if (!stable) {
      // Never leave the kernel in canary-observing with the candidate mounted:
      // one explicit regression observation is the kernel-owned rollback path.
      const rolled = await callTool(agent, 'evolution_canary_observe', {
        experimentId,
        startupVerified: false,
        componentHealth: 'failed',
        dependenciesPresent: true,
        metricRegression: true,
        barrier: { id: `${state.taskId}-unsettled`, reached: true },
        evidence: { reason: 'the observation ceiling was reached before a stable commit' },
      }, 'canary rollback after unsettled window').catch((error) => ({ rollbackError: errorProjection(error) }));
      const error = codedError('E_DESKTOP_CANARY_UNSETTLED', 'canary observations finished without a stable commit');
      error.kernelRollback = rolled?.phase === 'rolled-back' ? { ok: true, status: 'last-known-good' } : null;
      throw error;
    }

    const facts = await readStableFacts(experimentId, state);
    return updateState(state, 'stable', {
      verificationPending: null,
      kernelSourceSha256: facts.kernelSourceSha256,
      gates: facts.evidence?.gateEvidence?.gates ?? state.gates,
      decision: facts.evidence?.decision ?? state.decision,
      publication: facts.publication,
      result: {
        stable: true,
        summary: stableSummary(facts.publication, false),
        observations,
      },
      error: null,
    });
  }

  /**
   * Classify a kernel cleanup refusal. Three refusals are positive evidence
   * that the runtime is already free: the record was discarded after a proven
   * cleanup ("not known"), the experiment never reached a Trial (`is proposed;
   * Revert requires a Trial`), or the kernel already committed the rollback
   * (`is rolled-back`) and only its archive write failed. Every other state —
   * notably `canary-observing` — still owns a mounted candidate, so cleanup is
   * unproven and must keep retrying.
   */
  function classifyCleanupRefusal(message) {
    if (/is rolled-back/i.test(message)) return { proven: true, status: 'last-known-good' };
    if (/not known in this session|is not known|unknown experiment|is proposed; Revert requires a Trial/i.test(message)) {
      return { proven: true, status: 'experiment-discarded' };
    }
    return { proven: false, status: null };
  }

  /**
   * A promotion that reached kernel canary with a different (or missing)
   * verification obligation cannot be cleaned up by generic revert. Submit the
   * kernel's own regression observation so it rolls the candidate back; only a
   * proved rollback may close the task, otherwise it stays replayable.
   */
  async function rejectCanaryBinding(agent, experimentId, state, obligation, message) {
    const error = codedError('E_DESKTOP_CANARY_BINDING_MISMATCH', message);
    const kind = obligation?.kind;
    const verificationKind = kind === 'candidate-samples' ? 'samples'
      : kind === 'candidate-workload' ? 'workload'
        : (kind === 'functional-check' || kind === 'functional-check-set') ? 'functional' : null;
    const evidence = kind === 'candidate-samples'
      ? { samplesCheck: { bindingDigest: obligation.bindingDigest, matched: false } }
      : kind === 'candidate-workload'
        ? { workloadCheck: { bindingDigest: obligation.bindingDigest, matched: false } }
        : (kind === 'functional-check' || kind === 'functional-check-set')
          ? functionalClaimsFor(obligation, null, safeErrorDto(error, 'canary').errorSummary, 'binding-mismatch')
          : { reason: 'binding-mismatch' };
    const rolled = await callTool(agent, 'evolution_canary_observe', {
      experimentId,
      startupVerified: false,
      componentHealth: 'failed',
      dependenciesPresent: true,
      metricRegression: true,
      ...(verificationKind === null ? {} : { verificationKind }),
      barrier: { id: `${state.taskId}-binding-mismatch`, reached: true },
      evidence,
    }, 'canary binding mismatch regression').catch((submissionError) => {
      warn(`could not submit the canary binding mismatch regression for ${state.taskId}`, submissionError);
      return { replayError: submissionError };
    });
    const proved = provenCanaryRollbackReceipt(rolled);
    error.kernelRollback = proved;
    error.canaryReplayPending = proved === null && !isDefinitiveNoCanary(rolled?.replayError);
    return error;
  }

  async function attemptRevert(agent, experimentId, state, signal = undefined) {
    if (typeof experimentId !== 'string' || experimentId === '') return state;
    try {
      const reverted = signal === undefined
        ? await callTool(agent, 'evolution_revert', { experimentId }, 'revert after failure')
        : await callToolWithSignal(agent, 'evolution_revert', { experimentId }, 'revert after failure', signal);
      return await patchState(state, {
        revert: { ok: reverted?.runtimeRecovered === true || reverted?.ok === true, status: bookmark(reverted?.phase) },
      }).catch(() => state);
    } catch (error) {
      const detail = errorProjection(error);
      const classification = classifyCleanupRefusal(detail.message ?? '');
      const next = { ...state, revert: classification.proven
        ? { ok: true, status: classification.status }
        : { ok: false, status: detail.code ?? 'revert-failed' } };
      await writeState(next).catch(() => {});
      return next;
    }
  }

  async function runTask(entry) {
    if (disposed) return;
    const { taskId, file } = entry;
    let state;
    let request;
    let claimed = false;
    try {
      // Claim first: while another live host owns this task, this scan must not
      // write any state for it. The state, request and identity checks then run
      // under the claim, so a rejection and a concurrently started execution
      // cannot race on the same task file.
      claimed = await claim(taskId, file);
      if (!claimed) return;
      if (disposed) { await releaseClaim(taskId); return; }
      if ((await readStateEntry(taskId)).present) { await releaseClaim(taskId); return; }
      if (disposed) { await releaseClaim(taskId); return; }
      request = await readJson(file);
      if (disposed) { await releaseClaim(taskId); return; }
      const validation = validateTaskRequest(request);
      if (!validation.ok) throw codedError('E_DESKTOP_TASK_INVALID', validation.issues.slice(0, 6).join('; '));
      // The filename is the channel identity; the body must agree with it.
      if (request.taskId !== taskId) {
        throw codedError('E_DESKTOP_TASK_ID_MISMATCH', 'the request body taskId does not match the inbox filename');
      }
      if (disposed) { await releaseClaim(taskId); return; }
      const initial = createTaskState({ taskId, host: { instanceId, pid: process.pid } });
      state = await writeState(initial);
    } catch (error) {
      if (claimed) {
        if (disposed && state === undefined) {
          await releaseClaim(taskId);
          return;
        }
        const rejected = transitionTaskState(createTaskState({ taskId, host: { instanceId, pid: process.pid } }), 'failed', { error: errorProjection(error) }, now());
        await writeState(rejected).catch((writeError) => warn(`could not record failed task ${taskId}`, writeError));
        await releaseClaim(taskId);
      }
      return;
    }

    let agent = null;
    let handle = null;
    let experimentId = null;
    try {
      if (disposed) throw codedError('E_DESKTOP_HOST_STOPPED', 'the Desktop host stopped before the task started');
      // Desktop's official tools live in the selected preset, rather than the
      // root composition. Mount that same preset before publishing this owner,
      // just as the official session controller does; never copy tool plugins.
      // A workload replays preset tools (read/glob/...); a context-policy
      // functional check does the same. Either way the official preset must be
      // mounted on this agent, or the check cannot see the tool it verifies.
      const needsPreset = Boolean(request.plan.verification.workload
        || request.plan.verification.functionalCheck || request.plan.verification.functionalChecks);
      const presets = needsPreset ? ctx.get?.('agentPresets') : null;
      const preset = presets ? await presets.resolve() : null;
      if (disposed) throw codedError('E_DESKTOP_HOST_STOPPED', 'the Desktop host stopped before the task started');
      const created = await ctx.agents.create({ sessionId: `desktop-task-${taskId}`,
        meta: { cwd: resolveCwd(request), ...(preset ? { agentPreset: preset.id } : {}) },
        ...(preset ? { setup: async (agentCtx) => { await presets.mount(agentCtx, preset.id); } } : {}),
      });
      handle = created ?? null;
      agent = created?.agent ?? created;
      if (!agent) throw codedError('E_DESKTOP_AGENT_UNAVAILABLE', 'the Desktop host could not create the experiment owner identity');
      if (disposed) throw codedError('E_DESKTOP_HOST_STOPPED', 'the Desktop host stopped before the task started');
      state = await updateState(state, 'running', { startedAt: now() });
      const finished = await executeTask(agent, request, state);
      state = finished;
    } catch (error) {
      // The failing step may have written a newer phase (for example
      // awaiting-owner-confirmation) than the copy held here; recovery and
      // revert must act on the durable fact, not on this stale local copy.
      state = (await readState(taskId).catch(() => null)) ?? state;
      const interrupted = abort.signal.aborted || error?.code === 'E_DESKTOP_HOST_STOPPED';
      experimentId = experimentId ?? state.experimentId ?? null;
      // A step after the kernel's durable stable commit (archive rendering, the
      // publication sidecar, this state write) can fail while production is
      // already stable — including when a stop signal arrived in between. Adopt
      // that durable fact before deciding anything else; the kernel's stable
      // commit is the authoritative outcome, and marking the task interrupted or
      // reverting a stable experiment would report the opposite of production.
      const adopted = await adoptDurableStable(state).catch(() => null);
      if (adopted !== null) {
        state = await writeState(adopted).catch(() => adopted);
        return;
      }
      // A thrown "already rolled back" kernel observation refusal is proof the
      // kernel ended the canary; do not keep replaying it as an unknown failure.
      // Ordinary tool errors are not marked and never reach this classification.
      if (!error?.kernelRollback) {
        const rollbackProof = provenCanaryRollbackError(error);
        if (rollbackProof !== null) {
          error.kernelRollback = rollbackProof;
          error.canaryReplayPending = false;
        }
      }
      // Any canary obligation that could not be proven rolled back stays
      // replayable: a generic revert cannot clean up `canary-observing`, and a
      // terminal state would lose the only path that can advance or roll it back.
      const replayableCanary = state?.canaryVerification
        && (state.phase === 'canary-observing' || state.phase === 'promoting')
        && !error?.kernelRollback
        && error?.promotionRefused !== true;
      if (replayableCanary) {
        pendingCleanup = null;
        handle = null;
        agent = null;
        if (!interrupted) warn(`Desktop task ${taskId} stopped with a replayable canary`, error);
        return;
      }
      if (error?.kernelRollback) {
        // The kernel either already rolled the promotion back or preserved a
        // rollback-failed journal on a terminal record; a second revert would
        // either hide that fact or only hit a record that cannot revert. Keep
        // the receipt's ok/status verbatim, including ok:false for a failed
        // rollback.
        state = await patchState(state, { revert: error.kernelRollback }).catch(() => state);
      } else if (agent !== null && typeof experimentId === 'string' && experimentId !== '') {
        // A stopped host still gets one bounded cleanup attempt with its own
        // signal, so a graceful unload does not leave the Trial mounted. A hard
        // process kill cannot run cleanup; the fresh runtime after restart makes
        // the leftover trial irrelevant, and the task is marked interrupted.
        const cleanupSignal = interrupted ? AbortSignal.timeout(Math.min(15_000, options.toolTimeoutMs)) : undefined;
        state = await attemptRevert(agent, experimentId, state, cleanupSignal);
      }
      const terminalPhase = interrupted ? 'interrupted' : 'failed';
      const patch = {
        error: interrupted
          ? { code: 'E_DESKTOP_HOST_STOPPED', category: 'environment', digest: null, message: 'The Desktop host stopped before the task reached a terminal phase; it was not re-run.' }
          : errorProjection(error),
        result: null,
      };
      const needsCleanupRetry = !interrupted
        && !error?.kernelRollback
        && typeof experimentId === 'string' && experimentId !== ''
        && state.revert?.ok !== true
        && agent !== null;
      if (needsCleanupRetry) {
        // Keep the current non-terminal phase and the owner handle; the interval
        // retries `evolution_revert` until it proves recovery. No new task may
        // start until then because the runtime is still occupied.
        pendingCleanup = { taskId, agent, handle, experimentId, phase: state.phase, attempts: 0, armed: false, error: patch.error };
        try {
          state = await patchState(state, {
            ...patch,
            cleanupPending: true,
            revert: state.revert ?? { ok: false, status: 'retry-pending' },
          });
        } catch (writeError) {
          warn(`could not record pending cleanup ${taskId}`, writeError);
        }
        // Only arm the interval retry after the durable state carries the
        // failure and the cleanup marker; otherwise a retry could read the
        // pre-failure document and finalize with the wrong error.
        if (pendingCleanup !== null) pendingCleanup.armed = true;
        handle = null;
        agent = null;
        if (!interrupted) warn(`Desktop task ${taskId} failed`, error);
        return;
      }
      try {
        state = isTerminalPhase(state.phase) ? state : await updateState(state, terminalPhase, patch);
      } catch (writeError) {
        warn(`could not record terminal task state ${taskId}`, writeError);
      }
      if (!interrupted) warn(`Desktop task ${taskId} failed`, error);
    } finally {
      if (handle !== null) {
        try { await handle.dispose?.(); } catch (error) { warn(`could not dispose the task agent identity ${taskId}`, error); }
      } else if (agent !== null && typeof agent.dispose === 'function') {
        try { await agent.dispose(); } catch (error) { warn(`could not dispose the task agent identity ${taskId}`, error); }
      }
      if (pendingCleanup?.taskId !== taskId) await releaseClaim(taskId);
      active = null;
    }
  }

  async function retryKindAfterCleanup(job, reverted) {
    const ok = reverted?.runtimeRecovered === true || reverted?.ok === true;
    let state = await readState(job.taskId).catch(() => null);
    if (state === null) return ok;
    // An unproven cleanup keeps the owner, the claim and the retry armed; only
    // a receipt that proves runtime recovery finalizes the task.
    state = await patchState(state, {
      revert: { ok, status: bookmark(reverted?.phase) },
      ...(ok ? { cleanupPending: false } : {}),
    }).catch(() => state);
    if (ok && !isTerminalPhase(state.phase)) {
      try {
        state = await updateState(state, 'failed', {
          error: state.error ?? job.error ?? { code: 'E_DESKTOP_TASK_FAILED', category: 'runtime-trial', digest: null, message: 'The task failed and its Trial cleanup was completed on retry.' },
          result: null,
        });
      } catch (error) {
        warn(`could not record the recovered failed task ${job.taskId}`, error);
      }
    }
    return ok;
  }

  async function disposeCleanupJob(job) {
    try { await job.handle?.dispose?.(); } catch (error) { warn(`could not dispose the cleanup owner ${job.taskId}`, error); }
    await releaseClaim(job.taskId);
  }

  /** One bounded retry of a failed Trial cleanup; interval-driven, no timers of its own. */
  async function retryCleanup() {
    if (pendingCleanup === null || pendingCleanup.armed !== true || disposed) return;
    const job = pendingCleanup;
    job.attempts += 1;
    const signal = AbortSignal.timeout(Math.min(15_000, options.toolTimeoutMs));
    let proven = false;
    let status = 'revert-failed';
    try {
      const reverted = await callToolWithSignal(job.agent, 'evolution_revert', { experimentId: job.experimentId }, 'revert retry', signal);
      proven = reverted?.runtimeRecovered === true || reverted?.ok === true;
      status = bookmark(reverted?.phase);
    } catch (error) {
      const detail = errorProjection(error);
      const classification = classifyCleanupRefusal(detail.message ?? '');
      if (classification.proven) {
        proven = true;
        status = classification.status;
      } else {
        status = detail.code ?? 'revert-failed';
      }
    }
    // The kernel refuses `revert` for a promotion that is still in canary. A
    // canary-observing candidate can only be handed back through the kernel's
    // own regression observation; retrying revert alone would block the runtime
    // and the queue forever even after the observation path recovers.
    if (!proven && (job.phase === 'canary-observing' || job.phase === 'promoting')) {
      try {
        const observed = await callToolWithSignal(job.agent, 'evolution_canary_observe', {
          experimentId: job.experimentId,
          startupVerified: false,
          componentHealth: 'failed',
          dependenciesPresent: true,
          metricRegression: true,
          barrier: { id: `${job.taskId}-cleanup-${job.attempts}`, reached: true },
          evidence: { reason: 'cleanup retry after the canary observation failed' },
        }, 'canary rollback retry', signal);
        const observedProof = provenCanaryRollbackReceipt(observed);
        if (observedProof !== null) {
          proven = true;
          status = observedProof.status;
        } else {
          status = bookmark(observed?.phase) ?? status;
        }
      } catch (error) {
        const rollbackProof = provenCanaryRollbackError(error);
        if (rollbackProof !== null) {
          proven = true;
          status = rollbackProof.status;
        } else {
          const detail = errorProjection(error);
          const classification = classifyCleanupRefusal(detail.message ?? '');
          if (classification.proven) {
            proven = true;
            status = classification.status;
          } else {
            status = detail.code ?? status;
          }
        }
      }
    }
    const stopped = await retryKindAfterCleanup(job, { ok: proven, runtimeRecovered: proven, phase: status });
    if (!stopped) {
      if (job.attempts === 1 || job.attempts % 10 === 0) warn(`Trial cleanup retry ${job.taskId} is still unproven (attempt ${job.attempts})`, new Error('kernel cleanup did not prove runtime recovery'));
      return;
    }
    await disposeCleanupJob(job);
    pendingCleanup = null;
    if (!disposed) void kick();
  }

  function scheduleCleanupRetry() {
    if (disposed || cleanupRetry !== null) return cleanupRetry;
    const task = retryCleanup()
      .catch((error) => { warn('Desktop cleanup retry failed', error); })
      .finally(() => { if (cleanupRetry === task) cleanupRetry = null; });
    cleanupRetry = task;
    return task;
  }

  async function settleCleanupRetry() {
    const task = cleanupRetry;
    if (task === null) return true;
    const timeout = new AbortController();
    const settled = await Promise.race([
      task.then(() => true, () => true),
      // A rejected sleep is never read as "the retry settled": only the retry's
      // own settlement may produce `true`. An unexpected rejection is treated
      // as "not settled" and takes the same warning path.
      sleep(options.shutdownCleanupWaitMs, timeout.signal).then(() => false, () => false),
    ]);
    // `sleep()` owns a real timer; cancel it when the retry wins so a completed
    // test or shutdown is not kept alive until the full shutdown bound.
    timeout.abort();
    // Waiting is bounded on purpose. Past the bound shutdown stops waiting: the
    // single shutdown cleanup below is the remaining recovery path. Only once
    // `closed` is set (after that cleanup) is a late retry refused. If the
    // cleanup fails too, the durable state keeps the non-terminal phase with
    // `revert.status: shutdown-cleanup-failed`, and the next start either
    // replays the declared functional check (records that carry one) or marks
    // the task interrupted. Nothing here recovers the late retry's proof.
    if (!settled) {
      warn(`the Trial cleanup retry did not settle within ${options.shutdownCleanupWaitMs}ms; the single shutdown cleanup below is the remaining recovery path, and a late retry is refused once the write gate closes`,
        new Error('cleanup retry exceeded the shutdown wait'));
    }
    return settled;
  }

  function kick() {
    if (disposed) return queue;
    queue = queue.then(async () => {
      if (disposed) return;
      if (pendingCleanup !== null) return;
      if (active !== null) return;
      const requests = await pendingRequests();
      if (disposed) return;
      if (requests.length === 0) return;
      active = requests[0].taskId;
      try {
        await runTask(requests[0]);
      } catch (error) {
        warn(`unhandled task failure ${requests[0].taskId}`, error);
      } finally {
        active = null;
        if (!disposed) void kick();
      }
    }).catch((error) => {
      warn('Desktop task queue failed', error);
    });
    return queue;
  }

  async function start() {
    // A start scheduled after disposal has nothing left to publish; letting it
    // through would only trip the write gate in `ensureDirectories`.
    if (disposed) return;
    await ensureDirectories();
    if (disposed) return;
    // Refuse to become a second live host: a ready document whose owner is
    // still alive means this process must not overwrite it or drain the queue.
    // This early decision takes the publication lock so it cannot observe a
    // transient ready that its old owner is already removing under that lock;
    // the lock is released before the loader wait.
    const earlyLock = await acquirePublishLock();
    if (earlyLock === null) return;
    try {
      if (disposed) return;
      const existing = await readReadyHost().catch(() => null);
      if (existing !== null && existing.instanceId !== instanceId) {
        foreignHost = existing;
        return;
      }
    } finally {
      await releasePublishLock(earlyLock);
    }
    if (disposed) return;
    // The Evolution kernel registers its tools while the profile tree mounts;
    // publishing readiness before that would let the first delegated task fail
    // permanently on a tool that is simply not mounted yet. Wait for the tree,
    // then bound the wait for the kernel tool itself.
    try { await ctx.get?.('loader')?.await?.(); } catch (error) { warn('waiting for the loaded profile failed', error); }
    if (disposed) return;
    const kernelDeadline = Date.now() + 60_000;
    while (getTool(undefined, 'evolution_runtime_inspect') === null && Date.now() < kernelDeadline && !disposed) {
      await sleep(250, abort.signal).catch(() => {});
    }
    if (disposed) return;
    if (getTool(undefined, 'evolution_runtime_inspect') === null) {
      warn('Evolution kernel tools are not mounted after the readiness wait; tasks will fail until they are', new Error('evolution_runtime_inspect unavailable'));
    }
    const lock = await acquirePublishLock();
    if (lock === null) return;
    try {
      if (disposed) return;
      const current = await readReadyHost().catch(() => null);
      if (current !== null && current.instanceId !== instanceId) {
        foreignHost = current;
        return;
      }
      if (disposed) return;
      await recoverPreviousTasks();
      if (disposed) return;
      await writeChannel(channel.ready, hostDocument(), 'publish host readiness');
      if (disposed) {
        await removeReadyIfOwned();
        return;
      }
      ownsReady = true;
    } finally {
      const release = releasePublishLock(lock);
      publishLockRelease = release;
      try {
        await release;
      } finally {
        if (publishLockRelease === release) publishLockRelease = null;
      }
    }
    if (disposed) {
      if (ownsReady) {
        try { await removeOwnedReadyWithLock(); } finally { ownsReady = false; }
      }
      return;
    }
    try {
      watcher = fs.watch(channel.inbox, { persistent: false }, () => { void kick(); });
      watcher.on?.('error', (error) => warn('Desktop task inbox watcher failed', error));
    } catch (error) {
      warn('Desktop task inbox watcher unavailable; the safety rescan still runs', error);
    }
    if (options.scanIntervalMs > 0) {
      interval = setInterval(() => { void scheduleCleanupRetry(); void kick(); }, options.scanIntervalMs);
      interval.unref?.();
    }
    void kick();
  }

  function dispose() {
    if (disposePromise !== null) return disposePromise;
    disposed = true;
    abort.abort(codedError('E_DESKTOP_HOST_STOPPED', 'the Desktop host is shutting down'));
    disposePromise = (async () => {
      try { watcher?.close?.(); } catch {}
      watcher = null;
      if (interval !== null) clearInterval(interval);
      interval = null;
      try { await queue; } catch {}
      await settleCleanupRetry();
      if (pendingCleanup !== null) {
        const job = pendingCleanup;
        try {
          const signal = AbortSignal.timeout(Math.min(15_000, options.toolTimeoutMs));
          const reverted = await callToolWithSignal(job.agent, 'evolution_revert', { experimentId: job.experimentId }, 'revert during host shutdown', signal);
          await retryKindAfterCleanup(job, reverted);
        } catch (error) {
          warn(`Trial cleanup during host shutdown failed for ${job.taskId}`, error);
          const state = await readState(job.taskId).catch(() => null);
          if (state !== null && !isTerminalPhase(state.phase)) {
            await patchState(state, { cleanupPending: false, revert: { ok: false, status: 'shutdown-cleanup-failed' } }).catch(() => {});
          }
        }
        await disposeCleanupJob(job);
        pendingCleanup = null;
      }
      closed = true;
      if (ownsReady) {
        try {
          if (publishLockRelease !== null) await publishLockRelease.catch(() => {});
          await removeOwnedReadyWithLock();
        } catch (error) {
          warn('could not remove the Desktop host readiness document', error);
        } finally {
          ownsReady = false;
        }
      }
    })();
    return disposePromise;
  }

  return {
    instanceId,
    paths,
    channel,
    hostDocument,
    start,
    dispose,
    kick,
    runTask,
    // Exposed for focused tests only; production callers use start()/dispose().
    internals: { recoverPreviousTasks, pendingRequests, claim, releaseClaim, executeTask, waitForApproval, adoptDurableStable, readStableFacts, runCandidateVerification },
    foreignHost: () => foreignHost,
  };
}

/** Mount the Desktop task host and tie its lifetime to the Cordis fiber. */
export function apply(ctx, config = {}) {
  const host = createDesktopTaskHost(ctx, config);
  ctx.effect(() => () => host.dispose());
  void host.start().catch((error) => {
    try {
      const detail = safeErrorDto(error, 'desktop-task-host');
      Promise.resolve(ctx.logger?.warn?.(`[evolution] Desktop task host failed to start: ${boundedText(detail.errorSummary)}`)).catch(() => {});
    } catch {
      // Startup diagnostics never escalate.
    }
  });
  return host;
}
