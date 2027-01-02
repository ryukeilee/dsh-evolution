/**
 * ACP-side entry of the ACP -> Desktop evolution control channel.
 *
 * This entry is installed only into the `acp` profile. It registers one
 * model-facing tool, `evolution_desktop`, with four actions:
 *
 *   - `audit` runs the read-only unified self-evolution review: previously
 *     published stable plugins are checked against the live host and the
 *     shared experience store is ranked by evidence. It writes no task file,
 *     starts no Desktop process and changes nothing;
 *   - `delegate` discovers/launches the official Desktop app, writes one
 *     validated task request into the shared channel, and waits (bounded) for
 *     Desktop to move the task out of `accepted` / `running`;
 *   - `status` reads the Desktop-owned task state and can wait for a phase
 *     change or a terminal phase;
 *   - `confirm` writes a promotion approval that is bound to the exact
 *     `experimentId` + `sourceSha256` the Desktop state is waiting on, and only
 *     after the caller passes `confirmation: true` plus the user's own words.
 *
 * The entry never runs the Evolution kernel, never calls a model, never reads
 * Electron private credentials and never modifies the application bundle. The
 * Desktop process keeps sole ownership of task state and promotion authority;
 * this side only writes requests and bound owner approvals.
 *
 * The channel itself (`lib/desktop-task-protocol.js`) is the only contract with
 * the Desktop side. This module adds no second protocol and no polling timer:
 * every wait is bounded by the current tool call.
 */
import { spawn as spawnProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  TASK_SCHEMA,
  WORKLOAD_SCHEMA,
  EXPERIMENT_ID_PATTERN,
  PROFILE_NAMES,
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  TASK_ID_PATTERN,
  listJsonFiles,
  mintTaskId,
  pidAlive,
  projectTaskState,
  readJson,
  readReady,
  readTaskClaim,
  taskChannelPaths,
  validateApproval,
  validateTaskRequest,
  validateTaskState,
  writeJson,
} from './desktop-task-protocol.js';
import { resolveEvolutionPaths } from './evolution-paths.js';
import {
  SELF_EVOLUTION_REVIEW_LIMITS,
  captureReviewHost,
  composeSelfEvolutionReview,
  evolutionPackageVersion,
  readPublishedPluginReview,
  reviewExperience,
} from './self-evolution-review.js';
import { readUsageProjection } from './capability-usage.js';
import { failureMemoryExperienceRecord } from './experience-recall.js';
import { EXPERIENCE_PLAN_LIMITS } from './experience-plan.js';
import { inspectMemoryText, normalizeStoredMemoryEntries } from './evolution-memory-file.js';

export const name = 'dsh-evolution-desktop-task-client';
export const inject = ['tools', 'systemPrompt'];

export const TOOL_NAME = 'evolution_desktop';
export const SYSTEM_PROMPT_SECTION = 'tool:evolution-desktop';
export const SYSTEM_PROMPT_ORDER = 117;

const DEFAULT_APP_BINARY = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const DEFAULT_LAUNCH_POLL_MS = 500;
const DEFAULT_LAUNCH_TIMEOUT_MS = 120_000;
const DEFAULT_STATE_POLL_MS = 400;
const DEFAULT_DELEGATE_TIMEOUT_MS = 60_000;
const MAX_STATUS_WAIT_MS = 120_000;
const MAX_ERROR_SUMMARY = 500;
const ACCEPTED_OR_RUNNING = Object.freeze(['accepted', 'running']);

/** The documented plan shape, mirrored as real JSON Schema for the model. */
const planSchema = {
  type: 'object',
  description: 'The evolution plan. It must match the shared protocol exactly; unknown fields are rejected.',
  properties: {
    proposal: {
      type: 'object',
      description: 'Why this capability is worth adding and how success is measured.',
      properties: {
        why: { type: 'string', minLength: 1, maxLength: 4000 },
        target: { type: 'string', minLength: 1, maxLength: 500 },
        impactScope: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 200 } },
        successMetrics: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string', minLength: 1, maxLength: 500 } },
        strategy: { type: 'string', minLength: 1, maxLength: 4096, description: 'Optional stable strategy identity carried to evolution_propose.' },
        benefitModel: { type: 'object', properties: { kind: { type: 'string', enum: ['workflow', 'capability'] }, metric: { type: 'string', maxLength: 80 } }, required: ['kind'], additionalProperties: false },
        rootCause: { type: 'string', minLength: 1, maxLength: 2000, description: 'Optional root-cause hypothesis carried to evolution_propose.' },
        improvement: { type: 'string', enum: ['tool', 'context-policy'], description: 'tool (default) adds a capability; context-policy changes how an existing step is fed and is verified only by task evidence.' },
        lossKinds: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$' }, description: 'Optional explicit loss kinds this candidate is being verified to solve; carried unchanged to evolution_propose.' },
      },
      required: ['why', 'target', 'impactScope', 'successMetrics'],
      additionalProperties: false,
    },
    composition: {
      type: 'object',
      description: 'The candidate Host-only plugin evaluated by the Desktop kernel.',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 },
        purpose: { type: 'string', minLength: 1, maxLength: 500 },
        code: {
          type: 'object',
          properties: {
            host: { type: 'string', minLength: 1, maxLength: 49152, description: 'Host half source. It must return { name, inject: [\'tools\'], apply(ctx) { ... } }.' },
            client: { type: 'string', minLength: 1, maxLength: 49152 },
          },
          required: ['host'],
          additionalProperties: false,
        },
      },
      required: ['name', 'purpose', 'code'],
      additionalProperties: false,
    },
    verification: {
      type: 'object',
      description: 'Deterministic tool calls the Desktop kernel replays as evidence. Every sample must call verification.targetTool, the candidate\'s own tool.',
      properties: {
        workload: WORKLOAD_SCHEMA,
        targetTool: { type: 'string', minLength: 1, maxLength: 128 },
        observations: { type: 'integer', minimum: 1, maximum: 5 },
        // The shared protocol owns this block, exactly like the workload: this
        // tool advertises a raw JSON Schema to the model and forbids unknown
        // properties, so a property the protocol accepts but this schema omits
        // makes a legal plan unexpressible. A hand-written copy silently lost
        // the plan-declared `mode` that a repair plan needs.
        task: {
          ...TASK_SCHEMA,
          description: 'Required for a context-policy plan. Declares the natural-language task whose paired real-session evidence this experiment must carry, and the dimension that evidence proves (mode: efficiency by default, or repair). The Desktop host reads the artifact by taskId and matches id, prompt, expect, declared runs and mode.',
        },
        functionalCheck: {
          type: 'object',
          description: 'Required for a context-policy plan unless functionalChecks is declared. One deterministic call to an existing read-only tool whose output the policy transforms; the Desktop host replays it after the Trial mount and on every canary observation, so installing the plugin is not accepted as proving it takes effect.',
          properties: {
            tool: { type: 'string', enum: ['read', 'glob', 'grep'] },
            arguments: { type: 'object' },
            resultPath: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 100 } },
            expected: {},
          },
          required: ['tool', 'arguments', 'expected'],
          additionalProperties: false,
        },
        functionalChecks: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          description: 'Optional bounded ordered set of functional checks for a context-policy plan, instead of a single functionalCheck. Every declared check must mismatch before the Trial and match after the Trial mount and on every canary observation.',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', enum: ['read', 'glob', 'grep'] },
              arguments: { type: 'object' },
              resultPath: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 100 } },
              expected: {},
            },
            required: ['tool', 'arguments', 'expected'],
            additionalProperties: false,
          },
        },
        samples: {
          type: 'array',
          minItems: 1,
          maxItems: 5,
          items: {
            type: 'object',
            properties: {
              label: { type: 'string', minLength: 1, maxLength: 200 },
              tool: { type: 'string', minLength: 1, maxLength: 128 },
              arguments: { type: 'object', description: 'Identical sample arguments as a JSON object; bounded to 8192 canonical JSON characters.' },
              expected: {},
            },
            required: ['label', 'tool', 'expected'],
            additionalProperties: false,
          },
        },
      },
      // The shared protocol decides which verification fields a form needs: a
      // tool plan needs targetTool+samples, a context-policy plan needs task.
      // Requiring all three here would make a legal context-policy plan
      // unreachable through the public tool.
      required: ['observations'],
      additionalProperties: false,
    },
    requestedTargetProfiles: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      uniqueItems: true,
      items: { type: 'string', enum: [...PROFILE_NAMES] },
      description: 'Profiles a stable promotion may be published to. Defaults to the Desktop-side policy when omitted.',
    },
  },
  required: ['proposal', 'composition', 'verification'],
  additionalProperties: false,
};

const toolParameters = {
  type: 'object',
  description: 'One evolution_desktop action.',
  properties: {
    action: {
      type: 'string',
      enum: ['audit', 'delegate', 'status', 'confirm'],
      description: 'audit: read-only review of published stable plugins and ranked experience; delegate: hand a plan to Desktop; status: read (and optionally wait for) a task; confirm: write an owner approval the user explicitly gave.',
    },
    focus: {
      type: 'string',
      minLength: 1,
      maxLength: SELF_EVOLUTION_REVIEW_LIMITS.maxText,
      description: 'audit only. Optional target text used to rank experience candidates.',
    },
    minOccurrences: {
      type: 'integer',
      minimum: 1,
      description: 'audit only. Minimum recorded occurrences for an experience candidate; the planner floor still applies.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: SELF_EVOLUTION_REVIEW_LIMITS.maxCandidates,
      description: 'audit only. Maximum ranked experience candidates returned.',
    },
    plan: planSchema,
    cwd: {
      type: 'string',
      description: 'Absolute working directory for the Desktop task. Omit when the Desktop default is acceptable.',
    },
    taskId: {
      type: 'string',
      description: 'Task id. delegate: optional, a new id is minted. status: defaults to the last delegated task or the newest state file. confirm: required.',
    },
    waitMs: {
      type: 'integer',
      minimum: 0,
      maximum: MAX_STATUS_WAIT_MS,
      description: 'status only. Wait up to this many milliseconds for a phase change or a terminal phase. Defaults to 0.',
    },
    experimentId: { type: 'string', description: 'confirm only. Must equal the pending candidate in the Desktop state.' },
    sourceSha256: { type: 'string', description: 'confirm only. 64 lowercase hex chars; must equal the pending candidate source digest.' },
    confirmation: {
      type: 'boolean',
      description: 'confirm only. Must be true. Any other value is rejected and no approval is written.',
    },
    confirmationText: {
      type: 'string',
      minLength: 1,
      maxLength: 2000,
      description: 'confirm only. The user\'s explicit approval, quoted from the conversation. Never synthesize it.',
    },
    targetProfiles: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      uniqueItems: true,
      items: { type: 'string', enum: [...PROFILE_NAMES] },
      description: 'confirm only. Profiles to publish to after stabilization. Defaults to ["acp"].',
    },
  },
  required: ['action'],
  additionalProperties: false,
};

const toolOutput = {
  // DSH accepts `{}` as the unconstrained-JSON output schema.
  schema: {},
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

export const systemText = `
The Desktop app owns the only Evolution kernel. Use evolution_desktop when the
user asks in natural language for the assistant to extend its own capabilities:
you organize the request, Desktop decides whether to experiment, whether the
gates pass, whether the result is stable, and whether to roll it back.

Before planning anything, call action "audit". It is read-only: it checks every
previously published stable plugin against the live host and ranks the evidence
from shared experience; it writes no task, starts no process and changes
nothing. Follow selfEvolution.nextActions in order and report the matching
operator step:
- "operator-action": report the damaged evidence and stop that item.
- "verify-host": report the unprovable host identity and stop that item; do not
  plan around it.
- "revalidate" (stable status "pending-revalidation"): report the exact
  revalidate command and evidence step for that record. Never edit, regenerate
  or re-promote its source; revalidation is not a promotion.
- "repair-stable" or "experience-candidate": write the plan below and delegate.
- "restart-consumer": restart the consumer entry; no source change.
- "review-retirement": a self-contained published plugin has no persisted
  workflow invocation and no workflow benefit. Report its evidence and the
  reversible disable command, and wait for the owner; never disable or delete a
  published plugin yourself.
- kind "no-action" (nextActions is empty): report the result and
  stop; do not invent work.
If experience.errors reports that the shared experience store is unavailable,
say so explicitly instead of presenting the audit as complete.
A source change always needs explicit owner confirmation in the conversation.

For action "delegate", first write an evolution plan.
- proposal: why, target, impactScope, successMetrics; optional benefitModel and
  improvement (see below).
- composition: name, purpose, code.host.
  - "tool" form (default): the Host half must be a standalone read-only plugin
    that returns { name, inject: ['tools'], apply(ctx) { ... } }. Define the new
    tool with harness.defineTool({ ... }) and register it with
    harness.registerTool(ctx, tool). Declare isConcurrencySafe: () => true.
  - "context-policy" form: the Host half is a standard Cordis plugin that
    observes execution context (for example tools/result -> agent/pre-step) and
    applies its change through reversible ctx.effect ownership. It does not
    register a tool and must not require the model to choose anything.
  In both forms, do not access the network or child processes, and use the
  official injected fs service for filesystem access within the task's
  read-only scope.
- verification: observations (1-5). For the default tool form also give
  targetTool and samples (1-5): each sample is a deterministic input (label,
  tool, arguments) with the exact expected JSON result, and every sample.tool
  must equal targetTool (the candidate's own tool), so samples are capability
  self-tests. Keep them small and unambiguous.
- improvement: "tool" (default) adds a capability; "context-policy" changes how
  an existing step is fed (for example an event listener that completes a
  truncated read before the next step). A context-policy plan must declare
  benefitModel.kind "workflow" and verification.task, and must not declare
  targetTool or samples. It is verified by paired real-session evidence, because
  it has no capability to self-test. A workload is legal only on a plan whose
  verification.task.mode is "repair" (see below).
- verification.task: id, prompt (the natural-language task), expect (the
  acceptance text), optional runs (3-5) and optional mode. mode "efficiency"
  (the default) claims the same task got shorter while both sides stayed
  correct; mode "repair" claims the baseline answered wrong and the candidate
  answered right, so it also requires verification.workload with repetitions 5,
  whose target step declares no candidateName (the candidate changes how the
  installed tool is fed) and whose control steps keep the installed tool. The
  acceptance harness runs that task with and without the candidate and writes
  the evidence under the task id; the Desktop host reads it by taskId and
  rejects evidence measured for another task, source, run count or mode.
- verification.workload: a workflow scenario with id, repetitions (use 5), and
  steps (at most 8). Each step names the installed baseline tool, candidateName,
  role (target or control), identical arguments for both paths, shared expected
  JSON and optional resultPath (array of own-property keys). For a tool-shaped
  plan, target steps use targetTool as candidateName and controls keep the same
  installed tool. A context-policy plan declares no targetTool; its repair-mode
  workload therefore names the installed baseline tool in the target step and
  omits candidateName. Include
  representative task cases and a stable correctness control. Desktop executes
  the baseline before Trial and candidate after Trial through evolution_probe.
  Only official concurrency-safe tools pass the existing safety policy.
  A self-test alone cannot establish workflow benefit: a workflow claim also
  needs the paired real-session evidence above. Use real task inputs and
  acceptance criteria, never an intentionally broken baseline or invented gain.
- requestedTargetProfiles: usually ["acp"].
Pass the plan, an optional absolute cwd, and an optional taskId. The tool
returns the task phase; if Desktop is not running it starts the official macOS
app, and it reports an actionable error instead of pretending success.

For action "status", pass taskId (it defaults to the task you last delegated or
to the newest state on disk) and optionally waitMs. Call it again instead of
guessing while a task is still "accepted" or "running".

When status returns phase "awaiting-owner-confirmation", you MUST show the user
the experimentId, the candidate sourceSha256, and the gates/decision summary,
then ask for explicit approval in the conversation. Only after the user clearly
approves, call action "confirm" with the same taskId, experimentId and
sourceSha256, confirmation: true, and confirmationText set to the user's exact
words (not a paraphrase). Also pass targetProfiles with exactly the set from
the plan's requestedTargetProfiles (default ["acp"] when it omitted one); do not
narrow or widen it. Never infer approval from silence, prior approvals, or
your own judgment; never reuse an approval for another task or experiment. The
Desktop side rejects any mismatch.

After phase "stable", use publication.status to describe the verified publication outcome:
- "published": approvedProfiles is the approved publication scope; it does not prove that a consumer has loaded the plugin. Name the approved profiles. If consumer activation is not confirmed, tell the user to start a new session for the relevant consumer and run a read-only audit to check its status.
- "desktop-only": say the promotion is stable in Desktop only.
- "not-published": say the promotion is stable, but the approved shared publication was not found.
- "unknown": say the promotion is stable, but its publication scope could not be verified. Do not describe it as Desktop-only.
Do not claim a consumer is active without consumer activation evidence.
If publication is missing or its status is unknown, treat the publication scope as unknown; do not call it Desktop-only, and run a read-only audit to verify the publication scope and consumer status.
`;

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

const CANCELLED = 'E_DESKTOP_TASK_CANCELLED';

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * The caller aborted its own tool call. This is a classified outcome, not a
 * task failure: a task this side already wrote keeps running on the Desktop
 * side, so the projection names it instead of pretending it never existed.
 */
function cancelledError() {
  const error = new Error('the desktop task call was cancelled by the caller');
  error.code = CANCELLED;
  return error;
}

function wasCancelled(error) {
  return error?.code === CANCELLED;
}

/**
 * Wait `ms` unless `signal` aborts first. The signal is optional (`exec.signal`
 * is not provided by every host), and without one this is exactly the wait the
 * client always used. The injected `pause` (config.sleep) does not have to
 * understand signals: the race lives here, and a signal that aborted between
 * two waits is caught on entry.
 */
async function pauseOrCancel(pause, ms, signal) {
  if (signal === undefined || signal === null) return pause(ms);
  if (signal.aborted) throw cancelledError();
  let onAbort = null;
  const aborted = new Promise((resolve, reject) => {
    onAbort = () => reject(cancelledError());
    if (typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
  });
  // The loser of the race must not surface as an unhandled rejection when the
  // signal aborts in the same turn the timer already resolved.
  aborted.catch(() => {});
  try {
    await Promise.race([pause(ms), aborted]);
  } finally {
    if (onAbort !== null && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
  }
}

/** Bound and sanitize text that may reach the model or a session record. */
function boundedText(text, fallback = 'desktop task client failed') {
  const value = typeof text === 'string' ? text : '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned === '' ? fallback : cleaned).slice(0, MAX_ERROR_SUMMARY);
}

function errorCode(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return /^[A-Za-z0-9_]{1,80}$/.test(code) ? code : 'E_DESKTOP_TASK_FAILURE';
}

/** One bounded, redacted failure projection; the caller never sees a raw error. */
function failure(action, code, message, extra = {}) {
  return {
    ok: false,
    ...(typeof action === 'string' ? { action } : {}),
    code,
    message: boundedText(message),
    ...extra,
  };
}

function failureFromError(action, error) {
  const raw = errorCode(error);
  if (raw.startsWith('E_DESKTOP_')) return failure(action, raw, `Desktop task channel failed (${raw}).`);
  return failure(action, 'E_DESKTOP_TASK_FAILURE', `Desktop task channel failed (${raw}).`);
}

function resolveClientHome(config) {
  const candidate = config?.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.resolve(candidate);
}

function launchEnvironment(dshHome) {
  const env = { ...process.env };
  // The official application must boot its normal Electron main process; the
  // profile is read from DSH_HOME, not from an operator's ELECTRON_RUN_AS_NODE.
  delete env.ELECTRON_RUN_AS_NODE;
  env.DSH_HOME = dshHome;
  return env;
}

async function normalizeProfiles(value) {
  if (value === undefined) return { ok: true, value: ['acp'] };
  if (!Array.isArray(value) || value.length === 0 || value.length > PROFILE_NAMES.length) {
    return { ok: false, message: `targetProfiles must be a non-empty array of unique values from ${PROFILE_NAMES.join(', ')}` };
  }
  if (value.some((profile) => !PROFILE_NAMES.includes(profile)) || new Set(value).size !== value.length) {
    return { ok: false, message: `targetProfiles must be unique values from ${PROFILE_NAMES.join(', ')}` };
  }
  return { ok: true, value: [...value] };
}

const FAILURE_MEMORY_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Read the local durable failure memory (schema 1) for the read-only review.
 * This is the same file the Desktop kernel loads, but the ACP audit only reads
 * a bounded copy and applies the shared validation (duplicate keys, lossy
 * number literals, unusable records), missing-signature derivation and newest
 * 200 deduplicated retention before mapping records through the shared
 * projection; it never loads the kernel, writes, or quarantines a damaged
 * file. A missing, damaged, oversized or non-schema-1 document contributes no
 * facts.
 */
async function readLocalFailureMemory(memoryPath) {
  if (typeof memoryPath !== 'string' || memoryPath === '') return [];
  let stat;
  try {
    stat = await fsp.lstat(memoryPath);
  } catch {
    return [];
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > FAILURE_MEMORY_MAX_BYTES) return [];
  let text;
  try {
    const handle = await fsp.open(memoryPath, 'r');
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > FAILURE_MEMORY_MAX_BYTES) return [];
      const buffer = Buffer.allocUnsafe(opened.size + 1);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      if (read > FAILURE_MEMORY_MAX_BYTES) return [];
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, read));
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
  let stored;
  try { stored = JSON.parse(text); } catch { return []; }
  if (!inspectMemoryText(text).ok) return [];
  const entries = normalizeStoredMemoryEntries(stored);
  if (entries === null) return [];
  const records = [];
  for (const entry of entries) {
    const record = failureMemoryExperienceRecord(entry, {
      maxText: EXPERIENCE_PLAN_LIMITS.maxText,
      maxEvidenceRefs: EXPERIENCE_PLAN_LIMITS.maxEvidenceRefs,
    });
    if (record) records.push(record);
  }
  return records;
}

function validRequestedProfiles(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > PROFILE_NAMES.length) return null;
  if (value.some((profile) => !PROFILE_NAMES.includes(profile))) return null;
  if (new Set(value).size !== value.length) return null;
  return [...value];
}

function sameProfileSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((profile) => rightSet.has(profile));
}

function readSessionId(exec) {
  try {
    const id = exec?.agent?.id;
    if (typeof id === 'string' && id.length > 0 && id.length <= 200) return id;
  } catch {
    // The session identity is optional metadata; an unreadable execution
    // context must not fail an otherwise valid task.
  }
  return undefined;
}

function createClient(config = {}, services = null) {
  const dshHome = resolveClientHome(config);
  const paths = taskChannelPaths(dshHome);
  const spawn = typeof config.spawn === 'function' ? config.spawn : spawnProcess;
  const appBinaryPath = typeof config.appBinaryPath === 'string' && config.appBinaryPath !== ''
    ? config.appBinaryPath
    : (process.env.DSH_DESKTOP_APP_BINARY || DEFAULT_APP_BINARY);
  const platform = typeof config.platform === 'string' ? config.platform : process.platform;
  const pause = typeof config.sleep === 'function' ? config.sleep : sleep;
  const launchPollMs = positiveNumber(config.launchPollMs, DEFAULT_LAUNCH_POLL_MS);
  const launchTimeoutMs = positiveNumber(config.launchTimeoutMs, DEFAULT_LAUNCH_TIMEOUT_MS);
  const statePollMs = positiveNumber(config.statePollMs, DEFAULT_STATE_POLL_MS);
  const delegateTimeoutMs = positiveNumber(config.delegateTimeoutMs, DEFAULT_DELEGATE_TIMEOUT_MS);
  // Resolved once, like `paths`: the read-only review must read the root the
  // operator configured (README: `dataRoot`), not a second inlined rule, and it
  // must not drift with the environment between calls.
  const reviewRoots = resolveEvolutionPaths({ dshHome, dataRoot: config.dataRoot });

  // The last task this process delegated. It only answers a `status` call that
  // omits taskId; it is not an approval or a claim.
  let lastTaskId = null;

  async function currentReadyHost() {
    const ready = await readReady(dshHome);
    if (ready === null) return null;
    return pidAlive(ready.pid) ? ready : null;
  }

  function hostUnavailable(message) {
    return { ok: false, code: 'E_DESKTOP_HOST_UNAVAILABLE', message: boundedText(message) };
  }

  function timeoutSummary() {
    const seconds = Math.max(1, Math.round(launchTimeoutMs / 1000));
    return `The official DeepSeek Harness Desktop did not report readiness at ${paths.ready} within ${seconds}s. `
      + 'If the DeepSeek Harness app is already running an older build, quit and relaunch it so the profile containing dsh-evolution takes effect, then retry. '
      + `You can also start it manually or set DSH_DESKTOP_APP_BINARY (currently ${appBinaryPath}).`;
  }

  function spawnFailureSummary(error) {
    const detail = boundedText(error?.message, 'spawn failed');
    return `Could not launch the official DeepSeek Harness Desktop (${appBinaryPath}): ${detail}. `
      + 'Install the macOS app or set DSH_DESKTOP_APP_BINARY to its executable, then retry.';
  }

  /**
   * Resolve one service lazily at execute time. `services` is the live Cordis
   * context; the shared experience store is optional because this entry must
   * stay independently installable in a profile that does not mount the
   * Evolution kernel.
   */
  function service(name) {
    try {
      if (typeof services?.get === 'function') return services.get(name) ?? null;
      if (services !== null && typeof services === 'object') return services[name] ?? null;
    } catch {
      return null;
    }
    return null;
  }

  /**
   * The roots this entry's read-only review reads. Same single source as the
   * kernel, the doctor and the Desktop host (`lib/evolution-paths.js`), so an
   * operator-configured `dataRoot` is reviewed instead of an inlined default.
   */
  function reviewPaths() {
    return { dataRoot: reviewRoots.dataRoot, pluginRoot: reviewRoots.pluginRoot };
  }

  /**
   * Read-only self-evolution review. It reads the same durable facts the
   * consumers and the Desktop publisher already share, writes no task file,
   * starts no Desktop process and cannot approve or promote anything.
   */
  async function audit(args = {}) {
    const host = captureReviewHost(services);
    const versions = { dsh: host.dsh, cordis: host.cordis, evolution: evolutionPackageVersion() };
    // Same single source as the Desktop kernel: the operator-persisted counts
    // table, read once per explicit audit. No session scan, no write.
    const reviewRootValues = reviewPaths();
    const usage = await readUsageProjection({ dataRoot: reviewRootValues.dataRoot });
    const stable = await readPublishedPluginReview({
      paths: reviewRootValues,
      // The remediation command must carry the actual DSH_HOME, not a home
      // guessed from a custom dataRoot (two dirnames up would be wrong).
      home: reviewRoots.dshHome,
      host,
      usage: usage.usage,
      usageStatus: usage.evidence.status,
    });
    const failureMemory = await readLocalFailureMemory(reviewRoots.memoryPath);
    const experience = reviewExperience({
      store: service('evolutionExperience')?.store ?? null,
      failureMemory,
      versions,
      focus: args.focus,
      minOccurrences: args.minOccurrences,
      limit: args.limit,
    });
    return {
      ok: true,
      action: 'audit',
      readOnly: true,
      host,
      stable,
      experience,
      selfEvolution: composeSelfEvolutionReview({
        stable,
        experience,
        versions,
        // Reuse the one projection/status read above so ACP and Desktop review
        // signals cannot fork; no extra scan or write is introduced.
        usage: usage.usage,
        usageStatus: usage.evidence.status,
      }),
    };
  }

  /**
   * Resolve a live Desktop host, launching the official macOS application when
   * none is live. Electron's single-instance lock means a duplicate spawn only
   * focuses the existing window; this function never kills a process and never
   * treats a stale host.json as readiness.
   */
  function cancelledHost(message) {
    return { ok: false, code: CANCELLED, message: boundedText(message) };
  }

  async function ensureHost(exec) {
    const signal = exec?.signal ?? null;
    try {
      const ready = await currentReadyHost();
      if (ready !== null) return { ok: true, ready };
    } catch (error) {
      return hostUnavailable(`Could not read the Desktop readiness file: ${errorCode(error)}.`);
    }
    // A call the caller already cancelled must not start the application: the
    // launch below is the one action this side cannot take back.
    if (signal?.aborted) {
      return cancelledHost('The Desktop launch was cancelled before it started; no task was created.');
    }
    if (platform !== 'darwin') {
      return {
        ok: false,
        code: 'E_DESKTOP_UNSUPPORTED_PLATFORM',
        message: boundedText(`The official DeepSeek Harness Desktop ships as a macOS application; it cannot be started on ${platform}. `
          + 'Run the ACP session on macOS with the same DSH_HOME, or start Desktop there.'),
      };
    }

    let spawnError = null;
    try {
      const child = spawn(appBinaryPath, [], {
        detached: true,
        stdio: 'ignore',
        env: launchEnvironment(dshHome),
      });
      if (child && typeof child.on === 'function') {
        child.on('error', (error) => { spawnError = error; });
      }
      if (child && typeof child.unref === 'function') child.unref();
    } catch (error) {
      spawnError = error;
    }

    const deadline = Date.now() + launchTimeoutMs;
    for (;;) {
      if (spawnError !== null) return hostUnavailable(spawnFailureSummary(spawnError));
      if (Date.now() >= deadline) return hostUnavailable(timeoutSummary());
      try {
        await pauseOrCancel(pause, launchPollMs, signal);
      } catch (error) {
        if (!wasCancelled(error)) throw error;
        // The application is already running or starting and is never killed;
        // only this caller's wait stops.
        return cancelledHost('The Desktop launch wait was cancelled; no task request was written.');
      }
      if (spawnError !== null) return hostUnavailable(spawnFailureSummary(spawnError));
      try {
        const ready = await currentReadyHost();
        if (ready !== null) return { ok: true, ready };
      } catch {
        // A readiness file that is being replaced is not a launch failure; keep
        // polling until the deadline, then report the real timeout.
      }
    }
  }

  async function readStateDocument(taskId) {
    const file = path.join(paths.state, `${taskId}.json`);
    try {
      const value = await readJson(file);
      if (value === null) {
        const present = await fsp.lstat(file).then(() => true, (error) => error?.code !== 'ENOENT');
        return present
          ? { state: null, issue: 'state file is empty or null' }
          : { state: null, issue: null };
      }
      const validation = validateTaskState(value);
      if (!validation.ok) {
        return { state: null, issue: `state file is invalid: ${validation.issues.slice(0, 4).join('; ')}` };
      }
      // The filename is the channel identity; a document that names another
      // task must not be projected or confirmed under this task id.
      if (value.taskId !== taskId) {
        return { state: null, issue: 'state file is invalid: taskId does not match its filename' };
      }
      return { state: value, issue: null };
    } catch (error) {
      return { state: null, issue: `state file is unreadable (${errorCode(error)})` };
    }
  }

  /**
   * Structured default task discovery. It reuses readStateDocument so the
   * filename stays the identity, every document is validated exactly as an
   * explicit status read would validate it, and an unreadable state directory
   * is reported instead of being mistaken for an empty one. A valid task mixed
   * with unusable state files still answers, with an explicit discovery
   * warning; only a clean directory omits it.
   */
  async function discoverLatestState() {
    let files;
    try {
      files = await listJsonFiles(paths.state);
    } catch {
      return { kind: 'unreadable' };
    }
    let best = null;
    let bestTaskId = null;
    let invalidCount = 0;
    for (const file of files) {
      // The filename is the channel identity; a document's own taskId is
      // validated by readStateDocument but never trusted to select a task.
      const taskId = path.basename(file, '.json');
      if (!TASK_ID_PATTERN.test(taskId)) continue;
      const observed = await readStateDocument(taskId);
      if (observed.state !== null) {
        if (best === null || Date.parse(observed.state.updatedAt) > Date.parse(best.updatedAt)) {
          best = observed.state;
          bestTaskId = taskId;
        }
      } else if (observed.issue !== null) {
        invalidCount += 1;
      }
    }
    if (best !== null) {
      return {
        kind: 'found',
        taskId: bestTaskId,
        discovery: invalidCount > 0
          ? {
            incomplete: true,
            invalidCount,
            message: `Found the latest readable Desktop task, but discovery was incomplete: ${invalidCount} task state(s) could not be read or validated.`,
          }
          : { incomplete: false, invalidCount: 0 },
      };
    }
    if (invalidCount > 0) return { kind: 'invalid' };
    return { kind: 'empty' };
  }

  function projected(state) {
    return projectTaskState(state);
  }

  function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value !== null && typeof value === 'object') {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
  }

  function delegateSlowMessage(taskId, state, issue) {
    const seconds = Math.max(1, Math.round(delegateTimeoutMs / 1000));
    const base = state === null
      ? `Desktop did not write a readable state for task ${taskId} within ${seconds}s.`
      : `Desktop accepted task ${taskId} but it is still in phase ${state.phase} after ${seconds}s.`;
    const suffix = ' The request is kept on disk; call evolution_desktop with action "status" to read it later.';
    const detail = issue === null ? '' : ` Last state read: ${issue}.`;
    return `${base}${detail}${suffix}`;
  }

  /**
   * A cancelled delegate keeps the request it already wrote: Desktop owns that
   * task, and a later `status` call is the only honest way to read it. The
   * projection reports the last observed phase and never invents a terminal
   * one.
   */
  function delegateCancelled(taskId, latest) {
    const lastState = latest === null ? null : projected(latest);
    const where = latest === null ? '' : ` in phase ${latest.phase}`;
    return failure('delegate', CANCELLED,
      `The Desktop task wait was cancelled${where}. The request for task ${taskId} is kept on disk; `
      + 'call evolution_desktop with action "status" to read it later.', {
      taskId,
      phase: lastState === null ? null : lastState.phase,
      state: lastState,
      ...(lastState === null ? {} : lastState),
    });
  }

  async function readInboxRequest(taskId) {
    const file = path.join(paths.inbox, `${taskId}.json`);
    let bytes;
    try {
      bytes = await fsp.readFile(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return { kind: 'absent', file };
      return { kind: 'unreadable', file };
    }
    let value;
    try {
      value = JSON.parse(bytes);
    } catch {
      return { kind: 'invalid', file };
    }
    // A syntactically valid JSON document is still unknown state unless it is a
    // valid request for this filename: validation failures and a mismatched
    // taskId must never be treated as the same request.
    if (validateTaskRequest(value).ok !== true || value.taskId !== taskId) {
      return { kind: 'invalid', file };
    }
    return { kind: 'present', file, value };
  }

  function identicalRequest(existing, request) {
    if (validateTaskRequest(existing).ok !== true) return false;
    return existing.schemaVersion === SCHEMA_VERSION
      && existing.protocol === PROTOCOL_VERSION
      && existing.taskId === request.taskId
      && canonical(existing.plan) === canonical(request.plan)
      && (existing.cwd ?? null) === (request.cwd ?? null)
      && existing.requester.profile === request.requester.profile
      && (existing.requester.sessionId ?? null) === (request.requester.sessionId ?? null);
  }

  /** Atomic create-if-absent: temp+fsync then link() never overwrites a winner. */
  async function createRequestIfAbsent(file, request) {
    const directory = path.dirname(file);
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    const bytes = `${JSON.stringify(request, null, 2)}\n`;
    try {
      const handle = await fsp.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(bytes, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await fsp.link(temporary, file);
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const winner = await readInboxRequest(request.taskId);
        if (winner.kind === 'present' && identicalRequest(winner.value, request)) return { status: 'identical' };
        return { status: 'conflict' };
      }
      if (process.platform !== 'win32') {
        const directoryHandle = await fsp.open(directory, 'r');
        try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
      }
      return { status: 'created' };
    } finally {
      await fsp.unlink(temporary).catch(() => {});
    }
  }

  async function delegate(args, exec) {
    const signal = exec?.signal ?? null;
    // Cancelled before the first write: no request, no task, no launch.
    if (signal?.aborted) {
      return failure('delegate', CANCELLED,
        'The delegate call was cancelled before it started; no task was created and nothing was written.');
    }
    const taskId = args.taskId === undefined ? mintTaskId() : args.taskId;
    const sessionId = readSessionId(exec);
    const request = {
      schemaVersion: SCHEMA_VERSION,
      protocol: PROTOCOL_VERSION,
      taskId,
      createdAt: new Date().toISOString(),
      requester: {
        profile: 'acp',
        ...(sessionId === undefined ? {} : { sessionId }),
      },
      plan: args.plan,
      ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
    };
    // Validate the plan before resolving or launching the Desktop application:
    // an invalid request must not start a process as a side effect.
    const validation = validateTaskRequest(request);
    if (!validation.ok) {
      return failure('delegate', 'E_DESKTOP_TASK_INVALID', `Invalid desktop evolution task: ${validation.issues.slice(0, 6).join('; ')}`, {
        issues: validation.issues.slice(0, 8),
      });
    }
    const host = await ensureHost(exec);
    if (!host.ok) return failure('delegate', host.code, host.message);

    // A caller-supplied taskId must not silently replace an existing request:
    // the host ignores a second request for a known task, so a delegate would
    // report the old candidate while the new plan was never executed and a
    // later confirm would approve the wrong experiment. Identical retries are
    // idempotent; anything else is a conflict. A present-but-unreadable or
    // malformed request is preserved as unknown state, never overwritten.
    const existingRequest = await readInboxRequest(taskId);
    if (existingRequest.kind === 'invalid' || existingRequest.kind === 'unreadable') {
      return failure('delegate', 'E_DESKTOP_TASK_ID_CONFLICT',
        `Task ${taskId} already has an unreadable or malformed request on disk; it was preserved. Use a new taskId.`);
    }
    if (existingRequest.kind === 'present') {
      if (!identicalRequest(existingRequest.value, request)) {
        return failure('delegate', 'E_DESKTOP_TASK_ID_CONFLICT',
          `Task ${taskId} already has a different request on disk; use a new taskId for a different plan.`);
      }
    } else {
      const existingState = await readStateDocument(taskId);
      if (existingState.state !== null) {
        return failure('delegate', 'E_DESKTOP_TASK_ID_CONFLICT',
          `Task ${taskId} already exists in phase ${existingState.state.phase}; use action "status" to read it or delegate with a new taskId.`);
      }
      if (existingState.issue !== null) {
        return failure('delegate', 'E_DESKTOP_TASK_ID_CONFLICT',
          `Task ${taskId} already has an unreadable or malformed state on disk; it was preserved. Use a new taskId.`);
      }
      // The abort can land anywhere between the entry check and this write
      // (ensureHost's readiness read and the reads above take time); this is
      // the last point before anything irreversible happens, so it is also the
      // last place the cancellation is honoured.
      if (signal?.aborted) {
        return failure('delegate', CANCELLED,
          'The delegate call was cancelled before the request was written; no task was created and nothing was written.');
      }
      const created = await createRequestIfAbsent(existingRequest.file, request);
      if (created.status === 'conflict') {
        return failure('delegate', 'E_DESKTOP_TASK_ID_CONFLICT',
          `Task ${taskId} already has a different request on disk; use a new taskId for a different plan.`);
      }
    }
    lastTaskId = request.taskId;

    const deadline = Date.now() + delegateTimeoutMs;
    let latest = null;
    let lastIssue = null;
    try {
      for (;;) {
        const observed = await readStateDocument(request.taskId);
        if (observed.state !== null) {
          latest = observed.state;
          lastIssue = null;
          if (!ACCEPTED_OR_RUNNING.includes(observed.state.phase)) {
            return { ok: true, action: 'delegate', ...projected(observed.state) };
          }
        } else if (observed.issue !== null) {
          lastIssue = observed.issue;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await pauseOrCancel(pause, Math.min(statePollMs, remaining), signal);
      }
    } catch (error) {
      if (!wasCancelled(error)) throw error;
      return delegateCancelled(request.taskId, latest);
    }

    const lastState = latest === null ? null : projected(latest);
    return failure('delegate', 'E_DESKTOP_TASK_SLOW', delegateSlowMessage(request.taskId, latest, lastIssue), {
      taskId: request.taskId,
      phase: lastState === null ? null : lastState.phase,
      state: lastState,
      ...(lastState === null ? {} : lastState),
    });
  }

  function statusResult(state, discovery = null) {
    return {
      ok: true,
      action: 'status',
      ...projected(state),
      ...(discovery === null ? {} : { discovery }),
    };
  }

  function statusUnavailable(taskId, issue) {
    if (issue !== null) {
      return failure('status', 'E_DESKTOP_TASK_STATE_INVALID',
        `The state for Desktop task ${taskId} could not be read or validated. Its current phase is unknown. Call status again to check it.`);
    }
    return failure('status', 'E_DESKTOP_TASK_NOT_FOUND', `No Desktop task state was found for ${taskId}. Delegate a task first or pass a taskId.`);
  }

  async function status(args, exec) {
    const signal = exec?.signal ?? null;
    const waitMs = args.waitMs === undefined ? 0 : args.waitMs;
    if (!Number.isInteger(waitMs) || waitMs < 0 || waitMs > MAX_STATUS_WAIT_MS) {
      return failure('status', 'E_DESKTOP_TASK_INVALID', `waitMs must be an integer from 0 through ${MAX_STATUS_WAIT_MS}.`);
    }
    let taskId = args.taskId;
    let discovery = null;
    if (taskId === undefined) {
      if (lastTaskId === null) {
        const found = await discoverLatestState();
        if (found.kind === 'unreadable') {
          return failure('status', 'E_DESKTOP_TASK_STATE_INVALID',
            'Desktop task states could not be read, so the latest task could not be verified. Retry status later or pass a taskId to check a specific task.');
        }
        if (found.kind === 'invalid') {
          return failure('status', 'E_DESKTOP_TASK_STATE_INVALID',
            'No readable Desktop task state was found. Task state could not be validated. Retry status later or ask the Desktop operator to inspect the task state.');
        }
        if (found.kind !== 'found') {
          return failure('status', 'E_DESKTOP_TASK_NOT_FOUND',
            'No Desktop task was found. Delegate a task first, or pass a taskId to check a specific task.');
        }
        taskId = found.taskId;
        discovery = found.discovery;
      } else {
        taskId = lastTaskId;
      }
    }
    if (typeof taskId !== 'string' || taskId === '') {
      return failure('status', 'E_DESKTOP_TASK_NOT_FOUND', 'No Desktop evolution task was found. Delegate a task first or pass a taskId.');
    }
    if (!TASK_ID_PATTERN.test(taskId)) {
      return failure('status', 'E_DESKTOP_TASK_INVALID', 'taskId is not a valid desktop task id.');
    }

    const initial = await readStateDocument(taskId);
    // Every read, valid or not, replaces the previous observation: a later
    // unreadable or missing state must not be hidden behind an older snapshot.
    let last = initial;
    let observedAny = initial.state !== null || initial.issue !== null;
    if (last.state !== null && (waitMs === 0 || projectTaskState(last.state).terminal === true)) {
      return statusResult(last.state, discovery);
    }
    if (waitMs === 0) return statusUnavailable(taskId, last.issue);

    const initialPhase = last.state === null ? null : last.state.phase;
    const deadline = Date.now() + waitMs;
    try {
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await pauseOrCancel(pause, Math.min(statePollMs, remaining), signal);
        const observed = await readStateDocument(taskId);
        last = observed;
        if (observed.state !== null || observed.issue !== null) observedAny = true;
        if (observed.state !== null
          && (observed.state.phase !== initialPhase || projectTaskState(observed.state).terminal === true)) {
          return statusResult(observed.state, discovery);
        }
      }
    } catch (error) {
      // A cancelled wait answers with the last read only: an observed valid
      // state is returned as-is, a later unreadable state stays invalid, a
      // state observed earlier and now missing is not found, and only a state
      // never observed at all is reported as cancelled.
      if (!wasCancelled(error)) throw error;
      if (!observedAny) {
        return failure('status', CANCELLED,
          `The status wait for task ${taskId} was cancelled. The task outcome is unknown. Call status again to read its current state.`);
      }
    }
    if (last.state !== null) return statusResult(last.state, discovery);
    return statusUnavailable(taskId, last.issue);
  }

  async function confirm(args) {
    if (args.confirmation !== true) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_CONFIRMATION_REQUIRED',
        'confirm requires confirmation: true and the user\'s explicit approval; no approval was written.');
    }
    const { taskId, experimentId, sourceSha256 } = args;
    if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_INVALID', 'taskId is not a valid desktop task id; no approval was written.');
    }
    if (typeof experimentId !== 'string' || !EXPERIMENT_ID_PATTERN.test(experimentId)) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_INVALID', 'experimentId is invalid; no approval was written.');
    }
    if (typeof sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sourceSha256)) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_INVALID', 'sourceSha256 must be 64 lowercase hex characters; no approval was written.');
    }
    const text = args.confirmationText;
    if (typeof text !== 'string' || text.length === 0 || text.length > 2000 || text.trim().length === 0) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_INVALID',
        'confirmationText must quote the user\'s explicit approval (1-2000 characters); no approval was written.');
    }
    const profiles = await normalizeProfiles(args.targetProfiles);
    if (!profiles.ok) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_INVALID', `${profiles.message}; no approval was written.`);
    }

    const observed = await readStateDocument(taskId);
    if (observed.state === null) {
      if (observed.issue !== null) {
        return failure('confirm', 'E_DESKTOP_TASK_STATE_INVALID', `Desktop task ${taskId} has an unusable state file: ${observed.issue}`);
      }
      return failure('confirm', 'E_DESKTOP_TASK_NOT_FOUND', `No Desktop task state was found for ${taskId}; no approval was written.`);
    }
    if (observed.state.phase !== 'awaiting-owner-confirmation') {
      return failure('confirm', 'E_DESKTOP_TASK_NOT_AWAITING_CONFIRMATION',
        `Task ${taskId} is in phase ${observed.state.phase}; only awaiting-owner-confirmation can be approved. No approval was written.`);
    }
    if (observed.state.experimentId !== experimentId || observed.state.candidateSourceSha256 !== sourceSha256) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_MISMATCH',
        `The approval identity does not match the pending candidate in task ${taskId}; nothing was written. Read status again and show the user the current experimentId and sourceSha256.`);
    }
    // The plan requested a publication scope; the owner approves that candidate,
    // not a different set of entries. An awaiting task without a valid declared
    // scope is unknown state, not an implicit ["acp"] default.
    const requested = validRequestedProfiles(observed.state.requestedTargetProfiles);
    if (requested === null) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_MISMATCH',
        `Task ${taskId} does not declare a valid requestedTargetProfiles scope; no approval was written.`);
    }
    if (!sameProfileSet(profiles.value, requested)) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_MISMATCH',
        `targetProfiles must match the plan's requestedTargetProfiles (${requested.join(', ')}); nothing was written.`);
    }

    // An approval is only consumed by the live Desktop host that is still
    // waiting on this exact task under its claim. A crashed or exited host
    // leaves the state file behind until the next start marks it interrupted;
    // writing an approval into that window would report success to the owner
    // while nothing can ever consume it. Fail closed without touching state.
    let ready;
    try {
      ready = await readReady(dshHome);
    } catch {
      ready = null;
    }
    if (ready === null || !pidAlive(ready.pid)) {
      return failure('confirm', 'E_DESKTOP_HOST_NOT_WAITING',
        `No live Desktop host is waiting for owner confirmation of task ${taskId}; no approval was written.`);
    }
    const claim = await readTaskClaim(dshHome, taskId);
    if (claim === null || !pidAlive(claim.pid) || claim.pid !== ready.pid || claim.instanceId !== ready.instanceId) {
      return failure('confirm', 'E_DESKTOP_HOST_NOT_WAITING',
        `No live Desktop host holds the task claim for ${taskId}; no approval was written.`);
    }
    const owner = observed.state.host;
    if (typeof owner !== 'object' || owner === null || Array.isArray(owner)
      || owner.instanceId !== ready.instanceId || owner.pid !== ready.pid) {
      return failure('confirm', 'E_DESKTOP_HOST_NOT_WAITING',
        `The waiting task state for ${taskId} does not match the live Desktop host; no approval was written.`);
    }
    // Re-read the host-owned state after the liveness checks so a host that
    // settled or released the task during those reads cannot still receive an
    // approval bound to the earlier snapshot.
    const current = await readStateDocument(taskId);
    const currentRequested = current.state === null ? null : validRequestedProfiles(current.state.requestedTargetProfiles);
    if (current.state === null || current.state.phase !== 'awaiting-owner-confirmation'
      || current.state.experimentId !== experimentId
      || current.state.candidateSourceSha256 !== sourceSha256
      || current.state.host?.instanceId !== owner.instanceId || current.state.host?.pid !== owner.pid
      || currentRequested === null || !sameProfileSet(currentRequested, profiles.value)) {
      return failure('confirm', 'E_DESKTOP_HOST_NOT_WAITING',
        `The waiting task state for ${taskId} changed before the approval was written; no approval was written.`);
    }

    const approval = {
      schemaVersion: SCHEMA_VERSION,
      protocol: PROTOCOL_VERSION,
      taskId,
      experimentId,
      sourceSha256,
      confirmation: true,
      confirmationText: text,
      targetProfiles: profiles.value,
      confirmedAt: new Date().toISOString(),
    };
    const validation = validateApproval(approval);
    if (!validation.ok) {
      return failure('confirm', 'E_DESKTOP_APPROVAL_INVALID', `The approval document was rejected: ${validation.issues.slice(0, 4).join('; ')}.`);
    }
    await writeJson(path.join(paths.approvals, `${taskId}.json`), approval);
    return {
      ok: true,
      action: 'confirm',
      taskId,
      // The exact document written to disk; Desktop consumes it after matching
      // its own pending candidate.
      approval,
    };
  }

  async function dispatch(args, exec) {
    const action = args?.action;
    if (action === 'audit') {
      try {
        return await audit(args);
      } catch (error) {
        // A failed review must never be presented as a successful audit.
        return failure('audit', 'E_DESKTOP_AUDIT_FAILED', `Self-evolution audit unavailable (${errorCode(error)}).`);
      }
    }
    if (action === 'delegate') return delegate(args, exec);
    if (action === 'status') return status(args, exec);
    if (action === 'confirm') return confirm(args, exec);
    return failure(typeof action === 'string' ? action : undefined, 'E_DESKTOP_ACTION_INVALID',
      'action must be one of "audit", "delegate", "status", or "confirm".');
  }

  return { ensureHost, delegate, status, confirm, dispatch, paths, reviewPaths, dshHome, appBinaryPath };
}

export function apply(ctx, config = {}) {
  const client = createClient(config, ctx);
  ctx.systemPrompt.section({ name: SYSTEM_PROMPT_SECTION, order: SYSTEM_PROMPT_ORDER, text: systemText });
  ctx.tools.register({
    name: TOOL_NAME,
    description: 'Audit previously published stable plugins and evidence-ranked experience read-only, delegate a structured self-evolution plan to the official DeepSeek Harness Desktop app, read a task\'s durable status, or write an owner approval the user explicitly gave. Desktop owns the Evolution kernel, gates, canary and rollback; this tool never runs a model or approves on its own.',
    parameters: toolParameters,
    output: toolOutput,
    execute: async (args, exec) => {
      try {
        return await client.dispatch(args, exec);
      } catch (error) {
        // Tool errors are read by the model on every later turn, so only the
        // bounded classification crosses this boundary.
        return failureFromError(typeof args?.action === 'string' ? args.action : undefined, error);
      }
    },
  });
  return client;
}
