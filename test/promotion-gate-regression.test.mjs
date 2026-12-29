import { test, assert, summary } from './helpers.mjs';

// Promotion gate regression: the 8 gate AND logic must stay fail-closed.
// These tests exercise promotionGates() purely (no durable writes, no
// plugin lifecycle) so they never touch production.

const mod = await import('file://' + new URL('../lib/orchestrator.js', import.meta.url).pathname);

const fullMeasurement = {
  solvesProblem: true,
  sideEffects: [],
  orphanResources: [],
  performanceChange: 'unchanged',
  errorChange: 'decreased',
  metrics: { errCount: 0, okCount: 1 },
  beforeMetrics: { errCount: 1, okCount: 0 },
  afterMetrics: { errCount: 0, okCount: 1 },
  observationWindow: '1h',
  sampleCount: 2,
  benefitEvidence: 'real benefit',
  repeatable: true,
  regressionPassed: true,
  reversible: true,
  cleanupEvidence: 'cleanup done',
  // A kernel-derived tool probe: the only admissible evidence source now.
  probeDerived: true,
  probe: { comparison: { benefit: true, benefitKind: 'tool-improvement' } },
};

await test('gate: negative (empty observations, unknown recovery) is REJECTED', () => {
  const experiment = {
    latestObservation: {
      solvesProblem: false,
      sideEffects: [],
      orphanResources: [],
      performanceChange: 'unchanged',
      errorChange: 'unchanged',
      metrics: {},
      repeatable: false,
      regressionPassed: false,
      reversible: false,
    },
    runtimeRecovered: false,
  };
  const gates = mod.promotionGates(experiment, { requireRuntimeRecovery: true });
  assert(gates.eligible === false, 'eligible must be false for empty evidence');
  assert(gates.realBenefit === false, 'realBenefit gate false');
  assert(gates.measuredEvidence === false, 'measuredEvidence gate false');
  assert(gates.repeatable === false, 'repeatable gate false');
  assert(gates.regressionTest === false, 'regression gate false');
  assert(gates.reversible === false, 'reversible gate false');
  assert(gates.cleanupEvidence === false, 'cleanupEvidence gate false');
  assert(gates.runtimeRecovered === false, 'runtimeRecovered gate false');
});

await test('gate: negative even with runtimeRecovered true but no measurement', () => {
  const experiment = {
    latestObservation: { solvesProblem: true, sideEffects: [], orphanResources: [], performanceChange: 'unchanged', errorChange: 'unchanged', metrics: {} },
    runtimeRecovered: true,
  };
  const gates = mod.promotionGates(experiment, { requireRuntimeRecovery: true });
  assert(gates.eligible === false, 'eligible false without measurement/benefit evidence');
});

await test('gate: negative when runtime recovery missing but evidence ok', () => {
  const experiment = {
    latestObservation: { ...fullMeasurement },
    runtimeRecovered: false,
  };
  const gates = mod.promotionGates(experiment, { requireRuntimeRecovery: true });
  assert(gates.eligible === false, 'runtimeRecovered gate fails closed');
  assert(gates.realBenefit === true, 'benefit gate passes');
  assert(gates.measuredEvidence === true, 'measured evidence passes');
});

await test('gate: positive (full evidence + recovery) is ELIGIBLE', () => {
  const experiment = {
    latestObservation: { ...fullMeasurement },
    runtimeRecovered: true,
  };
  const gates = mod.promotionGates(experiment, { requireRuntimeRecovery: true });
  assert(gates.eligible === true, 'eligible must be true for full evidence');
  for (const key of ['realBenefit', 'measuredEvidence', 'repeatable', 'regressionTest', 'reversible', 'cleanupEvidence', 'noOrphans', 'runtimeRecovered']) {
    assert(gates[key] === true, key + ' gate true');
  }
});

await test('gate: requireRuntimeRecovery=false allows evidence-only eligibility', () => {
  const experiment = {
    latestObservation: { ...fullMeasurement },
    runtimeRecovered: false,
  };
  const gates = mod.promotionGates(experiment, { requireRuntimeRecovery: false });
  assert(gates.eligible === true, 'evidence gates all pass without recovery requirement');
});

await test('gate: noOrphans requires an explicit declaration; ["none"] is clean', () => {
  const { orphanResources, ...undeclared } = fullMeasurement;
  const base = { latestObservation: undeclared, runtimeRecovered: true };
  const missing = mod.promotionGates(base, { requireRuntimeRecovery: true });
  assert(missing.noOrphans === false, 'an omitted orphanResources declaration fails closed');
  assert(missing.eligible === false, 'all other gates being true cannot promote an undeclared measurement');
  for (const key of ['realBenefit', 'measuredEvidence', 'repeatable', 'regressionTest', 'reversible', 'cleanupEvidence', 'runtimeRecovered']) {
    assert(missing[key] === true, key + ' gate still true');
  }

  const nullDeclaration = mod.promotionGates({ latestObservation: { ...undeclared, orphanResources: null }, runtimeRecovered: true }, { requireRuntimeRecovery: true });
  assert(nullDeclaration.noOrphans === false, 'null is not a declaration');

  const clean = mod.promotionGates({ latestObservation: { ...undeclared, orphanResources: ['none'] }, runtimeRecovered: true }, { requireRuntimeRecovery: true });
  assert(clean.noOrphans === true, '["none"] declares no orphans');
  assert(clean.eligible === true, '["none"] keeps a full measurement eligible');

  const empty = mod.promotionGates({ latestObservation: { ...undeclared, orphanResources: [] }, runtimeRecovered: true }, { requireRuntimeRecovery: true });
  assert(empty.noOrphans === true, '[] remains a clean declaration for legacy callers');

  const dirty = mod.promotionGates({ latestObservation: { ...undeclared, orphanResources: ['none', 'left temp dir'] }, runtimeRecovered: true }, { requireRuntimeRecovery: true });
  assert(dirty.noOrphans === false, 'a mixed list is not clean');
  assert(dirty.eligible === false, 'a mixed list blocks promotion');
});

await test('gate: measuredEvidenceOf requires improving shared numeric metric', () => {
  assert(mod.measuredEvidenceOf(fullMeasurement) === true, 'improving metric passes');
  const noImprove = { ...fullMeasurement, afterMetrics: { errCount: 1 }, beforeMetrics: { errCount: 1 } };
  assert(mod.measuredEvidenceOf(noImprove) === false, 'no improvement fails');
  const missing = { ...fullMeasurement, beforeMetrics: undefined, afterMetrics: undefined };
  assert(mod.measuredEvidenceOf(missing) === false, 'missing metrics fail');
});

await test('decision gates: legacy eight-gate projection keeps its byte shape (T1)', () => {
  const experiment = {
    latestObservation: { ...fullMeasurement },
    runtimeRecovered: true,
  };
  const decision = mod.classifyExperimentDecision(experiment);
  assert(
    JSON.stringify(decision.gates) === '{"realBenefit":true,"measuredEvidence":true,"repeatable":true,"regressionTest":true,"reversible":true,"cleanupEvidence":true,"noOrphans":true,"runtimeRecovered":true}',
    'legacy gates projection must keep key order and byte content: ' + JSON.stringify(decision.gates),
  );
});

await test('decision gates: conditional qualityControl failure is projected and named (T2)', () => {
  const experiment = {
    runtimeRecovered: true,
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: {
      solvesProblem: true,
      beforeMetrics: { successRate: 0.5, errorCount: 1 },
      afterMetrics: { successRate: 1, errorCount: 0 },
      observationWindow: 'probe:scenario',
      sampleCount: 2,
      repeatable: true,
      regressionPassed: true,
      reversible: true,
      cleanupEvidence: 'disposed',
      orphanResources: [],
      evidenceKind: 'task-coupled',
      taskBenefitVerified: true,
      taskBenefit: { benefit: true, regression: false, qualityBenefit: true, mechanismRan: true },
      probe: { comparison: { benefitKind: 'workflow', workload: { quality: false }, controlStable: true } },
    },
  };
  const decision = mod.classifyExperimentDecision(experiment);
  assert(decision.eligible === false, 'a failing conditional gate must keep the decision ineligible');
  assert(decision.gates.qualityControl === false, 'decision.gates must carry the failing conditional gate');
  assert(decision.gates.workflowBenefit === true, 'decision.gates must carry workflowBenefit');
  assert(decision.gates.taskBenefit === true, 'decision.gates must carry taskBenefit');
  const downgradeReason = decision.reasons.find((reason) => reason.startsWith('at least one promotion gate has no supporting evidence'));
  assert(downgradeReason !== undefined, 'downgrade reason must keep the legacy prefix');
  assert(downgradeReason.includes('qualityControl'), 'downgrade reason must name the failing gate: ' + downgradeReason);
});

await test('decision gates: unrecovered runtime is a fact, not a rejection reason (T3)', () => {
  const experiment = {
    runtimeRecovered: false,
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: {
      solvesProblem: true,
      beforeMetrics: { successRate: 0.5, errorCount: 1 },
      afterMetrics: { successRate: 1, errorCount: 0 },
      observationWindow: 'probe:scenario',
      sampleCount: 2,
      repeatable: true,
      regressionPassed: true,
      reversible: true,
      cleanupEvidence: 'disposed',
      orphanResources: [],
      evidenceKind: 'task-coupled',
      taskBenefitVerified: true,
      taskBenefit: { benefit: true, regression: false, qualityBenefit: true, mechanismRan: true },
      probe: { comparison: { benefitKind: 'workflow', workload: { quality: false }, controlStable: true } },
    },
  };
  const decision = mod.classifyExperimentDecision(experiment);
  assert(decision.eligible === false, 'a failing conditional gate must keep the decision ineligible');
  assert(decision.gates.qualityControl === false, 'decision.gates must carry the failing conditional gate');
  assert(decision.gates.workflowBenefit === true, 'decision.gates must carry workflowBenefit');
  assert(decision.gates.taskBenefit === true, 'decision.gates must carry taskBenefit');
  assert(decision.gates.runtimeRecovered === false, 'decision.gates must keep recording runtimeRecovered as a fact');
  const downgradeReason = decision.reasons.find((reason) => reason.startsWith('at least one promotion gate has no supporting evidence'));
  assert(downgradeReason !== undefined, 'downgrade reason must keep the legacy prefix');
  assert(downgradeReason.includes('qualityControl'), 'downgrade reason must name the failing gate: ' + downgradeReason);
  assert(!downgradeReason.includes('runtimeRecovered'), 'downgrade reason must not name runtimeRecovered: ' + downgradeReason);
});

summary();