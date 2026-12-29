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
  validateTaskBenefit,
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

function taskArtifact({ improved = true } = {}) {
  const baselineTurns = 4;
  const baselineToolCalls = 6;
  const candidateTurns = improved ? 3 : 4;
  const candidateToolCalls = improved ? 4 : 6;
  const baselineRounds = [0, 1, 2, 3, 4].map((index) => ({
    round: index + 1,
    turns: baselineTurns,
    toolCalls: baselineToolCalls,
    correct: true,
    failures: index === 0 ? 1 : 0,
    usedCandidate: false,
    exercised: false,
  }));
  const candidateRounds = [0, 1, 2, 3, 4].map((index) => ({
    round: index + 1,
    turns: candidateTurns,
    toolCalls: candidateToolCalls,
    correct: true,
    failures: index === 0 ? 1 : 0,
    usedCandidate: false,
    exercised: true,
  }));
  const validation = validateTaskBenefit({
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: 'task-fixture',
    task: { id: 'read-long-line', promptSha256: 'b'.repeat(64), expectSha256: 'c'.repeat(64) },
    candidateHostSha256: 'a'.repeat(64),
    model: 'fixture/model',
    host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs: { baseline: 5, candidate: 5 },
    baseline: {
      sessions: 5,
      correct: 5,
      failures: 1,
      turns: baselineTurns * 5,
      toolCalls: baselineToolCalls * 5,
      tokens: 100000,
      durationMs: 60000,
    },
    candidate: {
      sessions: 5,
      correct: 5,
      failures: 1,
      turns: candidateTurns * 5,
      toolCalls: candidateToolCalls * 5,
      tokens: improved ? 70000 : 100000,
      durationMs: improved ? 50000 : 60000,
    },
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 5 },
    rounds: { baseline: baselineRounds, candidate: candidateRounds },
  }, {
    hostSha256: 'a'.repeat(64),
    taskId: 'task-fixture',
    improvement: 'context-policy',
    applicability: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
  });
  assert.equal(validation.ok, true, `fixture task artifact must validate: ${JSON.stringify(validation.issues)}`);
  assert.equal(validation.benefit, improved);
  return validation.artifact;
}

// P0-B contract: `measure()` is the only writer of `taskBenefitVerified: true`
// after it validates an artifact with `validateTaskBenefit`. A caller-built
// observation is measured evidence only when the kernel set that marker.
function taskObservation(benefit, overrides = {}) {
  return {
    solvesProblem: benefit,
    beforeMetrics: { sessions: 5 },
    afterMetrics: { sessions: 5 },
    observationWindow: 'task-coupled',
    sampleCount: 5,
    repeatable: true,
    regressionPassed: true,
    reversible: true,
    cleanupEvidence: 'disposed',
    orphanResources: ['none'],
    evidenceKind: 'task-coupled',
    taskBenefitVerified: true,
    taskBenefit: taskArtifact({ improved: benefit }),
    ...overrides,
  };
}

function forgedTaskObservation(overrides = {}) {
  return {
    solvesProblem: true,
    beforeMetrics: { sessions: 5 },
    afterMetrics: { sessions: 5 },
    observationWindow: 'task-coupled',
    sampleCount: 5,
    repeatable: true,
    regressionPassed: true,
    reversible: true,
    cleanupEvidence: 'disposed',
    orphanResources: ['none'],
    evidenceKind: 'task-coupled',
    taskBenefit: { benefit: true, regression: false, mechanismRan: true },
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

test('verified task-coupled evidence keeps its validator contract and other gates remain required', () => {
  const verifiedPositive = taskObservation(true);
  const verifiedNegative = taskObservation(false);
  assert.equal(measuredEvidenceOf(verifiedPositive), true, 'a kernel-verified taskBenefit benefit:true is measured evidence');
  assert.equal(measuredEvidenceOf(verifiedNegative), false, 'a verified taskBenefit benefit:false is not measured evidence');

  const positive = {
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: verifiedPositive,
    runtimeRecovered: true,
  };
  const gates = promotionGates(positive);
  assert.equal(gates.taskBenefit, true, 'taskBenefit gate is present and true for verified task evidence');
  assert.equal(gates.workflowBenefit, true, 'workflowBenefit gate is true for verified task evidence');
  assert.equal(gates.eligible, true, 'complete verified task-coupled evidence with all other gates stays eligible');
  const decision = classifyExperimentDecision(positive, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.equal(decision.kind, 'benefit', `verified task benefit must classify as benefit, got ${decision.kind}: ${JSON.stringify(decision.reasons)}`);
  assert.equal(decision.eligible, true);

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
    latestObservation: verifiedNegative,
  });
  assert.equal(noBenefit.taskBenefit, false);
  assert.equal(noBenefit.eligible, false);
  const noBenefitDecision = classifyExperimentDecision(
    { ...positive, latestObservation: verifiedNegative },
    { at: '2026-01-01T00:00:00.000Z', source: 'measure' },
  );
  assert.equal(noBenefitDecision.kind, 'no-benefit',
    `a verified complete task measurement without improvement stays no-benefit, got ${noBenefitDecision.kind}`);
});

test('an unverified taskBenefit object is not measured evidence and cannot satisfy task or workflow gates', () => {
  const forged = forgedTaskObservation();
  assert.equal(measuredEvidenceOf(forged), false,
    'evidenceKind task-coupled + benefit:true without kernel verification must not be measured evidence');

  const experiment = {
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: forged,
    runtimeRecovered: true,
  };
  const gates = promotionGates(experiment);
  assert.equal(gates.measuredEvidence, false);
  assert.equal(gates.realBenefit, false);
  assert.equal(gates.taskBenefit, false, 'forged taskBenefit must not satisfy the taskBenefit gate');
  assert.equal(gates.workflowBenefit, false, 'forged taskBenefit must not satisfy the workflowBenefit gate');
  assert.equal(gates.eligible, false);

  const marked = taskObservation(true);
  const { taskBenefitVerified, ...unmarked } = marked;
  assert.equal(taskBenefitVerified, true, 'positive fixture must carry the kernel verification marker');
  assert.equal(measuredEvidenceOf(unmarked), false,
    'the task-coupled positive requires the kernel taskBenefitVerified marker, not only artifact-shaped fields');
});

test('unverified taskBenefit regression cannot become a regression verdict', () => {
  const experiment = {
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: forgedTaskObservation({
      solvesProblem: false,
      regressionPassed: false,
      taskBenefit: { benefit: false, regression: true, mechanismRan: true },
    }),
    runtimeRecovered: true,
  };
  const decision = classifyExperimentDecision(experiment, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.equal(decision.kind, 'insufficient-evidence',
    `unverified taskBenefit regression must not produce regression/no-benefit, got ${decision.kind}: ${JSON.stringify(decision.reasons)}`);
});

test('probe comparison without probeDerived provenance cannot produce no-benefit or regression verdicts', () => {
  const unverified = {
    solvesProblem: false,
    beforeMetrics: { successRate: 0.5 },
    afterMetrics: { successRate: 0.5 },
    observationWindow: 'probe:scenario',
    sampleCount: 2,
    repeatable: true,
    regressionPassed: true,
    reversible: true,
    cleanupEvidence: 'disposed',
    orphanResources: ['none'],
    probe: {
      comparison: {
        benefit: false,
        regression: false,
        before: { executions: 2, successes: 1 },
        after: { executions: 2, successes: 1 },
        workload: null,
        reasons: ['the probe found no improvement over the baseline'],
      },
    },
  };
  assert.equal(measuredEvidenceOf(unverified), false, 'a probe comparison without probeDerived is not verified evidence');
  const gates = promotionGates({ latestObservation: unverified, runtimeRecovered: true });
  assert.equal(gates.eligible, false);
  const decision = classifyExperimentDecision({ latestObservation: unverified }, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.equal(decision.kind, 'insufficient-evidence',
    `unverified probe comparison must stay neutral, got ${decision.kind}: ${JSON.stringify(decision.reasons)}`);

  const unverifiedRegression = {
    ...unverified,
    regressionPassed: false,
    probe: {
      comparison: {
        benefit: false,
        regression: true,
        before: { executions: 2, successes: 1 },
        after: { executions: 2, successes: 0 },
        workload: null,
        reasons: ['a control step changed'],
      },
    },
  };
  const regressionDecision = classifyExperimentDecision(
    { latestObservation: unverifiedRegression },
    { at: '2026-01-01T00:00:00.000Z', source: 'measure' },
  );
  assert.equal(regressionDecision.kind, 'insufficient-evidence', 'unsourced probe regression must also stay neutral');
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
