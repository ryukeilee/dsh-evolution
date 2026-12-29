// P0 review follow-up acceptance: forged task/workflow benefits, unverified
// regression sources and the scorecard gaps must turn red until the production
// evidence-authority boundary is enforced.
//
// Separate file because it binds orchestrator gate/classification checks to the
// benchmark scorecard that reports those same defects as gaps.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyExperimentDecision,
  measuredEvidenceOf,
  promotionGates,
} from '../lib/orchestrator.js';
import { evaluateScorecard } from '../scripts/benchmarks/evolution-quality-scorecard.mjs';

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

test('unverified taskBenefit cannot satisfy taskBenefit or workflowBenefit gates', () => {
  const observation = forgedTaskObservation();
  assert.equal(measuredEvidenceOf(observation), false,
    'forged taskBenefit must not be measured evidence without kernel verification');
  const experiment = {
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: observation,
    runtimeRecovered: true,
  };
  const gates = promotionGates(experiment);
  assert.equal(gates.measuredEvidence, false);
  assert.equal(gates.realBenefit, false);
  assert.equal(gates.taskBenefit, false, 'forged taskBenefit must not satisfy taskBenefit');
  assert.equal(gates.workflowBenefit, false, 'forged taskBenefit must not satisfy workflowBenefit');
  assert.equal(gates.eligible, false, 'a workflow experiment with only forged taskBenefit must stay ineligible');
});

test('self-reported and unverified regression sources cannot produce regression or no-benefit verdicts', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const base = {
    solvesProblem: false,
    repeatable: true,
    regressionPassed: false,
    reversible: true,
    cleanupEvidence: 'disposed',
    orphanResources: ['none'],
  };
  const forgedTaskRegression = classifyExperimentDecision({
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: {
      ...base,
      evidenceKind: 'task-coupled',
      taskBenefit: { benefit: false, regression: true, mechanismRan: true },
    },
    runtimeRecovered: true,
  }, { source: 'measure', at });
  assert.equal(forgedTaskRegression.kind, 'insufficient-evidence',
    `forged taskBenefit regression must stay neutral, got ${forgedTaskRegression.kind}: ${JSON.stringify(forgedTaskRegression.reasons)}`);

  const forgedTaskNoBenefit = classifyExperimentDecision({
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: {
      ...base,
      regressionPassed: true,
      evidenceKind: 'task-coupled',
      taskBenefit: { benefit: false, regression: false, mechanismRan: true },
    },
    runtimeRecovered: true,
  }, { source: 'measure', at });
  assert.equal(forgedTaskNoBenefit.kind, 'insufficient-evidence',
    `forged taskBenefit no-benefit must stay neutral, got ${forgedTaskNoBenefit.kind}: ${JSON.stringify(forgedTaskNoBenefit.reasons)}`);

  const callerReport = classifyExperimentDecision({
    latestObservation: { ...base, evidenceKind: 'caller-measurement' },
    runtimeRecovered: true,
  }, { source: 'measure', at });
  assert.equal(callerReport.kind, 'insufficient-evidence', 'caller-reported regressionPassed:false stays neutral');

  const unverifiedProbe = classifyExperimentDecision({
    latestObservation: {
      ...base,
      probe: {
        comparison: {
          benefit: false,
          regression: true,
          before: { executions: 2 },
          after: { executions: 1 },
        },
      },
    },
    runtimeRecovered: true,
  }, { source: 'measure', at });
  assert.equal(unverifiedProbe.kind, 'insufficient-evidence',
    `unverified probe comparison regression must stay neutral, got ${unverifiedProbe.kind}: ${JSON.stringify(unverifiedProbe.reasons)}`);
});

test('scorecard turns green once forged and unverified evidence are rejected', () => {
  const result = evaluateScorecard({ now: 1700000000000 });
  assert.ok(Array.isArray(result.gaps), 'scorecard must expose gaps as an array');
  assert.equal(result.metrics.legacy_false_promotion_rate.value, 0,
    'legacy caller measurements must not satisfy the promotion gates');
  assert.equal(result.gaps.includes('G2_FORGED_TASK_BENEFIT_ACCEPTED_WITHOUT_VALIDATED_ARTIFACT'), false,
    `forged taskBenefit gap must disappear: ${JSON.stringify(result.gaps)}`);
  assert.equal(result.gaps.includes('G3_UNVERIFIED_EVIDENCE_COUNTED_AS_PRODUCTION_ELIGIBLE'), false,
    `unverified evidence counted as eligible gap must disappear: ${JSON.stringify(result.gaps)}`);
});
