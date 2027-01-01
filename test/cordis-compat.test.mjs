// Contract tests for the Cordis surfaces this bundle reads.
//
// These tests run against the REAL installed packages (`@deepseek-ai/cordis`,
// `@deepseek-ai/cordis-plugin-loader`, `@deepseek-ai/cordis-plugin-include`),
// not against mocks: the point of `lib/cordis-compat.js` is to replace private
// and undocumented surfaces with documented ones without changing behaviour, so
// the only meaningful check is equivalence against the shipping implementation.
//
// Everything here is synthetic and lives in os.tmpdir().
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { Context, Service } from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';

import {
  fiberIsActive, fiberIsShuttingDown, FIBER_STATE_UNLOADING,
  serviceImpl, serviceImplSource, probeSurfaces, recordedSurfaces,
  registerIsolateKey, currentIsolateKey, publicServiceImplPath,
  INCLUDE_ENTRY_YAML_CODEC,
  SURFACE_PRIVATE, SURFACE_PUBLIC, SURFACE_UNDOCUMENTED,
  TOOL_CATALOGUE_API, readToolCatalogue, toolCatalogueApi, toolCatalogueAvailable, toolCatalogueReadable,
  withToolCatalogueCapability,
} from '../lib/cordis-compat.js';
import { inspectRuntime } from '../lib/orchestrator.js';
import { mountPromotedInclude } from '../lib/promotion-include.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(here);
const scratchRoots = [];
const scratch = async (name) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `evo-cordis-${name}-`));
  scratchRoots.push(dir);
  return dir;
};
test.after(async () => {
  for (const dir of scratchRoots) await fs.rm(dir, { recursive: true, force: true });
});

/** `FiberState` is a `const enum` erased from the published runtime, so the
 * numeric ACTIVE value can only be stated here, as the thing under test. If a
 * future cordis renumbers the enum, the equivalence assertions below fail
 * instead of the runtime silently accepting a wrong lifecycle state. */
const FIBER_STATE_ACTIVE = 2;
const syntheticAgent = { id: 'synthetic' };
const syntheticRunner = { snapshot: () => [] };

// ---------------------------------------------------------------------------
// service implementation resolution
// ---------------------------------------------------------------------------

test('the isolation-map symbol is the one the shipped cordis actually uses', async () => {
  // lib/cordis-compat.js must not import a host package (the doctor CLI runs
  // where host packages are not resolvable), so it depends on this one
  // documented property of the shipped cordis. Assert it against the real
  // package here instead of discovering a mismatch in the field.
  assert.equal(typeof currentIsolateKey(), 'symbol');
  assert.equal(Context.isolate, Symbol.for('cordis.isolate'));
  assert.equal(Context.isolate, currentIsolateKey());

  const ctx = new Context();
  class Demo extends Service { constructor(c) { super(c, 'demo'); } }
  await ctx.plugin(Demo).await();
  assert.equal(publicServiceImplPath(ctx), true);
  assert.equal(serviceImpl(ctx, 'demo')?.value instanceof Demo, true);

  // The host hands over the authoritative value at boot; adopting the real
  // static from the loaded package must not change any result.
  registerIsolateKey(Context.isolate);
  assert.equal(publicServiceImplPath(ctx), true);
  assert.equal(serviceImpl(ctx, 'demo')?.fiber, ctx.reflect._getImpl('demo', false)?.fiber);

  // A context whose isolation map is not reachable must not be reported as
  // "every service unbound"; it must fall back and say so.
  const detached = new Context();
  Object.defineProperty(detached, 'reflect', { value: { props: { demo: { type: 'service' } } }, configurable: true });
  assert.equal(publicServiceImplPath(detached), false);
  assert.equal(serviceImplSource(detached), 'unavailable');
  assert.equal(serviceImpl(detached, 'demo'), undefined);
});

test('serviceImpl is equivalent to the private reflect._getImpl(name, false)', async () => {
  const ctx = new Context();
  class Demo extends Service { constructor(c) { super(c, 'demo'); } }
  class Other extends Service { constructor(c) { super(c, 'other'); } }
  await ctx.plugin(Demo).await();
  const otherFiber = ctx.plugin(Other);
  await otherFiber.await();

  for (const name of ['demo', 'other', 'never-provided']) {
    assert.equal(serviceImpl(ctx, name), ctx.reflect._getImpl(name, false), `default scope: ${name}`);
  }

  // Isolation is the hard part of the lookup: the declaration is global but the
  // implementation is scope-local, so a child scope must not resolve to the
  // parent's implementation (or vice versa).
  const child = ctx.isolate('demo');
  assert.equal(serviceImpl(child, 'demo'), child.reflect._getImpl('demo', false));
  assert.equal(serviceImpl(child, 'demo'), undefined, 'an isolated scope must not see the parent implementation');
  assert.notEqual(serviceImpl(child, 'demo'), serviceImpl(ctx, 'demo'));

  // A disposed provider is gone from both paths.
  await otherFiber.dispose();
  assert.equal(serviceImpl(ctx, 'other'), undefined);
  assert.equal(ctx.reflect._getImpl('other', false), undefined);
});

test('the service inventory needs the public path only, never the private method', async () => {
  const ctx = new Context();
  class Demo extends Service { constructor(c) { super(c, 'demo'); } }
  await ctx.plugin(Demo).await();

  const withPrivate = inspectRuntime(ctx, syntheticAgent, syntheticRunner);
  // Hide the private method exactly as a host that dropped it would.
  Object.defineProperty(ctx.reflect, '_getImpl', { value: undefined, configurable: true });
  const publicOnly = inspectRuntime(ctx, syntheticAgent, syntheticRunner);

  assert.deepEqual(publicOnly.services, withPrivate.services);
  assert.equal(publicOnly.services.length, 1);
  assert.equal(publicOnly.services[0].name, 'demo');
  assert.equal(publicOnly.services[0].active, true);
  assert.equal(publicOnly.services[0].owner.name, 'Demo');
  assert.equal(publicOnly.services[0].owner.state, 'active');
  assert.equal(publicOnly.recoveryProof.unknown.includes('service-owner:demo'), false);
  assert.equal(serviceImplSource(ctx), 'public: ctx.reflect.store + Context.isolate');
});

test('an unbound service declaration is never reported as a live owner', async () => {
  const ctx = new Context();
  // Declare the property without providing it from a live fiber.
  Object.defineProperty(ctx.reflect, 'props', { value: { ghost: { type: 'service' } }, configurable: true });
  const result = inspectRuntime(ctx, syntheticAgent, syntheticRunner);
  assert.deepEqual(result.services, []);
  assert.deepEqual(result.recoveryProof.unknown.filter((entry) => entry.startsWith('service-owner:')), []);
});

// ---------------------------------------------------------------------------
// lifecycle state
// ---------------------------------------------------------------------------

test('fiberIsActive equals FiberState.ACTIVE across every lifecycle transition', async () => {
  const ctx = new Context();
  // `internal/status` is cordis' documented lifecycle signal; recording every
  // transition is exact, whereas racing a timer would sample by luck.
  const transitions = [];
  ctx.on('internal/status', (fiber) => {
    transitions.push({
      uid: fiber?.uid, state: fiber?.state,
      active: fiberIsActive(fiber), shuttingDown: fiberIsShuttingDown(fiber),
    });
  });

  class Provider extends Service { constructor(c) { super(c, 'provider'); } }
  // PENDING is the initial state and is only observable when a required
  // service never arrives; a plugin with no dependencies transitions to
  // LOADING synchronously inside ctx.plugin().
  const pending = ctx.plugin({ name: 'pending', inject: ['never-provided'], apply() {} });
  assert.equal(pending.state, 0);
  assert.equal(fiberIsActive(pending), false);

  const active = ctx.plugin(Provider);
  await active.await();

  // LOADING through ACTIVE: an async plugin body keeps the fiber mid-transition.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const loading = ctx.plugin({ name: 'loading', async apply() { await gate; } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(loading.state, 1, 'the gated plugin must be observed while LOADING');
  assert.equal(fiberIsActive(loading), false);
  release();
  await loading.await();

  // FAILED: the plugin body throws.
  const failed = ctx.plugin({ name: 'failed', apply() { throw new Error('synthetic failure'); } });
  await failed.await().catch(() => {});

  // UNLOADING then DISPOSED.
  const unloading = ctx.plugin({ name: 'unloading', apply() { return async () => { await new Promise((resolve) => setTimeout(resolve, 30)); }; } });
  await unloading.await();
  await unloading.dispose();

  const states = transitions.map((entry) => entry.state);
  for (const entry of transitions) {
    assert.equal(
      entry.active, entry.state === FIBER_STATE_ACTIVE,
      `fiber uid=${entry.uid}: fiberIsActive=${entry.active} but state=${entry.state}`,
    );
    // Publication liveness is a different question than activation: a fiber is
    // no longer able to take effects once its own uid is cleared or an ancestor
    // reaches UNLOADING (the transition a host enters before its disposers run).
    assert.equal(
      entry.shuttingDown, entry.uid === null || entry.state === FIBER_STATE_UNLOADING,
      `fiber uid=${entry.uid}: fiberIsShuttingDown=${entry.shuttingDown} but state=${entry.state}`,
    );
  }
  assert.equal(FIBER_STATE_UNLOADING, 5, 'the UNLOADING state was renumbered by cordis');
  assert.ok(transitions.some((entry) => entry.shuttingDown), 'no tearing-down transition was observed');
  for (const state of [1, 2, 3, 4, 5]) {
    assert.ok(states.includes(state), `lifecycle state ${state} was never observed; saw ${states}`);
  }
  assert.equal(pending.state, 0);
  assert.equal(fiberIsActive(pending), false);
  assert.equal(transitions.some((entry) => entry.state === 0), false, 'PENDING is sampled directly, not delivered as a transition');

  // Direct field contract, so a shape that silently stops carrying `inertia`,
  // `store` or `uid` fails here rather than in the live host.
  assert.equal(fiberIsActive(undefined), false);
  assert.equal(fiberIsActive(null), false);
  assert.equal(fiberIsActive({ uid: 1, store: {}, inertia: undefined }), true);
  assert.equal(fiberIsActive({ uid: null, store: {}, inertia: undefined }), false);
  assert.equal(fiberIsActive({ uid: 1, store: undefined, inertia: undefined }), false);
  // A LOADING fiber already has a store snapshot; the in-flight transition must
  // still make it inactive.
  assert.equal(fiberIsActive({ uid: 1, store: {}, inertia: Promise.resolve() }), false);
  assert.equal(fiberIsShuttingDown(undefined), false);
  assert.equal(fiberIsShuttingDown(null), false);
  assert.equal(fiberIsShuttingDown({ uid: 1, state: 1 }), false, 'LOADING still publishes');
  assert.equal(fiberIsShuttingDown({ uid: 1, state: 2 }), false);
  assert.equal(fiberIsShuttingDown({ uid: null, state: 4 }), true, 'a disposed fiber cannot publish');
  assert.equal(fiberIsShuttingDown({ uid: 4, state: FIBER_STATE_UNLOADING }), true, 'an unloading ancestor cannot publish');
});

test('no fiber state decision in lib/ is made from a numeric FiberState literal', async () => {
  const walk = async (dir) => {
    const files = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...await walk(full));
      else if (entry.name.endsWith('.js')) files.push(full);
    }
    return files;
  };
  const sources = await walk(path.join(repoRoot, 'lib'));
  assert.ok(sources.length > 5, 'the lint must cover the shipped lib/ tree');
  for (const file of sources) {
    const text = fsSync.readFileSync(file, 'utf8');
    const match = text.match(/\.?\bstate\s*[!=]==?\s*\d/);
    // Only the compatibility module may mention the numeric value, and it does
    // so either in prose explaining why it is not trusted or through the
    // exported constant that the lifecycle equivalence test above pins against
    // the shipped package. A bare literal never decides a state anywhere else.
    if (match) {
      assert.equal(path.relative(repoRoot, file), 'lib/cordis-compat.js', `${path.relative(repoRoot, file)} compares a fiber state to a numeric literal; use fiberIsActive() from lib/cordis-compat.js`);
      assert.match(text.slice(Math.max(0, match.index - 200), match.index + 200), /Verified equal to|not trusted|Published|erased/);
    }
  }
});

// ---------------------------------------------------------------------------
// recorded surface classification
// ---------------------------------------------------------------------------

test('every recorded surface is classified and its class matches the shipped packages', async () => {
  const ctx = new Context();
  class Provider extends Service { constructor(c) { super(c, 'provider'); } }
  await ctx.plugin(Provider).await();
  const { probes, unavailable, advisoryUnavailable } = probeSurfaces(ctx, {
    promotionRuntime: { capabilities: { entryResolver: true, treeAwait: true, refresh: true, liveRootEntries: true, entryYamlCodec: INCLUDE_ENTRY_YAML_CODEC.PARSE_ENTRY_YAML } },
  });

  assert.equal(probes.length, recordedSurfaces().length);
  assert.ok(probes.length >= 8);
  const validClasses = new Set([SURFACE_PUBLIC, SURFACE_UNDOCUMENTED, SURFACE_PRIVATE]);
  for (const probe of probes) {
    assert.ok(validClasses.has(probe.kind), `${probe.api} has no recorded class`);
    assert.equal(typeof probe.owner, 'string', `${probe.api} must name the owning package`);
    assert.equal(typeof probe.reads, 'string', `${probe.api} must state what is read from it`);
    assert.equal(typeof probe.required, 'boolean');
    if (probe.kind === SURFACE_PRIVATE) {
      assert.match(probe.api, /\._[A-Za-z]+/, `${probe.api} is classified private and must name its underscore-prefixed member`);
      // A private surface is either replaced by a documented one, or the record
      // must state why no replacement exists. Keeping the second case explicit
      // is what stops a forced, less accurate rewrite later.
      if (typeof probe.replacement === 'string') {
        assert.ok(probe.replacement.length > 0);
      } else {
        assert.equal(probe.replacement, null, `${probe.api} must record a replacement or null`);
        assert.ok(typeof probe.noReplacementReason === 'string' && probe.noReplacementReason.length > 0,
          `${probe.api} is private with no replacement and must record the reason`);
      }
    }
    // A surface owned by cordis itself must answer on a freshly built context.
    // If it does not, it is not a documented member and the class is wrong.
    if (probe.kind === SURFACE_PUBLIC && probe.owner === '@deepseek-ai/cordis' && probe.api.startsWith('ctx.')) {
      assert.equal(probe.ok, true, `${probe.api} is classified public but is absent from a real context`);
    }
  }

  assert.deepEqual(probes.filter((probe) => probe.kind === SURFACE_PRIVATE).map((probe) => probe.api), [
    'ctx.reflect._getImpl() (service implementations)',
    'ctx.events._hooks (event listeners)',
  ]);
  // The only required surfaces a bare context cannot answer are the host
  // services a live session binds; nothing cordis-owned and nothing the
  // documented replacement covers is missing.
  assert.deepEqual(unavailable, [
    'ctx.tools.getAll()/ctx.tools.schemas() (visible tool catalogue)',
    'dynamicCordisRunner.snapshot()',
  ]);
  assert.deepEqual(advisoryUnavailable, [
    'ctx.agentPresets.resolve()/mount() + agents.create({ setup }) / agents.resume({ resumeSessionId, setup })',
    'ctx.tools.execute() / tools/result ToolExecution.rootCallId',
    "ctx.get('pluginPackages').packageOf() (resolved host packages)",
    "ctx.get('profileContext') (booted profile identity)",
    "ctx.get('loader').entries() (live loader entries)",
    "ctx.get('cordisInspect').list() (providers)",
  ]);

  const impl = probes.find((probe) => probe.api.includes('_getImpl'));
  assert.equal(impl.resolution, 'public: ctx.reflect.store + Context.isolate');
  assert.equal(impl.publicAlternativeOk, true);
});

test('a host that dropped a replaced private surface still reports it as satisfied', async () => {
  const ctx = new Context();
  Object.defineProperty(ctx.reflect, '_getImpl', { value: undefined, configurable: true });
  const extra = { promotionRuntime: { capabilities: { entryResolver: true, treeAwait: true, refresh: true, liveRootEntries: true, entryYamlCodec: INCLUDE_ENTRY_YAML_CODEC.PARSE_ENTRY_YAML } } };
  const { probes } = probeSurfaces(ctx, extra);
  const impl = probes.find((probe) => probe.api.includes('_getImpl'));
  assert.equal(impl.ok, true, 'the documented replacement must satisfy the surface on its own');
  assert.equal(impl.resolution, 'public: ctx.reflect.store + Context.isolate');
  assert.equal(impl.publicAlternativeOk, true);

  // A private surface without a public replacement must degrade when dropped.
  const stripped = new Context();
  Object.defineProperty(stripped, 'events', { value: {}, configurable: true });
  const strippedProbes = probeSurfaces(stripped, extra);
  assert.ok(strippedProbes.unavailable.some((api) => api.includes('events._hooks')));
  assert.equal(strippedProbes.privateSurfaces.includes('ctx.events._hooks (event listeners)'), true);
  assert.deepEqual(strippedProbes.publicReplacements, [
    { api: 'ctx.reflect._getImpl() (service implementations)', replacement: 'ctx.reflect.store + Context.isolate' },
    {
      api: 'official Include instance state (root.data, entry resolution, refresh(), entry.fiber/options/disabled)',
      replacement: 'EntryTree.resolve(rowId) instead of EntryTree.store[rowId]',
    },
  ]);
});

// Regression: a surface whose probe accepts the wrong shape is reported as
// answered on a host that cannot answer it. `profileContext` binds the host's own
// `ProfileContext`, and every reader in this bundle takes exactly one field of it:
// `lib/index.js`, `promoted-consumer.js` (`resolveConsumerProfile`),
// `self-evolution-review.js` and the orchestrator all read `?.name` as the
// identifier of the profile this process booted, falling back to
// `config.profile` / `DSH_PROFILE` / `null` when it is not a usable string.
// `isObject()` alone therefore reported the surface as satisfied for a bind that
// carries nothing the code can use — an empty object was indistinguishable from
// a working profile identity in `runtime.internal-api`, which is the one check
// that exists to say whether this read works.
test('the profile surface probes the shape its readers use, not just a bound object', () => {
  const api = "ctx.get('profileContext') (booted profile identity)";
  const probed = (ctx) => probeSurfaces(ctx).probes.find((probe) => probe.api === api).ok;
  const answers = (service) => probed({ get: (name) => name === 'profileContext' ? service : undefined });

  assert.equal(answers(undefined), false, 'an absent service is unavailable');
  assert.equal(answers(null), false);
  assert.equal(answers({}), false, 'an empty object carries no profile identity, so nothing is answered');
  assert.equal(answers({ dir: '/home/example/.dsh/profiles/web' }), false, 'a ProfileContext without a usable name is not a profile identity');
  assert.equal(answers({ name: '' }), false, 'an empty name is not a profile identifier');
  assert.equal(answers({ name: '   ' }), false, 'a blank name is not a profile identifier either');
  assert.equal(answers({ name: 42 }), false, 'the readers require a string');
  assert.equal(answers('web'), false, 'a primitive answer is not the service');
  assert.equal(answers({ name: 'web' }), true, 'the shape every reader uses satisfies the surface');

  // Contained like every other probe: a throwing getter answers "unavailable",
  // it does not escape the probe and does not become a lifecycle result.
  const hostile = {};
  Object.defineProperty(hostile, 'name', { get() { throw new Error('unreadable'); } });
  assert.equal(answers(hostile), false);
  const throwing = probeSurfaces({ get() { throw new Error('dependency not loaded'); } });
  assert.equal(throwing.probes.find((probe) => probe.api === api).ok, false);
  assert.ok(throwing.advisoryUnavailable.includes(api), 'an unreadable advisory service stays advisory, never required-unavailable');
});

// Regression: the `profileContext` surface once described itself as feeding
// `host.profile-version-consistency`, which reads as "the booted profile is an
// input to the cross-profile skew check". It is not. That check
// (`diagnoseProfileVersionSkew` in `lib/diagnostics.js`, id
// `host.profile-version-consistency`) compares installed manifests across
// `options.profileCandidates` - the profiles the doctor was told to inspect - while
// this surface reads the one profile the process booted and feeds the in-session
// attribution (`host.install` and the composed loader tree). Two independent
// facts, so the record may only state the second. The assertion is on the claim,
// not on the sentence: pinning the wording would fail on a copy edit.
test('the profile surface does not claim the multi-profile version check', () => {
  const api = "ctx.get('profileContext') (booted profile identity)";
  const entry = recordedSurfaces().find((surface) => surface.api === api);
  assert.ok(entry, 'the booted-profile surface must be recorded');
  const description = `${entry.reads} ${entry.contract}`;
  for (const claim of [/profile-version-consistency/i, /version consistency/i]) {
    assert.equal(claim.test(description), false,
      `the booted profile is not an input to that check, so the record must not claim it: ${description}`);
  }
});

// The host-service reads this bundle performs, in every spelling the sources use:
// `ctx.get('x')`, `ctx?.get('x')`, `ctx.get?.('x')`, `ctx?.get?.('x')`, and the
// same through an owning context (`this.ctx…`). The receiver has to end in `ctx`,
// otherwise an unrelated map read (`composed.sections.get('dsh-evolution')`) would
// be reported as a host service.
const HOST_SERVICE_READ = /\b[\w$]*ctx\s*\??\.\s*get\s*(?:\?\.)?\s*\(\s*(['"])([A-Za-z][\w-]*)\1\s*\)/g;
const hostServiceReads = (source) => [...source.matchAll(HOST_SERVICE_READ)].map((match) => match[2]);

// The scan used to accept only the plain `ctx.get('<name>')` call, so the optional
// spellings — which is how most of these reads are written, because `ctx.get` is
// absent on some hosts — were silently outside the scan it claims to perform.
test('the host-service scan sees every spelling of the accessor', () => {
  assert.deepEqual(hostServiceReads([
    "const a = ctx.get('plainService');",
    "const b = ctx?.get('optionalReceiver');",
    "const c = ctx.get?.('optionalMethod');",
    "const d = ctx?.get?.('fullyOptional');",
    "const e = this.ctx.get?.('owningContext');",
  ].join('\n')), ['plainService', 'optionalReceiver', 'optionalMethod', 'fullyOptional', 'owningContext']);
  // The exact shape `lib/desktop-task-host.js` uses for `agentPresets`.
  assert.deepEqual(hostServiceReads("const presets = ctx.get?.('agentPresets') ?? null;"), ['agentPresets']);
  assert.deepEqual(hostServiceReads("const section = composed?.sections?.get('dsh-evolution');"), [], 'a map read is not a host-service read');
  assert.deepEqual(hostServiceReads("const p = state.positions.get('id');"), []);
});

// Regression: `lib/cordis-compat.js` is the single source of truth for the host
// surfaces this bundle touches, and `runtime.internal-api` reports each recorded
// entry individually. A host service the code reads through the host's `get()`
// accessor but the table does not record is therefore invisible to that report: a
// host that drops or renames it degrades the session and nothing says so.
// `lib/index.js` read `ctx.get('profileContext')` to attribute the in-session
// report to the profile it was booted from while every sibling host service
// (tools, loader, pluginPackages, cordisInspect) was recorded, so the profile
// attribution could fall back to `null` without a single probe turning degraded.
// The scan runs over the real sources, so a new read cannot arrive without its
// record.
test('every host service the bundle reads through ctx.get() is a recorded surface', async () => {
  const files = [];
  const walk = async (directory) => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(target);
      else if (entry.name.endsWith('.js')) files.push(target);
    }
  };
  await walk(path.join(repoRoot, 'lib'));

  const read = new Map();
  for (const file of files) {
    const source = await fs.readFile(file, 'utf8');
    for (const service of hostServiceReads(source)) {
      if (!read.has(service)) read.set(service, []);
      read.get(service).push(path.relative(repoRoot, file));
    }
  }

  assert.deepEqual([...read.keys()].sort(), [
    'agentPresets', 'cordisInspect', 'loader', 'pluginPackages', 'profileContext', 'tools',
  ], 'the scanned host-service reads changed; review them against the recorded surfaces');
  const recorded = recordedSurfaces().map((surface) => surface.api).join('\n');
  for (const [service, sites] of read) {
    assert.ok(recorded.includes(service),
      `ctx.get('${service}') is read by ${sites.join(', ')} but is not a recorded surface, so runtime.internal-api cannot report it`);
  }
});

// ---------------------------------------------------------------------------
// the tool catalogue protocol
// ---------------------------------------------------------------------------

/**
 * One definition set, in the two shapes the host range produces: `schemas()`
 * answers with the model-facing projection, `getAll()` with the full definition
 * objects (execute callbacks, presenters and every other private field).
 */
const catalogueDefinitions = () => [
  { name: 'alpha_tool', description: 'first', parameters: { type: 'object', properties: { a: { type: 'string' } } } },
  { name: 'beta_tool', description: 'second', parameters: { type: 'object', properties: {} }, deferLoading: true },
  { name: 'gamma_tool', description: 'third', parameters: { type: 'object', properties: { p: { type: 'array', items: { type: 'string' } } } }, deferLoading: false },
];

/** The projection every host before 0.3.0-rc.1 already applied in `schemas()`. */
const legacyProjection = (definition) => ({
  name: definition.name,
  description: definition.description,
  parameters: structuredClone(definition.parameters),
  ...(definition.deferLoading === true ? { deferLoading: true } : {}),
});

const fullDefinitions = () => catalogueDefinitions().map((definition) => ({
  ...definition,
  execute: async () => 'never called',
  presenter: 'private-presenter',
  output: { schema: { type: 'object' } },
  isConcurrencySafe: () => true,
}));

const catalogueHost = (tools) => ({ tools });

test('the catalogue reader selects by presence across every host shape', () => {
  const calls = [];
  const legacyRows = catalogueDefinitions().map(legacyProjection);
  const legacy = catalogueHost({ schemas: (scope, toolSet) => { calls.push(['schemas', scope, toolSet]); return legacyRows; } });
  const fromLegacy = readToolCatalogue(legacy);
  assert.equal(fromLegacy.api, TOOL_CATALOGUE_API.SCHEMAS);
  assert.deepEqual(fromLegacy.tools.map((tool) => tool.name), ['alpha_tool', 'beta_tool', 'gamma_tool']);
  // Rows the host already projected and detached are returned as they came:
  // re-snapshotting them would re-derive bytes that host froze.
  assert.equal(fromLegacy.tools[0].parameters, legacyRows[0].parameters);
  assert.equal(toolCatalogueApi(legacy), TOOL_CATALOGUE_API.SCHEMAS);
  assert.equal(toolCatalogueAvailable(legacy), true);

  const modern = catalogueHost({ getAll: () => fullDefinitions() });
  const fromModern = readToolCatalogue(modern);
  assert.equal(fromModern.api, TOOL_CATALOGUE_API.GET_ALL);
  assert.deepEqual(fromModern.tools.map((tool) => tool.name), ['alpha_tool', 'beta_tool', 'gamma_tool']);
  assert.equal(toolCatalogueApi(modern), TOOL_CATALOGUE_API.GET_ALL);

  // Both present: `getAll()` answers and the legacy method is never touched.
  const both = catalogueHost({
    getAll: () => fullDefinitions(),
    schemas: () => { throw new Error('schemas() must not be used when getAll() exists'); },
  });
  assert.equal(readToolCatalogue(both).api, TOOL_CATALOGUE_API.GET_ALL);
  assert.equal(toolCatalogueApi(both), TOOL_CATALOGUE_API.GET_ALL);

  // Neither present: an explicit failure, never an empty catalogue.
  for (const host of [catalogueHost({}), catalogueHost({ schemas: 'not-a-function' }), {}]) {
    assert.equal(toolCatalogueApi(host), null);
    assert.equal(toolCatalogueAvailable(host), false);
    assert.throws(() => readToolCatalogue(host), (error) => error.code === 'E_TOOL_CATALOGUE_UNAVAILABLE');
  }

  // A partial stub reachable through `ctx.get('tools')` cannot mask the real
  // registry behind `ctx.tools`.
  const masked = { get: () => ({ name: 'tools' }), tools: { getAll: () => fullDefinitions() } };
  assert.equal(readToolCatalogue(masked).api, TOOL_CATALOGUE_API.GET_ALL);
});

test('the caller scope and the legacy ToolSet are passed through unchanged', () => {
  const calls = [];
  const scope = { agent: 'the-caller-scope' };
  const rows = catalogueDefinitions().map(legacyProjection);
  const scoped = catalogueHost({
    schemas: (...args) => { calls.push(args); return rows; },
  });

  readToolCatalogue(scoped, { scope });
  readToolCatalogue(scoped);
  assert.equal(calls[0][0], scope, 'the caller scope is passed through by identity');
  assert.equal(calls[0].length, 1, 'an unspecified scope is never invented');
  assert.equal(calls[1][0], undefined);

  // A legacy ToolSet keeps the host\'s own filtering semantics: the filtered
  // answer contains no extra tool.
  const filtered = catalogueHost({
    schemas: (...args) => {
      calls.push(args);
      const toolSet = args[1];
      return toolSet === undefined ? rows : rows.filter((row) => toolSet.has(row.name));
    },
  });
  const subset = readToolCatalogue(filtered, { scope, toolSet: new Set(['alpha_tool']) });
  assert.deepEqual(subset.tools.map((tool) => tool.name), ['alpha_tool']);
  assert.deepEqual(calls.at(-1), [scope, new Set(['alpha_tool'])]);

  // `getAll()` has no equivalent filter, so an explicit ToolSet is refused
  // instead of silently returning the larger unfiltered set.
  let modernCalls = 0;
  const modern = catalogueHost({ getAll: () => { modernCalls += 1; return fullDefinitions(); } });
  assert.throws(
    () => readToolCatalogue(modern, { scope, toolSet: new Set(['alpha_tool']) }),
    (error) => error.code === 'E_TOOL_CATALOGUE_TOOLSET_UNSUPPORTED',
  );
  assert.equal(modernCalls, 0, 'a refused ToolSet never reaches the registry');
});

test('an rc.3 native allow-list root narrows scoped reads without declaring the catalogue unreadable', () => {
  // DSH 0.3.0-rc.3's tool-registry-native accepts config.allow and filters the
  // live registrations per viewing scope: Standard sees the plugin tools, the
  // built-in Chat root only admits web_search/web_fetch. The reader must pass
  // the scope through and return exactly that scoped view; the unscoped
  // deployment read (used by the doctor) still sees every registration.
  const all = [
    ...fullDefinitions(),
    { name: 'evolution_plan', description: 'plugin tool', parameters: { type: 'object', properties: {} } },
    { name: 'web_search', description: 'web search', parameters: { type: 'object', properties: {} } },
    { name: 'web_fetch', description: 'web fetch', parameters: { type: 'object', properties: {} } },
  ];
  const chatScope = { preset: 'chat' };
  const standardScope = { preset: 'standard' };
  const allow = new Set(['web_search', 'web_fetch']);
  const root = {
    get: (name, scope) => (scope === chatScope && !allow.has(name) ? undefined : all.find((tool) => tool.name === name)),
    getAll: (scope) => (scope === chatScope ? all.filter((tool) => allow.has(tool.name)) : all),
  };
  const ctx = { tools: root };
  assert.deepEqual(readToolCatalogue(ctx, { scope: chatScope }).tools.map((tool) => tool.name), ['web_search', 'web_fetch']);
  assert.deepEqual(readToolCatalogue(ctx, { scope: standardScope }).tools.map((tool) => tool.name),
    ['alpha_tool', 'beta_tool', 'gamma_tool', 'evolution_plan', 'web_search', 'web_fetch']);
  assert.equal(readToolCatalogue(ctx).tools.some((tool) => tool.name === 'evolution_plan'), true);
  assert.equal(root.get('evolution_plan', chatScope), undefined);
  assert.equal(root.get('evolution_plan', standardScope)?.name, 'evolution_plan');
  assert.equal(toolCatalogueReadable(ctx, { scope: chatScope }), true);
  assert.equal(toolCatalogueReadable(ctx, { scope: standardScope }), true);
});

test('both host generations produce the same projection, in the host order', () => {
  const legacy = readToolCatalogue(catalogueHost({ schemas: () => catalogueDefinitions().map(legacyProjection) }));
  const modern = readToolCatalogue(catalogueHost({ getAll: () => fullDefinitions() }));
  assert.deepEqual(modern.tools, legacy.tools);

  // The allowlist is exactly name/description/parameters, plus deferLoading only
  // when it is exactly true.
  assert.deepEqual(Object.keys(modern.tools[0]), ['name', 'description', 'parameters']);
  assert.deepEqual(Object.keys(modern.tools[1]), ['name', 'description', 'parameters', 'deferLoading']);
  assert.equal(Object.hasOwn(modern.tools[2], 'deferLoading'), false, 'deferLoading: false is omitted, not copied');
  assert.equal('execute' in modern.tools[0], false);
  assert.equal('presenter' in modern.tools[0], false);
  assert.equal('output' in modern.tools[0], false);
  assert.equal('isConcurrencySafe' in modern.tools[0], false);

  // The host owns ordering and conflict decisions: two rows sharing a name are
  // reported twice, in the order the registry returned them.
  const conflicted = readToolCatalogue(catalogueHost({ getAll: () => [
    { name: 'twin', description: 'late', parameters: {} },
    { name: 'other', description: 'middle', parameters: {} },
    { name: 'twin', description: 'early', parameters: {} },
  ] }));
  assert.deepEqual(conflicted.tools.map((tool) => `${tool.name}:${tool.description}`), ['twin:late', 'other:middle', 'twin:early']);
});

test('parameters are snapshotted losslessly, detached, and keep an own __proto__ key', async () => {
  const { snapshotJsonValue } = await import('@deepseek-ai/dsh-util-values');
  const protoPayload = () => JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"},"plain":{"type":"number"}}}');
  const deep = () => ({ type: 'object', properties: { a: { items: { properties: { b: { type: 'array', items: { type: 'string' } } } } } } });
  const cases = [
    ['proto-key', protoPayload()],
    ['deep', deep()],
    ['array-root', [1, 'two', null, { three: true }]],
    ['scalar-root', 'text'],
    ['null-root', null],
    ['null-prototype', Object.assign(Object.create(null), { a: 1 })],
  ];
  for (const [label, parameters] of cases) {
    const { tools } = readToolCatalogue(catalogueHost({ getAll: () => [{ name: `tool_${label}`, description: label, parameters }] }));
    const projected = tools[0].parameters;
    // Differential against the official snapshot the host itself uses.
    assert.deepEqual(projected, snapshotJsonValue(parameters), `${label} must equal the official lossless snapshot`);
    assert.equal(JSON.stringify(projected), JSON.stringify(snapshotJsonValue(parameters)), `${label} must be byte-identical`);
  }

  // An own `__proto__` data key stays an own data key: it is neither dropped nor
  // turned into the prototype of the projected tree (invariant 12).
  const payload = protoPayload();
  const { tools } = readToolCatalogue(catalogueHost({ getAll: () => [{ name: 'proto_tool', description: 'proto', parameters: payload }] }));
  const projected = tools[0].parameters;
  assert.equal(Object.getPrototypeOf(projected), Object.prototype);
  const properties = projected.properties;
  assert.equal(Object.getPrototypeOf(properties), Object.prototype);
  assert.equal(Object.hasOwn(properties, '__proto__'), true, 'the key must survive as an own data property');
  assert.deepEqual(Object.keys(properties), ['__proto__', 'plain']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(properties, '__proto__')?.value, { type: 'string' });
  assert.deepEqual(properties.plain, { type: 'number' });

  // The snapshot is detached: later edits to the live definition cannot reach
  // the projected catalogue.
  const live = deep();
  const read = readToolCatalogue(catalogueHost({ getAll: () => [{ name: 'detached_tool', parameters: live }] })).tools[0].parameters;
  live.properties.a.added = { type: 'boolean' };
  live.mutated = true;
  assert.equal('added' in read.properties.a, false);
  assert.equal('mutated' in read, false);
  assert.notEqual(read, live);
});

test('a value that is not lossless JSON is refused instead of approximated', () => {
  const cyclic = { type: 'object' };
  cyclic.self = cyclic;
  class Exotic { constructor() { this.a = 1; } }
  const nonEnumerable = {};
  Object.defineProperty(nonEnumerable, 'hidden', { value: 1, enumerable: false });
  const sparse = [1, , 3];
  const rejected = [
    ['function', { fn: () => null }],
    ['undefined', { missing: undefined }],
    ['bigint', { big: 1n }],
    ['symbol-key', { [Symbol('s')]: 1 }],
    ['nan', { n: Number.NaN }],
    ['infinity', { n: Number.POSITIVE_INFINITY }],
    ['negative-zero', { n: -0 }],
    ['cycle', cyclic],
    ['class-instance', new Exotic()],
    ['non-enumerable', nonEnumerable],
    ['sparse-array', sparse],
    ['undefined-root', undefined],
  ];
  for (const [label, parameters] of rejected) {
    assert.throws(
      () => readToolCatalogue(catalogueHost({ getAll: () => [{ name: `tool_${label}`, description: label, parameters }] })),
      (error) => error.code === 'E_TOOL_CATALOGUE_PARAMETERS_NOT_LOSSLESS',
      `${label} must be refused, not approximated`,
    );
  }
});

test('a broken catalogue read or an illegal result is a failure, never an empty list', () => {
  const boom = Object.assign(new Error('registry exploded'), { code: 'E_HOST_REGISTRY' });
  for (const api of ['getAll', 'schemas']) {
    assert.throws(
      () => readToolCatalogue(catalogueHost({ [api]: () => { throw boom; } })),
      (error) => error === boom,
      `${api}() errors propagate unchanged and are never retried as the other method`,
    );
  }
  // A scoped read that throws is not retried without the scope.
  const calls = [];
  const scoped = catalogueHost({ schemas: (scope) => { calls.push(scope); if (scope !== undefined) throw new Error('scope rejected'); return []; } });
  assert.throws(() => readToolCatalogue(scoped, { scope: { agent: 'x' } }), /scope rejected/);
  assert.deepEqual(calls, [{ agent: 'x' }], 'a failed scoped read is never retried globally');

  for (const [label, rows] of [
    ['non-array', { length: 1 }],
    ['array-like-object', { 0: { name: 'x' }, length: 1 }],
    ['null-row', [null]],
    ['string-row', ['tool']],
    ['array-row', [[]]],
    ['missing-name', [{ description: 'no name' }]],
    ['empty-name', [{ name: '', description: 'blank' }]],
    ['non-string-name', [{ name: 42 }]],
  ]) {
    for (const api of ['getAll', 'schemas']) {
      assert.throws(
        () => readToolCatalogue(catalogueHost({ [api]: () => rows })),
        (error) => error.code === 'E_TOOL_CATALOGUE_INVALID',
        `${api}: ${label} must fail instead of masquerading as a catalogue`,
      );
    }
  }
});

test('the published capability follows the same catalogue decision', () => {
  const modern = catalogueHost({ getAll: () => [] });
  const legacy = catalogueHost({ schemas: () => [] });
  for (const host of [modern, legacy]) {
    assert.deepEqual(withToolCatalogueCapability({ fiberLifecycle: true, toolsRegistry: false }, host), {
      fiberLifecycle: true, toolsRegistry: true,
    });
  }
  assert.deepEqual(withToolCatalogueCapability({ fiberLifecycle: true, toolsRegistry: true }, catalogueHost({})), {
    fiberLifecycle: true, toolsRegistry: false,
  });
  assert.equal(withToolCatalogueCapability(null, modern), null);
});

test('readability is a separate fact from method presence', () => {
  // A host can publish the method and still be unreadable: a closed registry, a
  // wrong return shape or a definition the projection refuses. Presence alone
  // says "this host has the surface", never "the catalogue can be read", and the
  // capability gate, the surface probe and the count all depend on the latter.
  const boom = Object.assign(new Error('registry exploded'), { code: 'E_HOST_REGISTRY' });
  const unreadable = [
    ['getAll() throws', catalogueHost({ getAll: () => { throw boom; } })],
    ['getAll() returns a non-array', catalogueHost({ getAll: () => ({ length: 0 }) })],
    ['schemas() throws', catalogueHost({ schemas: () => { throw boom; } })],
    ['getAll() returns an unprojectable definition', catalogueHost({ getAll: () => [{ name: 'broken', parameters: { fn: () => null } }] })],
  ];
  const catalogueSurface = (host) => probeSurfaces(host).probes.find((probe) => probe.api.includes('visible tool catalogue'));
  for (const [label, host] of unreadable) {
    assert.notEqual(toolCatalogueApi(host), null, `${label}: the method is still published`);
    assert.equal(toolCatalogueAvailable(host), true, `${label}: presence is unchanged`);
    assert.equal(toolCatalogueReadable(host), false, `${label}: presence is not readability`);
    assert.equal(withToolCatalogueCapability({ toolsRegistry: true }, host).toolsRegistry, false,
      `${label}: a host nobody can read allows no record that needs the tool surface`);
    const surface = catalogueSurface(host);
    assert.equal(surface.ok, false, `${label}: the surface is not ok`);
    assert.equal(surface.count, null, `${label}: no count is claimed`);
    assert.match(surface.resolution, /present but unreadable/, `${label}: the report separates "no method" from "unreadable"`);
    assert.match(surface.resolution, new RegExp(`ctx\\.tools\\.${toolCatalogueApi(host)}\\(\\)`), `${label}: the method that failed is named`);
  }

  // Every readable host answers exactly as before.
  const readable = [
    catalogueHost({ getAll: () => fullDefinitions() }),
    catalogueHost({ schemas: () => catalogueDefinitions().map(legacyProjection) }),
  ];
  for (const host of readable) {
    assert.equal(toolCatalogueReadable(host), true);
    assert.equal(withToolCatalogueCapability({ toolsRegistry: false }, host).toolsRegistry, true);
    assert.equal(catalogueSurface(host).ok, true);
  }

  // A host with no method at all stays "absent", not "unreadable": the two
  // shapes lead to different reports even though neither can be read.
  const absent = catalogueHost({});
  assert.equal(toolCatalogueReadable(absent), false);
  assert.match(catalogueSurface(absent).resolution, /unavailable: this host publishes neither/);
});

test('the runtime inventory reads the same catalogue and keeps the unknown contract', () => {
  const definitions = [{ name: 'runtime_tool', description: 'visible', parameters: { type: 'object', properties: {} }, execute: () => null }];
  const runner = { snapshot: () => [] };
  const agent = { id: 'agent-1' };

  const modern = inspectRuntime(catalogueHost({ getAll: () => definitions }), agent, runner);
  assert.deepEqual(modern.tools, [{ name: 'runtime_tool', description: 'visible', parameters: { type: 'object', properties: {} } }]);
  assert.equal(modern.recoveryProof.unknown.includes('tool-registry'), false);
  assert.deepEqual(modern.capabilities.tools, ['runtime_tool']);

  // A host with neither method, a throwing read and an unprojectable definition
  // all keep `tool-registry` unknown instead of reporting an empty inventory.
  for (const host of [catalogueHost({}), catalogueHost({ getAll: () => { throw new Error('boom'); } }), catalogueHost({ getAll: () => [{ name: 'broken', parameters: { fn: () => null } }] })]) {
    const inventory = inspectRuntime(host, agent, runner);
    assert.deepEqual(inventory.tools, []);
    assert.equal(inventory.recoveryProof.unknown.includes('tool-registry'), true);
  }
});

test('the catalogue surface reports which method answered', async () => {
  const legend = (ctx) => probeSurfaces(ctx).probes.find((probe) => probe.api.includes('visible tool catalogue'));
  const legacy = legend(catalogueHost({ schemas: () => [] }));
  assert.equal(legacy.ok, true);
  assert.equal(legacy.count, 0);
  assert.match(legacy.resolution, /read through ctx\.tools\.schemas\(\)/);

  const modern = legend(catalogueHost({ getAll: () => fullDefinitions() }));
  assert.equal(modern.ok, true);
  assert.equal(modern.count, 3);
  assert.match(modern.resolution, /read through ctx\.tools\.getAll\(\)/);

  const absent = legend(catalogueHost({}));
  assert.equal(absent.ok, false);
  assert.equal(absent.count, null);
  assert.match(absent.resolution, /unavailable: this host publishes neither/);
  assert.match(absent.contract, /getAll\(scope\?\)/);
  assert.match(absent.contract, /schemas\(scope\?, toolSet\?\)/);

  // The declared host surface for ToolsService.getAll() is recorded up to the
  // newest verified host, 0.4.0-rc.2, not only 0.4.0-rc.1.
  const catalogueSurface = probeSurfaces(new Context()).probes.find((probe) => probe.api.includes('visible tool catalogue'));
  assert.ok(catalogueSurface, 'the visible tool catalogue surface must be probed');
  assert.match(catalogueSurface.contract, /from 0\.3\.0-rc\.1 through 0\.4\.0-rc\.2/);

  // A real host context answers through `ctx.get('tools')`/`ctx.tools`.
  const ctx = new Context();
  class Tools extends Service {
    constructor(c) { super(c, 'tools'); this.entries = new Map(); }
    register(definition) { this.entries.set(definition.name, definition); return () => this.entries.delete(definition.name); }
    schemas(scope) { return [...this.entries.values()].map((definition) => ({ name: definition.name, description: definition.description, parameters: definition.parameters })); }
  }
  await ctx.plugin(Tools).await();
  ctx.tools.register({ name: 'live_tool', description: 'live', parameters: { type: 'object', properties: {} } });
  const live = readToolCatalogue(ctx);
  assert.equal(live.api, TOOL_CATALOGUE_API.SCHEMAS);
  assert.deepEqual(live.tools, [{ name: 'live_tool', description: 'live', parameters: { type: 'object', properties: {} } }]);
  assert.equal(legend(ctx).count, 1);
});

test('the entry-YAML codec binding is recorded at mount and reported by the surface probe', async () => {
  const ctx = new Context();
  const codecSurface = (extra) => probeSurfaces(ctx, extra).probes.find((probe) => probe.api.includes('entry-YAML codec'));
  const extra = (codec) => ({
    promotionRuntime: {
      capabilities: {
        entryResolver: true, treeAwait: true, refresh: true, liveRootEntries: true,
        ...(codec === undefined ? {} : { entryYamlCodec: codec }),
      },
    },
  });

  const modern = codecSurface(extra(INCLUDE_ENTRY_YAML_CODEC.PARSE_ENTRY_YAML));
  assert.ok(modern, 'the entry-YAML codec must be a recorded surface');
  assert.equal(modern.kind, SURFACE_PUBLIC);
  assert.equal(modern.owner, '@deepseek-ai/cordis-plugin-include');
  // Both families are supported, so the binding is reported rather than gated.
  assert.equal(modern.required, false);
  assert.equal(modern.ok, true);
  assert.match(modern.resolution, /parseEntryYaml\(\)\/stringifyEntryYaml\(\) \(1\.2\)/);
  assert.match(modern.contract, /1\.2\.0/);
  assert.match(modern.contract, /REMOVED in 1\.2\.0/);
  assert.match(modern.contract, /entryListSchema/);

  const legacy = codecSurface(extra(INCLUDE_ENTRY_YAML_CODEC.ENTRY_LIST_SCHEMA));
  assert.equal(legacy.ok, true);
  assert.match(legacy.resolution, /entryListSchema \+ js-yaml load\/dump \(1\.1\)/);

  // Nothing mounted, or an unrecognized binding: not claimed, and the reason is
  // stated instead of guessed.
  const unobservable = codecSurface(extra(undefined));
  assert.equal(unobservable.ok, false);
  assert.match(unobservable.resolution, /not observable/);
  assert.equal(probeSurfaces(ctx, {}).probes.find((probe) => probe.api.includes('entry-YAML codec')).ok, false);

  // A real mount records the binding it actually resolved, and the probe reads
  // that value back.
  const { compositionPath } = await promotedFixture('include-codec-surface');
  const { runtime } = await mountedContext(compositionPath);
  assert.ok(Object.values(INCLUDE_ENTRY_YAML_CODEC).includes(runtime.capabilities.entryYamlCodec));
  const live = probeSurfaces(new Context(), { promotionRuntime: { capabilities: runtime.capabilities } })
    .probes.find((probe) => probe.api.includes('entry-YAML codec'));
  assert.equal(live.ok, true);
  assert.equal(live.resolution.includes(`(${runtime.capabilities.entryYamlCodec})`), true);
});

test('the EventOptions listener surface is probed and object options are honored', async () => {
  const ctx = new Context();
  const probe = probeSurfaces(ctx).probes.find((entry) => entry.api.includes('ctx.on()/ctx.once()'));
  assert.ok(probe, 'the listener registration surface must be recorded');
  assert.equal(probe.kind, SURFACE_PUBLIC);
  assert.equal(probe.owner, '@deepseek-ai/cordis');
  assert.equal(probe.required, true);
  assert.equal(probe.ok, true);

  const order = [];
  ctx.on('compat/probe-event', () => order.push('normal'));
  ctx.on('compat/probe-event', () => order.push('prepend'), { prepend: true });
  ctx.emit('compat/probe-event');
  assert.deepEqual(order, ['prepend', 'normal'], 'Cordis 4.3 EventOptions object ordering must work');

  let hits = 0;
  ctx.once('compat/probe-once', () => { hits += 1; }, { global: true });
  ctx.emit('compat/probe-once');
  ctx.emit('compat/probe-once');
  assert.equal(hits, 1, 'once() with EventOptions must dispose after its first delivery');
});

test('the Include state surface requires the refresh() commit seam', () => {
  const ctx = new Context();
  const stateProbe = (capabilities) => probeSurfaces(ctx, { promotionRuntime: { capabilities } })
    .probes.find((entry) => entry.api.includes('Include instance state'));
  const base = { entryResolver: true, treeAwait: true, liveRootEntries: true };
  assert.equal(stateProbe(base).ok, false, 'a mount that cannot prove refresh() must not satisfy the Include surface');
  assert.equal(stateProbe({ ...base, refresh: true }).ok, true);
  assert.match(stateProbe({ ...base, refresh: true }).resolution, /refresh/);
});

test('the doctor CLI starts with no host package resolvable', async () => {
  // lib/cordis-compat.js must not import a host package: the doctor entry runs
  // in a plugin-only profile where `@deepseek-ai/cordis` and friends are not on
  // plain Node's resolution path. Copying the bundle files without any
  // node_modules reproduces that exactly, so a reintroduced host import fails
  // here instead of only in a real install.
  const root = await scratch('doctor-boundary');
  for (const relative of ['lib', 'scripts', 'package.json']) {
    await fs.cp(path.join(repoRoot, relative), path.join(root, relative), { recursive: true });
  }
  const home = path.join(root, 'empty-home');
  await fs.mkdir(home, { recursive: true });
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'doctor.mjs'), '--home', home, '--no-composition', '--json'], {
    cwd: root, encoding: 'utf8', timeout: 60000, env: { ...process.env, DSH_HOME: home },
  });
  assert.equal(result.stderr.includes('ERR_MODULE_NOT_FOUND'), false, `the doctor entry must not import host packages:\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(typeof report.status, 'string');
  assert.equal(report.checks.some((check) => check.id === 'runtime.internal-api'), true);
});

test('the promoted composition fixture is never written into the checkout', () => {
  for (const dir of scratchRoots) {
    assert.equal(path.resolve(dir).startsWith(path.resolve(repoRoot) + path.sep), false, `synthetic fixture leaked into the repository: ${dir}`);
  }
});

// ---------------------------------------------------------------------------
// the mounted promoted Include (real loader + real official Include)
// ---------------------------------------------------------------------------

async function promotedFixture(name, { hostCode = 'export const name = "promoted";\nexport function apply() {}\n' } = {}) {
  const root = await scratch(name);
  const compositionPath = path.join(root, 'promoted.cordis.yml');
  const pluginDir = path.join(root, 'promoted', 'dsh-evolution-promoted-aaaaaaaaaaaa');
  await fs.mkdir(path.join(pluginDir, 'lib'), { recursive: true });
  await fs.writeFile(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'dsh-evolution-promoted-aaaaaaaaaaaa', main: 'lib/index.js', type: 'module' }));
  await fs.writeFile(path.join(pluginDir, 'lib', 'index.js'), hostCode);
  const moduleUrl = pathToFileURL(path.join(pluginDir, 'lib', 'index.js')).href;
  const rowId = 'evolution-promoted-aaaaaaaaaaaa';
  await fs.writeFile(compositionPath, `- id: ${rowId}\n  name: ${JSON.stringify(moduleUrl)}\n`);
  return { root, compositionPath, moduleUrl, rowId };
}

async function mountedContext(compositionPath) {
  const ctx = new Context();
  await ctx.plugin(Loader, {}).await();
  return { ctx, runtime: await mountPromotedInclude(ctx, { compositionPath }) };
}

test('the promoted Include mount resolves and verifies through the documented loader members', async () => {
  const { compositionPath, moduleUrl, rowId } = await promotedFixture('include-mount');
  const { runtime } = await mountedContext(compositionPath);

  // The codec expectation follows the installed official Include, so a later
  // dependency bump to the 1.2 surface changes this value instead of hiding a
  // wrong binding behind a hardcoded version string.
  const installedInclude = await import('@deepseek-ai/cordis-plugin-include');
  const expectedIncludeCodec = typeof installedInclude.parseEntryYaml === 'function'
    ? INCLUDE_ENTRY_YAML_CODEC.PARSE_ENTRY_YAML
    : INCLUDE_ENTRY_YAML_CODEC.ENTRY_LIST_SCHEMA;
  assert.deepEqual(runtime.capabilities, {
    entryResolver: true, treeAwait: true, refresh: true, liveRootEntries: true, entryYamlCodec: expectedIncludeCodec,
  });
  assert.deepEqual(await runtime.verify(rowId, moduleUrl), { officialInclude: true, active: true });
  assert.deepEqual(await runtime.health(rowId, moduleUrl), { componentHealth: 'active', dependenciesPresent: true });

  // An out-of-band edit is picked up by refresh, and the row stays verifiable.
  const before = await fs.readFile(compositionPath, 'utf8');
  await fs.writeFile(compositionPath, `${before}- id: evolution-promoted-bbbbbbbbbbbb\n  name: ${JSON.stringify(moduleUrl)}\n`);
  await runtime.refresh();
  assert.deepEqual(await runtime.verify(rowId, moduleUrl), { officialInclude: true, active: true });

  // A row that is not in the composition must never verify.
  await assert.rejects(runtime.verify('evolution-promoted-deadbeefdead', moduleUrl), /not active/);
});

test('a torn composition fails closed instead of masquerading as a committed tree', async () => {
  const { compositionPath, moduleUrl, rowId } = await promotedFixture('include-torn');
  const { runtime } = await mountedContext(compositionPath);
  await runtime.verify(rowId, moduleUrl);

  await fs.writeFile(compositionPath, 'not: [a, valid, entry, list');
  // Include.refresh() deliberately swallows this; the documented pre-validate
  // step must surface it, otherwise a failed durable write would look committed.
  await assert.rejects(runtime.refresh());
});

test('a promoted module that fails to activate is reported inactive, with its cause', async () => {
  const { compositionPath, moduleUrl, rowId } = await promotedFixture('include-failing', {
    hostCode: 'export const name = "promoted-broken";\nexport function apply() { throw new Error("synthetic activation failure"); }\n',
  });
  const { runtime } = await mountedContext(compositionPath);
  await assert.rejects(runtime.verify(rowId, moduleUrl), /not active.*synthetic activation failure/s);
});

test('a disabled promoted row is rejected', async () => {
  const { compositionPath, moduleUrl, rowId } = await promotedFixture('include-disabled');
  await fs.writeFile(compositionPath, `- id: ${rowId}\n  name: ${JSON.stringify(moduleUrl)}\n  disabled: true\n`);
  const { runtime } = await mountedContext(compositionPath);
  await assert.rejects(runtime.verify(rowId, moduleUrl), /not active/);
});
