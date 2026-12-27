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
//                that ships it (`@deepseek-ai/cordis` 4.0.4 through 4.3.0,
//                `@deepseek-ai/cordis-plugin-loader` 1.0.5 through 1.3.0,
//                `@deepseek-ai/cordis-plugin-include` 1.0.9 through 1.3.0).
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
 * parse/serialize function, while `1.2.0` and `1.3.0` removed
 * `entryListSchema` in favour of the `parseEntryYaml()` / `stringifyEntryYaml()`
 * pair (`PARSE_ENTRY_YAML`). Neither name may be imported statically across the
 * range, so `lib/promotion-include.js` resolves the binding at mount time and
 * records the value selected here; the vocabulary lives in this table so the
 * reader and the surface probe cannot drift apart.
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

// ---------------------------------------------------------------------------
// tool catalogue
// ---------------------------------------------------------------------------

/**
 * The two tool-catalogue methods the declared host range publishes.
 *
 * `@deepseek-ai/dsh-tools` renamed this read across the supported range:
 * `0.3.0-rc.1` publishes `getAll(scope?)` and no `schemas()`, while every
 * earlier declared host publishes `schemas(scope?, toolSet?)` and no `getAll()`.
 * Both answer with the same registry contents — `getAll()` returns the full
 * definitions, `schemas()` the same definitions already projected onto the
 * model-facing fields — so one protocol reads them both.
 */
export const TOOL_CATALOGUE_API = Object.freeze({
  GET_ALL: 'getAll',
  SCHEMAS: 'schemas',
});

function toolCatalogueError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Whether a prototype is one realm's intrinsic `Object.prototype`.
 *
 * Mirrors `@deepseek-ai/dsh-util-values`, which this module cannot import (see
 * the header): the lossless-JSON rule below has to accept a plain record from
 * any realm and reject a class instance, a forged prototype or a subclass.
 */
function hasIntrinsicConstructor(prototype, name) {
  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  if (typeof constructor !== 'function') return false;
  try {
    return constructor.name === name
      && constructor.prototype === prototype
      && Function.prototype.toString.call(constructor) === Function.prototype.toString.call(name === 'Array' ? Array : Object);
  } catch {
    return false;
  }
}

function isIntrinsicObjectPrototype(value) {
  return Object.getPrototypeOf(value) === null && hasIntrinsicConstructor(value, 'Object');
}

function hasPlainArrayPrototype(value) {
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(prototype) || !hasIntrinsicConstructor(prototype, 'Array')) return false;
  const objectPrototype = Object.getPrototypeOf(prototype);
  return typeof objectPrototype === 'object' && objectPrototype !== null && isIntrinsicObjectPrototype(objectPrototype);
}

function hasPlainObjectPrototype(value) {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || (typeof prototype === 'object' && isIntrinsicObjectPrototype(prototype));
}

/** Every JSON-visible object key, or `undefined` when JSON would discard one. */
function enumerableStringKeys(value) {
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key))) return undefined;
  return keys;
}

/**
 * Detach a value as lossless JSON, or report that it is not.
 *
 * The same rules the official projection applies before it hands a
 * `parameters` object to a host: only JSON data survives (no functions,
 * `undefined`, symbols, BigInt, `NaN`/`±Infinity`/`-0`, sparse arrays, class
 * instances, non-enumerable or symbol keys, and no cycles), and the result is a
 * fresh tree.
 *
 * Detaching uses `Object.defineProperty` for every property, so an own
 * `__proto__` data key stays an own data key instead of becoming the new
 * object's prototype (invariant 12): two different parameter trees must never
 * collapse onto one identity, and a payload must never become the prototype of
 * the object describing it.
 *
 * Written iteratively for the same reason the official one is: a deeply nested
 * adversary value must not overflow the stack.
 */
function snapshotLosslessJson(value) {
  const ancestors = new Set();
  let root;
  const assign = (destination, item) => {
    if (destination === undefined) return;
    if (destination.kind === 'root') root = item;
    else if (destination.kind === 'array') destination.target[destination.index] = item;
    else Object.defineProperty(destination.target, destination.key, {
      value: item, enumerable: true, configurable: true, writable: true,
    });
  };
  const tasks = [{ kind: 'visit', value, destination: { kind: 'root' } }];
  for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
    if (task.kind === 'leave') {
      ancestors.delete(task.source);
      continue;
    }
    if (task.kind === 'array-item') {
      if (!Object.prototype.hasOwnProperty.call(task.source, task.index)) return undefined;
      tasks.push({ kind: 'visit', value: task.source[task.index], destination: { kind: 'array', target: task.target, index: task.index } });
      continue;
    }
    if (task.kind === 'object-property') {
      tasks.push({ kind: 'visit', value: task.source[task.key], destination: { kind: 'object', target: task.target, key: task.key } });
      continue;
    }
    const current = task.value;
    if (current === null) {
      assign(task.destination, null);
      continue;
    }
    if (typeof current === 'boolean' || typeof current === 'string') {
      assign(task.destination, current);
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current) || Object.is(current, -0)) return undefined;
      assign(task.destination, current);
      continue;
    }
    if (typeof current !== 'object') return undefined;
    if (ancestors.has(current)) return undefined;
    if (Array.isArray(current)) {
      if (!hasPlainArrayPrototype(current)) return undefined;
      const length = current.length;
      if (Reflect.ownKeys(current).length !== length + 1) return undefined;
      const target = [];
      assign(task.destination, target);
      ancestors.add(current);
      tasks.push({ kind: 'leave', source: current });
      for (let index = length - 1; index >= 0; index--) tasks.push({ kind: 'array-item', source: current, index, target });
      continue;
    }
    if (!hasPlainObjectPrototype(current)) return undefined;
    const keys = enumerableStringKeys(current);
    if (keys === undefined) return undefined;
    const target = {};
    assign(task.destination, target);
    ancestors.add(current);
    tasks.push({ kind: 'leave', source: current });
    for (let index = keys.length - 1; index >= 0; index--) {
      tasks.push({ kind: 'object-property', source: current, key: keys[index], target });
    }
  }
  return root;
}

/**
 * The tool service this process can read, or `null`.
 *
 * `ctx.get('tools')` is the untyped accessor and `ctx.tools` the typed member;
 * a packaged entry can have one and not the other, and either accessor can throw
 * on a context whose dependency is not loaded. A service that actually
 * publishes a catalogue method wins, so a partial stub cannot mask the real
 * registry; when neither publishes one the first resolvable object is returned
 * so the caller reports "no catalogue method" instead of "no tools service".
 */
function resolveToolService(ctx) {
  if (!isObject(ctx)) return null;
  const candidates = [];
  try { candidates.push(typeof ctx.get === 'function' ? ctx.get('tools') : undefined); } catch { /* unreadable accessor */ }
  try { candidates.push(ctx.tools); } catch { /* unreadable member */ }
  const usable = candidates.filter((candidate) => isObject(candidate));
  return usable.find((candidate) => catalogueMethod(candidate) !== null) ?? usable[0] ?? null;
}

/** The catalogue method a tools service publishes, chosen by presence alone. */
function catalogueMethod(tools) {
  if (!isObject(tools)) return null;
  if (typeof tools.getAll === 'function') return TOOL_CATALOGUE_API.GET_ALL;
  if (typeof tools.schemas === 'function') return TOOL_CATALOGUE_API.SCHEMAS;
  return null;
}

/**
 * Which catalogue method this host publishes, or `null` when it publishes none.
 *
 * Presence is the only criterion: neither method is feature-detected, and
 * neither is preferred by host version, because both are the same registry read.
 */
export function toolCatalogueApi(ctx) {
  return catalogueMethod(resolveToolService(ctx));
}

/** Whether the visible tool catalogue can be read on this host at all. */
export function toolCatalogueAvailable(ctx) {
  return toolCatalogueApi(ctx) !== null;
}

/**
 * Whether the catalogue can actually be **read**, not merely published.
 *
 * Presence and readability are different facts, and only the second one is
 * useful: a host can publish `getAll()`/`schemas()` and still fail every read
 * (a closed registry, a non-array result, a definition the projection refuses).
 * Callers that treat "the method exists" as "the catalogue is readable" turn
 * that failure into an empty, authoritative-looking observation — the
 * consumer's release proof would then conclude that nothing was left behind.
 *
 * The check runs the real reader, so it answers exactly the question its
 * callers ask; the error is swallowed here and surfaces where a caller needs it
 * (`readToolCatalogue` still throws unchanged).
 */
export function toolCatalogueReadable(ctx, options = {}) {
  try {
    readToolCatalogue(ctx, options);
    return true;
  } catch {
    return false;
  }
}

function toolCatalogueName(row, index) {
  if (!isObject(row) || Array.isArray(row)) {
    throw toolCatalogueError('E_TOOL_CATALOGUE_INVALID', `tool catalogue row ${index} is not an object`);
  }
  if (typeof row.name !== 'string' || row.name === '') {
    throw toolCatalogueError('E_TOOL_CATALOGUE_INVALID', `tool catalogue row ${index} has no name`);
  }
  return row.name;
}

/**
 * An older host already projected and detached each row (`schemas()` calls the
 * same allowlist projection with `detachParameters: true`), so the row's own
 * `parameters` object is kept as it came: re-snapshotting it would re-derive
 * bytes that host already froze, and re-validating it could reject a value the
 * host accepted.
 */
function legacyCatalogueEntry(row, index) {
  const name = toolCatalogueName(row, index);
  return {
    name,
    description: row.description,
    parameters: row.parameters,
    ...(row.deferLoading === true ? { deferLoading: true } : {}),
  };
}

/**
 * `getAll()` returns the full definitions, so this is where the allowlist and
 * the detached snapshot are applied. Nothing else is copied: a private field
 * that reached this point by accident must not reach the caller.
 */
function modernCatalogueEntry(row, index) {
  const name = toolCatalogueName(row, index);
  const parameters = snapshotLosslessJson(row.parameters);
  if (parameters === undefined) {
    throw toolCatalogueError('E_TOOL_CATALOGUE_PARAMETERS_NOT_LOSSLESS',
      `tool "${name}" parameters are not lossless JSON; the catalogue entry cannot be projected`);
  }
  return {
    name,
    description: row.description,
    parameters,
    ...(row.deferLoading === true ? { deferLoading: true } : {}),
  };
}

/**
 * Read the visible tool catalogue through the one protocol this bundle owns.
 *
 * Every caller — the runtime inventory, the consumer's mount/release proof, the
 * doctor and the acceptance probes — goes through this function, so the method
 * choice, the scope passthrough, the ToolSet rule and the projection exist once.
 *
 * @param ctx — the live Cordis context.
 * @param options.scope — the caller's own scope (the agent), passed through
 *   unchanged to the selected method. A scoped read that throws is a failure;
 *   it is never retried as an unscoped read, because the caller asked for one
 *   specific view.
 * @param options.toolSet — the older hosts' optional native ToolSet filter. It
 *   is passed straight through to `schemas(scope, toolSet)`; `getAll(scope)` has
 *   no equivalent filter, so an explicit ToolSet there is refused instead of
 *   silently returning a larger, unfiltered set.
 * @returns `{ api, tools }` — the method that answered and the projected rows in
 *   the host's own order.
 * @throws an error with a `code` when this host publishes no catalogue method,
 *   when a ToolSet cannot be honoured, when the read returns something that is
 *   not a list of named objects, or when a definition cannot be projected. A
 *   read failure is never reported as an empty catalogue.
 */
export function readToolCatalogue(ctx, { scope, toolSet } = {}) {
  const tools = resolveToolService(ctx);
  const api = catalogueMethod(tools);
  if (api === null) {
    throw toolCatalogueError('E_TOOL_CATALOGUE_UNAVAILABLE',
      'this host publishes neither ctx.tools.getAll() nor ctx.tools.schemas(); the visible tool catalogue cannot be read');
  }
  if (api === TOOL_CATALOGUE_API.GET_ALL && toolSet !== undefined) {
    throw toolCatalogueError('E_TOOL_CATALOGUE_TOOLSET_UNSUPPORTED',
      'ctx.tools.getAll() exposes no ToolSet filter, so an explicit toolSet cannot be honoured on this host');
  }
  // A throwing read propagates unchanged: masking it (or retrying without the
  // caller's scope) would report a catalogue nobody proved.
  const rows = api === TOOL_CATALOGUE_API.GET_ALL
    ? tools.getAll(scope)
    : (toolSet === undefined ? tools.schemas(scope) : tools.schemas(scope, toolSet));
  if (!Array.isArray(rows)) {
    throw toolCatalogueError('E_TOOL_CATALOGUE_INVALID', `ctx.tools.${api}() did not return an array`);
  }
  const project = api === TOOL_CATALOGUE_API.GET_ALL ? modernCatalogueEntry : legacyCatalogueEntry;
  return { api, tools: rows.map(project) };
}

/**
 * Record this bundle's own catalogue capability over a published capability set.
 *
 * `toolsRegistry` is the verdict of `toolCatalogueReadable()` in this module and
 * of nothing else. Both halves of the rename live here: which method is read
 * (`getAll(scope)` on `0.3.0-rc.1` and later, `schemas(scope, toolSet?)` before
 * it — the same registry read either way), and whether that read answers at all,
 * which is a different fact from the method being published. The publisher
 * (`lib/promoted-sharing.js`) and every live mount path take the field from the
 * same reader, so the field never depends on a caller's own method check, and a
 * host whose catalogue throws cannot be recorded as having a tool surface it
 * never let anyone read.
 */
export function withToolCatalogueCapability(capabilities, ctx) {
  if (!isObject(capabilities)) return capabilities;
  // Readability, not presence: this flag decides whether a record that needs
  // the tool surface may be mounted at all, and a host whose catalogue throws
  // cannot prove anything about a tool surface it never let anyone read.
  return { ...capabilities, toolsRegistry: toolCatalogueReadable(ctx) };
}

// ---------------------------------------------------------------------------
// booted profile identity
// ---------------------------------------------------------------------------

/**
 * The name of the profile this process booted, or `undefined` when it did not
 * boot from a `dsh` profile.
 *
 * `@deepseek-ai/dsh-app-boot` exports the `ProfileContext` interface and augments
 * Cordis' `Context` with the member, documenting it as "Present only in a
 * profile launched by dsh" — absence is therefore a legal host shape, not a
 * failure, which is why the surface is advisory. The service name is fixed by the
 * same package (`hostCtx.provide("profileContext", …)`), so the read goes
 * through `ctx.get`, like every other host service recorded here.
 *
 * What this returns is the shape every reader uses, not the whole service. All
 * four of them (`lib/index.js`, `promoted-consumer.js`'s
 * `resolveConsumerProfile()`, `self-evolution-review.js`'s `captureReviewHost()`
 * and the orchestrator's host attribution) read `?.name` and treat a non-empty
 * string as the profile identity; anything else falls back to `config.profile` /
 * `DSH_PROFILE` / `null`. "A `profileContext` is bound" and "the bound
 * `profileContext` names a profile" are therefore two different facts, and only
 * the second one means the read works: a service without a usable `name` gives
 * the caller exactly what an absent service gives it.
 *
 * The read is contained for the reason `resolveToolService` contains its own:
 * `ctx.get` — and the `name` accessor on the object it answers with — can throw
 * on a context whose dependency is not loaded, and a diagnostic read must never
 * be the reason a startup fails.
 */
function readProfileContextName(ctx) {
  try {
    if (typeof ctx?.get !== 'function') return undefined;
    const service = ctx.get('profileContext');
    if (!isObject(service)) return undefined;
    const name = service.name;
    return typeof name === 'string' && name.trim() !== '' ? name : undefined;
  } catch {
    return undefined;
  }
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
    api: 'ctx.agentPresets.resolve()/mount() + agents.create({ setup }) / agents.resume({ resumeSessionId, setup })',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/dsh-agent-preset-registry + @deepseek-ai/dsh-agent',
    contract: 'Exported AgentPresetRegistry.resolve/mount, CreateAgentOptions.setup and ResumeAgentOptions.setup; same pre-publication preset composition as the official session controller, and official persisted-session resume for crash replay',
    reads: 'default preset identity and its official tool scope for a Desktop workload owner, resuming that same persisted owner session after restart',
    replacement: null,
    required: false,
    probe: (ctx) => typeof ctx?.get?.('agentPresets')?.resolve === 'function' && typeof ctx?.get?.('agentPresets')?.mount === 'function' && typeof ctx?.agents?.create === 'function' && typeof ctx?.agents?.resume === 'function',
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
    api: 'ctx.on()/ctx.once() listener registration + EventOptions',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/cordis',
    contract: 'EventsService.on(name, listener, options?: EventOptions) / once(name, listener, options?: EventOptions) — a listener owned by the calling fiber, with options an object carrying prepend/global (Cordis 4.3 EventOptions; legacy positional boolean options are not part of the contract); the bundle registers listeners without options and relies on fiber disposal',
    reads: 'event listeners for tools/result, tools/pre-execute, agent/error, agent/turn-stopping, agent/disposed and agent/pre-step, and their fiber-owned lifetime',
    replacement: null,
    required: true,
    probe: (ctx) => typeof ctx?.on === 'function' && typeof ctx?.once === 'function'
      && typeof ctx?.parallel === 'function' && typeof ctx?.waterfall === 'function',
    count: null,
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
    contract: 'Fiber.getEffects() — "Return metadata for currently registered effects" with the exported EffectMeta type; the lifecycle fields state/uid/inject/committed (store on older Cordis) and inertia are documented members of the exported Fiber class (Cordis 4.3 also adds signal/task, which this bundle does not read)',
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
    api: 'official Include instance state (root.data, entry resolution, refresh(), entry.fiber/options/disabled)',
    kind: SURFACE_UNDOCUMENTED,
    owner: '@deepseek-ai/cordis-plugin-loader + @deepseek-ai/cordis-plugin-include',
    contract: 'EntryTree.resolve()/await()/refresh()/root and Entry.options/disabled/fiber are public members of the shipped loader/Include classes, but the packages publish no stability contract for them; no public API lists the live root entry list, so the stale-tree check reads root.data and fails closed when it cannot',
    reads: 'the mounted promoted row, its fiber health, its refresh() commit seam and its bound dependencies',
    replacement: 'EntryTree.resolve(rowId) instead of EntryTree.store[rowId]',
    required: true,
    probe: (ctx, extra) => {
      const capabilities = extra?.promotionRuntime?.capabilities;
      // The loader members are exercised through the live promoted-Include
      // adapter, which records what it actually found at mount time. Without a
      // mounted adapter the surface is not observable, so it is not claimed.
      return Boolean(capabilities?.entryResolver && capabilities?.treeAwait && capabilities?.refresh && capabilities?.liveRootEntries);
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
    contract: 'parseEntryYaml(content) and stringifyEntryYaml(value, options?) are public exports of 1.2.0 and 1.3.0 ("Parse text in Include\'s YAML dialect ... throws the first parse error, or the first warning such as an unknown tag"); entryListSchema is the public js-yaml schema of <= 1.1.0 and was REMOVED in 1.2.0, so the two names cannot both be imported statically',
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
    api: 'ctx.tools.getAll()/ctx.tools.schemas() (visible tool catalogue)',
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/dsh-tools',
    contract: 'host service surface: ToolsService.getAll(scope?) from 0.3.0-rc.1 through 0.4.0-rc.1 and ToolsService.schemas(scope?, toolSet?) on every earlier declared host — the same visible registry read through the same model-facing projection (name/description/parameters, plus deferLoading only when true)',
    reads: 'the tool surface visible to the agent, for rotation evidence and the consumer mount/release proof',
    replacement: null,
    required: true,
    probe: (ctx) => toolCatalogueReadable(ctx),
    count: (ctx) => {
      try { return readToolCatalogue(ctx).tools.length; } catch { return null; }
    },
    resolution: (ctx) => {
      const api = toolCatalogueApi(ctx);
      if (api === null) return 'unavailable: this host publishes neither getAll() nor schemas() on its tools service';
      if (toolCatalogueReadable(ctx)) return `read through ctx.tools.${api}()`;
      // "Has the method" and "can be read" are different answers; a report that
      // collapsed them would call an unreadable registry satisfied.
      let detail = '';
      try { readToolCatalogue(ctx); } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : null;
        const message = typeof error?.message === 'string' && error.message !== '' ? error.message : 'no message';
        detail = `: ${code ? `${code}: ` : ''}${message}`;
      }
      return `present but unreadable: ctx.tools.${api}() did not answer${detail}`;
    },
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
    api: "ctx.get('profileContext') (booted profile identity)",
    kind: SURFACE_PUBLIC,
    owner: '@deepseek-ai/dsh-app-boot',
    contract: 'host service surface: the exported ProfileContext interface (name, dir, patchPath, installAnchor, startedBundles, overlays, cwd, home, telemetryDisabledEnv) plus the package\'s own `Context` augmentation, which documents the member as "Present only in a profile launched by dsh"',
    reads: 'the name of the profile this process booted, so the in-session report attributes the installed profile and its composed loader tree to that profile instead of an environment variable or null',
    replacement: null,
    required: false,
    probe: (ctx) => typeof readProfileContextName(ctx) === 'string',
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
