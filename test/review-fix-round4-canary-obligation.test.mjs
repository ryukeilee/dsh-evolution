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
  assert.equal(result.decision?.kind, 'regression');
  assert.match(result.decision.reasons.join(' '), /functional check/i,
    'the regression reason names the functional check that actually failed');
  assert.doesNotMatch(result.decision.reasons.join(' '), /startup|component|dependency/i,
    'a function mismatch is not mislabeled as a startup, component or dependency regression');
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

test('the canary binding rejects lossy values and detaches the stored descriptor', () => {
  const base = { tool: 'read', arguments: { path: '/tmp/x' }, resultPath: ['value'], observations: 2 };
  const sparse = [];
  sparse[1] = 'x';
  assert.equal(normalizeCanaryVerification({ ...base, expected: sparse }), null,
    'a sparse array cannot be serialized losslessly');
  assert.equal(normalizeCanaryVerification({ ...base, expected: new Date(0) }), null,
    'a non-plain object must not serialize like an empty record');
  const withExtra = ['x'];
  withExtra.note = 'extra';
  assert.equal(normalizeCanaryVerification({ ...base, expected: withExtra }), null,
    'an array with non-index properties is not a dense JSON array');
  const withGetter = {};
  Object.defineProperty(withGetter, 'ok', { enumerable: true, get() { return true; } });
  assert.equal(normalizeCanaryVerification({ ...base, expected: withGetter }), null,
    'an accessor can answer differently on a second read');
  const sparsePath = ['value'];
  sparsePath[2] = 'tail';
  assert.equal(normalizeCanaryVerification({ ...base, resultPath: sparsePath }), null,
    'a sparse resultPath is not a lossless path');

  const expected = { ok: true, nested: { value: 1 } };
  const argumentsValue = { path: '/tmp/x' };
  const normalized = normalizeCanaryVerification({ ...base, arguments: argumentsValue, expected });
  assert.ok(normalized, 'a legal descriptor is accepted');
  expected.ok = false;
  argumentsValue.path = '/tmp/changed';
  assert.deepEqual(normalized.descriptor.expected, { ok: true, nested: { value: 1 } },
    'the stored descriptor is detached from caller mutation');
  assert.deepEqual(normalized.descriptor.arguments, { path: '/tmp/x' },
    'stored arguments are detached from caller mutation');
});

test('the canary binding validates the complete ordered workload obligation', () => {
  const workload = {
    targetTool: 'read_complete_line',
    samples: [{ label: 'short', arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } }],
    id: 'paired-stats',
    repetitions: 5,
    steps: [
      { name: 'read', candidateName: 'read_complete_line', role: 'target', arguments: { text: 'long' }, resultPath: ['text'], expected: 'complete' },
      { name: 'read', role: 'control', arguments: { text: 'short' }, expected: 'short' },
    ],
  };
  const valid = normalizeCanaryVerification({ workload, observations: 2 });
  assert.ok(valid);
  assert.equal(valid.kind, 'candidate-workload');
  assert.equal(valid.targetTool, 'read_complete_line');
  assert.equal(valid.requiredObservations, 2);
  assert.equal(valid.descriptor.steps[0].candidateName, 'read_complete_line');
  assert.equal(valid.descriptor.steps[1].candidateName, 'read');
  assert.deepEqual(valid.descriptor.steps[1].resultPath, []);
  assert.match(valid.bindingDigest, /^[a-f0-9]{64}$/);
  const swapped = normalizeCanaryVerification({ workload: { ...workload, steps: [workload.steps[1], workload.steps[0]] }, observations: 2 });
  assert.notEqual(swapped.bindingDigest, valid.bindingDigest, 'workload step order is part of the obligation');
  const changed = normalizeCanaryVerification({ workload: { ...workload, steps: [workload.steps[0], { ...workload.steps[1], expected: 'changed' }] }, observations: 2 });
  assert.notEqual(changed.bindingDigest, valid.bindingDigest, 'one changed later-step expectation changes the binding');
  const forgedTarget = normalizeCanaryVerification({ workload: { ...workload, steps: [{ ...workload.steps[0], candidateName: 'read' }, workload.steps[1]] }, observations: 2 });
  assert.equal(forgedTarget, null, 'a target step may only call the declared candidate tool');
  const forgedControl = normalizeCanaryVerification({ workload: { ...workload, steps: [workload.steps[0], { ...workload.steps[1], candidateName: 'other' }] }, observations: 2 });
  assert.equal(forgedControl, null, 'a control step must keep the installed baseline tool');
  assert.equal(normalizeCanaryVerification({ workload: { ...workload, samples: [] }, observations: 2 }), null);
  assert.equal(normalizeCanaryVerification({ workload: { ...workload, steps: [] }, observations: 2 }), null);
  assert.equal(normalizeCanaryVerification({ workload: { ...workload, steps: [{ ...workload.steps[0], resultPath: 'text' }] }, observations: 2 }), null);
  assert.equal(normalizeCanaryVerification({ workload: { ...workload, samples: [{ ...workload.samples[0], expected: -0 }] }, observations: 2 }), null);
  assert.equal(normalizeCanaryVerification({ workload, observations: 0 }), null);
  assert.equal(normalizeCanaryVerification({ workload, checks: [], observations: 2 }), null, 'a workload cannot be mixed with functional checks');
});

test('the canary binding validates the bounded ordered samples-only obligation', () => {
  const base = {
    tool: 'stats_tool',
    samples: [
      { label: 'letters', arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } },
      { label: 'lines', arguments: { text: 'a\nb' }, expected: { characters: 3, lines: 2 } },
    ],
    observations: 2,
  };
  const valid = normalizeCanaryVerification(base);
  assert.ok(valid);
  assert.equal(valid.kind, 'candidate-samples');
  assert.equal(valid.targetTool, 'stats_tool');
  assert.equal(valid.requiredObservations, 2);
  assert.equal(valid.descriptor.samples.length, 2);
  assert.match(valid.bindingDigest, /^[a-f0-9]{64}$/);
  const swapped = normalizeCanaryVerification({ ...base, samples: [base.samples[1], base.samples[0]] });
  assert.notEqual(swapped.bindingDigest, valid.bindingDigest, 'sample order is part of the obligation');
  const changedExpected = normalizeCanaryVerification({ ...base, samples: [base.samples[0], { ...base.samples[1], expected: { characters: 3, lines: 3 } }] });
  assert.notEqual(changedExpected.bindingDigest, valid.bindingDigest, 'one changed expected value changes the binding');
  const changedArgs = normalizeCanaryVerification({ ...base, samples: [{ ...base.samples[0], arguments: { text: 'abcd' } }, base.samples[1]] });
  assert.notEqual(changedArgs.bindingDigest, valid.bindingDigest, 'changed sample arguments change the binding');
  const changedTool = normalizeCanaryVerification({ ...base, tool: 'other_tool' });
  assert.notEqual(changedTool.bindingDigest, valid.bindingDigest, 'the target tool is part of the binding');
  assert.equal(normalizeCanaryVerification({ ...base, samples: [] }), null);
  assert.equal(normalizeCanaryVerification({ ...base, samples: [{ ...base.samples[0], expected: -0 }] }), null);
  assert.equal(normalizeCanaryVerification({ ...base, tool: 'bad tool' }), null);
  assert.equal(normalizeCanaryVerification({ ...base, observations: 0 }), null);
  assert.equal(normalizeCanaryVerification({ ...base, workload: { id: 'x' } }), null, 'samples cannot be mixed with a workload');
  assert.equal(normalizeCanaryVerification({ ...base, checks: [] }), null, 'samples cannot be mixed with functional checks');
});

test('the canary binding validates a bounded ordered set of functional checks', () => {
  const checks = [
    { tool: 'read', arguments: { file_path: 'a.txt', offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expected: 'sentinel-a' },
    { tool: 'read', arguments: { file_path: 'b.txt', offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expected: 'sentinel-b' },
  ];
  const set = normalizeCanaryVerification({ checks, observations: 2 });
  assert.ok(set);
  assert.equal(set.kind, 'functional-check-set');
  assert.equal(set.checks.length, 2);
  assert.equal(set.requiredObservations, 2);
  assert.match(set.bindingDigest, /^[a-f0-9]{64}$/);
  const swapped = normalizeCanaryVerification({ checks: [checks[1], checks[0]], observations: 2 });
  assert.notEqual(swapped.bindingDigest, set.bindingDigest, 'check order is part of the obligation');
  const changed = normalizeCanaryVerification({ checks: [checks[0], { ...checks[1], expected: 'sentinel-b!' }], observations: 2 });
  assert.notEqual(changed.bindingDigest, set.bindingDigest, 'one changed expected value changes the aggregate binding');
  assert.equal(normalizeCanaryVerification({ checks: [], observations: 2 }), null);
  assert.equal(normalizeCanaryVerification({ checks: Array.from({ length: 9 }, () => checks[0]), observations: 2 }), null);
  assert.equal(normalizeCanaryVerification({ checks: [{ ...checks[0], tool: 'bash' }], observations: 2 }), null);
  assert.equal(normalizeCanaryVerification({ checks, observations: 0 }), null);
});

test('a multi-check canary obligation requires every bound check to match on every observation', async (t) => {
  const d1 = sha256('multi-check-a');
  const d2 = sha256('multi-check-b');
  const verification = {
    kind: 'functional-check-set',
    checks: [{ tool: 'read', bindingDigest: d1 }, { tool: 'read', bindingDigest: d2 }],
    bindingDigest: sha256('multi-check-set'),
    requiredObservations: 1,
  };
  const good = async () => {
    const { core } = await scene(t, { verification, observations: [] });
    const startup = await core.observeCanary({
      experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
      dependenciesPresent: true, metricRegression: false,
      barrier: { id: 'startup:multi', reached: true }, evidence: { source: 'new-session-startup' },
    }, execFor(OWNER));
    assert.equal(startup.stable, false, 'health observations cannot satisfy the set obligation');
    assert.equal(startup.remainingFunctional, 1);
    const result = await core.observeCanary({
      experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
      dependenciesPresent: true, metricRegression: false, verificationKind: 'functional',
      barrier: { id: 'functional:multi-good', reached: true },
      evidence: { functionalChecks: [{ matched: true, bindingDigest: d1 }, { matched: true, bindingDigest: d2 }] },
    }, execFor(OWNER));
    assert.equal(result.stable, true);
  };
  await good();

  for (const claims of [
    [{ matched: true, bindingDigest: d1 }],
    [{ matched: true, bindingDigest: d1 }, { matched: false, bindingDigest: d2 }],
    [{ matched: true, bindingDigest: d2 }, { matched: true, bindingDigest: d1 }],
    [{ matched: true, bindingDigest: d1 }, { matched: true, bindingDigest: sha256('forged') }],
  ]) {
    const { core } = await scene(t, { verification, observations: [] });
    await core.observeCanary({
      experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
      dependenciesPresent: true, metricRegression: false,
      barrier: { id: 'startup:multi-bad', reached: true }, evidence: { source: 'new-session-startup' },
    }, execFor(OWNER));
    const result = await core.observeCanary({
      experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
      dependenciesPresent: true, metricRegression: false, verificationKind: 'functional',
      barrier: { id: 'functional:multi-bad', reached: true },
      evidence: { functionalChecks: claims },
    }, execFor(OWNER));
    assert.equal(result.ok, false, 'an incomplete or mismatched check set must be a regression');
    assert.match(String(result.phase), /rolled-back|revert/i);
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
  const workload = {
    targetTool: 'read_complete_line',
    samples: [{ label: 'short', arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } }],
    id: 'paired-stats', repetitions: 5,
    steps: [{ name: 'read', candidateName: 'read_complete_line', role: 'target', arguments: { text: 'long' }, resultPath: ['text'], expected: 'complete' }],
  };
  await assert.rejects(
    core.promote({ experimentId: record.id, confirmation: true, canaryVerification: { workload, observations: 2 } }, exec),
    /context-policy promotion requires canaryVerification/,
    'a workload obligation cannot bypass the context-policy functional check',
  );
  assert.equal(record.state, 'measured', 'the refusal happens before the promotion state machine starts');
});

test('a malformed canaryVerification is refused instead of silently becoming health-only', async (t) => {
  const root = await scratchRoot('round4-invalid-obligation');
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
  const exec = execFor('invalid-obligation-owner');
  const proposal = core.propose({
    why: 'tool experiment', target: 'plugin:invalid-obligation', impactScope: ['runtime'],
    successMetrics: ['errors'],
  }, exec);
  const record = core.experiments.get(proposal.experimentId);
  record.state = 'trial';
  record.pluginId = 'plugin-invalid-obligation';
  record.packageId = 'package-invalid-obligation';
  record.targets = ['plugin:invalid-obligation'];
  core.acquireTargets(record);
  core.measure({
    experimentId: record.id,
    observation: {
      solvesProblem: true, metrics: { errors: 0 }, beforeMetrics: { errors: 1 },
      afterMetrics: { errors: 0 }, observationWindow: '5m', sampleCount: 5,
      repeatable: true, regressionPassed: true, reversible: true, cleanupEvidence: 'disposed trial',
      orphanResources: [],
    },
  }, exec);
  for (const invalid of [{ tool: 'bash', observations: 2 }, { observations: 2 }, { tool: 'read', observations: 9 }]) {
    await assert.rejects(
      core.promote({ experimentId: record.id, confirmation: true, canaryVerification: invalid }, exec),
      /canaryVerification/,
      `a malformed obligation must not degrade to health-only: ${JSON.stringify(invalid)}`,
    );
    assert.equal(record.state, 'measured', 'the refusal happens before the promotion state machine starts');
    assert.equal(await exists(path.join(paths.promotionStateDir, 'journal.json')), false, 'no durable promotion was written');
  }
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
