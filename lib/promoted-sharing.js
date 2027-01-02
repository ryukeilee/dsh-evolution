/**
 * Cross-entry sharing of verified stable promotions.
 *
 * The Desktop profile is the only promotion authority: it owns the Promotion,
 * Trial, Canary and rollback state machine. This module never decides that a
 * promotion is stable. It starts from durable stable facts that the Desktop
 * kernel already committed (the promotion evidence sidecar, the promoted
 * composition row and the promoted plugin source) and produces one small,
 * atomically written publication index under the shared `$DSH_HOME` data root.
 *
 * A consumer entry in another profile (ACP, Web) only reads that index. It
 * never writes the promotion journal, the canary state, the composition or the
 * domain storage; its own activation record is written to a separate
 * `shared-plugins/consumers/<profile>.json`, so a consumer can never turn a
 * failed load into a Desktop promotion fact.
 *
 * This module is deliberately host-free: it imports only Node builtins plus the
 * host-free contract table in `lib/cordis-compat.js`, which imports nothing
 * itself. The Desktop publisher and the lightweight consumers both share it, so
 * the record shape, the digest rules and the compatibility decision have exactly
 * one implementation. The consumer entry (`lib/promoted-consumer.js`) adds the
 * Cordis/Include lifecycle around it.
 *
 * Invariants:
 * - A record is only created from a stable commit: `stable.committedAt`, a
 *   satisfied canary window and a `benefit` decision must all be present.
 * - The plugin source is referenced in place. Its bytes are hashed at publish
 *   time and re-hashed before every activation; a mismatch, a symlinked plugin
 *   directory or a path outside `promoted/` is refused.
 * - The index and every consumer state file are written through one atomic
 *   writer, so a concurrent reader sees either the previous complete file or
 *   the next complete file, never a half write.
 * - Republishing the same stable fact is idempotent. A conflicting source digest
 *   for an existing id is refused instead of silently replacing verified bytes.
 * - Historical stable promotions that never recorded explicit cross-entry
 *   approval stay Desktop-only: no record is generated for them.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { toolCatalogueReadable } from './cordis-compat.js';
import { validateEvidenceScope } from './evidence-scope.js';

const require = createRequire(import.meta.url);

export const SHARED_SCHEMA_VERSION = 1;
export const SHARED_KIND = 'dsh-evolution-shared-plugins';
export const SHARED_CONSUMER_KIND = 'dsh-evolution-promoted-consumer';
const SHARED_DISABLE_KIND = 'dsh-evolution-shared-plugin-disable';

/** The profiles that can run the promotion authority. Only Desktop does. */
export const SHARED_PROFILES = Object.freeze(['desktop', 'acp', 'web']);
/** The profiles allowed to consume published plugins. Desktop mounts its own. */
export const SHARED_CONSUMER_PROFILES = Object.freeze(['acp', 'web']);

export const SHARED_RECORD_ID = /^evolution-promoted-[a-f0-9]{12}$/;
export const SHARED_EXPERIMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SHARED_SERVICE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const SHARED_MEMBER_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
export const SHARED_DIGEST = /^[a-f0-9]{64}$/;
export const SHARED_ENTRY = 'lib/index.js';
export const SHARED_PLUGIN_PREFIX = 'dsh-evolution-promoted-';
// Shared publication documents are small JSON tables; a larger file is not one
// of ours and must fail closed instead of being read into memory in full.
export const SHARED_DOCUMENT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Operator-authorized changes to an already-published record.
 *
 * These never re-verify bytes or promote anything: they only record an explicit
 * approval and/or a replacement relationship that a consumer reads on its next
 * start. A profile approval widens where an existing verified record may mount;
 * a supersession makes one verified record yield to another in a profile. Both
 * carry a digest of the operator's approval so the reason is auditable without
 * storing arbitrary operator text in the index.
 */
export const SHARED_APPROVAL_KINDS = Object.freeze(['profile-approval', 'supersede-approval', 'revoke-supersede']);
export const SHARED_ANNOTATION_TEXT_LIMIT = 240;
const SHARED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Capabilities a consumer proves on its own live context before it mounts a
 * published plugin. The publisher records the same facts from the Desktop
 * kernel, so a record can only ever require a capability that a real Cordis
 * runtime actually exposed:
 *
 * - `fiberLifecycle`: the public Fiber lifecycle fields used to decide whether
 *   a mounted row is really active.
 * - `fiberAwait`: `Fiber.await()`, used to prove disposal finished.
 * - `include`: the official Loader/Include members used to mount the row
 *   (`EntryTree.resolve`/`await`/`root.data`).
 * - `toolsRegistry`: the visible tool catalogue is readable, judged by the one
 *   reader in `lib/cordis-compat.js` (`getAll()` on `0.3.0-rc.1` and later,
 *   `schemas()` before it). Required only by records whose plugin declares the
 *   `tools` service in its `inject` list.
 */
export const SHARED_CAPABILITIES = Object.freeze(['fiberLifecycle', 'fiberAwait', 'include', 'toolsRegistry']);

/** Consumer activation states. Names are the reported diagnostic vocabulary. */
export const SHARED_STATUS = Object.freeze({
  ACTIVE: 'active',
  DISABLED: 'disabled',
  UNNAPPROVED: 'skipped-unapproved',
  INCOMPATIBLE: 'skipped-incompatible',
  INVALID: 'skipped-invalid',
  REVALIDATION: 'pending-revalidation',
  FAILED: 'failed',
  MISSING: 'missing',
});

// Publication is a read-modify-write of one index file. Two Desktop processes
// (or a startup reconciliation racing a stable commit) must not interleave, so
// the index has one exclusive, crash-safe lock next to it. The lock is a small
// SQLite database acquired with `BEGIN IMMEDIATE`: SQLite owns the atomic
// acquisition, the cross-process exclusion and the crash rollback, so there is
// no lease to reclaim and no reclaim race. A pid/mtime lease was only an
// approximation of that: a holder paused long enough could be judged gone while
// it was still alive, and two writers then ran the read-modify-write at once.
const PUBLISH_LOCK_TIMEOUT_MS = 2_500;
const PUBLISH_LOCK_RETRY_MS = 25;

function delay(ms) {
  // The timer must keep the process alive: while a publication waits for the
  // lock, this timer is often the only pending handle. An unref'd timer made
  // the test runner (and a short-lived caller) consider the event loop settled
  // and cancel the pending publication promise.
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/** Open the publication lock database, creating it private when absent. */
function openPublishLockDatabase(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    stat = null;
  }
  if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error('Shared publication lock is not a regular file');
  if (!stat) {
    try {
      const descriptor = fs.openSync(file, 'wx', 0o600);
      fs.closeSync(descriptor);
    } catch (error) {
      // Another process may have created the database between the lstat and
      // this create. That is normal first-use contention, not a failure: the
      // winner's file is the one this opener then joins.
      if (error?.code !== 'EEXIST') throw error;
      const created = fs.lstatSync(file);
      if (!created.isFile() || created.isSymbolicLink()) throw new Error('Shared publication lock is not a regular file');
    }
  }
  try {
    fs.accessSync(file, fs.constants.W_OK);
  } catch {
    const unwritable = new Error('shared publication lock is not writable');
    unwritable.code = 'E_SHARED_PUBLISH_LOCK_UNWRITABLE';
    throw unwritable;
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    // One short wait per attempt; the acquisition loop below owns the overall
    // deadline so a long publication never blocks a caller for more than it
    // asked for.
    db.exec('PRAGMA busy_timeout=250');
    return db;
  } catch (error) {
    try { db.close(); } catch { /* already unusable */ }
    throw error;
  }
}

/**
 * Prove the open transaction is a real *write* transaction.
 *
 * SQLite falls back to a read-only connection when the database file cannot be
 * opened read-write, and `BEGIN IMMEDIATE` on such a connection succeeds without
 * acquiring any write lock. Publishing would then run without mutual exclusion
 * and two writers could lose an update, so the acquisition proves writability
 * with an actual write before entering the critical section.
 */
function provePublishLockWritable(db) {
  try {
    db.exec('CREATE TABLE IF NOT EXISTS publish_lock_meta (id INTEGER PRIMARY KEY, touched INTEGER NOT NULL)');
    db.exec('INSERT INTO publish_lock_meta (id, touched) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET touched = touched + 1');
  } catch (error) {
    if (error?.errcode === 8 || error?.errcode === 14 || /readonly|READ ONLY|unable to open/i.test(String(error?.message))) {
      const unwritable = new Error('shared publication lock is not writable');
      unwritable.code = 'E_SHARED_PUBLISH_LOCK_UNWRITABLE';
      unwritable.cause = error;
      throw unwritable;
    }
    throw error;
  }
}

// Same-process callers also queue here. `node:sqlite` is synchronous, so a
// second connection in *this* process waiting on the cross-process lock would
// block the event loop that the current holder needs to finish its publication.
// The queue makes the synchronous wait happen only when another process holds
// the transaction, where the holder makes progress independently.
let publishLockHeld = false;
const publishLockWaiters = [];

function releasePublishLockTurn() {
  const next = publishLockWaiters.shift();
  if (next) next('turn');
  else publishLockHeld = false;
}

/**
 * Wait for the in-process publication turn, but not past `deadline`.
 *
 * The wait is itself part of the acquisition budget: a slow holder must not
 * push a queued caller beyond the bounded wait the caller was promised. A
 * caller that times out leaves the queue without disturbing the holder, and if
 * the turn was already granted concurrently it is handed on instead of leaked.
 */
async function waitForPublishLockTurn(deadline) {
  if (!publishLockHeld) {
    publishLockHeld = true;
    return true;
  }
  let grant;
  const granted = new Promise((resolve) => { grant = resolve; });
  publishLockWaiters.push(grant);
  let timer;
  const timedOut = new Promise((resolve) => {
    const remaining = Math.max(0, deadline - Date.now());
    // Deliberately not unref'd: while a caller waits for its turn this timer is
    // often the only pending handle, and an unref'd timer lets a short-lived
    // caller (or the test runner) consider the event loop settled and drop the
    // pending publication.
    timer = setTimeout(() => resolve('timeout'), remaining);
  });
  const outcome = await Promise.race([granted, timedOut]);
  if (timer) clearTimeout(timer);
  if (outcome !== 'timeout') return true;
  const position = publishLockWaiters.indexOf(grant);
  if (position >= 0) {
    publishLockWaiters.splice(position, 1);
    return false;
  }
  // The turn was granted while the timer fired: pass it to the next waiter.
  releasePublishLockTurn();
  return false;
}

/** Acquire the index publication lock; returns the release function. */
async function acquirePublishLock(paths) {
  const { lockPath } = sharingPaths(paths);
  // The whole acquisition, including waiting for the in-process turn, shares
  // one bounded budget: a caller queued behind other publishers must not end up
  // waiting for the turn and then for a full extra deadline on the transaction.
  const deadline = Date.now() + PUBLISH_LOCK_TIMEOUT_MS;
  const turn = await waitForPublishLockTurn(deadline);
  if (!turn) {
    // waitForPublishLockTurn already removed this caller from the queue (or
    // handed a concurrently granted turn on); releasing again here would grant
    // the *next* waiter while the current holder is still working.
    const busy = new Error('another process is publishing shared plugins');
    busy.code = 'E_SHARED_PUBLISH_BUSY';
    throw busy;
  }
  if (Date.now() >= deadline) {
    releasePublishLockTurn();
    const busy = new Error('another process is publishing shared plugins');
    busy.code = 'E_SHARED_PUBLISH_BUSY';
    throw busy;
  }
  try {
  await fsp.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  for (;;) {
    let db = null;
    try {
      db = openPublishLockDatabase(lockPath);
      db.exec('BEGIN IMMEDIATE');
      provePublishLockWritable(db);
    } catch (error) {
      try { db?.close(); } catch { /* the acquisition never started */ }
      if (error?.errcode === 5 || error?.errcode === 6 || /database is locked|database table is locked/i.test(String(error?.message))) {
        if (Date.now() >= deadline) {
          const busy = new Error('another process is publishing shared plugins');
          busy.code = 'E_SHARED_PUBLISH_BUSY';
          throw busy;
        }
        await delay(PUBLISH_LOCK_RETRY_MS);
        continue;
      }
      throw error;
    }
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        try { db.exec('COMMIT'); } catch { try { db.exec('ROLLBACK'); } catch { /* the connection closes next */ } }
        try { db.close(); } catch { /* already closed */ }
        releasePublishLockTurn();
      },
    };
  }
  } catch (error) {
    releasePublishLockTurn();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// paths and small utilities
// ---------------------------------------------------------------------------

/**
 * Sharing paths under the same data root the Desktop kernel and the consumers
 * already share. `dataRoot` is `<DSH_HOME>/storages/evolution`, so every entry
 * on the machine sees the same publication index through the same `$DSH_HOME`.
 */
export function sharingPaths(paths = {}) {
  const dataRoot = path.resolve(paths.dataRoot || paths.presetDir || '');
  if (!dataRoot) throw new Error('Shared plugin paths require a data root');
  const dir = path.join(dataRoot, 'shared-plugins');
  return {
    dataRoot,
    dir,
    indexPath: path.join(dir, 'published.json'),
    disablePath: path.join(dir, 'disabled.json'),
    // Operator-written capability usage projection (`lib/capability-usage.js`).
    // The runtime only reads it, and only during an explicit self-evolution
    // review; it is never a second source of truth for publication.
    usagePath: path.join(dir, 'usage.json'),
    consumersDir: path.join(dir, 'consumers'),
    statePath: (profile) => path.join(dir, 'consumers', `${safeProfile(profile)}.json`),
    compositionPath: (profile) => path.join(dir, 'consumers', `${safeProfile(profile)}.cordis.yml`),
    lockPath: path.join(dir, '.publish.lock.sqlite'),
  };
}

function safeProfile(profile) {
  if (!SHARED_CONSUMER_PROFILES.includes(profile) && !SHARED_PROFILES.includes(profile)) {
    throw new Error(`Unknown DSH profile for shared plugin state: ${String(profile)}`);
  }
  return profile;
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value, limit = 200) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

function validAnnotationText(value) {
  return typeof value === 'string' && value.length <= SHARED_ANNOTATION_TEXT_LIMIT
    && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

function validApprovalExtension(row) {
  return isObject(row)
    && SHARED_APPROVAL_KINDS.includes(row.kind)
    && SHARED_CONSUMER_PROFILES.includes(row.profile)
    && SHARED_DIGEST.test(String(row.sourceSha256 ?? ''))
    && SHARED_DIGEST.test(String(row.approvalSha256 ?? ''))
    && typeof row.at === 'string' && SHARED_TIME.test(row.at)
    && validAnnotationText(row.summary ?? '');
}

function validSupersessionMarker(value) {
  return isObject(value)
    && SHARED_RECORD_ID.test(String(value.recordId ?? ''))
    && SHARED_DIGEST.test(String(value.sourceSha256 ?? ''))
    && SHARED_DIGEST.test(String(value.approvalSha256 ?? ''))
    && SHARED_DIGEST.test(String(value.evidenceSha256 ?? ''))
    && typeof value.at === 'string' && SHARED_TIME.test(value.at);
}

/**
 * Supersession is keyed by profile, never one global marker: approving A→B in
 * acp must not be lost when the same pair is later approved in web, and a pair
 * can legitimately differ between profiles.
 */
function validSupersededBy(value) {
  if (!isObject(value)) return false;
  const profiles = Object.keys(value);
  if (profiles.length === 0 || profiles.some((profile) => !SHARED_CONSUMER_PROFILES.includes(profile))) return false;
  return profiles.every((profile) => validSupersessionMarker(value[profile]));
}

/**
 * A bounded, credential-free failure projection for consumer state.
 *
 * The consumer must record why a plugin was skipped, but it must not copy a
 * plugin's thrown text (which can quote anything) into its state file. Only a
 * closed reason vocabulary, the numeric/identifier host error code and a digest
 * of the raw value cross this boundary; `reason` is supplied by the caller.
 */
export function sharedFailure(error, reason) {
  const code = typeof error?.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(error.code) ? error.code : null;
  const name = typeof error?.name === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(error.name) ? error.name : null;
  let digest = null;
  try {
    const raw = typeof error?.message === 'string' ? error.message : String(error ?? '');
    digest = sha256(raw.slice(0, 64 * 1024));
  } catch {
    digest = null;
  }
  return { reason, errorCode: code, errorName: name, errorDigest: digest };
}

/** One atomic, optionally durable file replacement. */
async function writeFileAtomic(file, content, { durable = true } = {}) {
  const directory = path.dirname(file);
  const existed = await pathExists(directory);
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = path.join(directory, `.shared-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    const handle = await fsp.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      if (durable) await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(temp, file);
    if (durable) {
      await syncDirectory(directory);
      if (!existed) await syncDirectory(path.dirname(directory));
    }
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function syncDirectory(directory) {
  let handle;
  try {
    handle = await fsp.open(directory, 'r');
    await handle.sync();
  } catch {
    // Directory fsync is a durability improvement, not a correctness gate: the
    // rename already published a complete file atomically. Platforms without
    // directory handles keep working; a crash then loses at most the newest
    // publication and the next startup republishes it from stable facts.
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function pathExists(file) {
  try { await fsp.lstat(file); return true; } catch (error) { if (error?.code === 'ENOENT') return false; throw error; }
}

// ---------------------------------------------------------------------------
// host facts
// ---------------------------------------------------------------------------

/**
 * Exact host identity a promotion was verified on.
 *
 * `packageOf(name, baseUrl)` is the official `pluginPackages` service method
 * (`PluginPackages.packageOf`), so the versions are read from the packages the
 * booted host actually resolved, not guessed from a version string or a PATH
 * lookup. Missing packages stay `null` and make the record unverifiable, which
 * is reported instead of being treated as compatible.
 */
export function captureHostFacts({ packageOf, profile, baseUrl } = {}) {
  const read = (name) => {
    try {
      const found = typeof packageOf === 'function' ? packageOf(name, baseUrl) : null;
      return typeof found?.version === 'string' && found.version.trim() !== '' ? found.version.trim() : null;
    } catch {
      return null;
    }
  };
  return {
    profile: typeof profile === 'string' && profile.trim() !== '' ? profile.trim() : null,
    dsh: read('@deepseek-ai/dsh'),
    cordis: read('@deepseek-ai/cordis'),
    include: read('@deepseek-ai/cordis-plugin-include'),
    node: process.version,
    capturedAt: nowIso(),
  };
}

/**
 * Fill only the host fields the official package service could not prove.
 *
 * A packaged Desktop/ACP/Web entry can boot without a Node-resolvable
 * `pluginPackages.packageOf`; leaving those fields null makes every published
 * record look like a host-version mismatch. The process/package detector is
 * the same one the applicability reader uses and may only supply values the
 * primary reader did not already prove. Shared by the review and the consumer
 * so the two entries cannot disagree on what "missing" means.
 */
export function completeHostFacts(host, detected = null) {
  const missing = (value) => typeof value !== 'string' || value.trim() === '';
  return {
    ...host,
    dsh: missing(host?.dsh) ? detected?.dsh ?? null : host.dsh,
    cordis: missing(host?.cordis) ? detected?.cordis ?? null : host.cordis,
    include: missing(host?.include) ? detected?.include ?? null : host.include,
    node: missing(host?.node) ? detected?.node ?? process.version : host.node,
  };
}

/** True when the official package service proved every cross-entry host field. */
export function hostFactsComplete(host) {
  return ['dsh', 'cordis', 'include'].every((field) => {
    const value = host?.[field];
    return typeof value === 'string' && value.trim() !== '';
  });
}

/**
 * The live capabilities a consumer proves before mounting. The Include half is
 * taken from the mounted adapter's recorded `capabilities`, i.e. from the
 * official loader members that were really reachable, not from a package
 * version comparison.
 */
export function probeSharedCapabilities({ ctx, includeCapabilities } = {}) {
  const fiber = ctx?.fiber;
  const lifecycle = Boolean(fiber)
    && ['state', 'uid', 'inject', 'inertia'].every((field) => field in fiber)
    && ('store' in fiber || 'committed' in fiber);
  return {
    fiberLifecycle: lifecycle,
    fiberAwait: typeof fiber?.await === 'function',
    include: Boolean(includeCapabilities?.entryResolver && includeCapabilities?.treeAwait && includeCapabilities?.refresh && includeCapabilities?.liveRootEntries),
    // Readability, not presence: the tool-catalogue method was renamed across
    // the supported range (`getAll()` on `0.3.0-rc.1` and later, `schemas()`
    // before it), so asking for one method name made a readable newer host look
    // unreadable and a throwing `schemas()` host look readable. The choice of
    // method and the projection live in `lib/cordis-compat.js` only, so this
    // probe cannot become a second implementation of that rename.
    toolsRegistry: toolCatalogueReadable(ctx),
  };
}

/**
 * Compare a recorded host identity with the live one.
 *
 * The DSH release is pinned exactly (the bundle's own `peerDependencies`
 * contract is exact versions), while Cordis and the official Include only
 * require a matching `major.minor`: their patch releases are compatible by
 * semantic versioning but the recorded capability probes still have to answer
 * every recorded capability on the live context. That combination is what makes
 * a version bump safe without pretending the capability set never changes.
 *
 * Node is deliberately NOT an equivalence field. A published record is a pure
 * ESM Cordis plugin whose contract is the DSH/Cordis/Include API, and its
 * publisher and consumers are different supported runtimes by design: Desktop
 * publishes from Electron's Node while ACP/Web consumers run the user's CLI
 * Node (`engines` allows both 22.x and >=24). Comparing major versions made
 * every record incompatible on one side of that split, so the consumer never
 * mounted it and review kept asking for a revalidation that only flipped the
 * problem to the other side. The Node fact stays in `host`/`hostDigest` and in
 * revalidation evidence; it is evidence, not a compatibility gate.
 *
 * A `major.minor` fact that neither side can parse is refused as
 * `host-facts-unparseable` instead of being compared: two unknowns are not an
 * agreement, and the report has to be able to say whether the versions differ
 * or whether the fact was never readable.
 */
export function hostCompatible(recorded, current) {
  if (!isObject(recorded) || !isObject(current)) return { ok: false, reason: 'host-facts-missing' };
  if (typeof recorded.dsh !== 'string' || recorded.dsh !== current.dsh) return { ok: false, reason: 'host-version-mismatch' };
  const cordis = compareMajorMinor(recorded.cordis, current.cordis, 'cordis-version-mismatch');
  if (cordis) return cordis;
  const include = compareMajorMinor(recorded.include, current.include, 'include-version-mismatch');
  if (include) return include;
  return { ok: true, reason: null };
}

function majorMinor(version) {
  if (typeof version !== 'string') return null;
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim());
  return match ? `${match[1]}.${match[2]}` : null;
}

/**
 * Compare one `major.minor` compatibility fact of two host identities.
 *
 * "Neither side can be read" is not evidence that the two agree. Comparing the
 * two parsed values directly let `null === null` decide, so a record whose
 * `cordis` / `include` was never a version (only `validateSharedRecord` requires
 * a string here, and `shared-plugins revalidate --evidence` writes an
 * operator-supplied evidence file into the record verbatim) passed as
 * compatible against a live host that could not prove the same fact either.
 * That is an unproven fact, not a match, so it fails closed under its own
 * reason: a report can then say whether the versions differ or whether the
 * fact was never readable.
 *
 * When exactly one side is readable the existing mismatch reasons stay as they
 * were, so every verdict that could already be diagnosed keeps its bytes.
 */
function compareMajorMinor(recordedVersion, currentVersion, mismatchReason) {
  const recordedFact = majorMinor(recordedVersion);
  const currentFact = majorMinor(currentVersion);
  if (recordedFact === null && currentFact === null) return { ok: false, reason: 'host-facts-unparseable' };
  if (recordedFact !== currentFact) return { ok: false, reason: mismatchReason };
  return null;
}

/**
 * The host identity that governs one consumer profile for this record.
 *
 * `revalidation` is a list of generations, and each generation names the exact
 * host identity it was adopted on plus the profiles whose consumers proved
 * activation on it. A record can therefore be verified on two different hosts
 * when the profiles were revalidated separately (an ACP-only run must never
 * count as Web evidence, and the other way round). A profile is governed by the
 * newest generation that names it; a profile no generation names is governed by
 * the record's own `host`, which is the identity the publisher verified. Both
 * the consumer mount decision, the unified review and the doctor read
 * compatibility through this one function, so they cannot disagree.
 *
 * Legacy records (a record-level `host` and either no generations or generations
 * that all name the same host) resolve to `record.host` and keep the previous
 * verdict bytes.
 */
export function recordedHostForProfile(record, profile) {
  if (!isObject(record)) return null;
  const fallback = isObject(record.host) ? record.host : null;
  if (typeof profile !== 'string' || profile === '') return fallback;
  const generations = Array.isArray(record.revalidation) ? record.revalidation : [];
  for (let index = generations.length - 1; index >= 0; index -= 1) {
    const generation = generations[index];
    if (!isObject(generation) || typeof generation.dsh !== 'string') continue;
    if (!Array.isArray(generation.profiles) || !generation.profiles.includes(profile)) continue;
    // A generation records one host identity for the profiles it adopted, so a
    // field it did not prove falls back to the record identity rather than
    // inventing one: `hostCompatible` then refuses the unreadable fact instead.
    const resolved = {
      dsh: generation.dsh,
      cordis: typeof generation.cordis === 'string' ? generation.cordis : fallback?.cordis ?? null,
      include: typeof generation.include === 'string' ? generation.include : fallback?.include ?? null,
      node: typeof generation.node === 'string' ? generation.node : fallback?.node ?? null,
    };
    // An adoption that proved the identity the record already carries must stay
    // the record's own object: every projection that embeds it (verifiedHost,
    // host) then keeps its historical bytes and its extra facts.
    if (fallback && Object.keys(resolved).every((key) => fallback[key] === resolved[key])) return fallback;
    return resolved;
  }
  return fallback;
}

// ---------------------------------------------------------------------------
// record construction (Desktop publisher)
// ---------------------------------------------------------------------------

function assertSafeArray(values, predicate) {
  return Array.isArray(values) && values.every((value) => typeof value === 'string' && predicate(value));
}

function stableRecordId(rowId) {
  return typeof rowId === 'string' && SHARED_RECORD_ID.test(rowId) ? rowId : null;
}

/**
 * Build one publication record from a stable promotion.
 *
 * Inputs are the durable facts the Desktop kernel already wrote: `experiment`
 * (in-memory record, for the proposal/owner lineage), `durable` (the committed
 * plugin identity) and, on the recovery path, the promotion journal. The
 * function refuses everything that is not a verified stable commit; it never
 * upgrades a canary-pending or rolled-back promotion.
 */

/**
 * A verified publication identity: the exact bytes the promotion wrote and the
 * host that was asked to verify them. It is captured once, at promotion time,
 * and travels with the durable stable fact, so a later republish can never
 * adopt a modified source file or an upgraded host as "verified".
 */
export function normalizePublication(value) {
  if (!isObject(value)) return null;
  if (!SHARED_DIGEST.test(String(value.sourceSha256 ?? ''))) return null;
  if (!SHARED_DIGEST.test(String(value.manifestSha256 ?? ''))) return null;
  const host = value.host;
  if (!isObject(host)
    || typeof host.dsh !== 'string'
    || typeof host.cordis !== 'string'
    || typeof host.include !== 'string'
    || typeof host.node !== 'string') return null;
  return {
    sourceSha256: value.sourceSha256,
    manifestSha256: value.manifestSha256,
    verifiedAt: typeof value.verifiedAt === 'string' ? value.verifiedAt : null,
    host: {
      profile: typeof host.profile === 'string' ? host.profile : null,
      dsh: host.dsh,
      cordis: host.cordis,
      include: host.include,
      node: host.node,
      capturedAt: typeof host.capturedAt === 'string' ? host.capturedAt : null,
    },
  };
}

/**
 * Normalize a Cordis `inject` export.
 *
 * Cordis accepts a plain array (every entry required) and, in the shipped 4.x
 * API, an object that maps each **service name** to optional intercept config
 * (`Inject<M> = (keyof M)[] | { [K in keyof M]?: M[K] }`). Flattening only the
 * array form silently turned an object-declared dependency into "no
 * dependencies", so the consumer mounted a plugin whose required service was
 * absent and recorded a sticky failure instead of skipping it up front. The
 * object form is therefore read as its own service-name keys, which is what
 * `Inject.resolve()` and the fiber dependency resolution use as well.
 */
export function normalizeInjectDeclarations(inject) {
  if (Array.isArray(inject)) {
    return { required: uniqueServiceNames(inject), error: null };
  }
  if (isObject(inject)) {
    return { required: uniqueServiceNames(Object.keys(inject)), error: null };
  }
  return { required: [], error: null };
}

function uniqueServiceNames(values) {
  return [...new Set(values.filter((name) => typeof name === 'string' && SHARED_SERVICE_NAME.test(name)))];
}

export async function buildSharedRecord({ paths, experiment, durable, journal = null, approvedProfiles = [], host = null, capabilities = null, source = {}, requirePublication = false } = {}) {
  if (!paths?.pluginRoot || !(paths?.dataRoot || paths?.presetDir)) throw new Error('Shared plugin publication requires the evolution data root');
  const pluginName = typeof durable?.pluginName === 'string' ? durable.pluginName : null;
  const rowId = stableRecordId(durable?.rowId);
  const moduleUrl = typeof durable?.moduleUrl === 'string' ? durable.moduleUrl : null;
  const experimentId = typeof experiment?.id === 'string' ? experiment.id : typeof journal?.experimentId === 'string' ? journal.experimentId : null;
  if (!pluginName || !rowId || !moduleUrl) throw new Error('Shared plugin publication requires a committed plugin identity');
  if (!experimentId || !SHARED_EXPERIMENT_ID.test(experimentId)) throw new Error('Shared plugin publication requires a safe experiment id');
  if (!Array.isArray(approvedProfiles) || approvedProfiles.some((profile) => !SHARED_CONSUMER_PROFILES.includes(profile))) {
    throw new Error('Shared plugin publication requires consumer profiles from: acp, web');
  }
  const profiles = [...new Set(approvedProfiles)];
  if (profiles.length === 0) throw new Error('Desktop-only promotions are not published');
  // Stable proof: the canary must have closed its window with a startup check
  // and a benefit decision, and the durable commit time must be present.
  const canary = mergeCanaryProof(journal?.canary, experiment?.canary, source.canary);
  const hip = Number(canary?.healthObservationWindow);
  const observations = Array.isArray(canary?.observations) ? canary.observations.length : 0;
  const committedAt = source.stableCommittedAt || experiment?.stableCommittedAt || null;
  const decisionKind = decisionKindOf(experiment, journal, source);
  if (!committedAt) throw new Error('Shared plugin publication requires a stable commit time');
  if (canary?.startupVerified !== true) throw new Error('Shared plugin publication requires a verified startup canary');
  if (!Number.isFinite(hip) || hip < 1 || observations < hip) throw new Error('Shared plugin publication requires a satisfied canary health window');
  if (decisionKind !== 'benefit') throw new Error('Shared plugin publication requires the canary benefit decision');

  // The verification identity is the one captured when the promotion was
  // written (source/manifest digests and host facts), never the reconciler's
  // current view. Republishing after a crash must not launder a changed source
  // or a new host into a "verified" record; when the identity is required
  // (startup reconciliation) a missing one refuses the publication.
  const publication = normalizePublication(source.publication ?? journal?.publication ?? durable?.publication ?? experiment?.publication);
  if (requirePublication && !publication) throw new Error('Shared plugin publication requires the verified publication identity');
  const plugin = await readPromotedPlugin(paths, { pluginName, moduleUrl, entry: SHARED_ENTRY });
  if (publication) {
    if (plugin.sourceSha256 !== publication.sourceSha256) throw new Error('Shared plugin source differs from the verified promotion source');
    if (plugin.manifestSha256 !== publication.manifestSha256) throw new Error('Shared plugin manifest differs from the verified promotion manifest');
  }
  const moduleNamespace = await import(pathToFileURL(plugin.modulePath).href);
  const injectDeclaration = normalizeInjectDeclarations(moduleNamespace?.inject);
  if (injectDeclaration.error) throw new Error(injectDeclaration.error);
  const requiredServices = injectDeclaration.required;
  const declared = isObject(moduleNamespace?.requires) ? moduleNamespace.requires : null;
  const serviceMembers = declared && isObject(declared.services)
    ? Object.fromEntries(Object.entries(declared.services)
        .filter(([name, members]) => SHARED_SERVICE_NAME.test(name) && assertSafeArray(members, (member) => SHARED_MEMBER_NAME.test(member)))
        .map(([name, members]) => [name, [...new Set(members)]]))
    : {};
  const requiredCapabilities = Object.entries(capabilities || {})
    .filter(([name, ok]) => SHARED_CAPABILITIES.includes(name) && ok === true)
    .map(([name]) => name);
  const missingCore = ['fiberLifecycle', 'fiberAwait', 'include'].filter((name) => !requiredCapabilities.includes(name));
  if (missingCore.length > 0) {
    throw new Error('Shared plugin publication requires every official lifecycle capability');
  }
  if (!requiredServices.includes('tools') && requiredCapabilities.includes('toolsRegistry')) {
    // The tools registry is only relevant to a plugin that injects tools; keep
    // the record's requirement list minimal so an unrelated host without tools
    // is not reported incompatible for a plugin that never used it.
    requiredCapabilities.splice(requiredCapabilities.indexOf('toolsRegistry'), 1);
  } else if (requiredServices.includes('tools') && !requiredCapabilities.includes('toolsRegistry')) {
    throw new Error('Shared plugin publication requires the tools registry capability for a tools-injecting plugin');
  }
  const verifiedHost = publication?.host || host;
  if (!isObject(verifiedHost)
    || typeof verifiedHost.dsh !== 'string'
    || typeof verifiedHost.cordis !== 'string'
    || typeof verifiedHost.include !== 'string'
    || typeof verifiedHost.node !== 'string') {
    throw new Error('Shared plugin publication requires a resolved host identity');
  }
  // Optional, additive evidence scope: only a kernel-derived scope already
  // recorded on the verified decision travels into the publication record. An
  // old record/decision with no scope keeps its exact original shape.
  const evidenceScope = publishedEvidenceScope(
    experiment?.decision?.evidenceScope,
    source?.decision?.evidenceScope,
    journal?.evidenceSnapshot?.decision?.evidenceScope,
  );
  return {
    id: rowId,
    schemaVersion: SHARED_SCHEMA_VERSION,
    experimentId,
    pluginName,
    moduleUrl,
    entry: SHARED_ENTRY,
    sourceSha256: plugin.sourceSha256,
    manifestSha256: plugin.manifestSha256,
    publisherProfile: verifiedHost?.profile || 'desktop',
    approvedProfiles: profiles,
    stable: {
      committedAt: String(committedAt),
      promotionTimestamp: durable?.promotionTimestamp || canary?.promotionTimestamp || null,
      decision: decisionKind,
      canary: {
        healthObservationWindow: hip,
        observations,
        startupVerified: canary.startupVerified === true,
      },
    },
    requiredServices,
    serviceMembers,
    requiredCapabilities,
    hostOnly: true,
    publicationVerifiedAt: publication?.verifiedAt || publication?.at || null,
    host: verifiedHost ? {
      dsh: verifiedHost.dsh ?? null,
      cordis: verifiedHost.cordis ?? null,
      include: verifiedHost.include ?? null,
      node: verifiedHost.node ?? null,
      verifiedAt: verifiedHost.capturedAt || publication?.verifiedAt || nowIso(),
    } : null,
    revalidation: [],
    publishedAt: nowIso(),
    ...(evidenceScope ? { evidenceScope } : {}),
  };
}

function publishedEvidenceScope(...candidates) {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    if (validateEvidenceScope(candidate).ok) return candidate;
  }
  return null;
}

function mergeCanaryProof(...candidates) {
  const rows = candidates.filter((row) => isObject(row));
  if (rows.length === 0) return null;
  const observations = [];
  const seen = new Set();
  for (const row of rows) {
    for (const observation of Array.isArray(row.observations) ? row.observations : []) {
      const key = typeof observation?.barrierId === 'string' ? observation.barrierId : JSON.stringify(observation);
      if (seen.has(key)) continue;
      seen.add(key);
      observations.push(observation);
    }
  }
  return {
    ...rows[0],
    observations,
    startupVerified: rows.some((row) => row.startupVerified === true),
    healthObservationWindow: rows.map((row) => Number(row.healthObservationWindow)).find((value) => Number.isFinite(value) && value > 0) ?? null,
    promotionTimestamp: rows.map((row) => row.promotionTimestamp).find((value) => typeof value === 'string') ?? null,
  };
}

function decisionKindOf(experiment, journal, source = {}) {
  const inMemory = experiment?.decision?.kind;
  if (typeof inMemory === 'string') return inMemory;
  const fromSource = source.decision?.kind;
  if (typeof fromSource === 'string') return fromSource;
  const snapshot = journal?.evidenceSnapshot;
  const snapKind = snapshot?.decision?.kind;
  if (typeof snapKind === 'string') return snapKind;
  // A journal in the `stable-committed` phase can only have been written after
  // the canary window completed and the benefit decision was assigned, so the
  // phase itself is the durable stable proof on the recovery path.
  if (journal?.phase === 'stable-committed') return 'benefit';
  return null;
}

const SOURCE_DIGEST_CHUNK_BYTES = 1024 * 1024;
// A promoted manifest is the generated package descriptor (name, entry, type).
// The bound is a validation limit on that descriptor, not a cap on the size of a
// legal plugin: the source itself is hashed without one.
const PROMOTED_MANIFEST_MAX_BYTES = 1024 * 1024;

/**
 * Hash a regular file in fixed chunks. By default the bytes are never held in
 * memory; with `collectSource` the same read also copies each valid chunk into
 * one Buffer so an opt-in caller gets the exact hashed bytes back.
 */
async function digestFileInChunks(file, maxBytes = Infinity, collectSource = false, sourceLengthHint = 0) {
  const hash = crypto.createHash('sha256');
  const handle = await fsp.open(file, 'r');
  // Opt-in collection reads each chunk straight into the caller's output
  // buffer when the regular-file size is known, so the hashed bytes and the
  // returned Buffer come from the same read without a second copy (and without
  // allocating the shared chunk buffer). A file that grew past the hint spills
  // by growing the buffer, so the returned bytes are still the full stream.
  if (collectSource && Number.isSafeInteger(sourceLengthHint) && sourceLengthHint >= 0) {
    let source = Buffer.allocUnsafe(sourceLengthHint);
    let position = 0;
    try {
      while (true) {
        if (position === source.length) {
          const probe = Buffer.allocUnsafe(1);
          const { bytesRead } = await handle.read(probe, 0, 1, position);
          if (bytesRead === 0) break;
          position += 1;
          if (position > maxBytes) throw new Error('Shared plugin source exceeds its size bound');
          hash.update(probe.subarray(0, bytesRead));
          const grown = Buffer.allocUnsafe(Math.max(source.length * 2, position));
          source.copy(grown, 0, 0, position - 1);
          grown[position - 1] = probe[0];
          source = grown;
          continue;
        }
        const { bytesRead } = await handle.read(source, position, Math.min(SOURCE_DIGEST_CHUNK_BYTES, source.length - position), position);
        if (bytesRead === 0) break;
        position += bytesRead;
        if (position > maxBytes) throw new Error('Shared plugin source exceeds its size bound');
        hash.update(source.subarray(position - bytesRead, position));
      }
    } finally {
      await handle.close();
    }
    const digest = hash.digest('hex');
    return { sha256: digest, source: position === source.length ? source : source.subarray(0, position) };
  }
  const chunkBytes = Number.isSafeInteger(sourceLengthHint) && sourceLengthHint >= 0
    ? Math.min(SOURCE_DIGEST_CHUNK_BYTES, Math.max(1, sourceLengthHint))
    : SOURCE_DIGEST_CHUNK_BYTES;
  const buffer = Buffer.allocUnsafe(chunkBytes);
  const chunks = collectSource ? [] : null;
  let collectedBytes = 0;
  try {
    let position = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      position += bytesRead;
      if (position > maxBytes) throw new Error('Shared plugin source exceeds its size bound');
      const slice = buffer.subarray(0, bytesRead);
      hash.update(slice);
      if (collectSource) {
        // The read buffer is reused by the next handle.read(), so the chunk
        // must be copied now to keep the returned bytes intact.
        chunks.push(Buffer.from(slice));
        collectedBytes += bytesRead;
      }
    }
  } finally {
    await handle.close();
  }
  const digest = hash.digest('hex');
  if (!collectSource) return digest;
  return { sha256: digest, source: Buffer.concat(chunks, collectedBytes) };
}

/** Read at most `maxBytes` plus one, so a file that grows mid-read cannot pass the bound. */
async function readFileAtMost(file, maxBytes, sizeHint) {
  const handle = await fsp.open(file, 'r');
  let buffer = null;
  let read = 0;
  try {
    const limit = maxBytes + 1;
    let knownSize = Number.isSafeInteger(sizeHint) && sizeHint >= 0 ? sizeHint : null;
    if (knownSize === null) {
      const stat = await handle.stat();
      knownSize = Number.isSafeInteger(stat?.size) && stat.size >= 0 ? stat.size : 0;
    }
    buffer = Buffer.allocUnsafe(Math.min(limit, Math.max(1, knownSize + 1)));
    while (true) {
      if (read === buffer.length) {
        if (read > maxBytes) break;
        if (buffer.length >= limit) break;
        const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(buffer.length * 2, read + 1)));
        buffer.copy(grown, 0, 0, read);
        buffer = grown;
        continue;
      }
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
  } finally {
    await handle.close();
  }
  if (read > maxBytes) throw new Error(`Shared plugin manifest exceeds the ${maxBytes}-byte validation limit`);
  return buffer.subarray(0, read);
}

/**
 * Read the promoted plugin in place. The path is derived from the committed
 * identity, never from the record's own `moduleUrl` alone, and every component
 * is checked so a symlink or a `../` cannot move the read outside `promoted/`.
 *
 * The source is hashed in bounded chunks and its bytes are not returned by
 * default: every caller compares `sourceSha256` / `manifestSha256` against the
 * record and then `import()`s `modulePath`, so retaining a second in-memory copy
 * of a promoted bundle (which grows with the plugin, not with the record) only
 * adds memory. Only callers passing `includeSource: true` get the source bytes
 * back from that same single read. The manifest must be parsed, so its read is
 * bounded and fails closed.
 */
export async function readPromotedPlugin(paths, { pluginName, moduleUrl, entry = SHARED_ENTRY, maxSourceBytes = Infinity, includeSource = false } = {}) {
  if (typeof pluginName !== 'string' || !pluginName.startsWith(SHARED_PLUGIN_PREFIX)) throw new Error('Shared plugin source name is not a promoted plugin name');
  if (pluginName !== path.basename(pluginName)) throw new Error('Shared plugin source name is not a plain directory name');
  const root = path.resolve(paths.pluginRoot);
  const pluginDir = path.join(root, pluginName);
  // The directory itself must be a real directory. Comparing realpath() to the
  // configured path would also reject a data root that is legitimately reached
  // through a platform symlink (for example /var -> /private/var on macOS), so
  // the check is the entry's own type, not its parent's path spelling.
  const dirStat = await fsp.lstat(pluginDir).catch(() => null);
  if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) throw new Error('Shared plugin directory is missing or reached through a symbolic link');
  const entryParts = typeof entry === 'string' ? entry.split('/') : [];
  if (entryParts.length === 0
    || entryParts.some((part) => part === '' || part === '.' || part === '..' || part.includes('\\'))) {
    throw new Error('Shared plugin entry path is invalid or missing');
  }
  // Walk every component from the plugin directory so an intermediate
  // directory symlink cannot redirect the read outside `promoted/` even when
  // the final entry lstat is a regular file. Platform-level symlinks above
  // `pluginDir` (for example /var -> /private/var) stay allowed.
  let modulePath = pluginDir;
  let moduleStat = null;
  for (let index = 0; index < entryParts.length; index += 1) {
    modulePath = path.join(modulePath, entryParts[index]);
    const component = await fsp.lstat(modulePath).catch(() => null);
    if (component === null) throw new Error('Shared plugin entry is missing or reached through a symbolic link');
    if (component.isSymbolicLink()) throw new Error('Shared plugin entry is reached through a symbolic link');
    const last = index === entryParts.length - 1;
    if (!last) {
      if (!component.isDirectory()) throw new Error('Shared plugin entry parent is missing or not a directory');
    } else {
      if (!component.isFile()) throw new Error('Shared plugin entry is missing or a symbolic link');
      moduleStat = component;
    }
  }
  if (moduleStat === null) throw new Error('Shared plugin entry is missing or a symbolic link');
  if (Number.isFinite(maxSourceBytes) && moduleStat.size > maxSourceBytes) {
    throw new Error('Shared plugin source exceeds its size bound');
  }
  const manifestPath = path.join(pluginDir, 'package.json');
  const manifestStat = await fsp.lstat(manifestPath).catch(() => null);
  if (!manifestStat?.isFile() || manifestStat.isSymbolicLink()) throw new Error('Shared plugin manifest is missing or a symbolic link');
  const expectedUrl = pathToFileURL(modulePath).href;
  if (typeof moduleUrl === 'string' && moduleUrl !== expectedUrl) throw new Error('Shared plugin module URL does not match the promoted plugin directory');
  if (!path.resolve(modulePath).startsWith(`${path.resolve(pluginDir)}${path.sep}`)) throw new Error('Shared plugin entry escapes its directory');
  const digest = await digestFileInChunks(modulePath, maxSourceBytes, includeSource === true, moduleStat.size);
  const sourceSha256 = typeof digest === 'string' ? digest : digest.sha256;
  const manifestBytes = await readFileAtMost(manifestPath, PROMOTED_MANIFEST_MAX_BYTES, manifestStat.size);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw new Error('Shared plugin manifest is not valid JSON');
  }
  if (manifest?.name !== pluginName) throw new Error('Shared plugin manifest name does not match its directory');
  return {
    pluginDir,
    modulePath,
    manifestPath,
    sourceSha256,
    manifestSha256: sha256(manifestBytes),
    moduleUrl: expectedUrl,
    ...(includeSource === true ? { source: digest.source } : {}),
  };
}

// ---------------------------------------------------------------------------
// publication index
// ---------------------------------------------------------------------------

/** Strict per-record validation; returns a reason instead of throwing. */
export function validateSharedRecord(record, paths = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!isObject(record)) return fail('record-not-an-object');
  if (record.schemaVersion !== SHARED_SCHEMA_VERSION) return fail('record-schema-version');
  if (!SHARED_RECORD_ID.test(String(record.id ?? ''))) return fail('record-id');
  if (!SHARED_EXPERIMENT_ID.test(String(record.experimentId ?? ''))) return fail('record-experiment-id');
  // The record id is `evolution-promoted-<12 hex>`; the promoted directory is
  // the same identity with the bundle's `dsh-` package prefix.
  const expectedPluginName = `dsh-${record.id}`;
  if (record.pluginName !== expectedPluginName) return fail('record-plugin-name');
  if (record.entry !== SHARED_ENTRY) return fail('record-entry');
  if (!SHARED_DIGEST.test(String(record.sourceSha256 ?? ''))) return fail('record-source-digest');
  if (!SHARED_DIGEST.test(String(record.manifestSha256 ?? ''))) return fail('record-manifest-digest');
  if (!SHARED_PROFILES.includes(record.publisherProfile)) return fail('record-publisher-profile');
  if (!Array.isArray(record.approvedProfiles) || record.approvedProfiles.length === 0) return fail('record-approved-profiles');
  if (record.approvedProfiles.some((profile) => !SHARED_CONSUMER_PROFILES.includes(profile))) return fail('record-approved-profiles');
  if (!isObject(record.stable) || typeof record.stable.committedAt !== 'string' || record.stable.committedAt === '') return fail('record-stable-proof');
  if (record.stable.decision !== 'benefit') return fail('record-stable-decision');
  if (!isObject(record.stable.canary) || record.stable.canary.startupVerified !== true) return fail('record-stable-startup');
  const window = Number(record.stable.canary.healthObservationWindow);
  const observations = Number(record.stable.canary.observations);
  if (!Number.isFinite(window) || window < 1 || !Number.isFinite(observations) || observations < window) return fail('record-stable-window');
  if (!Array.isArray(record.requiredServices) || record.requiredServices.some((name) => !SHARED_SERVICE_NAME.test(String(name)))) return fail('record-required-services');
  if (record.publicationVerifiedAt !== undefined && record.publicationVerifiedAt !== null && typeof record.publicationVerifiedAt !== 'string') return fail('record-publication-verified-at');
  if (!isObject(record.serviceMembers)) return fail('record-service-members');
  for (const [name, members] of Object.entries(record.serviceMembers)) {
    if (!SHARED_SERVICE_NAME.test(name)) return fail('record-service-members');
    if (!assertSafeArray(members, (member) => SHARED_MEMBER_NAME.test(member))) return fail('record-service-members');
  }
  if (!Array.isArray(record.requiredCapabilities) || record.requiredCapabilities.some((name) => !SHARED_CAPABILITIES.includes(name))) return fail('record-capabilities');
  if (!record.requiredCapabilities.includes('fiberLifecycle') || !record.requiredCapabilities.includes('fiberAwait') || !record.requiredCapabilities.includes('include')) return fail('record-capabilities');
  if (record.hostOnly !== true) return fail('record-host-only');
  if (!isObject(record.host) || typeof record.host.dsh !== 'string' || typeof record.host.cordis !== 'string' || typeof record.host.include !== 'string' || typeof record.host.node !== 'string') return fail('record-host');
  if (record.revalidation !== undefined && (!Array.isArray(record.revalidation) || record.revalidation.some((row) => !isObject(row)))) return fail('record-revalidation');
  if (record.approvalExtensions !== undefined
    && (!Array.isArray(record.approvalExtensions) || record.approvalExtensions.some((row) => !validApprovalExtension(row)))) {
    return fail('record-approval-extensions');
  }
  if (record.supersededBy !== undefined && !validSupersededBy(record.supersededBy)) return fail('record-superseded-by');
  if (typeof record.publishedAt !== 'string' || record.publishedAt === '') return fail('record-published-at');
  if (record.evidenceScope !== undefined && !validateEvidenceScope(record.evidenceScope).ok) return fail('record-evidence-scope');
  const derivedDir = paths.pluginRoot ? path.join(paths.pluginRoot, record.pluginName) : null;
  if (derivedDir && !path.resolve(derivedDir).startsWith(`${path.resolve(paths.pluginRoot)}${path.sep}`)) return fail('record-source-path');
  if (typeof record.moduleUrl !== 'string' || !record.moduleUrl.startsWith('file:')) return fail('record-module-url');
  try {
    const file = fileURLToPath(record.moduleUrl);
    if (!file.startsWith(`${path.resolve(derivedDir)}${path.sep}`)) return fail('record-module-path');
  } catch {
    return fail('record-module-url');
  }
  return { ok: true, reason: null };
}

/**
 * Read the publication index.
 *
 * An absent index is a normal Desktop-only install. An unreadable or malformed
 * index is reported, never guessed around: consumers treat it as "nothing is
 * approved". A single malformed record does not discard the valid ones, so one
 * bad publication cannot stop an unrelated verified plugin from activating.
 */
export async function readSharedIndex(paths) {
  const { indexPath } = sharingPaths(paths);
  let bytes;
  try {
    bytes = (await readFileAtMost(indexPath, SHARED_DOCUMENT_MAX_BYTES)).toString('utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent', index: null, records: [], invalid: [], updatedAt: null, digest: null };
    return { status: 'unreadable', index: null, records: [], invalid: [], updatedAt: null, digest: null, error: sharedFailure(error, 'index-unreadable') };
  }
  let index;
  try {
    index = JSON.parse(bytes);
  } catch {
    return { status: 'invalid', index: null, records: [], invalid: [{ index: null, reason: 'index-not-json' }], updatedAt: null, digest: sha256(bytes) };
  }
  const invalid = [];
  if (!isObject(index) || index.schemaVersion !== SHARED_SCHEMA_VERSION || index.kind !== SHARED_KIND || !Array.isArray(index.plugins)) {
    return { status: 'invalid', index: null, records: [], invalid: [{ index: null, reason: 'index-shape' }], updatedAt: null, digest: sha256(bytes) };
  }
  const records = [];
  const seen = new Set();
  index.plugins.forEach((record, position) => {
    const verdict = validateSharedRecord(record, paths);
    if (!verdict.ok) { invalid.push({ index: position, id: record?.id ?? null, reason: verdict.reason }); return; }
    if (seen.has(record.id)) { invalid.push({ index: position, id: record.id, reason: 'duplicate-id' }); return; }
    seen.add(record.id);
    records.push(record);
  });
  return {
    status: 'ok',
    index,
    records,
    invalid,
    updatedAt: typeof index.updatedAt === 'string' ? index.updatedAt : null,
    digest: sha256(bytes),
  };
}

/**
 * Publish one record, idempotently.
 *
 * - A missing index is created.
 * - The same stable fact (identical source digest and identity) is a no-op.
 * - A record whose source digest disagrees with the already published bytes is
 *   refused: verified bytes are never silently replaced by a different file.
 *
 * The read-modify-write is CAS-like: the file is captured, the new document is
 * built from that capture, and the write is retried when the file changed under
 * us. Desktop publishes a handful of records at a time, so bounded retries are
 * enough and no second lock protocol is introduced.
 */
export async function publishSharedRecord(paths, record, options = {}) {
  const verdict = validateSharedRecord(record, paths);
  if (!verdict.ok) return { status: 'refused', reason: verdict.reason };
  // The exclusive SQLite transaction is the ownership: only one writer can be
  // inside the read-modify-write, and a crash rolls the transaction back.
  const lock = await acquirePublishLock(paths);
  try {
    return await publishSharedRecordUnlocked(paths, record, options);
  } finally {
    await lock.release();
  }
}

async function publishSharedRecordUnlocked(paths, record, { maxAttempts = 3, preserveAnnotations = true } = {}) {
  const out = sharingPaths(paths);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const current = await readSharedIndex(paths);
    if (current.status === 'invalid' || current.status === 'unreadable') return { status: 'refused', reason: `index-${current.status}` };
    const index = current.index ?? { schemaVersion: SHARED_SCHEMA_VERSION, kind: SHARED_KIND, updatedAt: nowIso(), publisher: { profile: record.publisherProfile }, plugins: [] };
    const existingIndex = index.plugins.findIndex((row) => row?.id === record.id);
    let nextRecord = record;
    if (existingIndex >= 0) {
      const existing = index.plugins[existingIndex];
      if (typeof existing?.sourceSha256 === 'string' && existing.sourceSha256 !== record.sourceSha256) {
        return { status: 'conflict', reason: 'source-digest-conflict' };
      }
      if (typeof existing?.manifestSha256 === 'string' && existing.manifestSha256 !== record.manifestSha256) {
        return { status: 'conflict', reason: 'manifest-digest-conflict' };
      }
      const merged = mergeSharedRecord(existing, record, preserveAnnotations);
      if (isDeepStrictEqualJson(merged, existing)) return { status: 'unchanged', record: existing };
      nextRecord = merged;
    }
    const plugins = existingIndex >= 0
      ? index.plugins.map((row, position) => (position === existingIndex ? nextRecord : row))
      : [...index.plugins, nextRecord];
    const nextIndex = {
      ...index,
      schemaVersion: SHARED_SCHEMA_VERSION,
      kind: SHARED_KIND,
      updatedAt: nowIso(),
      publisher: { ...(isObject(index.publisher) ? index.publisher : {}), profile: record.publisherProfile },
      plugins,
    };
    await writeFileAtomic(out.indexPath, `${JSON.stringify(nextIndex, null, 2)}\n`);
    // Verify the merge actually landed. The lock already serializes writers;
    // this read-back still fails closed if a writer outside this protocol (or
    // a rollback of the rename) left the index without our record.
    const verify = await readSharedIndex(paths);
    const landed = verify.records.find((row) => row.id === record.id);
    if (landed && landed.sourceSha256 === nextRecord.sourceSha256) {
      return { status: existingIndex >= 0 ? 'updated' : 'published', record: nextRecord };
    }
  }
  return { status: 'conflict', reason: 'index-changed-concurrently' };
}

/**
 * Apply an operator annotation to the *current* record inside the publication
 * lock. A caller that reads the index first and writes a mutated snapshot
 * later can silently erase another operator's approval; this helper re-reads
 * and re-verifies the bytes on every attempt so field updates compose.
 *
 * `mutate(record, { plugin, index })` returns the next record, or `null` for a
 * no-op. It runs while the lock is held, so it must stay bounded and pure.
 */
export async function annotateSharedRecord(paths, id, mutate, { rehash = true } = {}) {
  if (typeof mutate !== 'function') throw new Error('mutate must be a function');
  const lock = await acquirePublishLock(paths);
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await readSharedIndex(paths);
      if (current.status === 'invalid' || current.status === 'unreadable') return { status: 'refused', reason: `index-${current.status}` };
      const record = current.records.find((row) => row.id === id);
      if (!record) return { status: 'refused', reason: 'record-not-published' };
      const verdict = validateSharedRecord(record, paths);
      if (!verdict.ok) return { status: 'refused', reason: verdict.reason };
      let plugin = null;
      if (rehash) {
        try {
          plugin = await readPromotedPlugin(paths, { pluginName: record.pluginName, moduleUrl: record.moduleUrl, entry: record.entry });
        } catch {
          return { status: 'refused', reason: 'source-unusable' };
        }
        if (plugin.sourceSha256 !== record.sourceSha256 || plugin.manifestSha256 !== record.manifestSha256) {
          return { status: 'refused', reason: 'source-digest-mismatch' };
        }
      }
      const next = await mutate(record, { plugin, index: current });
      if (next === null || next === undefined) return { status: 'unchanged', record };
      const nextVerdict = validateSharedRecord(next, paths);
      if (!nextVerdict.ok) return { status: 'refused', reason: nextVerdict.reason };
      const result = await publishSharedRecordUnlocked(paths, next, { preserveAnnotations: false });
      if (result.status === 'unchanged' || result.status === 'updated') return result;
    }
    return { status: 'conflict', reason: 'index-changed-concurrently' };
  } finally {
    await lock.release();
  }
}

/**
 * Revoke one supersession inside a single index lock. Unless another record in
 * the same profile still names the same replacement, the replacement is disabled
 * in that lock too; a separate index write followed by a separate revocation
 * write could otherwise be interleaved by an `enable` and leave both overlapping
 * plugins eligible again. When the replacement is shared, it stays enabled so
 * the other relationship keeps working; every relation must be revoked before
 * the replacement can be taken down. The lock only serializes each individual
 * revoke/enable operation — it does not prevent a later explicit `enable` from
 * re-enabling a replacement.
 */
export async function revokeSharedSupersession(paths, { oldId, profile, reason }) {
  if (!SHARED_CONSUMER_PROFILES.includes(profile)) throw new Error('profile must be acp or web');
  const lock = await acquirePublishLock(paths);
  try {
    const current = await readSharedIndex(paths);
    if (current.status === 'invalid' || current.status === 'unreadable') return { status: 'refused', reason: `index-${current.status}` };
    const record = current.records.find((row) => row.id === oldId);
    if (!record) return { status: 'refused', reason: 'record-not-published' };
    const marker = record.supersededBy?.[profile];
    if (!marker) return { status: 'unchanged', reason: 'no-supersession' };
    // A→B→C may only be unwound from the tail: revoking A→B directly would
    // re-enable A while C stays mounted, recreating exactly the overlap the
    // supersession removed.
    const replacement = current.records.find((row) => row.id === marker.recordId);
    if (replacement?.supersededBy?.[profile]) {
      return { status: 'refused', reason: 'revoke-chain-tail-first' };
    }
    // More than one record may yield to the same replacement. Disabling it here
    // would silently break those other relations, so only the marker of this
    // record is cleared and the shared replacement stays eligible.
    const replacementShared = current.records.some((row) => row.id !== oldId
      && row.supersededBy?.[profile]?.recordId === marker.recordId);
    const next = { ...record };
    const remaining = { ...record.supersededBy };
    delete remaining[profile];
    if (Object.keys(remaining).length === 0) delete next.supersededBy;
    else next.supersededBy = remaining;
    const verdict = validateSharedRecord(next, paths);
    if (!verdict.ok) return { status: 'refused', reason: verdict.reason };
    // Disable first. If clearing the marker failed, a retry still sees the
    // marker and re-runs the idempotent disable; reversing these two writes
    // would lose the marker and leave the replacement eligible forever. A
    // shared replacement is the exception: another relation still needs it.
    if (!replacementShared) {
      await setDisabledForProfileUnlocked(paths, { pluginId: marker.recordId, profile, disabled: true, reason });
    }
    const written = await publishSharedRecordUnlocked(paths, next, { preserveAnnotations: false });
    if (written.status !== 'updated' && written.status !== 'unchanged') return written;
    return replacementShared
      ? { status: written.status, marker, reason: 'replacement-shared', replacementDisabled: false }
      : { status: written.status, marker };
  } finally {
    await lock.release();
  }
}

function isDeepStrictEqualJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Merge a republish onto an existing record instead of replacing it.
 *
 * The verified identity, source digest and stable proof are immutable. A
 * republish may add revalidation generations (after a host upgrade) and refresh
 * nothing else; the first publication time is kept so the record's origin stays
 * auditable.
 */
function mergeSharedRecord(existing, record, preserveAnnotations = true) {
  const revalidation = [...(Array.isArray(existing.revalidation) ? existing.revalidation : [])];
  for (const row of Array.isArray(record.revalidation) ? record.revalidation : []) {
    if (!revalidation.some((known) => isDeepStrictEqualJson(known, row))) revalidation.push(row);
  }
  // Keep the recorded verification time when the host identity did not change:
  // a plain republish of the same stable fact must be a byte-identical no-op,
  // and it must not overwrite a revalidation generation's host identity that was
  // adopted from real isolated-host evidence.
  const sameHost = isObject(existing.host) && isObject(record.host)
    && ['dsh', 'cordis', 'include', 'node'].every((key) => existing.host[key] === record.host[key]);
  const merged = {
    ...record,
    host: sameHost ? existing.host : record.host,
    publishedAt: typeof existing.publishedAt === 'string' ? existing.publishedAt : record.publishedAt,
    revalidation,
  };
  // A republish built from an older decision/sidecar that has no scope must not
  // erase a scope already verified on the published record. When the incoming
  // record carries a valid scope, its own value is used as before.
  if (record.evidenceScope === undefined && existing.evidenceScope !== undefined) {
    merged.evidenceScope = existing.evidenceScope;
  }
  // An ordinary republish rebuilds the record from the stable fact and carries
  // no operator annotations. Without this, a startup reconciliation racing a
  // manual approval silently drops the extra profile or a supersession.
  // A republish must never silently revoke an operator-approved profile, even
  // when the incoming record carries its original (narrower) shareTargets.
  if (Array.isArray(existing.approvedProfiles) && Array.isArray(merged.approvedProfiles)) {
    merged.approvedProfiles = [...new Set([...existing.approvedProfiles, ...merged.approvedProfiles])];
  }
  if (preserveAnnotations) {
    for (const key of ['approvalExtensions', 'supersededBy']) {
      if (record[key] === undefined && existing[key] !== undefined) merged[key] = existing[key];
    }
  }
  return merged;
}

/** True when the index changed after the consumer started. */
export function indexChangedSince(indexUpdatedAt, consumerState) {
  const observed = consumerState?.observedIndexUpdatedAt;
  if (!indexUpdatedAt || !observed) return false;
  return indexUpdatedAt !== observed;
}

// ---------------------------------------------------------------------------
// per-profile disable (operator revocation)
// ---------------------------------------------------------------------------

export async function readDisableState(paths) {
  const { disablePath } = sharingPaths(paths);
  let bytes;
  try {
    bytes = (await readFileAtMost(disablePath, SHARED_DOCUMENT_MAX_BYTES)).toString('utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent', entries: [] };
    return { status: 'unreadable', entries: [], error: sharedFailure(error, 'disable-state-unreadable') };
  }
  let value;
  try {
    value = JSON.parse(bytes);
  } catch {
    return { status: 'invalid', entries: [] };
  }
  if (!isObject(value) || value.schemaVersion !== SHARED_SCHEMA_VERSION
    || value.kind !== SHARED_DISABLE_KIND || !Array.isArray(value.entries)) {
    return { status: 'invalid', entries: [] };
  }
  // A structurally valid table with even one malformed entry is unknown state:
  // filtering it out would silently drop a revocation and let the operator
  // rewrite the table without it. Fail closed and preserve the file bytes.
  const valid = value.entries.every((entry) => isObject(entry)
    && SHARED_RECORD_ID.test(String(entry.pluginId ?? ''))
    && SHARED_CONSUMER_PROFILES.includes(entry.profile)
    && typeof entry.disabledAt === 'string');
  if (!valid) return { status: 'invalid', entries: [] };
  return { status: 'ok', entries: value.entries, updatedAt: value.updatedAt ?? null };
}

export function isDisabledForProfile(disableState, pluginId, profile) {
  return Array.isArray(disableState?.entries)
    && disableState.entries.some((entry) => entry.pluginId === pluginId && entry.profile === profile);
}

export async function setDisabledForProfile(paths, { pluginId, profile, disabled, reason = 'operator' } = {}) {
  if (!SHARED_RECORD_ID.test(String(pluginId ?? ''))) throw new Error('Shared plugin id is invalid');
  if (!SHARED_CONSUMER_PROFILES.includes(profile)) throw new Error('Only ACP and Web can be revoked');
  // A revocation is a safety control: two operators revoking different plugins
  // must not each rewrite the table from the snapshot they read first. The same
  // cross-process lock that serializes the index and consumer state CAS guards
  // this read-modify-write too; `writeFileAtomic` alone only prevents a torn
  // replacement, not a lost revocation.
  const lock = await acquirePublishLock(paths);
  try {
    return await setDisabledForProfileUnlocked(paths, { pluginId, profile, disabled, reason });
  } finally { await lock.release(); }
}

async function setDisabledForProfileUnlocked(paths, { pluginId, profile, disabled, reason }) {
  const current = await readDisableState(paths);
  // A read-modify-write of a revocation table this code cannot read would
  // rewrite it from an empty entry list, silently re-enabling every plugin the
  // operator revoked before. The file is unknown state: preserve it and let the
  // operator restore or deliberately remove it.
  if (current.status !== 'ok' && current.status !== 'absent') {
    throw new Error(`Shared plugin revocation table is ${current.status}; refusing to rewrite it from an unreadable state`);
  }
  const entries = (current.entries || []).filter((entry) => !(entry.pluginId === pluginId && entry.profile === profile));
  if (disabled) entries.push({ pluginId, profile, disabledAt: nowIso(), reason: boundedText(reason, 120) || 'operator' });
  const { disablePath } = sharingPaths(paths);
  const next = { schemaVersion: SHARED_SCHEMA_VERSION, kind: SHARED_DISABLE_KIND, updatedAt: nowIso(), entries };
  await writeFileAtomic(disablePath, `${JSON.stringify(next, null, 2)}\n`);
  return { ok: true, disabled, entries };
}

// ---------------------------------------------------------------------------
// consumer state (written only by a consumer entry)
// ---------------------------------------------------------------------------

export async function readConsumerState(paths, profile) {
  const out = sharingPaths(paths);
  const file = out.statePath(profile);
  let bytes;
  try {
    bytes = (await readFileAtMost(file, SHARED_DOCUMENT_MAX_BYTES)).toString('utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent', state: null };
    return { status: 'unreadable', state: null, error: sharedFailure(error, 'consumer-state-unreadable') };
  }
  let value;
  try {
    value = JSON.parse(bytes);
  } catch {
    return { status: 'invalid', state: null };
  }
  if (!isObject(value) || value.schemaVersion !== SHARED_SCHEMA_VERSION || value.kind !== SHARED_CONSUMER_KIND || value.profile !== profile || !Array.isArray(value.plugins)) {
    return { status: 'invalid', state: null };
  }
  return { status: 'ok', state: value };
}

/**
 * The activation rows a consumer state actually asserts. The state is
 * operator-adjacent JSON: `plugins` being an array does not make each entry a
 * row. Null, arrays and rows without a non-empty string id are not facts and
 * must never be dereferenced by read-only surfaces. Doctor and unified review
 * share this single definition so neither invents an activation from debris.
 */
export function consumerActivationRows(state) {
  const rows = state?.plugins;
  return Array.isArray(rows)
    ? rows.filter((row) => isObject(row) && typeof row.id === 'string' && row.id.length > 0)
    : [];
}

// Reuse the existing crash-safe cross-process lock for the short state CAS.
export async function claimConsumerSession(paths, profile, sessionId) {
  const lock = await acquirePublishLock(paths);
  try {
    const previous = await readConsumerState(paths, profile);
    // Never overwrite an unreadable or invalid consumer state with a fresh empty
    // document: that would destroy the last evidence of a crash or a concurrent
    // writer. The caller must surface the unreadable state instead.
    if (previous.status === "unreadable" || previous.status === "invalid") {
      throw new Error(`consumer state for ${profile} is ${previous.status}; refusing to overwrite it`);
    }
    const state = { ...(previous.state ?? consumerStateDocument({ profile })), sessionId };
    await writeConsumerStateUnlocked(paths, profile, state);
    return previous;
  } finally { await lock.release(); }
}

async function writeConsumerStateUnlocked(paths, profile, state) {
  const out = sharingPaths(paths);
  const file = out.statePath(profile);
  await writeFileAtomic(file, `${JSON.stringify(state, null, 2)}\n`);
  return file;
}

function consumerStateHasRow(state, pluginId) {
  const rows = state?.plugins;
  return Array.isArray(rows) ? rows.some((row) => Boolean(row) && row.id === pluginId) : false;
}

/**
 * Atomically clear a plugin's sticky failure.
 *
 * Clearing is a read-modify-write of the consumer state document, so the write
 * half must run under the publish lock: an unlocked rewrite would overwrite a
 * concurrent consumer start (or an operator reset) with the snapshot this call
 * read first, and `writeFileAtomic` only prevents a torn replacement, not a
 * lost update. That lock is still acquired *only* when this call can write.
 *
 * The guarantee this function makes is therefore bounded and stated exactly:
 * a reset with no matching activation row does not rewrite the consumer state
 * document and does not acquire the publish session lock. That is a narrower
 * claim than "writes no bytes at all": it covers the state document and the
 * lock, and it says nothing about filesystem bookkeeping another layer may do.
 *
 * The unlocked pre-read leaves a window, resolved conservatively in both
 * directions and never as a false success: a row written just after a pre-read
 * that found none is not cleared by this call (it returns `no-activation-row`
 * and does not skip the operator's next attempt), and a row removed between the
 * pre-read and the lock is caught by the in-lock re-read, which returns
 * `cleared: false` without touching the document. Giving up the write lock to
 * close that window is never an option — see the lost-update note above.
 */
export async function resetConsumerPluginState(paths, profile, pluginId) {
  // Pre-read without the lock: `absent` and "no activation row" are the common
  // no-op cases, and neither needs to serialize with writers to be reported.
  const probe = await readConsumerState(paths, profile);
  if (probe.status === 'absent') return { cleared: false, detail: 'no consumer state' };
  if (probe.status !== 'ok') throw new Error(`consumer state is ${probe.status}; refusing to rewrite it`);
  if (!consumerStateHasRow(probe.state, pluginId)) return { cleared: false, detail: 'no-activation-row' };

  const lock = await acquirePublishLock(paths);
  try {
    // Re-read and re-decide inside the lock; the pre-read only chose whether a
    // write was plausible.
    const current = await readConsumerState(paths, profile);
    if (current.status === 'absent') return { cleared: false, detail: 'no consumer state' };
    if (current.status !== 'ok') throw new Error(`consumer state is ${current.status}; refusing to rewrite it`);
    let cleared = 0;
    const plugins = (current.state.plugins ?? []).map((row) => {
      if (!row || row.id !== pluginId) return row;
      cleared += 1;
      return { id: row.id, status: 'pending-restart', reason: 'operator-reset', sourceSha256: row.sourceSha256 ?? null };
    });
    // Rewriting the document for a row that is not there would report a reset
    // that never happened and refresh `updatedAt` for no change.
    if (cleared === 0) return { cleared: false, detail: 'no-activation-row' };
    const next = { ...current.state, updatedAt: new Date().toISOString(), plugins };
    await writeConsumerStateUnlocked(paths, profile, next);
    return { cleared: true, rows: cleared };
  } finally {
    await lock.release();
  }
}

/** A late mount/dispose from an older host cannot replace the current report. */
export async function writeConsumerState(paths, profile, state, { sessionId } = {}) {
  const lock = await acquirePublishLock(paths);
  try {
    if (sessionId) {
      const current = await readConsumerState(paths, profile);
      if (current.state?.sessionId !== sessionId) return null;
    }
    return await writeConsumerStateUnlocked(paths, profile, state);
  } finally { await lock.release(); }
}

// Include setup runs before any published source executes. It is a host
// availability report, never evidence that each published plugin is broken.
// `include-refresh-failed` is recognized only to tolerate receipts written by
// earlier versions; new code reports `include-unavailable` instead and never
// produces the old reason. Plugin failures such as `plugin-apply-failed` stay
// sticky.
export function isConsumerHostFailure(row) {
  return row?.reason === 'include-unavailable' || row?.reason === 'include-refresh-failed';
}

/** Build the loopback-free state document a consumer writes after one start. */
export function consumerStateDocument({ profile, host, indexUpdatedAt, compositionPath, plugins }) {
  return {
    schemaVersion: SHARED_SCHEMA_VERSION,
    kind: SHARED_CONSUMER_KIND,
    profile,
    updatedAt: nowIso(),
    host: host ?? null,
    observedIndexUpdatedAt: indexUpdatedAt ?? null,
    compositionPath: compositionPath ?? null,
    plugins: Array.isArray(plugins) ? plugins : [],
  };
}

// ---------------------------------------------------------------------------
// compatibility decision (consumer)
// ---------------------------------------------------------------------------

/**
 * Decide whether one published record may be mounted in the current profile.
 *
 * Static checks run first and prove what can be proven without executing the
 * plugin: record integrity, source digest, approval, operator revocation, host
 * identity and required services/capabilities. A record that passes is mounted
 * through the official Include; the mount's fiber is then verified separately.
 * A record that fails is reported with a closed status and no part of the host
 * is touched, so one incompatible plugin can never affect another.
 */
export async function evaluateSharedRecord({
  paths,
  record,
  profile,
  host,
  capabilities,
  services = {},
  mountedModuleUrls = [],
  kernelEnabled = false,
  disableState = null,
  previousState = null,
  previousRowsById = null,
}) {
  const verdict = validateSharedRecord(record, paths);
  if (!verdict.ok) return { status: SHARED_STATUS.INVALID, reason: verdict.reason };
  // Operator revocation is a safety control, so its own state must fail closed:
  // a `disabled.json` that exists but cannot be read or parsed is unknown, not
  // "nothing is revoked". Mounting anything then could activate a plugin the
  // operator explicitly disabled; report the record as skipped instead.
  if (disableState?.status === 'invalid' || disableState?.status === 'unreadable') {
    return { status: SHARED_STATUS.INVALID, reason: `disable-state-${disableState.status}` };
  }
  // A profile that authored the publication normally mounts it through its own
  // Evolution kernel composition, so the consumer must stay out of the way.
  // That only applies while the kernel row is actually enabled here: a profile
  // whose kernel is disabled (or an isolated validation host that promotes
  // under a non-desktop profile) has no other mounter, and the consumer is the
  // correct one. This is decided from the loader entry's static `disabled`
  // state, so two entries initialising concurrently cannot race the decision.
  if (kernelEnabled && record.publisherProfile === profile) return { status: SHARED_STATUS.DISABLED, reason: 'publisher-profile' };
  const alreadyMounted = mountedModuleUrls.includes(record.moduleUrl);
  if (alreadyMounted) return { status: SHARED_STATUS.DISABLED, reason: 'already-mounted' };
  if (isDisabledForProfile(disableState, record.id, profile)) return { status: SHARED_STATUS.DISABLED, reason: 'operator-disabled' };
  if (!record.approvedProfiles.includes(profile)) return { status: SHARED_STATUS.UNNAPPROVED, reason: 'profile-not-approved' };
  let source;
  try {
    source = await readPromotedPlugin(paths, { pluginName: record.pluginName, moduleUrl: record.moduleUrl, entry: record.entry });
  } catch (error) {
    return { status: SHARED_STATUS.INVALID, reason: 'source-unusable', detail: sharedFailure(error, 'source-unusable') };
  }
  if (source.sourceSha256 !== record.sourceSha256) return { status: SHARED_STATUS.INVALID, reason: 'source-digest-mismatch' };
  if (source.manifestSha256 !== record.manifestSha256) return { status: SHARED_STATUS.INVALID, reason: 'manifest-digest-mismatch' };
  // Compatibility is per profile: a record revalidated on the ACP entry alone is
  // eligible there and stays pending here until its own evidence exists.
  const hostVerdict = hostCompatible(recordedHostForProfile(record, profile), host);
  if (!hostVerdict.ok) return { status: SHARED_STATUS.REVALIDATION, reason: hostVerdict.reason };
  const missingCapabilities = (record.requiredCapabilities || []).filter((name) => capabilities?.[name] !== true);
  if (missingCapabilities.length > 0) return { status: SHARED_STATUS.INCOMPATIBLE, reason: 'missing-host-capability', capabilities: missingCapabilities };
  const missingServices = (record.requiredServices || []).filter((name) => services.has?.(name) !== true);
  if (missingServices.length > 0) return { status: SHARED_STATUS.INCOMPATIBLE, reason: 'missing-service', services: missingServices };
  for (const [name, members] of Object.entries(record.serviceMembers || {})) {
    const missing = members.filter((member) => services.memberPresent?.(name, member) !== true);
    if (missing.length > 0) return { status: SHARED_STATUS.INCOMPATIBLE, reason: 'missing-service-member', service: name, members: missing };
  }
  // A previous start that failed for this exact source and host identity stays
  // failed until the operator resets it: retrying a proven failure on every boot
  // would be a production trial loop, not a verification.
  const previous = typeof previousRowsById?.get === 'function'
    ? previousRowsById.get(record.id)
    : consumerActivationRows(previousState).find((row) => row.id === record.id);
  if (previous?.status === SHARED_STATUS.FAILED
    && !isConsumerHostFailure(previous)
    && previous.sourceSha256 === record.sourceSha256
    && previous.hostDigest === hostDigest(host)) {
    return { status: SHARED_STATUS.FAILED, reason: previous.reason || 'previous-failure', sticky: true, previous };
  }
  return { status: 'eligible', reason: null, source };
}

export function hostDigest(host) {
  return sha256(JSON.stringify({ dsh: host?.dsh ?? null, cordis: host?.cordis ?? null, include: host?.include ?? null, node: host?.node ?? null }));
}

// ---------------------------------------------------------------------------
// consumer composition
// ---------------------------------------------------------------------------

/**
 * The exact Include entry list a consumer may mount: one row per eligible
 * record, named by its verified module URL. The caller writes this to the
 * consumer-owned composition file; the Desktop composition is never reused.
 */
export function consumerCompositionEntries(records) {
  const seen = new Set();
  const entries = [];
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    entries.push({ id: `shared-${record.id}`, name: record.moduleUrl });
  }
  return entries;
}

/**
 * Apply operator-authorized supersession within one index snapshot.
 *
 * `decisions` is the array of `{ record, decision }` pairs produced by
 * `evaluateSharedRecord` for every record in the index. A record yields to its
 * replacement only when all of the following hold in this same snapshot:
 *
 * - the profile is in the marker's scope;
 * - the named replacement is eligible (so a host upgrade that leaves it at
 *   `pending-revalidation` does not take the old plugin down with it);
 * - the replacement's bytes still match the digest the operator approved;
 * - the replacement is not itself superseded (no chain can hide both ends).
 *
 * Follow the chain to the furthest still-eligible version. The traversal
 * crosses `disabled` / `pending-revalidation` / `skipped-incompatible` and
 * other non-integrity ineligible intermediates — with A→B→C and operator-disabled
 * B, C is still the terminal and A must not come back as a second listener. It
 * stops at a `skipped-invalid`
 * hop (any integrity / record-invalid reason, including `source-digest-mismatch`),
 * because a broken record cannot carry a later version's approval. A broken
 * digest binding or a cycle suppresses nothing: a chain that reaches a cycle
 * does not fall back to a record inside it, and independent chains are still
 * applied. This is deliberately a pure function over one snapshot: the consumer
 * has already finished every mount decision before it runs, so two overlapping
 * post-execute policies can never both land in the composition.
 */
export function applySupersession(decisions, { profile } = {}) {
  const rows = Array.isArray(decisions) ? decisions : [];
  if (!SHARED_CONSUMER_PROFILES.includes(profile)) return rows;
  const eligibleById = new Map(rows
    .filter(({ decision }) => decision?.status === 'eligible')
    .map(({ record }) => [record?.id, record]));
  const allById = new Map(rows.map(({ record }) => [record?.id, record]));
  const decisionById = new Map(rows.map(({ record, decision }) => [record?.id, decision]));
  const nextOf = (record) => {
    const marker = record?.supersededBy?.[profile];
    if (!marker) return null;
    const next = allById.get(marker.recordId);
    if (!next || next.sourceSha256 !== marker.sourceSha256) return null;
    if (decisionById.get(next.id)?.status === SHARED_STATUS.INVALID) return null;
    return next;
  };
  const chainHasCycle = (start) => {
    const seen = new Set();
    let current = start;
    while (current) {
      if (seen.has(current.id)) return true;
      seen.add(current.id);
      current = nextOf(current);
    }
    return false;
  };
  const terminal = (record, seen = new Set()) => {
    if (!record || seen.has(record.id)) return null;
    seen.add(record.id);
    const self = eligibleById.has(record.id) ? record : null;
    const next = nextOf(record);
    return next ? (terminal(next, seen) ?? self) : self;
  };
  return rows.map(({ record, decision }) => {
    if (!record?.supersededBy?.[profile] || decision?.status !== 'eligible') return { record, decision };
    if (chainHasCycle(record)) return { record, decision };
    const end = terminal(record);
    if (!end || end.id === record.id) return { record, decision };
    return {
      record,
      decision: { status: SHARED_STATUS.DISABLED, reason: 'superseded-by', supersededBy: end.id },
    };
  });
}

// ---------------------------------------------------------------------------
// startup reconciliation (Desktop publisher)
// ---------------------------------------------------------------------------

const EVIDENCE_SUFFIX = '.evidence.json';

/**
 * Read the durable stable facts a publication may be rebuilt from.
 *
 * Only the stable evidence sidecars are scanned. Each sidecar is the record the
 * stable commit wrote next to `exp-<id>.md`; a candidate must carry a
 * `stableCommittedAt`, a committed `durable` identity and an explicit
 * non-empty `shareTargets` list. Anything else stays out of the index, so a
 * historical Desktop-only promotion is never auto-deployed.
 *
 * Selection is newest first and only reads sidecars that are not published
 * already (`publishedExperimentIds`), so the bounded read budget belongs to the
 * records that actually need republishing. Before this, the oldest 200 sidecar
 * names were read and then filtered, so on a store with more experiments a
 * recent stable commit whose index write was lost in a crash was never reached:
 * exactly the failure this reconciler exists for.
 */
export async function scanStableShareCandidates(paths, { maxRecords = 200, publishedExperimentIds = null } = {}) {
  if (!paths?.archiveDir) return [];
  let names;
  try {
    names = await fsp.readdir(paths.archiveDir);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const published = publishedExperimentIds instanceof Set
    ? publishedExperimentIds
    : new Set(Array.isArray(publishedExperimentIds) ? publishedExperimentIds : []);
  const candidates = [];
  // The read budget is still a budget: at most `maxRecords` sidecars are read
  // per pass. Skipping a sidecar whose experiment already has a record does not
  // spend it, and the newest names are read first, so the records that actually
  // need republishing stay inside the bound.
  const budget = Math.max(1, maxRecords);
  let reads = 0;
  // Experiment ids embed their creation time (`exp-<time36>-<seq36>-<hex>`), so
  // a descending name order reads the newest stable commits first.
  for (const name of names.filter((entry) => entry.endsWith(EVIDENCE_SUFFIX)).sort().reverse()) {
    if (reads >= budget || candidates.length >= budget) break;
    const experimentId = name.slice(0, -EVIDENCE_SUFFIX.length);
    if (!SHARED_EXPERIMENT_ID.test(experimentId)) continue;
    if (published.has(experimentId)) continue;
    reads += 1;
    let snapshot;
    try {
      snapshot = JSON.parse(await fsp.readFile(path.join(paths.archiveDir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!isObject(snapshot) || typeof snapshot.stableCommittedAt !== 'string' || snapshot.stableCommittedAt === '') continue;
    const shareTargets = Array.isArray(snapshot.shareTargets)
      ? snapshot.shareTargets.filter((profile) => SHARED_CONSUMER_PROFILES.includes(profile))
      : [];
    if (shareTargets.length === 0) continue;
    if (!isObject(snapshot.durable) || typeof snapshot.durable.rowId !== 'string') continue;
    candidates.push({
      experimentId,
      durable: snapshot.durable,
      shareTargets: [...new Set(shareTargets)],
      stableCommittedAt: snapshot.stableCommittedAt,
      canary: snapshot.canary ?? null,
      decision: isObject(snapshot.decision) ? snapshot.decision : null,
      // The verified publication identity captured at promotion time. A
      // candidate without it cannot be republished: a reconciler that adopted
      // its own current host or the current file bytes would turn a changed
      // source or an upgraded host into a "verified" record.
      publication: normalizePublication(snapshot.publication ?? snapshot.durable?.publication ?? null),
    });
  }
  return candidates;
}

/**
 * Publish every stable promotion whose durable evidence records an explicit
 * cross-entry approval but whose publication is missing (for example a crash
 * between the stable commit and the index write).
 *
 * Only durable stable facts are read: the evidence sidecar written by the
 * stable commit. Records are never created from an in-memory claim, and the
 * existing index is only extended, never rebuilt from scratch, so an operator
 * revocation or a revalidation generation is preserved.
 */
export async function reconcileSharedIndex({ paths, host, capabilities, maxRecords = 200 } = {}) {
  const current = await readSharedIndex(paths);
  if (current.status === 'invalid' || current.status === 'unreadable') {
    return { status: current.status, published: [], unchanged: 0, skipped: [] };
  }
  const publishedExperimentIds = new Set(current.records.map((row) => row.experimentId));
  const published = [];
  const skipped = [];
  // Sidecars for records already in the index are skipped without being read;
  // they are the "unchanged" stable facts of this reconcile pass.
  let unchanged = current.records.length;
  for (const candidate of await scanStableShareCandidates(paths, { maxRecords, publishedExperimentIds })) {
    try {
      if (!candidate.publication) {
        skipped.push({ id: candidate?.durable?.rowId ?? null, reason: 'no-verified-publication-identity' });
        continue;
      }
      const record = await buildSharedRecord({
        paths,
        requirePublication: true,
        experiment: {
          id: candidate.experimentId,
          state: 'stable',
          stableCommittedAt: candidate.stableCommittedAt,
          canary: candidate.canary,
          ...(candidate.decision ? { decision: candidate.decision } : {}),
        },
        durable: candidate.durable,
        journal: null,
        approvedProfiles: candidate.shareTargets,
        host,
        capabilities,
        source: {
          stableCommittedAt: candidate.stableCommittedAt,
          canary: candidate.canary,
          decision: candidate.decision,
          publication: candidate.publication,
        },
      });
      const known = current.records.some((row) => row.id === record.id && row.sourceSha256 === record.sourceSha256);
      if (known) { unchanged += 1; continue; }
      const result = await publishSharedRecord(paths, record);
      if (result.status === 'published' || result.status === 'updated') {
        published.push({ id: record.id, status: result.status });
        publishedExperimentIds.add(candidate.experimentId);
      }
      else if (result.status === 'unchanged') unchanged += 1;
      else skipped.push({ id: record.id, reason: result.reason || result.status });
    } catch (error) {
      skipped.push({ id: candidate?.durable?.rowId ?? null, reason: boundedText(error?.message || String(error), 160) || 'reconcile-failed' });
    }
  }
  return { status: 'ok', published, unchanged, skipped };
}

/** True when the index and the consumer state disagree about the last start. */
export function consumerNeedsRestart(indexUpdatedAt, state) {
  if (!indexUpdatedAt) return false;
  const observed = state?.observedIndexUpdatedAt;
  if (!observed) return true;
  return indexUpdatedAt !== observed;
}

/**
 * The single per-profile pending-restart rule, shared by the doctor and the
 * operator CLI. A consumer only needs a restart while it still has an approved
 * record to load, an active mount to drop, or an active mount whose profile was
 * revoked (revocation does not move the index timestamp). `consumerStates` maps
 * profile -> the decoded state document (not the `readConsumerState` envelope).
 */
export function pendingRestartDetails(indexUpdatedAt, records, consumerStates, disableEntries, disableStatus) {
  const rows = Array.isArray(records) ? records : [];
  const disabledByProfile = new Map();
  for (const entry of Array.isArray(disableEntries) ? disableEntries : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (!disabledByProfile.has(entry.profile)) disabledByProfile.set(entry.profile, new Set());
    disabledByProfile.get(entry.profile).add(entry.pluginId);
  }
  const isDisabled = (id, profile) => disabledByProfile.get(profile)?.has(id) ?? false;
  const revocationReadable = disableStatus === undefined || disableStatus === 'ok' || disableStatus === 'absent';
  const byId = new Map(rows.map((record) => [record?.id, record]));
  const details = [];
  for (const profile of SHARED_CONSUMER_PROFILES) {
    const state = consumerStates?.[profile];
    if (!state || typeof state !== 'object') continue;
    const activationRows = consumerActivationRows(state);
    const activeRows = activationRows.filter((row) => row.status === 'active');
    const operatorDisabled = revocationReadable
      ? new Set(activationRows
        .filter((row) => row.status === 'disabled' && row.reason === 'operator-disabled')
        .map((row) => row.id))
      : null;
    const eligible = rows.some((record) => Array.isArray(record?.approvedProfiles)
      && record.approvedProfiles.includes(profile) && !isDisabled(record.id, profile));
    const mounted = activeRows.some((row) => byId.get(row.id)?.approvedProfiles?.includes(profile));
    const mountedRevoked = activeRows.some((row) => isDisabled(row.id, profile));
    const restoredEligibility = revocationReadable && rows.some((record) => Array.isArray(record?.approvedProfiles)
      && record.approvedProfiles.includes(profile) && !isDisabled(record.id, profile)
      && operatorDisabled.has(record.id));
    // Both conditions can hold at once: a revoked plugin stays mounted while
    // the index moved on to its approved replacement. Report both reasons so
    // neither the unload nor the reload instruction is lost.
    if (mountedRevoked) details.push({ profile, reason: 'revoked-active-mount' });
    if (restoredEligibility) details.push({ profile, reason: 'eligibility-restored' });
    if ((eligible || mounted) && consumerNeedsRestart(indexUpdatedAt, state)) details.push({ profile, reason: 'index-stale' });
  }
  return details;
}

export function pendingRestartProfiles(indexUpdatedAt, records, consumerStates, disableEntries, disableStatus) {
  return [...new Set(pendingRestartDetails(indexUpdatedAt, records, consumerStates, disableEntries, disableStatus).map((row) => row.profile))];
}

/** One bounded restart instruction for every surface that reports the gap. */
export function consumerRestartGuidance(profiles) {
  if (!Array.isArray(profiles) || profiles.length === 0) return undefined;
  return `Restart the consumer profile(s) ${profiles.join(', ')} to load the current shared index (ACP: start a new session; Web: restart the entry). HMR stays off; a restart is the only way to unload an index that was already loaded.`;
}

/** The revocation case has a different reason and must not be called index lag. */
export function consumerRevocationGuidance(profiles) {
  if (!Array.isArray(profiles) || profiles.length === 0) return undefined;
  return `Restart the consumer profile(s) ${profiles.join(', ')} to unload a plugin that was revoked for that profile (ACP: start a new session; Web: restart the entry). HMR stays off; revocation alone cannot unload an already-mounted plugin.`;
}

/** Re-enabling a record does not rewrite the consumer's last-start receipt. */
export function consumerEligibilityGuidance(profiles) {
  if (!Array.isArray(profiles) || profiles.length === 0) return undefined;
  return `Restart the consumer profile(s) ${profiles.join(', ')} to load a plugin that is eligible again after operator enable (ACP: start a new session; Web: restart the entry). HMR stays off; the consumer only re-evaluates eligibility at start.`;
}

/**
 * Scan the publication index for records that are invalid, conflicting or were
 * verified on a different host than the one that owns this data root. The
 * doctor reports this; nothing here mutates state.
 */
export async function inspectSharedIndex({ paths } = {}) {
  const index = await readSharedIndex(paths);
  const disable = await readDisableState(paths);
  return { index, disable };
}
