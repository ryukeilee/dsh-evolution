// P0/M1 acceptance: caller self-reported measurements must no longer satisfy
// promotion gates, while kernel-derived probe and task-coupled evidence keep
// their existing contract.
//
// This is a separate file because it spans the pure gate functions, decision
// classification and historical-archive compatibility as one cross-module
// acceptance surface for the evidence-authority change.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyExperimentDecision,
  measuredEvidenceOf,
  promotionGates,
} from '../lib/orchestrator.js';

// The exact legacy self-report payload named by the P0-B contract: no
// probeDerived pair and no taskBenefit artifact.
const LEGACY_SELF_REPORT = {
  solvesProblem: true,
  beforeMetrics: { tokens: 100 },
  afterMetrics: { tokens: 90 },
  observationWindow: '1h',
  sampleCount: 3,
  repeatable: true,
  regressionPassed: true,
  reversible: true,
  cleanupEvidence: 'runtime restored',
  orphanResources: ['none'],
  runtimeRecovered: true,
  metrics: { tokens: 1 },
  benefitEvidence: 'error count fell',
};

function legacyExperiment(overrides = {}) {
  return {
    proposal: { target: 'tool:read', strategy: 'trim tokens' },
    latestObservation: { ...LEGACY_SELF_REPORT, ...overrides },
    runtimeRecovered: true,
  };
}

function probeObservation(comparison, overrides = {}) {
  return {
    solvesProblem: true,
    probeDerived: true,
    beforeMetrics: { successRate: 0.5, errorCount: 1 },
    afterMetrics: { successRate: 1, errorCount: 0 },
    observationWindow: 'probe:scenario',
    sampleCount: 2,
    repeatable: true,
    regressionPassed: true,
    reversible: true,
    cleanupEvidence: 'disposed',
    orphanResources: ['none'],
    probe: { comparison },
    ...overrides,
  };
}

function taskObservation(benefit, overrides = {}) {
  return {
    solvesProblem: true,
    beforeMetrics: { sessions: 3 },
    afterMetrics: { sessions: 3 },
    observationWindow: 'task-coupled',
    sampleCount: 3,
    repeatable: true,
    regressionPassed: true,
    reversible: true,
    cleanupEvidence: 'disposed',
    orphanResources: ['none'],
    evidenceKind: 'task-coupled',
    taskBenefit: { benefit, regression: false, mechanismRan: true },
    ...overrides,
  };
}

test('a legacy caller self-report cannot satisfy measured evidence or any gate', () => {
  const experiment = legacyExperiment();
  assert.equal(measuredEvidenceOf(experiment.latestObservation), false,
    'legacy before/after metrics, window and sampleCount alone must not count as measured evidence');
  const gates = promotionGates(experiment);
  assert.equal(gates.eligible, false, 'legacy self-report must not be eligible');
  assert.equal(gates.measuredEvidence, false, 'measuredEvidence must not be satisfied by self-report');
  assert.equal(gates.realBenefit, false, 'realBenefit must not be satisfied by self-report');
  assert.equal(gates.regressionTest, false, 'regressionTest must not be satisfied by caller-reported regressionPassed');
});

test('a bare benefitEvidence string cannot satisfy realBenefit on its own', () => {
  const observation = {
    solvesProblem: true,
    benefitEvidence: 'error count fell',
  };
  const gates = promotionGates({ latestObservation: observation, runtimeRecovered: true });
  assert.equal(gates.realBenefit, false, 'free-text benefitEvidence must never be a benefit gate credential');
  assert.equal(gates.eligible, false);
});

test('the legacy self-report classifies as insufficient-evidence, not benefit', () => {
  const decision = classifyExperimentDecision(legacyExperiment(), { source: 'measure', at: '2026-01-01T00:00:00.000Z' });
  assert.equal(decision.kind, 'insufficient-evidence',
    `legacy self-report must be neutral, got ${decision.kind}: ${JSON.stringify(decision.reasons)}`);
});

test('caller-reported regressionPassed:false cannot become a durable regression verdict without verified evidence', () => {
  const experiment = legacyExperiment({ regressionPassed: false });
  const decision = classifyExperimentDecision(experiment, { source: 'measure', at: '2026-01-01T00:00:00.000Z' });
  assert.equal(decision.kind, 'insufficient-evidence',
    `unverified self-report must not write regression, got ${decision.kind}: ${JSON.stringify(decision.reasons)}`);
  assert.notEqual(decision.kind, 'no-benefit');
  assert.notEqual(decision.kind, 'benefit');
});

test('probe-derived evidence remains admissible when the comparison proves a benefit', () => {
  const nonWorkload = probeObservation({ benefit: true, workload: null, benefitKind: 'tool-improvement' });
  assert.equal(measuredEvidenceOf(nonWorkload), true, 'a non-workload probe with improving metrics must stay measured');
  const gates = promotionGates({ latestObservation: nonWorkload, runtimeRecovered: true });
  assert.equal(gates.measuredEvidence, true);
  assert.equal(gates.eligible, true, 'a complete non-workload probe observation with clean gates stays eligible');

  const workload = probeObservation({ benefit: true, workload: { sufficient: true }, benefitKind: 'workflow' });
  assert.equal(measuredEvidenceOf(workload), true, 'a workload probe with benefit:true must stay measured');

  const negative = probeObservation({ benefit: false, workload: { sufficient: true }, benefitKind: 'workflow' });
  assert.equal(measuredEvidenceOf(negative), false, 'a workload probe with benefit:false is not measured evidence');
});

test('task-coupled evidence keeps its own validator contract and other gates remain required', () => {
  assert.equal(measuredEvidenceOf(taskObservation(true)), true, 'taskBenefit benefit:true stays measured evidence');
  assert.equal(measuredEvidenceOf(taskObservation(false)), false, 'taskBenefit benefit:false is not measured evidence');

  const positive = {
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: taskObservation(true),
    runtimeRecovered: true,
  };
  const gates = promotionGates(positive);
  assert.equal(gates.taskBenefit, true, 'taskBenefit gate is present and true for a workflow claim');
  assert.equal(gates.eligible, true, 'complete task-coupled evidence with all other gates stays eligible');

  const incomplete = promotionGates({
    ...positive,
    latestObservation: taskObservation(true, { repeatable: false, cleanupEvidence: '' }),
  });
  assert.equal(incomplete.taskBenefit, true);
  assert.equal(incomplete.repeatable, false);
  assert.equal(incomplete.cleanupEvidence, false);
  assert.equal(incomplete.eligible, false, 'task-coupled evidence must still require the other unconditional gates');

  const noBenefit = promotionGates({
    ...positive,
    latestObservation: taskObservation(false),
  });
  assert.equal(noBenefit.taskBenefit, false);
  assert.equal(noBenefit.eligible, false);
});

test('historical legacy archives are read without throwing and are not promoted', () => {
  const archive = {
    proposal: { target: 'tool:read', strategy: 'trim tokens' },
    latestObservation: {
      ...LEGACY_SELF_REPORT,
      sideEffects: [],
      performanceChange: 'improved',
      errorChange: 'decreased',
      metrics: { errCount: 0, okCount: 1 },
      beforeMetrics: { errCount: 1, okCount: 0 },
      afterMetrics: { errCount: 0, okCount: 1 },
    },
    runtimeRecovered: true,
  };
  let gates;
  assert.doesNotThrow(() => { gates = promotionGates(archive); }, 'old archives must stay readable');
  assert.equal(gates.eligible, false, 'old self-reported evidence must not become promotable after upgrade');
  assert.equal(gates.measuredEvidence, false);
  assert.equal(gates.realBenefit, false);
});
