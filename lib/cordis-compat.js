// Contract classification and readers for every Cordis / official-Include
// surface this bundle touches.
//
// This module is the single source of truth for that list: the runtime readers
// (`lib/orchestrator.js`, `lib/promotion-include.js`) and the doctor
// (`lib/diagnostics.js`) consume the same table, so the report can never claim
// a different dependency set than the code actually uses.
//
// Classification is taken from the shipped packages, not from guesswork. The
// classification was made against the first verified baseline and re-checked
// against the second (see COMPATIBILITY.md for the matrix):
//
//   public       an exported member with a documented contract in the package
//                that ships it (`@deepseek-ai/cordis` 4.0.4,
//                `@deepseek-ai/cordis-plugin-loader` 1.0.5,
//                `@deepseek-ai/cordis-plugin-include` 1.0.9).
//   undocumented a public runtime property with no documented contract, so its
//                shape may change without a major version bump.
//   private      underscore-prefixed and treated as special by the package
//                itself (cordis `isSpecialProperty` skips every `_`-prefixed
//                property when resolving context members), i.e. internal by the
//                owning package's own rule.
//
// Every entry records the public replacement that is actually used when one
// exists. An entry without a replacement is kept and reported, so an upgrade
// review knows exactly which surface can break and what the plugin degrades to.
//
// This module deliberately imports NOTHING from the host packages. The doctor
// entry point (`scripts/doctor.mjs`) runs in a plugin-only profile where host
// packages are not on plain Node's resolution path, so a top-level host import
// here would break diagnostics — the same reason `js-yaml` ships as a bundle
// dependency. Host values are therefore either handed in by the running bundle
// (`registerIsolateKey`, called from `lib/index.js`, which the host loads with
// host resolution available) or derived from a contract that needs no import.

export const SURFACE_PUBLIC = 'public';
export const SURFACE_UNDOCUMENTED = 'undocumented';
export const SURFACE_PRIVATE = 'private';

/**
 * The entry-YAML codec bindings `@deepseek-ai/cordis-plugin-include` publishes.
 *
 * The package renamed this surface across the supported range: `<= 1.1.0`
 * exports the js-yaml `entryListSchema` (`ENTRY_LIST_SCHEMA`) and no
 * parse/serialize function, while `1.2.0` removed `entryListSchema` in favour of
 * the `parseEntryYaml()` / `stringifyEntryYaml()` pair (`PARSE_ENTRY_YAML`).
 * Neither name may be imported statically across the range, so
 * `lib/promotion-include.js` resolves the binding at mount time and records the
 * value selected here; the vocabulary lives in this table so the reader and the
 * surface probe cannot drift apart.
 */
export const INCLUDE_ENTRY_YAML_CODEC = Object.freeze({
  ENTRY_LIST_SCHEMA: '1.1',
  PARSE_ENTRY_YAML: '1.2',
});

const isObject = (value) => typeof value === 'object' && value !== null;

/**
 * The isolation-map symbol, i.e. Cordis' `Context.isolate`.
 *
 * `Context.isolate` is documented as "symbol key of the isolation map", but the
 * static itself lives in a package this module must not import (see above).
 * Cordis builds that static as `Symbol.for('cordis.isolate')`, so the key is a
 * global registry entry that is identical in every module instance — the
 * running host hands over the authoritative value anyway via
 * `registerIsolateKey(Context.isolate)`.
 *
 * The assumption is asserted in `test/cordis-compat.test.mjs` against the real
 * package. If a future cordis stopped using a registered symbol, the public
 * path simply stops resolving and `serviceImpl()` falls back to the private
 * `_getImpl()` — reported as such by `serviceImplSource()` — rather than
 * silently reporting every service as unbound.
 */
let isolateKey = Symbol.for('cordis.isolate');

/** Adopt the live host's `Context.isolate` value; called from `lib/index.js`. */
export function registerIsolateKey(key) {
  if (typeof key === 'symbol') isolateKey = key;
}

/** The isolate symbol currently in use (for evidence, never for guessing). */
export function currentIsolateKey() {
  return isolateKey;
}

/** The isolation map of `ctx`, or null when this host exposes no such map. */
function isolateMap(ctx) {
  if (!isObject(ctx?.reflect?.store)) return null;
  const map = ctx[isolateKey];
  return isObject(map) ? map : null;
}

/**
 * Public resolution of a bound service implementation.
 *
 * `ReflectService.store` is documented as "service implementations, keyed by
 * isolation label" and `Impl` documents `fiber` as "the fiber that provided the
 * service (owns its lifetime)"; the isolation map is the documented
 * `Context.isolate` member. Together they are exactly what the private
 * `ReflectService._getImpl(name, false)` computes, including the isolation
 * lookup, without depending on a `_`-prefixed method.
 */
export function publicServiceImplPath(ctx) {
  return isolateMap(ctx) !== null;
}

/** Resolve the bound implementation record; proof callers propagate lookup errors. */
export function serviceImpl(ctx, name, { throwOnError = false } = {}) {
  const map = isolateMap(ctx);
  if (map) {
    const key = map[name];
    if (!key) return undefined;
    // The public path is authoritative when it is present: a declaration with
    // no bound implementation in this scope must stay unbound, exactly like
    // `_getImpl(name, false)` returns undefined.
    return ctx.reflect.store[key];
  }
  const lookup = ctx?.reflect?._getImpl;
  if (typeof lookup !== 'function') return undefined;
  try {
    return lookup.call(ctx.reflect, name, false);
  } catch (error) {
    if (throwOnError) throw error;
    return undefined;
  }
}

/** Which resolution path `serviceImpl()` uses on this host. */
export function serviceImplSource(ctx) {
  if (publicServiceImplPath(ctx)) return 'public: ctx.reflect.store + Context.isolate';
  if (typeof ctx?.reflect?._getImpl === 'function') return 'private fallback: ctx.reflect._getImpl';
  return 'unavailable';
}

/**
 * Whether a Cordis fiber is in `FiberState.ACTIVE`.
 *
 * `FiberState` is a `const enum`, so it is erased from the published runtime
 * and its numeric values cannot be imported. The numeric literal is therefore
 * never trusted; the documented public lifecycle fields are used instead:
 *
 *   `uid`     "unique id within the registry; 0 for the root fiber, `null` once
 *             disposed"
 *   `store`   "snapshot of required service implementations while loaded;
 *             `undefined` otherwise"
 *   `committed` replaces `store` in Cordis 4.1.
 *   `inertia` "the in-flight load/unload transition, if one is currently
 *             running"
 *
 * `store` alone is not enough: `_reload()` publishes the snapshot before the
 * plugin body runs, so a LOADING fiber also has a store. Requiring the absence
 * of `inertia` excludes that window. Verified equal to `state === 2` for
 * PENDING, LOADING, ACTIVE, FAILED, DISPOSED and UNLOADING in
 * `test/cordis-compat.test.mjs`, which asserts the equivalence against the real
 * package so a future renumbering is caught here instead of silently accepted.
 */
export function fiberIsActive(fiber) {
  if (!fiber) return false;
  if (fiber.uid === null || fiber.uid === undefined) return false;
  if (("committed" in fiber ? fiber.committed : fiber.store) === undefined) return false;
  return fiber.inertia === undefined;
}

/**
 * `FiberState.UNLOADING`: the state a fiber enters before its effect disposers
 * run. Same `const enum` caveat as `FIBER_STATE_ACTIVE` above: the numeric
 * value is stated here as the thing under test and asserted against the real
 * package in `test/cordis-compat.test.mjs`.
 */
export const FIBER_STATE_UNLOADING = 5;

/**
 * Whether a fiber can no longer take effects because it is being torn down.
 *
 * This answers a different question than `fiberIsActive()`: a plugin publishes
 * from `apply()` while its own fiber is still LOADING, so the ACTIVE state is
 * never true at that point. `uid` is cleared when the fiber's own disposer
 * starts, and `state` reaches UNLOADING before the host runs an entry group's
 * effect disposers, so a startup still in flight sees `true` here and knows its
 * own report describes the teardown rather than the profile.
 */
export function fiberIsShuttingDown(fiber) {
  if (!fiber) return false;
  if (fiber.uid === null || fiber.uid === undefined) return true;
  return fiber.state === FIBER_STATE_UNLOADING;
}

/**
 * The Cordis / loader / Include surfaces this bundle reads.
 *
 * `probe` reports whether the surface is answerable on a live context;
 * `required` marks the surfaces whose absence degrades correctness (the doctor
 * reports those as `degraded`), while advisory surfaces only reduce detail.
 */
export const SURFACES = Object.freeze([
  {
    api: 'ctx.agentPresets.resolve()/mount() + agents.create({ setup })',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/dsh-agent-preset-registry + @deepseek-ai/dsh-agent',
    contract: 'Exported AgentPresetRegistry.resolve/mount and CreateAgentOptions.setup; same pre-publication preset composition as the official session controller',
    reads: 'default preset identity and its official tool scope for a Desktop workload owner',
    replacement: null,
    required: false,
    probe: (ctx) => typeof ctx?.get?.('agentPresets')?.resolve === 'function' && typeof ctx?.get?.('agentPresets')?.mount === 'function' && typeof ctx?.agents?.create === 'function',
    count: null,
  },
  {
    api: 'ctx.registry.values() (components)',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/cordis',
    contract: 'RegistryService.values() — "Iterate the registered plugin runtimes"; Context.registry is a documented member',
    reads: 'live plugin runtimes and their fibers (component inventory)',
    replacement: null,
    required: true,
    probe: (ctx) => typeof ctx?.registry?.values === 'function',
    count: (ctx) => { try { return [...ctx.registry.values()].length; } catch { return null; } },
  },
  {
    api: 'ctx.reflect.props (service declarations)',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/cordis',
    contract: 'ReflectService.props — "Declared context properties (services and accessors), by name"; exported Property type',
    reads: 'which service names are declared, and whether each is a service or an accessor',
    replacement: null,
    required: true,
    probe: (ctx) => isObject(ctx?.reflect?.props),
    count: (ctx) => (isObject(ctx?.reflect?.props) ? Object.keys(ctx.reflect.props).length : null),
  },
  {
    api: 'ctx.reflect._getImpl() (service implementations)',
    kind: SURFACE_PRIVATE,
    owner: '@deepseek-ai/cordis',
    contract: 'private by the package\'s own rule: underscore-prefixed members are skipped by ReflectService.handler',
    reads: 'the bound implementation record and its owning fiber, for the live service inventory',
    replacement: 'ctx.reflect.store + Context.isolate',
    required: true,
    probe: (ctx) => serviceImplSource(ctx) !== 'unavailable',
    count: null,
    resolution: serviceImplSource,
    alternativeOk: publicServiceImplPath,
  },
  {
    api: 'ctx.events._hooks (event listeners)',
    kind: SURFACE_PRIVATE,
    owner: '@deepseek-ai/cordis',
    contract: "private by the package's own rule; cordis 4.x publishes no public listener enumeration (ctx.on/once register, dispatch modes deliver)",
    reads: 'the registered listener inventory (event, callback name, owning fiber)',
    replacement: null,
    noReplacementReason: 'cordis 4.x has no public API that enumerates registered listeners: ctx.on/once only register, and emit/parallel/serial/bail/waterfall only deliver. The only alternative would be a second listener bookkeeping table maintained by this plugin, which would be a less accurate second Fact source. The doctor reports this surface individually, so a host that drops it is reported degraded instead of silently guessing.',
    required: true,
    probe: (ctx) => isObject(ctx?.events?._hooks),
    count: (ctx) => (isObject(ctx?.events?._hooks) ? Object.keys(ctx.events._hooks).length : null),
  },
  {
    api: 'Fiber.getEffects() + Fiber.state/uid/inject/store-or-committed/inertia (lifecycle and effect metadata)',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/cordis',
    contract: 'Fiber.getEffects() — "Return metadata for currently registered effects" with the exported EffectMeta type; the lifecycle fields are documented members of the exported Fiber class',
    reads: 'per-fiber lifecycle state, dependency declarations, effect labels and nesting depth',
    replacement: 'FiberState.ACTIVE is NOT importable (const enum, erased at runtime) — fiberIsActive() uses the documented lifecycle fields instead',
    required: false,
    probe: (ctx) => {
      const fiber = ctx?.fiber;
      if (!fiber || typeof fiber.getEffects !== 'function') return false;
      return ['state', 'uid', 'inject', 'inertia'].every((field) => field in fiber)
        && ('store' in fiber || 'committed' in fiber);
    },
    count: null,
  },
  {
    api: 'Fiber.await() (pending lifecycle work)',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/cordis',
    contract: 'Fiber.await() — a documented member of the exported Fiber class; it settles once the fiber has no pending start, stop or dispose work left',
    reads: 'whether asynchronous disposal has finished, which is what lets a promotion rollback report success only after the removed entry stopped',
    replacement: null,
    required: false,
    probe: (ctx) => typeof ctx?.fiber?.await === 'function',
    count: null,
  },
  {
    api: 'official Include instance state (root.data, entry resolution, entry.fiber/options/disabled)',
    kind: SURFACE_UNDOCUMENTED,
    owner: '@deepseek-ai/cordis-plugin-loader + @deepseek-ai/cordis-plugin-include',
    contract: 'EntryTree.resolve()/await()/root and Entry.options/disabled/fiber are public members of the shipped loader classes, but the packages publish no stability contract for them; no public API lists the live root entry list, so the stale-tree check reads root.data and fails closed when it cannot',
    reads: 'the mounted promoted row, its fiber health and its bound dependencies',
    replacement: 'EntryTree.resolve(rowId) instead of EntryTree.store[rowId]',
    required: true,
    probe: (ctx, extra) => {
      const capabilities = extra?.promotionRuntime?.capabilities;
      // The loader members are exercised through the live promoted-Include
      // adapter, which records what it actually found at mount time. Without a
      // mounted adapter the surface is not observable, so it is not claimed.
      return Boolean(capabilities?.entryResolver && capabilities?.treeAwait && capabilities?.liveRootEntries);
    },
    count: null,
    resolution: (ctx, extra) => {
      const capabilities = extra?.promotionRuntime?.capabilities;
      if (!capabilities) return 'not observable: no mounted promoted Include adapter in this process';
      return `loader members observed at mount: ${Object.entries(capabilities).filter(([, value]) => value === true).map(([key]) => key).join(', ') || 'none'}`;
    },
  },
  {
    api: 'official Include entry-YAML codec (parseEntryYaml()/stringifyEntryYaml() from 1.2.0, entryListSchema + js-yaml up to 1.1.0)',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/cordis-plugin-include',
    contract: 'parseEntryYaml(content) and stringifyEntryYaml(value, options?) are public exports of 1.2.0 ("Parse text in Include\'s YAML dialect ... throws the first parse error, or the first warning such as an unknown tag"); entryListSchema is the public js-yaml schema of <= 1.1.0 and was REMOVED in 1.2.0, so the two names cannot both be imported statically',
    reads: 'the YAML dialect used to read and write the promoted composition, and which of the two bindings the mount actually resolved',
    replacement: null,
    required: false,
    probe: (ctx, extra) => Object.values(INCLUDE_ENTRY_YAML_CODEC).includes(extra?.promotionRuntime?.capabilities?.entryYamlCodec),
    count: null,
    resolution: (ctx, extra) => {
      const codec = extra?.promotionRuntime?.capabilities?.entryYamlCodec;
      if (codec === INCLUDE_ENTRY_YAML_CODEC.PARSE_ENTRY_YAML) return `resolved at mount: parseEntryYaml()/stringifyEntryYaml() (${codec})`;
      if (codec === INCLUDE_ENTRY_YAML_CODEC.ENTRY_LIST_SCHEMA) return `resolved at mount: entryListSchema + js-yaml load/dump (${codec})`;
      return 'not observable: no mounted promoted Include adapter recorded a recognized entry-YAML codec';
    },
  },
  {
    api: 'ctx.tools.schemas() (visible tools)',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/dsh-tools',
    contract: 'host service surface: ToolsService.schemas()/get()',
    reads: 'the tool surface visible to the agent, for rotation evidence',
    replacement: null,
    required: true,
    probe: (ctx) => typeof ctx?.tools?.schemas === 'function',
    count: null,
  },
  {
    api: 'ctx.tools.execute() / tools/result ToolExecution.rootCallId',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/dsh-tools',
    contract: 'ToolsService.execute() and the exported ToolExecution root call identity for nested dispatches',
    reads: 'root call identity to keep verification results out of workflow observations',
    replacement: null,
    required: false,
    probe: (ctx) => typeof ctx?.tools?.execute === 'function',
    count: null,
    resolution: () => 'checks the executor surface; rootCallId is read from live result events',
  },
  {
    api: "ctx.get('pluginPackages').packageOf() (resolved host packages)",
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/dsh-app-boot',
    contract: 'host service surface: PluginPackages.packageOf(specifier, parentURL) — "Locate the package named by a specifier without requiring a package export"',
    reads: 'the exact @deepseek-ai/dsh / cordis / cordis-plugin-include versions the booted host resolved, so a published plugin records the host it was verified on instead of guessing from PATH or a version string',
    replacement: null,
    required: false,
    probe: (ctx) => typeof ctx?.get?.('pluginPackages')?.packageOf === 'function',
    count: null,
  },
  {
    api: "ctx.get('loader').entries() (live loader entries)",
    kind: SURFACE_UNDOCUMENTED,
    owner: '@deepseek-ai/cordis-plugin-loader',
    contract: 'EntryTree.entries() — "Iterate entries in this tree and any nested subtrees": a public member of the shipped loader class without a published stability contract',
    reads: 'the module URLs already mounted by this profile, so the cross-entry consumer cannot mount a second instance of a row the evolutionary kernel already owns',
    replacement: null,
    noReplacementReason: 'the scan is a duplicate-mount precaution, not the activation proof: per-record verification on the consumer-owned Include tree (public resolve + documented Fiber lifecycle) remains the authority, and the consumer still requires the record digest, approval, host identity and services. Losing this surface therefore only loses the "already mounted by the kernel" short-circuit, which is why it is advisory rather than required.',
    required: false,
    probe: (ctx) => typeof ctx?.get?.('loader')?.entries === 'function',
    count: (ctx) => {
      try { return [...ctx.get('loader').entries()].length; } catch { return null; }
    },
  },
  {
    api: 'dynamicCordisRunner.snapshot()',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/dsh-cordis-host-runner',
    contract: 'host service surface: snapshot()/define()/run()/stop()/undefine()',
    reads: 'dynamic Cordis Packages and their active runs',
    replacement: null,
    required: true,
    probe: (ctx) => typeof ctx?.dynamicCordisRunner?.snapshot === 'function',
    count: null,
  },
  {
    api: "ctx.get('cordisInspect').list() (providers)",
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/dsh-cordis-client-runner',
    contract: 'host service surface: optional cordisInspect provider registry',
    reads: 'registered inspect providers',
    replacement: null,
    required: false,
    probe: (ctx) => typeof ctx?.get?.('cordisInspect')?.list === 'function',
    count: null,
  },
]);

/**
 * Probe every recorded surface on a live context.
 *
 * @param ctx — the live Cordis context, or undefined in CLI mode.
 * @param extra — `{ promotionRuntime }` when the mounted promoted-Include
 *   adapter is available; it carries the loader capabilities observed at mount.
 * @returns `{ probes, unavailable, advisoryUnavailable, privateSurfaces, publicReplacements }`.
 *   `unavailable` contains only required surfaces, so an optional or already
 *   replaced surface never turns a healthy report into a degraded one.
 */
export function probeSurfaces(ctx, extra = {}) {
  const probes = SURFACES.map((surface) => {
    let ok = false;
    let count = null;
    try {
      ok = Boolean(surface.probe(ctx, extra));
      count = ok && typeof surface.count === 'function' ? surface.count(ctx, extra) : null;
    } catch {
      ok = false;
      count = null;
    }
    return {
      api: surface.api,
      kind: surface.kind,
      owner: surface.owner,
      required: surface.required,
      ok,
      count,
      reads: surface.reads,
      contract: surface.contract,
      replacement: surface.replacement,
      ...(surface.noReplacementReason ? { noReplacementReason: surface.noReplacementReason } : {}),
      ...(typeof surface.resolution === 'function' ? { resolution: surface.resolution(ctx, extra) } : {}),
      ...(typeof surface.alternativeOk === 'function' ? { publicAlternativeOk: Boolean(surface.alternativeOk(ctx)) } : {}),
    };
  });
  return {
    probes,
    unavailable: probes.filter((probe) => probe.required && !probe.ok).map((probe) => probe.api),
    advisoryUnavailable: probes.filter((probe) => !probe.required && !probe.ok).map((probe) => probe.api),
    privateSurfaces: probes.filter((probe) => probe.kind === SURFACE_PRIVATE && probe.required).map((probe) => probe.api),
    privateSurfacesWithoutReplacement: probes.filter((probe) => probe.kind === SURFACE_PRIVATE && !probe.replacement).map((probe) => ({ api: probe.api, reason: probe.noReplacementReason ?? null })),
    publicReplacements: probes.filter((probe) => probe.kind !== SURFACE_PUBLIC && probe.replacement).map((probe) => ({ api: probe.api, replacement: probe.replacement })),
    undocumentedSurfaces: probes.filter((probe) => probe.kind === SURFACE_UNDOCUMENTED).map((probe) => probe.api),
  };
}

/** The recorded list, for documentation and tests that must not drift. */
export function recordedSurfaces() {
  return SURFACES.map((surface) => ({
    api: surface.api, kind: surface.kind, owner: surface.owner, required: surface.required,
    replacement: surface.replacement, noReplacementReason: surface.noReplacementReason ?? null, reads: surface.reads,
  }));
}
