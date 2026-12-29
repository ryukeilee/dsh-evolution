// P1-B acceptance tests (cross-module: advisory evaluator evidence projection
// from orchestrator records + real canary journal observation persistence;
// separate file because this pins new additive fields and evaluator alignment
// across two subsystems).
//
// Minimal additive field contract exercised by this file:
//   canary observation: healthOnly: boolean
//     true only when the observation carries no functional/workload/samples check
//   canary observation: metricRegressionSource: "host-assertion" | "none"
//     "host-assertion" when args.metricRegression === true
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import crypto from 'node:crypto';

import {
  EvolutionOrchestrator,
  domainEvaluationEvidence,
  persistEvidenceSnapshot,
} from '../lib/orchestrator.js';
import { EvolutionEvaluator } from '../lib/dockyard-domain/evaluator.js';
import {
  scratchRoot, unitPromotionRuntime, orchestratorContext, execFor,
} from './orchestrator-durability-fixtures.mjs';
import { promotionPlan, derivedPluginName, derivedPluginPath } from './promotion-plan-fixture.mjs';

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function taskCoupledRecord({ taskBenefit, beforeMetrics, afterMetrics, verified = true, overrides = {} } = {}) {
  return {
    durable: { rowId: 'row-candidate' },
    previousDurable: { rowId: 'row-historical' },
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: {
      evidenceKind: 'task-coupled',
      ...(verified ? { taskBenefitVerified: true } : {}),
      solvesProblem: taskBenefit.benefit === true,
      regressionPassed: taskBenefit.regression === false,
      repeatable: true,
      reversible: true,
      cleanupEvidence: 'ok',
      orphanResources: ['none'],
      taskBenefit,
      ...(beforeMetrics === undefined ? {} : { beforeMetrics }),
      ...(afterMetrics === undefined ? {} : { afterMetrics }),
      ...overrides,
    },
  };
}

test('domainEvaluationEvidence carries verified test evidence so a complete task-coupled benefit recommends promote', () => {
  const record = taskCoupledRecord({
    taskBenefit: { benefit: true, regression: false, mechanismRan: true },
    beforeMetrics: { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 9000, durationMs: 60000 },
    afterMetrics: { sessions: 3, correct: 3, failures: 0, turns: 12, toolCalls: 12, tokens: 9200, durationMs: 61200 },
  });
  const evidence = domainEvaluationEvidence(record);
  assert.equal(Object.hasOwn(evidence, 'testResult'), true, 'derived evaluator inputs must include testResult');
  assert.equal(evidence.testResult, true, 'a regression-free verified task measurement proves the correctness/test dimension');
  assert.equal(evidence.goalResult, true);
  assert.equal(evidence.regressionResult, true);
  const evaluation = new EvolutionEvaluator().evaluate(evidence);
  assert.equal(evaluation.decision, 'promote',
    `complete task-coupled positive evidence must be evaluator-promotable; got ${evaluation.decision}: ${evaluation.reason}`);
});

test('a real task-coupled regression remains an advisory rollback veto', () => {
  const record = taskCoupledRecord({
    taskBenefit: { benefit: false, regression: true, mechanismRan: true },
    beforeMetrics: { sessions: 3, correct: 3, failures: 0, turns: 10, toolCalls: 10, tokens: 9000, durationMs: 60000 },
    afterMetrics: { sessions: 3, correct: 3, failures: 1, turns: 12, toolCalls: 12, tokens: 9500, durationMs: 65000 },
    overrides: { regressionPassed: false, solvesProblem: false },
  });
  const evidence = domainEvaluationEvidence(record);
  assert.equal(evidence.regressionResult, false);
  const evaluation = new EvolutionEvaluator().evaluate(evidence);
  assert.equal(evaluation.decision, 'rollback',
    `a measured task regression must keep the advisory veto; got ${evaluation.decision}: ${evaluation.reason}`);
});

test('task-coupled budgeted duration/token overhead is not vetoed by the advisory evaluator', () => {
  // tokens +200 (< +5% budget) and duration +800ms (< 25% budget) are accepted
  // by the task-coupled cost budget; turns and toolCalls both improve.
  const record = taskCoupledRecord({
    taskBenefit: { benefit: true, regression: false, mechanismRan: true },
    beforeMetrics: { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 3000, durationMs: 3000 },
    afterMetrics: { sessions: 3, correct: 3, failures: 0, turns: 13, toolCalls: 13, tokens: 3200, durationMs: 3800 },
  });
  const evidence = domainEvaluationEvidence(record);
  const evaluation = new EvolutionEvaluator().evaluate(evidence);
  assert.notEqual(evaluation.decision, 'rollback',
    `budgeted task overhead must not be re-read as a zero-tolerance regression; got ${evaluation.decision}: ${evaluation.reason}`);
  assert.equal(evaluation.decision, 'promote',
    `an otherwise improving budgeted task measurement should promote; got ${evaluation.decision}: ${evaluation.reason}`);
});

test('evidenceKind task-coupled without the kernel verification marker is rejected by the evaluator projection', () => {
  const record = taskCoupledRecord({
    taskBenefit: { benefit: true, regression: false, mechanismRan: true },
    beforeMetrics: { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 9000, durationMs: 60000 },
    afterMetrics: { sessions: 3, correct: 3, failures: 0, turns: 12, toolCalls: 12, tokens: 9200, durationMs: 61200 },
    verified: false,
  });
  const evidence = domainEvaluationEvidence(record);
  assert.notEqual(evidence.testResult, true,
    'an unverified task-coupled evidenceKind claim must not prove the evaluator test dimension');
  const evaluation = new EvolutionEvaluator().evaluate(evidence);
  assert.notEqual(evaluation.decision, 'promote',
    `forged task-coupled evidence must not promote through the advisory evaluator; got ${evaluation.decision}: ${evaluation.reason}`);
});

test('repair quality benefit with budgeted turn/tool-call overhead is not rolled back', () => {
  const record = taskCoupledRecord({
    taskBenefit: {
      benefit: true,
      regression: false,
      mechanismRan: true,
      qualityBenefit: true,
      task: { mode: 'repair' },
    },
    beforeMetrics: { sessions: 3, correct: 0, failures: 3, turns: 15, toolCalls: 15, tokens: 3000, durationMs: 3000 },
    afterMetrics: { sessions: 3, correct: 3, failures: 0, turns: 18, toolCalls: 18, tokens: 3200, durationMs: 3800 },
    overrides: { solvesProblem: true, regressionPassed: true },
  });
  const evidence = domainEvaluationEvidence(record);
  const evaluation = new EvolutionEvaluator().evaluate(evidence);
  assert.notEqual(evaluation.decision, 'rollback',
    `budgeted repair overhead must not be re-read as an advisory regression; got ${evaluation.decision}: ${evaluation.reason}`);
  assert.equal(evaluation.metrics.summary.regressed, 0,
    `the repair fixture must have no advisory regression: ${JSON.stringify(evaluation.metrics.summary)}`);
});

test('task-coupled session counts are not treated as a lower-is-better cost metric', () => {
  const record = taskCoupledRecord({
    taskBenefit: { benefit: true, regression: false, mechanismRan: true },
    beforeMetrics: { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 3000, durationMs: 3000 },
    afterMetrics: { sessions: 4, correct: 4, failures: 0, turns: 12, toolCalls: 12, tokens: 3200, durationMs: 3800 },
  });
  const evidence = domainEvaluationEvidence(record);
  const evaluation = new EvolutionEvaluator().evaluate(evidence);
  assert.notEqual(evaluation.decision, 'rollback',
    `more sessions proving the task must not be read as a lower-is-better regression; got ${evaluation.decision}: ${evaluation.reason}`);
  assert.equal(evaluation.metrics.summary.regressed, 0,
    `sessions must not be projected as a lower-directed regression: ${JSON.stringify(evaluation.metrics.summary)}`);
});

const EXPERIMENT = 'exp-quality-canary';
const OWNER = 'quality-canary-owner';
const TARGET = 'plugin:quality-canary';
const BINDING = sha256('quality-canary-binding');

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

async function scene(t, { window = 2, observations = [], verification = null } = {}) {
  const root = await scratchRoot('quality-canary');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const ctx = orchestratorContext();
  ctx.dynamicCordisRunner = { snapshot: () => [] };
  const core = new EvolutionOrchestrator(ctx, canaryConfig(root));
  const pluginPath = derivedPluginPath(core.paths, EXPERIMENT);
  const durable = {
    pluginName: derivedPluginName(EXPERIMENT), pluginPath,
    rowId: 'evolution-promoted-quality', archivePath: path.join(core.paths.archiveDir, `${EXPERIMENT}.md`),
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
    canary: { promotionTimestamp: '2026-01-01T00:00:00.000Z', healthObservationWindow: window, startupVerified: true, observations: [] },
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

async function readJournal(core) {
  return JSON.parse(await fsp.readFile(path.join(core.paths.promotionStateDir, 'journal.json'), 'utf8'));
}

function healthObservation(id) {
  return {
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false,
    barrier: { id, reached: true }, evidence: { source: 'new-session-startup' },
  };
}

test('a health-only canary observation is marked healthOnly in the persisted journal and result', async (t) => {
  const { core } = await scene(t, { window: 2 });
  const result = await core.observeCanary(healthObservation('startup:health-only'), execFor(OWNER));
  assert.equal(result.ok, true);
  assert.equal(result.stable, false);
  const observation = result.canary.observations.at(-1);
  assert.equal(observation.healthOnly, true, 'a health-only observation must carry healthOnly=true');
  const journal = await readJournal(core);
  assert.equal(journal.canary.observations.at(-1).healthOnly, true,
    'the persisted journal observation must retain healthOnly=true');
});

test('functional, workload and samples claims clear healthOnly and metric regression names its host-assertion source', async (t) => {
  const { core } = await scene(t, { window: 10 });
  await core.observeCanary(healthObservation('startup:baseline'), execFor(OWNER));
  const claims = [
    ['functional', { functionalCheck: { matched: true } }, 'claim:functional'],
    ['workload', { workloadCheck: { matched: true } }, 'claim:workload'],
    ['samples', { samplesCheck: { matched: true } }, 'claim:samples'],
  ];
  for (const [verificationKind, evidence, barrierId] of claims) {
    const result = await core.observeCanary({
      experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
      dependenciesPresent: true, metricRegression: false, verificationKind,
      barrier: { id: barrierId, reached: true }, evidence,
    }, execFor(OWNER));
    assert.equal(result.ok, true, `${verificationKind}: ${JSON.stringify(result)}`);
  }
  const journal = await readJournal(core);
  const byBarrier = new Map(journal.canary.observations.map((entry) => [entry.barrierId, entry]));
  assert.equal(byBarrier.get('startup:baseline').healthOnly, true);
  for (const [verificationKind, , barrierId] of claims) {
    const entry = byBarrier.get(barrierId);
    assert.ok(entry, `missing persisted observation for ${barrierId}`);
    assert.equal(entry.verificationKind, verificationKind);
    assert.equal(entry.healthOnly, false, `${verificationKind} evidence is not health-only`);
  }

  // A host-asserted metric regression is explicitly attributed to the host assertion.
  const regression = await scene(t, { window: 2 });
  const observed = await regression.core.observeCanary({
    ...healthObservation('startup:metric-regression'),
    metricRegression: true,
  }, execFor(OWNER));
  assert.equal(observed.ok, false);
  assert.equal(observed.decision?.kind, 'regression');
  assert.equal(observed.observation.metricRegressionSource, 'host-assertion',
    'metricRegression from the host/caller must be marked as a host assertion, not kernel-measured delta');
});
