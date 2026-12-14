// A context-policy canary carries a durable functional-check obligation. A
// startup health replay can fill the numeric window but must never satisfy that
// obligation; only a matching functional observation may commit stable.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

import { EvolutionOrchestrator, persistEvidenceSnapshot } from '../lib/orchestrator.js';
import { normalizeCanaryVerification } from '../lib/canary-verification.js';
import { createDesktopTaskHost } from '../lib/desktop-task-host.js';
import {
  PROTOCOL_VERSION, SCHEMA_VERSION, mintTaskId, taskChannelPaths,
} from '../lib/desktop-task-protocol.js';
import {
  scratchRoot, promotionPaths, unitPromotionRuntime, orchestratorContext, execFor, exists, HOST_CODE,
} from './orchestrator-durability-fixtures.mjs';
import { promotionPlan, derivedPluginName, derivedPluginPath } from './promotion-plan-fixture.mjs';

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const EXPERIMENT = 'exp-round4-canary';
const OWNER = 'round4-canary-owner';
const TARGET = 'plugin:round4-canary';
const BINDING = sha256('round4-functional-check');

function canaryConfig(root) {
  return {
    presetDir: root,
    startupDrift: false,
    eventBridge: { emit: () => ({}) },
    eventBridgePath: path.join(root, 'events.jsonl'),
    eventBridgeKey: 'k'.repeat(32),
    driftStatePath: path.join(root, 'drift.json'),
    memoryPath: path.join(root, 'memory.json'),
    promotionRuntime: unitPromotionRuntime(),
  };
}

async function scene(t, { verification = null, observations = [], window = 2 } = {}) {
  const root = await scratchRoot('round4-canary-obligation');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const ctx = orchestratorContext();
  ctx.dynamicCordisRunner = { snapshot: () => [] };
  const core = new EvolutionOrchestrator(ctx, canaryConfig(root));
  const pluginPath = derivedPluginPath(core.paths, EXPERIMENT);
  const durable = {
    pluginName: derivedPluginName(EXPERIMENT), pluginPath,
    rowId: 'evolution-promoted-round4', archivePath: path.join(core.paths.archiveDir, `${EXPERIMENT}.md`),
    presetId: 'evolution', promotionTimestamp: '2026-01-01T00:00:00.000Z',
  };
  await fsp.mkdir(core.paths.promotionStateDir, { recursive: true });
  await fsp.mkdir(core.paths.archiveDir, { recursive: true });
  await persistEvidenceSnapshot(core.paths.archiveDir, EXPERIMENT, {
    version: 1, source: 'test-sidecar', capturedAt: '2026-01-02T00:00:00.000Z',
    observations: [{ solvesProblem: true }],
    latestObservation: { solvesProblem: true, regressionPassed: true },
    cleanupProof: { status: 'recovered' }, recoveryProof: { status: 'recovered' },
    runtimeRecovered: true, durable,
    canary: { promotionTimestamp: '2026-01-01T00:00:00.000Z', healthObservationWindow: 2, startupVerified: true, observations: [] },
    ownerId: OWNER, proposal: { owner: OWNER, why: 'canary', target: TARGET, impactScope: ['runtime'], successMetrics: ['m'], createdAt: '2026-01-01T00:00:00.000Z' },
  });
  await fsp.writeFile(path.join(core.paths.promotionStateDir, 'journal.json'), JSON.stringify({
    version: 1, phase: 'canary-observing', experimentId: EXPERIMENT, ownerId: OWNER,
    proposal: { owner: OWNER, why: 'canary', target: TARGET, impactScope: ['runtime'], successMetrics: ['m'], createdAt: '2026-01-01T00:00:00.000Z' },
    targets: [TARGET], stateDir: core.paths.promotionStateDir,
    stageDir: path.join(core.paths.promotionStateDir, 'stage'),
    records: promotionPlan(core.paths, EXPERIMENT), durable,
    canary: {
      promotionTimestamp: '2026-01-01T00:00:00.000Z', healthObservationWindow: window,
      startupVerified: true, observations,
      ...(verification ? { verification } : {}),
    },
  }, null, 2));
  return { root, core };
}

const functional = (id, binding = BINDING) => ({
  experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
  dependenciesPresent: true, metricRegression: false, verificationKind: 'functional',
  barrier: { id, reached: true },
  evidence: { functionalCheck: { tool: 'read', matched: true, bindingDigest: binding } },
});

test('startup health observations cannot satisfy a functional canary obligation', async (t) => {
  // Window 1 means the startup health observation fills the numeric window on
  // its own. Pre-fix that committed stable with no functional proof at all.
  const { core } = await scene(t, {
    verification: { kind: 'functional-check', tool: 'read', bindingDigest: BINDING, requiredObservations: 1 },
    window: 1,
    observations: [],
  });
  const first = await core.observeCanary({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false,
    barrier: { id: 'startup:owner', reached: true },
    evidence: { source: 'new-session-startup' },
  }, execFor(OWNER));
  assert.equal(first.stable, false, 'a health-only observation must not commit stable');
  assert.equal(first.remainingFunctional, 1, 'the unmet functional obligation is reported');
  assert.equal(first.canary.observations.at(-1).verificationKind, 'health');
  assert.equal(await exists(path.join(core.paths.promotionStateDir, 'journal.json')), true);

  const second = await core.observeCanary(functional('task-2'), execFor(OWNER));
  assert.equal(second.stable, true, 'a matching functional observation clears the obligation');
  assert.equal(await exists(path.join(core.paths.promotionStateDir, 'journal.json')), false);
});

test('a functional check that binds to a different plan is a canary regression', async (t) => {
  const { core } = await scene(t, {
    verification: { kind: 'functional-check', tool: 'read', bindingDigest: BINDING, requiredObservations: 1 },
    observations: [],
  });
  // The numeric window still needs two observations; send one healthy startup
  // observation first, then a bound-but-mismatched functional claim.
  await core.observeCanary({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false,
    barrier: { id: 'startup:owner', reached: true }, evidence: { source: 'new-session-startup' },
  }, execFor(OWNER));
  const result = await core.observeCanary(functional('task-forged', 'a'.repeat(64)), execFor(OWNER));
  assert.equal(result.stable, undefined);
  assert.match(result.phase, /rolled-back|revert/i, `a forged binding must roll back, got ${JSON.stringify(result)}`);
});

test('the canary binding rejects malformed descriptors and distinguishes deep values', () => {
  const base = { tool: 'read', arguments: { path: '/tmp/x' }, resultPath: ['value'], observations: 2 };
  const valid = normalizeCanaryVerification({ ...base, expected: { ok: true } });
  assert.ok(valid, 'a legal descriptor is accepted');
  assert.deepEqual(valid.descriptor, { tool: 'read', arguments: { path: '/tmp/x' }, resultPath: ['value'], expected: { ok: true } });
  assert.equal(normalizeCanaryVerification({ ...base, resultPath: 'value' }), null, 'an invalid resultPath is rejected, not normalized away');
  const negZero = normalizeCanaryVerification({ ...base, expected: -0 });
  const stringZero = normalizeCanaryVerification({ ...base, expected: '-0' });
  assert.equal(negZero, null, 'numeric -0 must not collide with the string "-0"');
  assert.ok(stringZero, 'the string "-0" remains a legitimate expected value');
  assert.equal(normalizeCanaryVerification({ ...base, tool: 'bash' }), null, 'only the read-only tool set is admissible');
  assert.equal(normalizeCanaryVerification({ ...base, observations: 9 }), null);
  // A deep value must not be folded into a fixed marker: two different deep
  // expected values must never share a binding digest.
  const deep = (leaf) => ({ a: { b: { c: { d: { e: leaf } } } } });
  const first = normalizeCanaryVerification({ ...base, expected: deep('one') });
  const second = normalizeCanaryVerification({ ...base, expected: deep('two') });
  assert.ok(first && second && first.bindingDigest !== second.bindingDigest);
  const atMaxDepth = (leaf) => {
    let value = { leaf }; let cursor = value;
    // 22 wrappers put the leaf at validation depth 23 / serialization depth 24.
    for (let i = 0; i < 22; i += 1) { cursor = cursor.next = {}; }
    cursor.leaf = leaf;
    return value;
  };
  const maxA = normalizeCanaryVerification({ ...base, expected: atMaxDepth('one') });
  const maxB = normalizeCanaryVerification({ ...base, expected: atMaxDepth('two') });
  assert.ok(maxA && maxB && maxA.bindingDigest !== maxB.bindingDigest,
    'the maximum accepted depth must still bind leaf values distinctly');
  // Validation and serialization must use the SAME boundary: the wrapper adds
  // one level, so leaf at validation depth 24 would be folded into the
  // serializer's max-depth marker and collide with any other depth-24 leaf.
  const atCollisionDepth = (leaf) => {
    const root = {};
    let cursor = root;
    for (let i = 0; i < 23; i += 1) { cursor = cursor.next = {}; }
    cursor.leaf = leaf;
    return root;
  };
  assert.equal(normalizeCanaryVerification({ ...base, expected: atCollisionDepth('one') }), null,
    'a value at the serializer collision depth must be rejected, not bound');
  assert.equal(normalizeCanaryVerification({ ...base, expected: (() => {
    let value = {}; let cursor = value;
    for (let i = 0; i < 30; i += 1) { cursor.next = {}; cursor = cursor.next; }
    return value;
  })() }), null, 'over-deep input is rejected instead of colliding');
});

// The descriptor is read from its own properties only. Plugin code runs in this
// process without a sandbox (AGENTS.md invariant 9), so a polluted
// `Object.prototype` must never supply a field the owner did not declare: a
// Map/Date passes Object.keys() with zero keys and serializes as `{}`, so an
// omitted field and an explicit `{}` would otherwise get one binding digest.
test('a descriptor field is read from its own properties, never from the prototype chain', () => {
  const complete = {
    tool: 'read', arguments: { path: '/tmp/x' }, resultPath: ['value'], expected: { ok: true }, observations: 2,
  };
  assert.ok(normalizeCanaryVerification({ ...complete }), 'the fully own-property descriptor stays admissible');
  const inherited = [
    ['expected', new Map([['ok', true]])],
    ['expected', {}],
    ['arguments', new Map([['path', '/tmp/x']])],
    ['arguments', {}],
    ['resultPath', ['value']],
    ['observations', 2],
    ['tool', 'read'],
  ];
  for (const [key, value] of inherited) {
    const input = { ...complete };
    delete input[key];
    // Absent (own) keeps the documented default: arguments {}, resultPath [],
    // expected null; the two required fields (tool, observations) stay invalid.
    const absent = normalizeCanaryVerification({ ...input });
    try {
      Object.prototype[key] = value;
      assert.equal(normalizeCanaryVerification({ ...input }), null,
        `an inherited ${key} must be rejected instead of being read from the prototype chain`);
    } finally {
      delete Object.prototype[key];
    }
    assert.deepEqual(normalizeCanaryVerification({ ...input }), absent,
      `the ${key} default is unchanged once the prototype is clean`);
  }
});

// A hole is not a JSON array element: stableJson() renders it as the marker
// "[undefined]", so a hole and that literal string would share one digest.
// Array.prototype.every/some skip holes, so density is proven by walking the
// indices with an own-property check.
// A non-JSON object is not a JSON value, and `Object.keys()` of a Map / Date /
// class instance is empty, so an own-keys walk accepts it and stableJson() folds
// it into `{}` — the same bytes an empty object binds. Both production field
// sites reach this code with an object the caller never declared (a polluted
// `Object.prototype` can hold the WHOLE descriptor, so the normalizer cannot see
// that it was inherited), which is why the shape rule lives inside the shared
// validation instead of only at the call sites.
test('a non-JSON object is rejected instead of binding as an empty object', () => {
  const base = { tool: 'read', arguments: { path: '/tmp/x' }, observations: 1 };
  assert.ok(normalizeCanaryVerification({ ...base, expected: {} }), 'an empty JSON object stays admissible');
  assert.equal(normalizeCanaryVerification({ ...base, expected: new Map() }), null,
    'a Map must not bind with the bytes of expected: {}');
  assert.equal(normalizeCanaryVerification({ ...base, expected: new Date(0) }), null,
    'a Date must not bind with the bytes of expected: {}');
  class Point { constructor() { this.x = 1; } }
  assert.equal(normalizeCanaryVerification({ ...base, expected: new Point() }), null,
    'a class instance is not JSON even when it has own enumerable keys');
  assert.equal(normalizeCanaryVerification({ ...base, arguments: { path: new Map() } }), null,
    'a non-JSON object nested inside arguments is rejected');
  assert.equal(normalizeCanaryVerification({ ...base, expected: { nested: { set: new Set([1]) } } }), null,
    'a non-JSON object nested deeper is rejected too');
  class Descriptor { constructor() { this.tool = 'read'; this.observations = 1; } }
  assert.equal(normalizeCanaryVerification(new Descriptor()), null,
    'the descriptor object itself must be a JSON object');
  // A null-prototype object is legal JSON shape and binds the same bytes as an
  // equivalent object literal: the prototype is not part of the identity.
  const nullProtoArguments = Object.assign(Object.create(null), { path: '/tmp/x' });
  const nullProto = Object.assign(Object.create(null), { tool: 'read', arguments: nullProtoArguments, observations: 1 });
  const normalized = normalizeCanaryVerification(nullProto);
  assert.ok(normalized, 'Object.create(null) stays admissible');
  assert.equal(normalized.descriptor.arguments.path, '/tmp/x');
  assert.equal(normalized.bindingDigest, normalizeCanaryVerification({ ...base }).bindingDigest,
    'a null-prototype descriptor binds exactly like the object literal');
});

// Rejecting an inherited field must not run the declaration that is rejected:
// `input[key]` invokes an inherited getter, so presence is proven by an
// existence check instead of by reading a value.
test('an inherited getter is never invoked while the descriptor is validated', () => {
  let calls = 0;
  const prototype = Object.create(Object.prototype);
  Object.defineProperty(prototype, 'observations', {
    configurable: true,
    get() { calls += 1; return 2; },
  });
  const inherited = Object.assign(Object.create(prototype), { tool: 'read', arguments: { path: '/tmp/x' } });
  assert.equal(normalizeCanaryVerification(inherited), null,
    'a field reachable only through the prototype is not a declaration');
  assert.equal(calls, 0, 'probing for the field must not execute the getter');
});

// The sparse-array rule above and the non-JSON rule below are two halves of one
// contract: every accepted descriptor must be exactly representable in JSON, so
// no two different declarations can fold onto one bindingDigest.
test('a sparse descriptor array is rejected instead of folding a hole onto "[undefined]"', () => {
  const base = { tool: 'read', arguments: { path: '/tmp/x' }, observations: 2 };
  assert.equal(normalizeCanaryVerification({ ...base, expected: new Array(1) }), null,
    'an omitted element must not bind to the "[undefined]" marker');
  assert.ok(normalizeCanaryVerification({ ...base, expected: ['[undefined]'] }),
    'the literal string element remains admissible');
  assert.equal(normalizeCanaryVerification({ ...base, expected: [, 'x'] }), null,
    'a hole inside expected is rejected');
  assert.equal(normalizeCanaryVerification({ ...base, arguments: { values: [, 'x'] } }), null,
    'a hole inside arguments is rejected');
  assert.equal(normalizeCanaryVerification({ ...base, arguments: { nested: [{ values: [, 1] }] } }), null,
    'a hole nested deeper is rejected');
  assert.equal(normalizeCanaryVerification({ ...base, resultPath: ['value', ,] }), null,
    'a hole in resultPath is rejected');
  assert.ok(normalizeCanaryVerification({ ...base, arguments: { values: [null, 'x'] } }),
    'a dense array with a null element stays admissible');
});

// The binding digest is the identity the promotion journal persists and the
// `canary-observing` restart replay recomputes, so two descriptors that mean
// different things must never share it.
test('two semantically different descriptors never share one binding digest', () => {
  const base = { tool: 'read', arguments: { path: '/tmp/x' }, observations: 2 };
  const omittedExpected = normalizeCanaryVerification({ ...base });
  const explicitEmpty = normalizeCanaryVerification({ ...base, expected: {} });
  const explicitNull = normalizeCanaryVerification({ ...base, expected: null });
  assert.ok(omittedExpected && explicitEmpty && explicitNull);
  assert.notEqual(omittedExpected.bindingDigest, explicitEmpty.bindingDigest,
    'an omitted expected must not share a digest with an explicit empty object');
  // null IS the declared default for an omitted expected, so these two bind the
  // same obligation by design; the digest must still stay stable.
  assert.equal(omittedExpected.bindingDigest, explicitNull.bindingDigest);
  const omittedArguments = normalizeCanaryVerification({ tool: 'read', observations: 2 });
  const emptyArguments = normalizeCanaryVerification({ tool: 'read', arguments: {}, observations: 2 });
  assert.equal(omittedArguments.bindingDigest, emptyArguments.bindingDigest,
    'an omitted arguments object is the documented {} default');
  const pathValue = normalizeCanaryVerification({ ...base, resultPath: ['value'] });
  assert.notEqual(normalizeCanaryVerification({ ...base }).bindingDigest, pathValue.bindingDigest);
});

// The tightening only ADDS rejections. Every descriptor that was accepted
// before keeps the byte-identical binding digest it had, because the promotion
// journal stores only that digest and a restart replay compares a recomputed
// one against it. These 10 values were produced by the pre-fix normalizer on
// exactly these inputs (three tools, omitted / empty / null / nested / unicode /
// own-__proto__ forms).
test('legal descriptors keep their pre-tightening binding digest', () => {
  const pinned = [
    { name: 'read-minimal', input: { tool: 'read', observations: 1 }, digest: '6174a9f8ec738867dcf6cea77f0db33324d462fc539af03ae6f84b5e769b61b4' },
    { name: 'read-empty-arguments', input: { tool: 'read', arguments: {}, observations: 1 }, digest: '6174a9f8ec738867dcf6cea77f0db33324d462fc539af03ae6f84b5e769b61b4' },
    { name: 'read-path-resultpath', input: { tool: 'read', arguments: { path: '/tmp/x', offset: 0, limit: 20 }, resultPath: ['value'], expected: { ok: true }, observations: 2 }, digest: 'f9c21f407d30a4c8551d5712b6f652018c98ee4cb70438f25923b26a49cab019' },
    { name: 'read-null-expected', input: { tool: 'read', arguments: { path: 'a' }, expected: null, observations: 1 }, digest: '1949e30cd1170ef16cd5f805a19c1cc0212b716be739ab9adc069d0b798494d5' },
    { name: 'glob-pattern', input: { tool: 'glob', arguments: { pattern: '**/*.md', cwd: '/repo' }, resultPath: ['count'], expected: { count: 2 }, observations: 3 }, digest: '9ca9dc6a41a7571296f083dc6bb3327279d402bdb8caffbbc36a6cb160718b3c' },
    { name: 'grep-nested-expected', input: { tool: 'grep', arguments: { pattern: 'TODO', path: 'lib', glob: '*.js' }, resultPath: ['matches', '0', 'line'], expected: { total: 7, first: { line: 12, text: 'TODO: x' } }, observations: 5 }, digest: '4f979b3ddb513ac00ddbc357fc689f659a763145fddebc170d00a5add96428a3' },
    { name: 'grep-string-expected', input: { tool: 'grep', expected: 'no matches', observations: 1 }, digest: '8507552612ce1c94f0f130d27e7b9743b05120b6fef64e8de2e5a1d3ebb0a000' },
    { name: 'read-nested-arrays', input: { tool: 'read', arguments: { path: '/tmp/y' }, resultPath: ['items', '1', 'name'], expected: { items: [1, 2, [3, 'x', null, true]] }, observations: 4 }, digest: '52223c1af40a37855aada02cb7aa373fb806c5e28e9b8827c17c6c1723b150d5' },
    { name: 'read-unicode-and-specials', input: { tool: 'read', arguments: { path: '/tmp/中文 "quoted" \\ back' }, expected: { 'weird key \\ "': 'value \n tab\t' }, observations: 2 }, digest: '35aad43d7a0ba54f294a874151cdfdc96f855dcf45bde99a86a334ec9ed93129' },
    { name: 'read-own-proto-key', input: { tool: 'read', arguments: JSON.parse('{"__proto__":{"a":1},"b":2}'), resultPath: ['value'], expected: JSON.parse('{"__proto__":{"c":3}}'), observations: 2 }, digest: '3a3986c390347d7b9ee4dd76739087e10a0763df64d882fa484af20a2dbe2625' },
  ];
  for (const { name, input, digest } of pinned) {
    const normalized = normalizeCanaryVerification(input);
    assert.ok(normalized, `${name} must stay accepted`);
    assert.equal(normalized.bindingDigest, digest, `${name} binding digest must not change`);
  }
});

test('a context-policy promotion refuses to commit without a functional-check obligation', async (t) => {
  const root = await scratchRoot('round4-context-policy-gate');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = { ...promotionPaths(root), startupDrift: false, promotionRuntime: unitPromotionRuntime() };
  await fsp.writeFile(paths.compositionPath, '[]\n');
  const ctx = orchestratorContext();
  ctx.dynamicCordisRunner = {
    snapshot: () => [],
    inspectPackage: () => ({ code: { host: HOST_CODE } }),
    stop: async () => ({ ok: true }),
    undefine: async () => ({ ok: true }),
  };
  const core = new EvolutionOrchestrator(ctx, paths);
  const exec = execFor('context-policy-owner');
  const proposal = core.propose({
    why: 'context policy', target: 'plugin:context', impactScope: ['runtime'],
    successMetrics: ['m'], improvement: 'context-policy', benefitModel: { kind: 'workflow' },
  }, exec);
  const record = core.experiments.get(proposal.experimentId);
  record.state = 'trial';
  record.pluginId = 'plugin-context';
  record.packageId = 'package-context';
  record.targets = ['plugin:context'];
  core.acquireTargets(record);
  core.measure({
    experimentId: record.id,
    observation: {
      solvesProblem: true, metrics: { latencyMs: 10 }, beforeMetrics: { latencyMs: 20 },
      afterMetrics: { latencyMs: 10 }, observationWindow: '5m', sampleCount: 5,
      repeatable: true, regressionPassed: true, reversible: true, cleanupEvidence: 'disposed trial',
      orphanResources: [],
    },
  }, exec);
  const gate = await core.promote({ experimentId: record.id }, exec);
  assert.equal(gate.phase, 'awaiting-owner-confirmation',
    'the read-only owner gate must stay usable without the obligation descriptor');
  await assert.rejects(
    core.promote({ experimentId: record.id, confirmation: true }, exec),
    /context-policy promotion requires canaryVerification/,
    'no durable write may happen without the declared functional check',
  );
  assert.equal(record.state, 'measured', 'the refusal happens before the promotion state machine starts');
  // The kernel call site must count a field the owner never declared as absent.
  // A polluted Object.prototype supplies `expected` here; pre-fix the plain
  // property read accepted it (Object.keys() of a Map is empty, so it folded to
  // `{}` in the binding) and the promotion state machine opened without the
  // obligation the owner actually declared. The descriptor is normalized
  // synchronously before promote()'s first await, so the pollution is restored
  // as soon as the call has been made.
  const undeclaredExpected = { tool: 'read', arguments: { path: '/tmp/x' }, observations: 2 };
  Object.prototype.expected = new Map([['ok', true]]);
  let inheritedField;
  try {
    inheritedField = core.promote({ experimentId: record.id, confirmation: true, canaryVerification: undeclaredExpected }, exec);
  } finally {
    delete Object.prototype.expected;
  }
  await assert.rejects(inheritedField, /context-policy promotion requires canaryVerification/,
    'an inherited descriptor field is not a declaration and must not satisfy the obligation');
  assert.equal(record.state, 'measured', 'the inherited-field refusal also happens before any durable write');
  // The WHOLE descriptor can be inherited, not just one field. A Map field then
  // folds to `{}` inside the binding, which the shared normalizer now rejects;
  // the call site additionally reads the field from the arguments object itself,
  // so a structurally legal inherited descriptor is not a declaration either.
  const inheritedWhole = { tool: 'read', arguments: { path: new Map() }, expected: {}, observations: 2 };
  Object.prototype.canaryVerification = inheritedWhole;
  let inheritedWholeCall;
  try {
    inheritedWholeCall = core.promote({ experimentId: record.id, confirmation: true }, exec);
  } finally {
    delete Object.prototype.canaryVerification;
  }
  await assert.rejects(inheritedWholeCall, /context-policy promotion requires canaryVerification/,
    'a whole descriptor inherited from the prototype chain is not a declaration');
  const inheritedLegal = { tool: 'read', arguments: { path: '/tmp/x' }, expected: {}, observations: 2 };
  Object.prototype.canaryVerification = inheritedLegal;
  let inheritedLegalCall;
  try {
    inheritedLegalCall = core.promote({ experimentId: record.id, confirmation: true }, exec);
  } finally {
    delete Object.prototype.canaryVerification;
  }
  await assert.rejects(inheritedLegalCall, /context-policy promotion requires canaryVerification/,
    'a legal-looking inherited descriptor is still not a declared argument');
  assert.equal(record.state, 'measured', 'neither inherited form may open the promotion state machine');
});

// The Desktop task host replays a persisted functional check through the shared
// normalizer, and `readState()` validates schema / protocol / taskId only, so a
// state document that never declared `canaryVerification` can inherit the whole
// obligation from a polluted `Object.prototype`. The replay must refuse it: a
// canary observation bound to a check the owner never declared would clear the
// obligation (here through a Map argument that folds onto `{}`).
test('the Desktop canary replay refuses an inherited functional-check obligation', async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'round4-canary-replay-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const taskId = mintTaskId();
  const channel = taskChannelPaths(home);
  const observed = [];
  const ctx = {
    logger: { warn() {} },
    effect() {},
    agents: { create: async (options) => ({ agent: { id: options.sessionId }, dispose: async () => {} }) },
    tools: {
      get(name) {
        if (name === 'read') return { execute: async () => ({}) };
        if (name === 'evolution_canary_observe') {
          return { execute: async (args) => { observed.push(args); return { stable: true }; } };
        }
        return null;
      },
    },
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  t.after(() => host.dispose());
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:round4-replay', impactScope: ['runtime'], successMetrics: ['m'] },
    composition: { name: 'round4-replay', purpose: 'round4-replay', code: { host: 'return {};' } },
    verification: { functionalCheck: { tool: 'read', arguments: { path: '/tmp/x' }, expected: {} }, observations: 1 },
    requestedTargetProfiles: ['acp'],
  };
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    createdAt: new Date().toISOString(), requester: { profile: 'acp', sessionId: 'session' }, plan, cwd: os.tmpdir(),
  }));
  const stateFile = path.join(channel.state, `${taskId}.json`);
  await fsp.writeFile(stateFile, JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-round4-replay', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-round4-replay' },
  }));
  // The obligation names the digest of the descriptor a Map argument folds onto,
  // so the replay would accept the folded bytes as the owner's declaration.
  const folded = normalizeCanaryVerification({ tool: 'read', arguments: { path: {} }, observations: 1 });
  assert.ok(folded, 'the folded form is itself a valid descriptor, which is why it must not be reachable');
  Object.prototype.canaryVerification = {
    kernel: { bindingDigest: folded.bindingDigest,
      descriptor: { tool: 'read', arguments: { path: new Map() }, observations: 1 } },
    check: { tool: 'read', arguments: { path: new Map() } },
    observations: 1,
  };
  let recovered;
  try {
    recovered = await host.internals.recoverPreviousTasks();
  } finally {
    delete Object.prototype.canaryVerification;
  }
  assert.deepEqual(observed, [], 'an inherited obligation must not drive a canary observation');
  assert.deepEqual(recovered, [taskId], 'the task is recovered through the ordinary interrupted path');
  assert.equal(JSON.parse(await fsp.readFile(stateFile, 'utf8')).phase, 'interrupted',
    'without a declared functional check the task takes the same path as an obligation-free canary');
});

test('journals without an obligation keep the health-only canary behavior', async (t) => {
  const { core } = await scene(t, { observations: [] });
  await core.observeCanary({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false,
    barrier: { id: 'startup:owner', reached: true }, evidence: { source: 'new-session-startup' },
  }, execFor(OWNER));
  const result = await core.observeCanary({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false,
    barrier: { id: 'startup:owner-2', reached: true }, evidence: { source: 'new-session-startup' },
  }, execFor(OWNER));
  assert.equal(result.stable, true, 'legacy health-only journals are unchanged');
});
