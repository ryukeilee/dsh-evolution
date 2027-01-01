/**
 * Lightweight cross-entry consumer for Desktop-published, verified plugins.
 *
 * The ACP and Web profiles must be able to use a plugin that the Desktop
 * profile promoted to stable, without running the Evolution kernel in those
 * profiles: no orchestrator, no Trial/Canary state machine, no domain storage,
 * no tools and no model calls. This entry is the whole consumer:
 *
 * 1. Read the publication index the Desktop publisher wrote under the shared
 *    `$DSH_HOME` data root. The index and its records are owned by
 *    `lib/promoted-sharing.js`; nothing here promotes, retries a failed plugin,
 *    writes a journal, a canary record or the Desktop composition.
 * 2. Ask that module whether each record may be mounted in this profile. The
 *    decision covers record integrity, verified source bytes, explicit
 *    cross-entry approval, per-profile operator revocation, exact host identity,
 *    required services and the capabilities this live context actually proved.
 * 3. Mount only the eligible rows through the official Include adapter
 *    (`mountIncludeTree` from `lib/promotion-include.js`), into a consumer-owned
 *    composition file, and verify every row on the live tree: public resolve,
 *    module URL, enabled row, active Fiber, injected services bound in the
 *    entry's own scope, and a settled `Fiber.await()`.
 * 4. Write an activation record to `shared-plugins/consumers/<profile>.json`.
 *    That file is this profile's own report; it can never become a Desktop
 *    promotion fact.
 *
 * The entry is inert outside the consumer profiles: Desktop mounts promoted
 * plugins through its own `promoted.cordis.yml`, and an unknown profile must
 * mount nothing.
 *
 * This module deliberately imports only the sharing contract, the official
 * Include helper and the documented Cordis lifecycle readers. It must not pull
 * in `lib/orchestrator.js` or `lib/diagnostics.js` (they carry the kernel), and
 * it must not grow a second registry, polling or background work. Startup
 * retries are bounded and joined by the entry lifecycle.
 */
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fiberIsActive, fiberIsShuttingDown, readToolCatalogue, toolCatalogueApi, withToolCatalogueCapability } from './cordis-compat.js';
import { mountIncludeTree } from './promotion-include.js';
import { detectHostIdentity } from './runtime-versions.js';
import {
  collectConsumerSessionGarbage,
  consumerSessionFileNames,
  removeConsumerSessionLease,
  writeConsumerSessionLease,
} from './promoted-consumer-gc.js';
import {
  SHARED_CONSUMER_PROFILES,
  SHARED_STATUS,
  applySupersession,
  captureHostFacts,
  claimConsumerSession,
  completeHostFacts,
  hostFactsComplete,
  isConsumerHostFailure,
  consumerActivationRows,
  consumerCompositionEntries,
  consumerStateDocument,
  evaluateSharedRecord,
  hostDigest,
  probeSharedCapabilities,
  readDisableState,
  readSharedIndex,
  sharedFailure,
  sharingPaths,
  writeConsumerState,
} from './promoted-sharing.js';

export const name = 'dsh-evolution-promoted-consumer';
export const inject = ['tools'];

/**
 * The data root shared with the Desktop publisher and the Evolution kernel.
 *
 * This is a local copy of the `dataRoot` half of
 * `diagnostics.resolveEvolutionPaths()` on purpose: importing the diagnostics
 * module would pull the kernel into a bundle entry that must stay lightweight.
 * The path test asserts equality against the diagnostics resolver, so the two
 * cannot drift.
 */
export function resolveConsumerDataRoot({ dshHome, dataRoot } = {}) {
  const home = path.resolve(dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  return path.resolve(dataRoot || path.join(home, 'storages', 'evolution'));
}

/** The booted profile, resolved exactly like `lib/index.js` does. */
export function resolveConsumerProfile(ctx, config = {}) {
  let fromContext;
  try {
    fromContext = typeof ctx?.get === 'function' ? ctx.get('profileContext')?.name : undefined;
  } catch {
    fromContext = undefined;
  }
  // The booted profile is the authoritative fact: `profileContext` names the
  // profile the host actually composed. `DSH_PROFILE` is only a fallback for
  // hosts without that service, because a driving session can export its own
  // profile name into the environment of an unrelated boot.
  const profile = config.profile || fromContext || process.env.DSH_PROFILE || null;
  return typeof profile === 'string' && profile.trim() !== '' ? profile.trim() : null;
}

function consumerError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Whether this session can still publish a report about the profile.
 *
 * A consumer publishes from `apply()` while its own fiber is still LOADING, so
 * the fiber's ACTIVE state is not the test. What matters is whether the path to the
 * root is being torn down: Cordis clears a fiber's `uid` before running its
 * effect disposers, and a host shutdown brings the ancestor fibers to UNLOADING
 * before this entry's disposer is reached. A mount or probe result observed in
 * that window is an artefact of the teardown — a cancelled startup — not a fact
 * about the profile, so the session keeps the inherited report instead of
 * publishing rows that would overwrite a live session's activation.
 */
function contextCannotPublish(ctx) {
  try {
    return fiberIsShuttingDown(ctx?.fiber)
      || fiberIsShuttingDown(ctx?.fiber?.parent?.fiber)
      || fiberIsShuttingDown(ctx?.root?.fiber);
  } catch {
    return false;
  }
}

/** One atomic consumer-composition write: temp file then rename in place. */
async function writeCompositionAtomic(file, content) {
  const directory = path.dirname(file);
  await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = path.join(directory, `.consumer-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    const handle = await fsp.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rename(temp, file);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * An entry list is valid YAML as JSON, and it is the exact shape the official
 * Include parses. Writing JSON keeps the consumer composition deterministic.
 */
function compositionText(entries) {
  return `${JSON.stringify(Array.isArray(entries) ? entries : [], null, 2)}\n`;
}

/** Module URLs already mounted by the profile's own loader tree. */
function loaderModuleUrls(ctx) {
  const urls = [];
  try {
    const loader = typeof ctx?.get === 'function' ? ctx.get('loader') : null;
    if (typeof loader?.entries !== 'function') return urls;
    for (const entry of loader.entries()) {
      // A disabled row is not mounted, so it cannot be a duplicate instance.
      if (entry?.disabled === true) continue;
      const url = entry?.options?.name;
      if (typeof url === 'string' && url !== '') urls.push(url);
    }
  } catch {
    // An unreadable loader is reported as "nothing known to be mounted"; the
    // per-record verification below still has to prove every mount.
  }
  return urls;
}

/**
 * Whether the Evolution kernel is enabled in this profile's loader tree.
 *
 * A record published by this profile is only a conflict when the kernel that
 * published it is actually mounted: a host can act as both publisher and
 * consumer role, and when the kernel row is disabled nothing else would ever
 * mount its published plugins. The static `entry.disabled` getter is used
 * deliberately: sibling entries initialize concurrently, so a fiber-activation
 * check would race the kernel's own startup.
 */
function kernelEnabledHere(ctx) {
  try {
    const loader = typeof ctx?.get === 'function' ? ctx.get('loader') : null;
    if (typeof loader?.entries !== 'function') return false;
    for (const entry of loader.entries()) {
      const options = entry?.options ?? {};
      const isKernel = options.id === 'evolution-orchestrator' || options.name === 'dsh-evolution';
      if (isKernel && entry.disabled !== true) return true;
    }
  } catch {
    // An unreadable loader means no kernel can be proven; the per-record
    // checks still gate every mount.
  }
  return false;
}

/** Live service availability in the consumer's own context. */
function serviceProbe(ctx) {
  const read = (service) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(service) : null;
    } catch {
      return null;
    }
  };
  return {
    has: (service) => {
      const impl = read(service);
      return impl !== null && impl !== undefined;
    },
    memberPresent: (service, member) => {
      const impl = read(service);
      if (impl === null || impl === undefined) return false;
      try {
        return member in impl;
      } catch {
        return false;
      }
    },
  };
}

/** The official `pluginPackages.packageOf` reader, or undefined when absent. */
function hostPackageReader(ctx) {
  try {
    const packages = typeof ctx?.get === 'function' ? ctx.get('pluginPackages') : null;
    if (typeof packages?.packageOf === 'function') return packages.packageOf.bind(packages);
  } catch {
    // Host facts stay null, which makes records unverifiable instead of assumed.
  }
  return undefined;
}

/**
 * Verify one eligible row on the live official Include tree.
 *
 * This is the consumer's own verification, not the Desktop kernel's: it only
 * accepts a row that the public resolver returns and that carries the exact
 * recorded module URL, is not disabled, has an active Fiber whose `inject`
 * services are all bound in its own scope, and whose `Fiber.await()` settled.
 * A rejected `await()` is the plugin's own startup failure.
 */
async function verifyConsumerEntry(adapter, rowId, record) {
  const entry = adapter.resolveEntry(rowId);
  if (!entry) throw consumerError('E_CONSUMER_ENTRY_MISSING', `consumer entry is missing: ${rowId}`);
  if (entry.options?.name !== record.moduleUrl) throw consumerError('E_CONSUMER_MODULE_MISMATCH', `consumer entry module URL does not match: ${rowId}`);
  if (entry.disabled) throw consumerError('E_CONSUMER_ENTRY_DISABLED', `consumer entry is disabled: ${rowId}`);
  const fiber = entry.fiber;
  if (!fiber) throw consumerError('E_CONSUMER_FIBER_MISSING', `consumer entry has no fiber: ${rowId}`);
  if (typeof fiber.await === 'function') {
    try {
      await fiber.await();
    } catch (error) {
      throw consumerError('E_CONSUMER_PLUGIN_APPLY_FAILED', `consumer plugin apply failed: ${rowId}: ${error?.message || error}`);
    }
  }
  if (!fiberIsActive(fiber)) throw consumerError('E_CONSUMER_FIBER_INACTIVE', `consumer entry fiber is not active: ${rowId}`);
  const missing = Object.keys(fiber.inject || {}).filter((service) => {
    try {
      return !fiber.ctx.get(service);
    } catch {
      return true;
    }
  });
  if (missing.length > 0) throw consumerError('E_CONSUMER_MISSING_DEPENDENCY', `consumer entry is missing bound services: ${missing.join(', ')}`);
  return fiber;
}

/**
 * Tool names currently registered on the host, read through the one catalogue
 * protocol this bundle owns: `getAll()` on 0.3.0-rc.1, `schemas()` on the hosts
 * before it.
 *
 * `null` means the host publishes no catalogue method at all. That is not "no
 * tools are registered" — an empty set is exactly what an unreleased tool
 * surface also looks like — so every caller below treats it as an unprovable
 * observation instead of a proof.
 *
 * The same `null` covers a host that publishes a method nobody can read (a
 * closed registry, a non-array result, a definition the projection refuses):
 * presence is not readability, and a failed read is not an empty catalogue.
 *
 * `ctx.get('tools')` is preferred because a packaged entry can expose no typed
 * member; the reader falls back to `ctx.tools` and to whichever object really
 * publishes a catalogue method.
 */
function toolNames(ctx) {
  try {
    const { tools } = readToolCatalogue(ctx);
    const names = new Set();
    for (const tool of tools) names.add(tool.name);
    return names;
  } catch {
    return null;
  }
}

/**
 * Record tools that appeared in a narrow window around our own mount/refresh.
 *
 * A global "anything registered after session construction" baseline would
 * also capture an independent host plugin that registered a tool in that
 * window; treating its still-live tool as our leftover would block a healthy
 * predecessor from ever being restored. Comparing the registry immediately
 * before and after our own lifecycle steps attributes only tools that appeared
 * while our subtree was being installed.
 *
 * Returns `false` when the tools visible after the step are unreadable, or when
 * the pre-step baseline is missing so the window cannot be attributed: a window
 * that was never observed is a different fact from a window with no new tools,
 * and the former is recorded on the session so the release proof is not claimed.
 */
function captureNewTools(ctx, before, session) {
  const current = toolNames(ctx);
  if (current === null) {
    // The read failed. On a host that publishes a catalogue method this is an
    // unobserved window, not an empty one: whatever registered while the
    // catalogue was unreadable can never be attributed to our subtree, so the
    // release proof must stay unavailable even if the catalogue answers again
    // later. Without this the tool stays out of `ownedTools` and a later
    // readable catalogue filters it away, turning "we could not look" into "we
    // left nothing behind".
    //
    // Presence is read here rather than from `session.hostCatalogueApi`: that
    // field is `undefined` until the baseline is captured, and a host that
    // publishes no method at all keeps its existing answer (`[]` for the window,
    // with `toolsRegistry: false` refusing a tools-injecting record first).
    if (toolCatalogueApi(ctx) !== null) session.toolSurfaceUnobservable = true;
    return false;
  }
  if (!(before instanceof Set)) {
    session.toolSurfaceUnobservable = true;
    return false;
  }
  for (const name of current) {
    if (!before.has(name)) session.ownedTools.add(name);
  }
  return true;
}

/**
 * Owned tool names still registered after disposal. A throwing effect disposer
 * leaves such a leftover even though the Fiber and public resolver both look
 * released. An independent host tool was never added to `owned`, so it cannot
 * masquerade as a leftover of our old tree.
 *
 * - an array: the live catalogue was read, and these names are still on it;
 * - `null`: the catalogue is unreadable now, so the proof is unavailable —
 *   never "nothing was left". That covers a read that failed after being
 *   readable earlier, and equally a host that publishes a method it cannot
 *   answer through;
 * - `[]`: this host publishes no catalogue method at all and never did, so no
 *   tool-surface evidence exists for this window. Nothing was attributable and
 *   nothing is claimed; such a host reports `toolsRegistry: false`, so the
 *   consumer cannot mount a tools-injecting record on it in the first place.
 *   This branch is decided by the catalogue method recorded when the baseline
 *   was captured, not by re-guessing at proof time: "the host has no method" is
 *   a fact of that session, while "the read failed just now" is not.
 */
function toolSurfaceLeftovers(ctx, session) {
  const after = toolNames(ctx);
  if (after !== null) return [...session.ownedTools].filter(name => after.has(name)).sort();
  return session.hostCatalogueApi === null ? [] : null;
}

/**
 * Deep equality for entry lists with a visited-pair map, so a recursive YAML
 * alias cannot throw. The intended list is plain data; a live list with a
 * cycle can never be the same tree, but that must be reported as a mismatch
 * instead of throwing and skipping the release proof for a mixed tree.
 */
function sameEntryValue(a, b, seen = new WeakMap()) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (seen.get(a) === b) return true;
  seen.set(a, b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) {
      if (!sameEntryValue(a[index], b[index], seen)) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let index = 0; index < aKeys.length; index += 1) {
    if (aKeys[index] !== bKeys[index]) return false;
    if (!sameEntryValue(a[aKeys[index]], b[bKeys[index]], seen)) return false;
  }
  return true;
}

/**
 * Officially dispose a tree we refused to trust, then prove it really left.
 *
 * A rejected tree is not allowed to stay mounted merely because its mismatch
 * was detected: that would leave both chain versions callable. As with a
 * released old tree, disposal resolving is not proof — a throwing effect
 * disposer can keep our tool registered — so the tool surface is checked again
 * and an unproven tree is kept for the host's own disposal retry.
 */
async function releaseRejectedTree(ctx, adapter, session) {
  const failures = [];
  try {
    await adapter.dispose();
  } catch (error) {
    failures.push(error);
  }
  const leftovers = toolSurfaceLeftovers(ctx, session);
  if (leftovers === null || session.toolSurfaceUnobservable) {
    failures.push(consumerError('E_CONSUMER_TOOL_SURFACE_UNVERIFIABLE',
      'this host exposes no readable tool catalogue for this window, so the rejected subtree release cannot be proven'));
  } else if (leftovers.length > 0) {
    failures.push(consumerError('E_CONSUMER_TOOL_SURFACE_NOT_RELEASED',
      `rejected Include subtree still has live tool registrations: ${leftovers.join(', ')}`));
  }
  return { released: failures.length === 0, leftovers, failures };
}

/**
 * Whether the official Include child really loaded the exact entry list the
 * caller intended. A null result means the adapter exposes no public live-list
 * reader (an injected test seam), so per-row verification is the only proof.
 * Any read/comparison failure is treated as a mismatch so the caller releases
 * the tree rather than reporting rows over a list it could not prove.
 */
function liveTreeMatches(adapter, expectedEntries) {
  if (typeof adapter?.liveEntries !== 'function') return null;
  try {
    const live = adapter.liveEntries();
    if (!Array.isArray(live)) return false;
    return sameEntryValue(live, expectedEntries);
  } catch {
    return false;
  }
}

/**
 * Prove an old Include subtree really unloaded before a fallback rebuild mounts
 * a second one over the same profile.
 *
 * `adapter.dispose()` resolving is not proof that every child disposer ran: a
 * row can stay online and a second subtree would then register the same plugin
 * twice. Three independent signals are required — no tool the old tree
 * registered is still on the live registry, every fiber captured from the old
 * tree has left ACTIVE, and the old resolver no longer serves any row it
 * evaluated. A resolver that throws is itself proof of teardown (the official
 * adapter drops its row lookup when the Include child disposes).
 */
function oldIncludeReleased(adapter, mounted, rowIds, { toolLeftovers = [] } = {}) {
  // `null` means the tool surface could not be read at all, which is not a
  // release proof either way.
  if (toolLeftovers === null || toolLeftovers.length > 0) return false;
  for (const { fiber } of mounted.values()) {
    if (fiberIsActive(fiber)) return false;
  }
  for (const rowId of rowIds) {
    let entry;
    try {
      entry = adapter.resolveEntry(rowId);
    } catch {
      // A disposed resolver cannot serve a live row; count it as released.
      continue;
    }
    if (entry) return false;
  }
  return true;
}

function invalidRow(invalid, host) {
  return {
    id: typeof invalid?.id === 'string' ? invalid.id : null,
    status: SHARED_STATUS.INVALID,
    reason: typeof invalid?.reason === 'string' && invalid.reason !== '' ? invalid.reason : 'index-invalid',
    sourceSha256: null,
    hostDigest: hostDigest(host),
    activatedAt: null,
    errorCode: null,
    errorName: null,
    errorDigest: null,
  };
}

function decisionRow(record, decision, host, { activatedAt = null } = {}) {
  if (decision?.sticky && decision.previous) return { ...decision.previous };
  const failure = sharedFailure(decision?.error, decision?.reason || 'consumer-error');
  return {
    id: record.id,
    status: decision?.status ?? SHARED_STATUS.FAILED,
    reason: decision?.reason ?? null,
    sourceSha256: typeof record.sourceSha256 === 'string' ? record.sourceSha256 : null,
    hostDigest: hostDigest(host),
    activatedAt,
    errorCode: decision?.error ? failure.errorCode : null,
    errorName: decision?.error ? failure.errorName : null,
    errorDigest: decision?.error ? failure.errorDigest : null,
  };
}

/**
 * The mount/dispose lifecycle without the bundle entry wiring.
 *
 * `mountInclude` is a seam for tests and for hosts that provide the official
 * Include differently; the default is the real official mounting helper. The
 * session owns exactly one Include child and one consumer composition per
 * profile, and it never throws from `glue` code paths that the host must
 * survive (the bundle `apply()` catches, and disposal records failures).
 */
export function createConsumerSession({
  ctx,
  config = {},
  profile,
  paths,
  mountInclude = mountIncludeTree,
  detectHost = detectHostIdentity,
  now = () => new Date().toISOString(),
  // Test-only seams for the startup GC. Production callers pass nothing, so
  // the real clock, host identity, process liveness and filesystem apply.
  gc = {},
} = {}) {
  if (!ctx) throw new Error('Promoted consumer session requires a context');
  if (!SHARED_CONSUMER_PROFILES.includes(profile)) throw new Error(`Promoted consumer profile is not a consumer profile: ${String(profile)}`);
  const dataRoot = resolveConsumerDataRoot(config);
  const resolvedPaths = paths ?? {
    ...sharingPaths({ dataRoot }),
    // The same in-place `promoted/` root the Desktop publisher wrote to; the
    // sharing contract re-hashes these bytes before every activation.
    pluginRoot: path.join(dataRoot, 'promoted'),
  };
  const sessionId = crypto.randomUUID();
  const compositionPath = resolvedPaths.compositionPath(profile).replace(/\.cordis\.yml$/, `.${sessionId}.cordis.yml`);
  const leasePath = path.join(resolvedPaths.consumersDir, consumerSessionFileNames(profile, sessionId).lease);

  const session = {
    profile,
    sessionId,
    paths: resolvedPaths,
    compositionPath,
    /** The per-session liveness lease, written before this session's composition. */
    leasePath,
    leaseWritten: false,
    /** Result of the one bounded startup collection, for tests and operators. */
    gcResult: null,
    adapter: null,
    host: null,
    indexUpdatedAt: null,
    rows: [],
    lastState: null,
    /** The report this session inherited before it claimed the profile. */
    previousState: null,
    stateWritten: false,
    disposed: false,
    disposeResult: null,
    /** A fallback disposal that left plugin tools registered on the live registry. */
    unreleasedOldTree: false,
    /**
     * Host tool names captured just before our first Include mount. Tools
     * already registered then are not ours; anything added afterwards that
     * survives disposal is. Captured in `mountOnce`, not here, so the window
     * between construction and our own mount cannot turn another entry's
     * registrations into "our" tools. Null until that mount begins. Kept for
     * diagnostics: the release proof now uses the narrower `ownedTools` set.
     */
    hostBaselineTools: null,
    /**
     * The catalogue method this host published when the baseline was captured,
     * or `null` when it published none. Recorded once, at the same moment as
     * `hostBaselineTools`, so the release proof can tell "this host has no
     * tool-surface evidence to give" from "the read failed". Undefined until
     * that capture; an uncaptured session proves nothing either way.
     */
    hostCatalogueApi: undefined,
    /** Tools that appeared while our own Include subtree was installed. */
    ownedTools: new Set(),
    /**
     * Whether the tool-surface window could be attributed at all. The catalogue
     * method may be absent for the whole host (`toolNames` returns null) or the
     * pre-mount baseline may be unreadable; either way the release proof below
     * is unavailable and is reported as such instead of as a clean surface.
     */
    toolSurfaceUnobservable: false,
    /** Live rows captured for disposal: record id -> { rowId, fiber, record }. */
    mounted: new Map(),
    /**
     * Bounded `{ name, code }` projection of the failures the last disposal ran
     * into. Diagnostic only: the persisted proof stays `{ released, entries }`,
     * and this never changes a report.
     */
    disposeFailures: [],
  };

  const writeState = async (plugins, indexUpdatedAt) => {
    // A startup that is already being torn down must not publish: the rows it
    // computed describe the teardown (a dead Include, empty capability or
    // service probes), and replacing a live session's activation report with
    // them is the misreport this consumer exists to avoid.
    if (session.disposed || contextCannotPublish(ctx)) return null;
    const document = consumerStateDocument({
      profile,
      host: session.host,
      indexUpdatedAt,
      compositionPath,
      plugins,
    });
    document.sessionId = sessionId;
    session.lastState = document;
    const written = await writeConsumerState(resolvedPaths, profile, document, { sessionId });
    if (written) session.stateWritten = true;
    return written ? document : null;
  };

  const failedRows = (index, reason, error) => {
    const failure = sharedFailure(error, reason);
    const rows = index.records.map((record) => ({
      id: record.id,
      status: SHARED_STATUS.FAILED,
      reason,
      sourceSha256: typeof record.sourceSha256 === 'string' ? record.sourceSha256 : null,
      hostDigest: hostDigest(session.host),
      activatedAt: null,
      errorCode: failure.errorCode,
      errorName: failure.errorName,
      errorDigest: failure.errorDigest,
    }));
    rows.push(...index.invalid.map((row) => invalidRow(row, session.host)));
    return rows;
  };

  /**
   * Two-phase mount.
   *
   * Phase A: mount the official Include over an empty consumer composition and
   * record the loader capabilities it really reached. Phase B: evaluate every
   * published record against that live capability set, write only the eligible
   * rows, refresh, then verify each row individually. A record that fails any
   * step is reported and never blocks the others.
   */
  let mounting;
  function mount() {
    if (session.disposed) return Promise.resolve(session);
    return mounting ??= mountOnce();
  }

  /**
   * Mount one official Include subtree over this session's composition.
   *
   * Only the official lifecycle error with proven child cleanup may retry:
   * neither a plugin source nor a fallback subtree has been loaded into the
   * new child yet. A session that can no longer publish returns null instead
   * of a tree, so neither the initial mount nor a fallback rebuild may report
   * a tree that was cancelled during startup.
   */
  async function mountIncludeWithRetry() {
    for (let attempt = 0; ; attempt += 1) {
      if (session.disposed || contextCannotPublish(ctx)) return null;
      try {
        return await mountInclude(ctx, { path: compositionPath, initial: [] });
      } catch (error) {
        if (error?.code !== 'INACTIVE_EFFECT' || error?.consumerRetrySafe !== true || attempt >= 2) {
          // A cancelled startup is not a host failure; do not publish a report
          // that would replace a live session's activation.
          if (error?.code === 'INACTIVE_EFFECT' && contextCannotPublish(ctx)) return null;
          throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
      }
    }
  }

  async function mountOnce() {
    const previous = await claimConsumerSession(resolvedPaths, profile, sessionId);
    session.previousState = previous.state ?? null;
    // Cancellation before evaluation must not erase inherited plugin failures.
    // Prior active rows are not activation proof for this new host. Project
    // every previous activation row once, first-wins by id, so each record's
    // evaluation and fallback does not rescan the whole previous state.
    const previousRows = consumerActivationRows(previous.state);
    const previousRowsById = new Map();
    for (const row of previousRows) {
      if (!previousRowsById.has(row.id)) previousRowsById.set(row.id, row);
    }
    session.rows = previousRows.filter(row => row.status === SHARED_STATUS.FAILED);
    // The lease is written before the composition, so every composition this
    // session creates is protected by a live pid from the first byte onwards.
    // A lease write failure is diagnostic only: the session still mounts, and
    // its composition merely falls back to the legacy 24h window.
    try {
      await writeConsumerSessionLease({
        consumersDir: resolvedPaths.consumersDir,
        profile,
        sessionId,
      });
      session.leaseWritten = true;
    } catch (error) {
      session.leaseFailure = sharedFailure(error, 'consumer-lease-write-failed');
    }
    const captured = captureHostFacts({
      packageOf: hostPackageReader(ctx),
      profile,
      baseUrl: typeof ctx?.baseUrl === 'string' ? ctx.baseUrl : undefined,
    });
    // A packaged ACP/Web entry can boot without the official package service.
    // Fall back to the exact process/package identity (the same reader the
    // review and doctor use) so a real host is not reported as a version
    // mismatch for every published record. Only unproven fields may be filled.
    let detected = null;
    if (!hostFactsComplete(captured)) {
      try { detected = detectHost(); } catch { detected = null; }
    }
    session.host = completeHostFacts(captured, detected);
    const index = await readSharedIndex(resolvedPaths);
    const disableState = await readDisableState(resolvedPaths);
    session.indexUpdatedAt = index.updatedAt ?? null;

    let adapter;
    try {
      // The consumer composition is derived state: start from an empty list so
      // rows no longer published or now revoked are never mounted with stale
      // entries. The file is ours, per profile, written atomically.
      await writeCompositionAtomic(compositionPath, compositionText([]));
      // Capture the host tool surface as late as possible: after our own empty
      // composition is on disk, immediately before the first Include mount.
      // This narrows the suspicious window to the mount call itself; it still
      // assumes no other entry registers tools at that same moment (a residual
      // race we cannot prove absent), but a tool registered between session
      // construction and startup is no longer attributed to our subtree.
      session.hostBaselineTools = toolNames(ctx);
      // Record which catalogue method the host publishes while the baseline is
      // being captured: the release proof must not re-guess this later, when a
      // failed read would otherwise look like a host that never had a method.
      session.hostCatalogueApi = toolCatalogueApi(ctx);
      adapter = await mountIncludeWithRetry();
      if (!adapter) return session;
    } catch (error) {
      session.rows = failedRows(index, 'include-unavailable', error).map(row => {
        const prior = previousRowsById.get(row.id);
        return prior?.status === SHARED_STATUS.FAILED && !isConsumerHostFailure(prior)
          && prior.sourceSha256 === row.sourceSha256 && prior.hostDigest === row.hostDigest ? prior : row;
      });
      if ((index.status === 'invalid' || index.status === 'unreadable') && index.invalid.length === 0) {
        session.rows.push(invalidRow({ id: null, reason: `index-${index.status}` }, session.host));
      }
      await writeState(session.rows, session.indexUpdatedAt);
      return session;
    }
    session.adapter = adapter;
    if (session.disposed) return session;
    // A capability probe failure must not abort the report: no proven capability
    // means every record is skipped as incompatible, which is the honest result
    // and is still written to the consumer state.
    let capabilities = null;
    try {
      capabilities = withToolCatalogueCapability(
        probeSharedCapabilities({ ctx, includeCapabilities: adapter.capabilities }),
        ctx,
      );
    } catch {
      capabilities = null;
    }
    const services = serviceProbe(ctx);
    const mountedModuleUrls = loaderModuleUrls(ctx);
    const kernelEnabled = kernelEnabledHere(ctx);
    const evaluated = [];
    for (const record of index.records) {
      let decision;
      try {
        decision = await evaluateSharedRecord({
          paths: resolvedPaths,
          record,
          profile,
          host: session.host,
          capabilities,
          services,
          mountedModuleUrls,
          disableState,
          previousState: previous.state,
          previousRowsById,
          kernelEnabled,
        });
      } catch (error) {
        decision = { status: SHARED_STATUS.FAILED, reason: 'evaluation-failed', error };
      }
      if (decision?.status === 'eligible') mountedModuleUrls.push(record.moduleUrl);
      evaluated.push({ record, decision });
    }
    // Supersession is resolved only after every record was evaluated, so a
    // replacement that is itself ineligible cannot leave the profile with no
    // working plugin. The composition is written once from the result.
    const decisions = applySupersession(evaluated, { profile });

    const eligible = decisions.filter(({ decision }) => decision?.status === 'eligible');
    const rows = decisions
      .filter(({ decision }) => decision?.status !== 'eligible')
      .map(({ record, decision }) => decisionRow(record, decision, session.host));
    const rowById = new Map(rows.map((row) => [row.id, row]));
    // A rejected tree is a host fact for every row we meant to install. It
    // must be reported as include-unavailable (non-sticky), never left as
    // not-evaluated: the latter would be treated as a sticky plugin failure on
    // the next start and permanently skip an otherwise healthy version.
    const markEligibleHostFailure = (error) => {
      const failure = sharedFailure(error, 'include-unavailable');
      for (const { record } of eligible) {
        rowById.set(record.id, {
          id: record.id,
          status: SHARED_STATUS.FAILED,
          reason: 'include-unavailable',
          sourceSha256: typeof record.sourceSha256 === 'string' ? record.sourceSha256 : null,
          hostDigest: hostDigest(session.host),
          activatedAt: null,
          errorCode: failure.errorCode,
          errorName: failure.errorName,
          errorDigest: failure.errorDigest,
        });
      }
    };

    const intendedEntries = consumerCompositionEntries(eligible.map(({ record }) => record));
    let refreshed = false;
    let treeRejected = false;
    const beforeRefresh = toolNames(ctx);
    try {
      await writeCompositionAtomic(compositionPath, compositionText(intendedEntries));
      await adapter.refresh();
      // Attribute this tree's tools before any rejection is decided: the
      // release proof below must know which names belong to this subtree.
      captureNewTools(ctx, beforeRefresh, session);
      // Per-row checks only prove the rows we expected are present. An extra
      // row left by another writer would still be mounted; the live entry list
      // must match the intended list exactly before any row is reported active.
      treeRejected = liveTreeMatches(adapter, intendedEntries) === false;
      refreshed = !treeRejected;
    } catch (error) {
      // A refresh that reports failure is still a live tree. If another writer
      // left a mixed list behind it, the same exact-list check must run here
      // too; otherwise the error path would keep both versions callable.
      if (liveTreeMatches(adapter, intendedEntries) === false) treeRejected = true;
      // The first Include refresh is a host availability fact, not proof that
      // the published source is broken. It shares the non-sticky reason with a
      // missing Include, so the eligible rows are retried on the next start
      // instead of being skipped forever as a sticky plugin failure.
      markEligibleHostFailure(error);
    } finally {
      captureNewTools(ctx, beforeRefresh, session);
    }

    if (treeRejected) {
      // The mixed tree must not stay mounted while rows are reported as
      // unavailable. Release it with the same proof used for a normal tree;
      // if the proof fails, keep it for the host's disposal retry.
      markEligibleHostFailure(consumerError('E_CONSUMER_INCLUDE_TREE_NOT_SETTLED',
        'Include tree did not load the intended entries'));
      const release = await releaseRejectedTree(ctx, adapter, session);
      session.adapter = release.released ? null : adapter;
      if (!release.released) session.unreleasedOldTree = true;
    }

    if (refreshed) {
      // A failed refresh already replaced every eligible row above; only a
      // settled tree allows a per-row verification.
      for (const { record } of eligible) {
        const rowId = `shared-${record.id}`;
        const activeAt = now();
        const beforeVerify = toolNames(ctx);
        try {
          const fiber = await verifyConsumerEntry(adapter, rowId, record);
          session.mounted.set(record.id, { rowId, fiber, record });
          rowById.set(record.id, {
            id: record.id,
            status: SHARED_STATUS.ACTIVE,
            reason: null,
            sourceSha256: record.sourceSha256,
            hostDigest: hostDigest(session.host),
            activatedAt: activeAt,
            errorCode: null,
            errorName: null,
            errorDigest: null,
          });
        } catch (error) {
          // Only the plugin's own apply failure is a sticky, per-plugin fact.
          // A missing/mismatched/disabled entry or fiber is a transient defect
          // of the live tree, not proof that the published source is broken:
          // report it non-sticky so the next healthy start retries the row.
          const reason = error?.code === 'E_CONSUMER_PLUGIN_APPLY_FAILED'
            ? 'plugin-apply-failed'
            : 'include-unavailable';
          rowById.set(record.id, decisionRow(record, { status: SHARED_STATUS.FAILED, reason, error }, session.host));
        } finally {
          captureNewTools(ctx, beforeVerify, session);
        }
      }

      // Static eligibility cannot prove a plugin will apply. If a replacement
      // failed on the live tree, restore the record it superseded in this same
      // start instead of waiting for another restart; the replacement keeps its
      // failure receipt so the operator can still see why the switch did not land.
      const failed = new Set(eligible
        .filter(({ record }) => rowById.get(record.id)?.status === SHARED_STATUS.FAILED)
        .map(({ record }) => record.id));
      // Only the failure path needs the original decision per record. Build
      // the object-identity index once from the same decisions snapshot instead
      // of scanning it for every evaluated record.
      let originalById = null;
      if (failed.size > 0) {
        const decisionByRecord = new Map();
        for (const row of decisions) {
          if (!decisionByRecord.has(row.record)) decisionByRecord.set(row.record, row);
        }
        originalById = new Map(evaluated.map(({ record }) => [record.id, decisionByRecord.get(record)?.decision]));
      }
      const restored = new Map();
      // Walk back one generation at a time: C fails → try B → try A. Each pass
      // rebuilds the official Include subtree from the intended composition.
      // A freshly mounted subtree contains exactly the intended rows, so a
      // failed or superseded version can never survive the fallback and no
      // "settled tree" or live-entry heuristic is needed.
      for (let pass = 0; pass <= evaluated.length && failed.size > 0; pass += 1) {
        const reEvaluated = evaluated.map(({ record, decision }) => ({
          record,
          decision: failed.has(record.id) ? { status: SHARED_STATUS.FAILED, reason: 'plugin-apply-failed' } : decision,
        }));
        const after = applySupersession(reEvaluated, { profile });
        const candidates = [];
        for (const { record, decision } of after) {
          const original = originalById.get(record.id);
          if (decision?.status !== 'eligible' || !original || original.reason !== 'superseded-by'
            || !failed.has(original.supersededBy) || restored.has(record.id) || failed.has(record.id)) continue;
          // The first evaluation marked this record eligible before suppression,
          // so its URL is in the "already mounted" set even though it never was.
          const mountedAt = mountedModuleUrls.indexOf(record.moduleUrl);
          if (mountedAt >= 0) mountedModuleUrls.splice(mountedAt, 1);
          let fallback;
          try {
            fallback = await evaluateSharedRecord({
              paths: resolvedPaths,
              record,
              profile,
              host: session.host,
              capabilities,
              services,
              mountedModuleUrls,
              disableState,
              previousState: previous.state,
              previousRowsById,
              kernelEnabled,
            });
          } catch {
            fallback = null;
          }
          if (fallback?.status === 'eligible') candidates.push(record);
          else failed.add(record.id);
        }
        if (candidates.length === 0) break;
        const surviving = eligible
          .filter(({ record }) => !failed.has(record.id))
          .map(({ record }) => record);
        const intended = [...surviving, ...restored.values(), ...candidates];
        // Rebuild instead of refreshing: dispose the old Include child, prove
        // it released every row, then write the intended composition and mount
        // a fresh subtree. The order is load-bearing: the old child's disposer
        // can flush the composition it was mounted from back to disk, so a
        // write before disposal would be overwritten by that flush. And a
        // disposer that returns without releasing a row would let the new
        // subtree register the same plugin twice, so the release proof gates
        // both the write and the mount.
        let oldReleased = false;
        let rebuildError = null;
        let toolLeftovers = [];
        try {
          await adapter.dispose();
          // Only tools observed while our subtree was installed count as our
          // leftovers; an independent host tool is not proof of a live row.
          // An unattributable window (no catalogue method, no baseline) makes
          // that half of the proof unavailable, never satisfied.
          toolLeftovers = session.toolSurfaceUnobservable ? null : toolSurfaceLeftovers(ctx, session);
          oldReleased = oldIncludeReleased(
            adapter,
            session.mounted,
            evaluated.map(({ record }) => `shared-${record.id}`),
            { toolLeftovers },
          );
        } catch (error) {
          rebuildError = error;
        }
        if (!oldReleased) session.unreleasedOldTree = true;
        if (oldReleased) {
          // The old subtree is provably gone. Stop pointing at it before
          // mounting the new tree, so a failed/null rebuild never leaves a
          // stale adapter behind.
          session.adapter = null;
          session.mounted.clear();
          try {
            const intendedEntries = consumerCompositionEntries(intended);
            await writeCompositionAtomic(compositionPath, compositionText(intendedEntries));
            const beforeMount = toolNames(ctx);
            let rebuilt;
            try {
              rebuilt = await mountIncludeWithRetry();
              if (!rebuilt) return session;
              captureNewTools(ctx, beforeMount, session);
              if (liveTreeMatches(rebuilt, intendedEntries) === false) {
                // The new child read a stale list. Dispose it with a release
                // proof before failing closed, so no extra version stays
                // online and an unproven tree is kept for a disposal retry.
                const release = await releaseRejectedTree(ctx, rebuilt, session);
                if (!release.released) {
                  adapter = rebuilt;
                  session.adapter = rebuilt;
                  session.unreleasedOldTree = true;
                }
                rebuildError ??= consumerError('E_CONSUMER_INCLUDE_TREE_NOT_SETTLED',
                  'rebuilt Include subtree did not load the intended entries');
              } else {
                adapter = rebuilt;
                session.adapter = adapter;
              }
            } finally {
              captureNewTools(ctx, beforeMount, session);
            }
          } catch (error) {
            rebuildError = error;
          }
        } else if (!rebuildError) {
          // dispose() returned, but a plugin tool is still registered, a
          // captured fiber is still active or an old row still resolves. Fail
          // closed without a second subtree. The old adapter and fibers stay on
          // the session so the host's own dispose() can retry them and report
          // an unreleased tree honestly.
          rebuildError = consumerError('E_CONSUMER_OLD_TREE_NOT_RELEASED',
            toolLeftovers === null
              ? 'the old Include subtree release cannot be proven: this host exposes no tool catalogue method'
              : toolLeftovers.length > 0
                ? `old Include subtree still has live tool registrations after disposal: ${toolLeftovers.join(', ')}`
                : 'old Include subtree still has live rows after disposal');
        }
        if (rebuildError) {
          // No intended row is mounted on a failed rebuild. Report the host
          // fact non-sticky for every row we meant to install, keep the
          // already-recorded plugin failures, and stop this start's fallback
          // instead of claiming an active tree that does not exist. Only a
          // proven-released old tree has had its adapter/fibers cleared above;
          // an unreleased one is deliberately kept for a later disposal retry.
          const failure = sharedFailure(rebuildError, 'include-unavailable');
          for (const record of intended) {
            rowById.set(record.id, {
              id: record.id,
              status: SHARED_STATUS.FAILED,
              reason: 'include-unavailable',
              sourceSha256: typeof record.sourceSha256 === 'string' ? record.sourceSha256 : null,
              hostDigest: hostDigest(session.host),
              activatedAt: null,
              errorCode: failure.errorCode,
              errorName: failure.errorName,
              errorDigest: failure.errorDigest,
            });
          }
          break;
        }
        // Verify the whole new tree, not just the candidate: a surviving row
        // can fail to apply too, and then its own predecessor must be walked
        // back on the next pass. Only a plugin's own apply failure is sticky;
        // a missing/disabled/failed entry is a host-level, non-sticky fact.
        for (const record of intended) {
          const rowId = `shared-${record.id}`;
          const beforeVerify = toolNames(ctx);
          try {
            const fiber = await verifyConsumerEntry(adapter, rowId, record);
            session.mounted.set(record.id, { rowId, fiber, record });
            if (candidates.includes(record)) restored.set(record.id, record);
            rowById.set(record.id, {
              id: record.id, status: SHARED_STATUS.ACTIVE, reason: null,
              sourceSha256: record.sourceSha256, hostDigest: hostDigest(session.host), activatedAt: now(),
              errorCode: null, errorName: null, errorDigest: null,
            });
          } catch (error) {
            if (error?.code === 'E_CONSUMER_PLUGIN_APPLY_FAILED') {
              // A row that actually failed to apply is a per-record fact,
              // whether it is the candidate being tried or a surviving row
              // the rebuilt tree installed: drop its mount and let the next
              // pass walk back to the record it superseded.
              failed.add(record.id);
              restored.delete(record.id);
              session.mounted.delete(record.id);
              rowById.set(record.id, decisionRow(record, { status: SHARED_STATUS.FAILED, reason: 'plugin-apply-failed', error }, session.host));
            } else {
              // A host-level defect is still non-sticky, but the row cannot be
              // reinstalled on the same tree next pass. Exclude it from this
              // round's composition so the chain can walk back further; a
              // missing Fiber must not spin the rebuild on the same version.
              failed.add(record.id);
              restored.delete(record.id);
              session.mounted.delete(record.id);
              rowById.set(record.id, decisionRow(record, { status: SHARED_STATUS.FAILED, reason: 'include-unavailable', error }, session.host));
            }
          } finally {
            captureNewTools(ctx, beforeVerify, session);
          }
        }
      }
    }

    // Report one row per index record, in index order, then the invalid ones.
    // A record that was never a mount candidate keeps its evaluated status.
    session.rows = [
      ...index.records.map((record) => rowById.get(record.id) ?? decisionRow(record, { status: SHARED_STATUS.FAILED, reason: 'not-evaluated' }, session.host)),
      ...index.invalid.map((row) => invalidRow(row, session.host)),
    ];
    if ((index.status === 'invalid' || index.status === 'unreadable') && index.invalid.length === 0) {
      session.rows.push(invalidRow({ id: null, reason: `index-${index.status}` }, session.host));
    }
    await writeState(session.rows, session.indexUpdatedAt);
    return session;
  }

  /**
   * Official disposal: dispose the Include child Fiber (which owns every mounted
   * row), await each captured row's Fiber, then write the consumer state again
   * with the disposal proof. Nothing here throws: a disposal failure is a fact
   * the state file records, not a reason to fail the host's shutdown.
   */
  let disposing;
  function dispose() {
    return disposing ??= disposeOnce();
  }
  async function disposeOnce() {
    session.disposed = true;
    await mounting?.catch(() => {});
    const captured = [...session.mounted.values()];
    const failures = [];
    // Cordis can log a throwing effect disposer and still resolve the child's
    // dispose, leaving our tool registered with no fiber/row evidence. The
    // tool surface is the proof that cannot be faked by a cleared uid or a
    // dropped resolver entry; it is scoped to tools captured while our own
    // subtree was installed, not to every tool the host may have registered.
    if (session.adapter) {
      try {
        await session.adapter.dispose();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const { rowId, fiber } of captured) {
      try {
        if (typeof fiber?.await === 'function') await fiber.await();
        if (fiber && fiber.uid !== null) failures.push(consumerError('E_CONSUMER_FIBER_NOT_RELEASED', `consumer entry fiber was not released: ${rowId}`));
      } catch (error) {
        failures.push(error);
      }
    }
    if (session.adapter) {
      const leftovers = toolSurfaceLeftovers(ctx, session);
      if (leftovers === null || session.toolSurfaceUnobservable) {
        session.unreleasedOldTree = true;
        failures.push(consumerError('E_CONSUMER_TOOL_SURFACE_UNVERIFIABLE',
          'this host exposes no readable tool catalogue for this window, so the tool-surface release cannot be proven'));
      } else if (leftovers.length > 0) {
        session.unreleasedOldTree = true;
        failures.push(consumerError('E_CONSUMER_TOOL_SURFACE_NOT_RELEASED',
          `consumer entry tools still registered after disposal: ${leftovers.join(', ')}`));
      }
    }
    const result = { released: failures.length === 0, entries: captured.length };
    session.disposeFailures = failures.map((failure) => ({
      name: typeof failure?.name === 'string' ? failure.name : 'Error',
      code: typeof failure?.code === 'string' ? failure.code : null,
    }));
    session.disposeResult = result;
    // A session that never published its own report (it was disposed during
    // startup, or its own context went inactive before evaluation) must not
    // replace the profile's last published report with an empty or failed one.
    // It only records its own disposal proof on the inherited facts, and keeps
    // the previous owner's session id so that report can still be updated by
    // the host that actually published it.
    const inherited = session.lastState === null ? session.previousState : null;
    const base = session.lastState ?? inherited ?? consumerStateDocument({
      profile,
      host: session.host,
      indexUpdatedAt: session.indexUpdatedAt,
      compositionPath,
      plugins: session.rows,
    });
    const owner = session.lastState === null && typeof inherited?.sessionId === 'string'
      ? inherited.sessionId
      : sessionId;
    try {
      session.lastState = { ...base, sessionId: owner, disposedAt: now(), disposal: { ...result } };
      await writeConsumerState(resolvedPaths, profile, session.lastState, { sessionId });
    } catch (error) {
      session.disposeResult = { ...result, stateWriteFailure: sharedFailure(error, 'consumer-state-write-failed') };
    }
    if (result.released) await fsp.rm(compositionPath, { force: true }).catch(() => {});
    // The lease belongs to this session, not to the release proof: it goes away
    // with the session even when cleanup was unproven. A composition kept after
    // an unproven release therefore becomes a no-lease file and is subject to
    // the legacy time window; that is the intended boundary, not a liveness
    // signal for the (already ended) session. Failure is diagnostic only.
    try {
      await removeConsumerSessionLease({ consumersDir: resolvedPaths.consumersDir, profile, sessionId });
    } catch (error) {
      session.leaseRemovalFailure = sharedFailure(error, 'consumer-lease-remove-failed');
    }
    return session.disposeResult;
  }

  /**
   * One bounded collection after mount. This never changes the activation
   * report or the disposal result; a failure is only a contained warning.
   */
  async function collectStaleSessions() {
    if (session.disposed) return null;
    let result;
    try {
      result = await collectConsumerSessionGarbage({
        consumersDir: resolvedPaths.consumersDir,
        profile,
        ...gc,
      });
    } catch (error) {
      // The collector contains its own failures; this only guards an injected
      // seam that misbehaves. The shape stays closed for the warning below.
      // An unexpected injected failure is not a filesystem code; keep the
      // failure vocabulary closed instead of echoing an arbitrary error.code.
      result = { status: 'unavailable', failures: [{ name: 'collect', code: 'other' }] };
    }
    session.gcResult = result;
    if (result?.status !== 'ok' || (Array.isArray(result?.failures) && result.failures.length > 0)) {
      warnConsumerGc(ctx, result);
    }
    return result;
  }

  return { mount, dispose, collectStaleSessions, session };
}

/**
 * Bundle entry.
 *
 * Inert outside the consumer profiles and never throws: a profile that opted
 * into this entry must survive an unreadable index, an unavailable Include or a
 * failing promoted plugin. The activation record is the report; the host boot
 * is not the place to fail.
 */
export async function apply(ctx, config = {}) {
  let session;
  try {
    const profile = resolveConsumerProfile(ctx, config);
    if (!SHARED_CONSUMER_PROFILES.includes(profile)) return;
    const created = createConsumerSession({ ctx, config, profile });
    session = created.session;
    ctx.effect(() => () => created.dispose(), 'promoted-consumer');
    await created.mount();
    // Startup-only, after mount: the session's own lease and composition are
    // already live and protected from this pass. GC failures are contained.
    await created.collectStaleSessions();
  } catch (error) {
    // The consumer is inert by contract on any unexpected failure. When the
    // state file could not be written, the only remaining diagnosis is one
    // contained, redacted warning: no thrown value, no raw plugin text.
    if (!session?.stateWritten) warnConsumerStartup(ctx, error);
  }
}

/**
 * One contained warning for a consumer that failed before writing its state.
 *
 * The invariant-8 logger boundary: a host logger that throws or returns a
 * rejected promise must not turn a failed startup into a second failure or an
 * unhandled rejection. Only the closed reason vocabulary, the host error code
 * and a digest cross this boundary, never the plugin's own text.
 */
function warnConsumerStartup(ctx, error) {
  try {
    const failure = sharedFailure(error, 'consumer-startup');
    const label = failure.errorCode || failure.errorName || 'unknown';
    containedWarn(ctx, '[evolution] promoted consumer unavailable (%s, digest %s)', label, failure.errorDigest || 'none');
  } catch {
    // Logging is advisory; the host boot must not depend on it.
  }
}

/**
 * One contained GC warning: closed labels and counts only. Paths, lease bytes
 * and raw error text never cross the logger boundary. The format string and
 * argument positions are fixed so operators can match a small vocabulary.
 */
function warnConsumerGc(ctx, result) {
  try {
    const status = typeof result?.status === 'string' && /^[a-z-]{1,32}$/.test(result.status) ? result.status : 'unavailable';
    const count = (value) => Number.isSafeInteger(value) && value >= 0 ? String(value) : '0';
    const firstFailure = Array.isArray(result?.failures) && result.failures.length > 0 ? result.failures[0] : null;
    const code = typeof firstFailure?.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(firstFailure.code)
      ? firstFailure.code
      : 'none';
    containedWarn(
      ctx,
      '[evolution] promoted consumer gc (%s, status %s, removed %s/%s, kept %s, failures %s, code %s)',
      'consumer-session-gc',
      status,
      count(result?.removedCompositions),
      count(result?.removedLeases),
      count(result?.kept?.live),
      count(result?.failures?.length),
      code,
    );
  } catch {
    // Logging is advisory; a throwing logger must not change the boot result.
  }
}

/** The non-throwing logger boundary shared by startup and GC warnings. */
function containedWarn(ctx, format, ...args) {
  try {
    const logger = ctx?.logger;
    const warn = typeof logger?.warn === 'function' ? logger.warn.bind(logger) : null;
    if (!warn) return;
    Promise.resolve(warn(format, ...args)).catch(() => {});
  } catch {
    // A host logger that throws or returns a rejected promise must not escape.
  }
}
