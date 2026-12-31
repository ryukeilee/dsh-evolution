// P1-A statistical strength acceptance tests (cross-module: validator +
// measure/decision lifecycle + workflow comparator; kept in a new file because
// the existing task-benefit and probe suites pin historical semantics that the
// SPEC explicitly supersedes only for the new scenarios constructed here).
//
// Minimal additive field contract exercised by this file:
//   validateTaskBenefit(...).artifact.statistics = {
//     roundRegression: boolean,           // any effective round regressed on a claimed metric
//     metrics: {
//       turns: { deltas: number[],        // per round baseline - candidate (positive = saving)
//                medianDelta: number, positiveRounds: number,
//                negativeRounds: number, zeroRounds: number,
//                signConsistency: number, interval: { low, high },
//                roundRegression: boolean },
//       toolCalls: { ...same shape }
//     }
//   }
//   compareWorkflowProbeRuns(...).statistics = {
//     pairs: [{ repetition, baselineMs, candidateMs, deltaMs }], // deltaMs = baselineMs - candidateMs (positive = faster)
//     medianDeltaMs: number, positivePairs: number,
//     signConsistency: number,            // fraction of pairs sharing the median delta's sign
//     effectSize: number, interval: { low, high }
//   }
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  EvolutionOrchestrator,
  compareWorkflowProbeRuns,
  normalizeProbeScenario,
  validateTaskBenefit,
} from '../lib/orchestrator.js';
import {
  execFor,
  orchestratorContext,
  promotionPaths,
  unitPromotionRuntime,
} from './orchestrator-durability-fixtures.mjs';

const HOST = Object.freeze({ dsh: '0.2.2-rc.3', cordis: '4.1.0' });
const CANDIDATE_HOST = 'return { name: "quality-statistics-candidate", apply() {} };';
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function roundRow({ round, turns, toolCalls, correct = true, failures = 0, usedCandidate = false, exercised = false }) {
  return { round, turns, toolCalls, correct, failures, usedCandidate, exercised };
}

function summarize(rows, tokens, durationMs) {
  return {
    sessions: rows.length,
    correct: rows.filter((row) => row.correct).length,
    failures: rows.filter((row) => row.failures > 0).length,
    turns: rows.reduce((sum, row) => sum + row.turns, 0),
    toolCalls: rows.reduce((sum, row) => sum + row.toolCalls, 0),
    tokens,
    durationMs,
  };
}

function pairedArtifact({ taskId, hostSha, mode = null, baselineRounds, candidateRounds, tokens = [3000, 3000], durationMs = [3000, 3000], adoption }) {
  const task = { id: 'paired-quality-task', promptSha256: sha256('prompt'), expectSha256: sha256('expect') };
  if (mode !== null) task.mode = mode;
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId,
    task,
    candidateHostSha256: hostSha,
    model: 'test-model',
    host: { ...HOST },
    runs: { baseline: baselineRounds.length, candidate: candidateRounds.length },
    baseline: summarize(baselineRounds, tokens[0], durationMs[0]),
    candidate: summarize(candidateRounds, tokens[1], durationMs[1]),
    adoption: adoption ?? {
      sessionsUsingCandidate: candidateRounds.filter((row) => row.usedCandidate).length,
      sessionsExercised: candidateRounds.filter((row) => row.exercised).length,
    },
    rounds: { baseline: baselineRounds, candidate: candidateRounds },
  };
}

function binding(artifact, taskId) {
  return {
    hostSha256: artifact.candidateHostSha256,
    taskId,
    improvement: 'context-policy',
    applicability: HOST,
  };
}

async function eventsForExperiment(core, experimentId) {
  let raw;
  try {
    raw = await fs.readFile(core.paths.eventBridgePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return raw.split('\n').filter(Boolean)
    .map((line) => JSON.parse(line).event)
    .filter((event) => event.experimentId === experimentId);
}

async function taskWorkspace(t, name) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `evo-quality-stats-${name}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  paths.promotionRuntime = unitPromotionRuntime();
  paths.memoryPath = path.join(root, 'memory.json');
  await fs.writeFile(paths.compositionPath, '[]\n');
  const warnings = [];
  const ctx = orchestratorContext(warnings);
  const live = new Set();
  let sequence = 0;
  ctx.dynamicCordisRunner = {
    snapshot: () => [...live].map((pluginId) => ({ pluginId, packages: [] })),
    define: () => {
      sequence += 1;
      const pluginId = `quality-plugin-${sequence}`;
      live.add(pluginId);
      return { pluginId, packageId: `quality-package-${sequence}` };
    },
    run: async () => ({ ok: true, status: 'active' }),
    stop: async (_agent, pluginId) => { live.delete(pluginId); return { ok: true }; },
    undefine: async (_agent, pluginId) => { live.delete(pluginId); return { ok: true }; },
    inspectPackage: () => ({ code: { host: CANDIDATE_HOST } }),
  };
  const core = new EvolutionOrchestrator(ctx, {
    ...paths,
    startupDrift: false,
    driftStatePath: path.join(root, 'drift.json'),
    runtimeVersions: { host: HOST.dsh, cordis: HOST.cordis, evolution: '0.2.30' },
  });
  const exec = execFor(`quality-owner-${name}`);
  const proposed = core.propose({
    why: 'a read truncation hides a value the task requires',
    target: 'read truncation quality statistics',
    impactScope: ['acp'],
    successMetrics: ['correct'],
    improvement: 'context-policy',
    benefitModel: { kind: 'workflow' },
  }, exec);
  assert.equal(proposed.ok, true, JSON.stringify(proposed));
  const record = core.experiments.get(proposed.experimentId);
  await core.trial({
    experimentId: record.id,
    composition: { name: 'quality-statistics', purpose: 'serve complete output', code: { host: CANDIDATE_HOST } },
  }, exec);
  return { core, record, exec };
}

async function measureArtifact(t, name, buildArtifact) {
  const workspace = await taskWorkspace(t, name);
  const { core, record, exec } = workspace;
  const artifact = buildArtifact(record);
  const measured = core.measure({
    experimentId: record.id,
    taskId: record.id,
    observation: {
      solvesProblem: true,
      orphanResources: ['none'],
      reversible: true,
      cleanupEvidence: 'the Trial is disposed before promotion',
      regressionPassed: true,
      repeatable: true,
      taskBenefit: artifact,
    },
  }, exec);
  return { ...workspace, artifact, measured };
}

test('efficiency per-round regression: aggregate savings cannot hide a regressed effective round', async (t) => {
  const baselineRounds = [1, 2, 3].map((round) => roundRow({ round, turns: 5, toolCalls: 5, exercised: false }));
  // Aggregate and effective-round savings are positive (3), but round 3 spends
  // one more turn and one more tool call than its baseline counterpart.
  const candidateRounds = [
    roundRow({ round: 1, turns: 2, toolCalls: 2, exercised: true }),
    roundRow({ round: 2, turns: 4, toolCalls: 4, exercised: true }),
    roundRow({ round: 3, turns: 6, toolCalls: 6, exercised: true }),
  ];
  const { record, artifact, measured } = await measureArtifact(t, 'per-round-regression', (rec) =>
    pairedArtifact({ taskId: rec.id, hostSha: rec.composition.hostSha256, baselineRounds, candidateRounds }));

  const verdict = validateTaskBenefit(artifact, binding(artifact, record.id));
  assert.equal(verdict.ok, true, `per-round regression is a verdict, not a contract error: ${verdict.issues.join('; ')}`);
  assert.equal(verdict.benefit, false, 'a regressed effective round must not be reported as a benefit');
  assert.equal(typeof verdict.artifact.statistics, 'object', 'derived statistics must be recorded in a bounded additive field');
  assert.ok(verdict.artifact.statistics && verdict.artifact.statistics !== null);
  assert.equal(verdict.artifact.statistics.roundRegression, true);
  const turnsStats = verdict.artifact.statistics.metrics?.turns;
  assert.ok(turnsStats, 'per-metric turn statistics must be present');
  assert.deepEqual(turnsStats.deltas, [3, 1, -1], 'per-round deltas are baseline - candidate');
  assert.equal(turnsStats.medianDelta, 1);
  assert.equal(turnsStats.positiveRounds, 2);
  assert.equal(turnsStats.negativeRounds, 1);
  assert.equal(turnsStats.zeroRounds, 0);
  assert.equal(typeof turnsStats.signConsistency, 'number');
  assert.ok(turnsStats.signConsistency >= 0 && turnsStats.signConsistency <= 1);
  assert.ok(turnsStats.interval && Number.isFinite(turnsStats.interval.low) && Number.isFinite(turnsStats.interval.high));
  assert.equal(turnsStats.roundRegression, true);

  const repeat = validateTaskBenefit(artifact, binding(artifact, record.id));
  assert.deepEqual(repeat.artifact.statistics, verdict.artifact.statistics, 'statistics are deterministic');

  assert.equal(measured.ok, true);
  assert.equal(measured.observation.taskBenefit.benefit, false);
  assert.equal(measured.decision.kind, 'insufficient-evidence',
    `a per-round regression inside otherwise positive aggregate data is not a benefit or a permanent no-benefit; got ${measured.decision.kind}`);
});

test('repair intermediate correctness is a valid negative measurement, classified insufficient-evidence', async (t) => {
  const baselineRounds = [
    roundRow({ round: 1, turns: 5, toolCalls: 3, correct: false, exercised: true }),
    roundRow({ round: 2, turns: 5, toolCalls: 3, correct: true, exercised: true }),
    roundRow({ round: 3, turns: 5, toolCalls: 3, correct: false, exercised: true }),
  ];
  const candidateRounds = [1, 2, 3].map((round) =>
    roundRow({ round, turns: 5, toolCalls: 3, correct: true, exercised: true }));
  const { core, record, exec } = await taskWorkspace(t, 'repair-intermediate');
  const artifact = pairedArtifact({ taskId: record.id, hostSha: record.composition.hostSha256, mode: 'repair', baselineRounds, candidateRounds });
  const verdict = validateTaskBenefit(artifact, binding(artifact, record.id));
  assert.equal(verdict.ok, true,
    `one baseline success out of three is a partial repair measurement, not a contract rejection: ${verdict.issues.join('; ')}`);
  assert.ok(verdict.artifact, 'a valid intermediate repair artifact must be returned');
  assert.equal(verdict.benefit, false);
  assert.equal(verdict.artifact.qualityBenefit, false);
  assert.match(verdict.issues.join(' '), /baseline/i, 'the verdict explains why the repair is unproven');

  const measured = core.measure({
    experimentId: record.id,
    taskId: record.id,
    observation: {
      solvesProblem: true,
      orphanResources: ['none'],
      reversible: true,
      cleanupEvidence: 'the Trial is disposed before promotion',
      regressionPassed: true,
      repeatable: true,
      taskBenefit: artifact,
    },
  }, exec);
  assert.equal(measured.ok, true);
  assert.equal(measured.gates.taskBenefit, false);
  assert.equal(measured.decision.kind, 'insufficient-evidence',
    `partial repair correctness must stay re-measurable, not write a permanent no-benefit/regression; got ${measured.decision.kind}`);
});

test('underpowered mixed pairs are insufficient-evidence while clear no-improvement keeps no-benefit', async (t) => {
  const baselineRounds = [1, 2, 3].map((round) => roundRow({ round, turns: 5, toolCalls: 6, exercised: false }));
  const mixedCandidate = [
    roundRow({ round: 1, turns: 4, toolCalls: 6, exercised: true }),
    roundRow({ round: 2, turns: 5, toolCalls: 6, exercised: true }),
    roundRow({ round: 3, turns: 6, toolCalls: 6, exercised: true }),
  ];
  const mixed = await measureArtifact(t, 'mixed-underpowered', (rec) =>
    pairedArtifact({ taskId: rec.id, hostSha: rec.composition.hostSha256, baselineRounds, candidateRounds: mixedCandidate }));
  const mixedVerdict = validateTaskBenefit(mixed.artifact, binding(mixed.artifact, mixed.record.id));
  assert.equal(mixedVerdict.ok, true, mixedVerdict.issues.join('; '));
  assert.equal(mixedVerdict.benefit, false);
  assert.ok(mixedVerdict.artifact.statistics, 'mixed per-round statistics must be recorded');
  assert.equal(mixedVerdict.artifact.statistics.roundRegression, true);
  assert.equal(mixed.measured.ok, true);
  assert.equal(mixed.measured.decision.kind, 'insufficient-evidence',
    `one improve/one flat/one regress with no clear aggregate effect is underpowered; got ${mixed.measured.decision.kind}`);

  // Consensus no-improvement (and consensus worse) remain clear no-benefit lessons.
  for (const [label, turns] of [['flat', 5], ['worse', 7]]) {
    const candidateRounds = [1, 2, 3].map((round) =>
      roundRow({ round, turns, toolCalls: 6, exercised: true }));
    const result = await measureArtifact(t, `consensus-${label}`, (rec) =>
      pairedArtifact({ taskId: rec.id, hostSha: rec.composition.hostSha256, baselineRounds, candidateRounds }));
    const verdict = validateTaskBenefit(result.artifact, binding(result.artifact, result.record.id));
    assert.equal(verdict.ok, true, `${label}: ${verdict.issues.join('; ')}`);
    assert.equal(verdict.benefit, false, label);
    assert.equal(result.measured.ok, true, label);
    assert.equal(result.measured.decision.kind, 'no-benefit',
      `${label}: a consistent ineffective measurement must keep the durable no-benefit lesson; got ${result.measured.decision.kind}`);
  }
});

test('positive-but-underpowered efficiency deltas with no regressed round are insufficient-evidence, not benefit', async (t) => {
  const baselineRounds = [1, 2, 3].map((round) => roundRow({ round, turns: 5, toolCalls: 5, exercised: false }));
  // Deltas are [+3, +1, 0]: no round regressed, yet the 95% interval's lower
  // bound is <= 0, so the aggregate saving is not statistically proven.
  const candidateRounds = [
    roundRow({ round: 1, turns: 2, toolCalls: 5, exercised: true }),
    roundRow({ round: 2, turns: 4, toolCalls: 5, exercised: true }),
    roundRow({ round: 3, turns: 5, toolCalls: 5, exercised: true }),
  ];
  const { record, artifact, measured } = await measureArtifact(t, 'underpowered-positive-flat', (rec) =>
    pairedArtifact({ taskId: rec.id, hostSha: rec.composition.hostSha256, baselineRounds, candidateRounds }));

  const verdict = validateTaskBenefit(artifact, binding(artifact, record.id));
  assert.equal(verdict.ok, true, verdict.issues.join('; '));
  const turnsStats = verdict.artifact.statistics?.metrics?.turns;
  assert.ok(turnsStats, 'turn statistics must be present');
  assert.deepEqual(turnsStats.deltas, [3, 1, 0]);
  assert.equal(turnsStats.negativeRounds, 0);
  assert.ok(turnsStats.interval && turnsStats.interval.low <= 0,
    `the fixture must sit below the uncertainty floor: ${JSON.stringify(turnsStats.interval)}`);
  assert.equal(verdict.benefit, false,
    'a positive median with a 95% interval crossing zero must not be reported as a proven benefit');
  assert.equal(measured.ok, true, JSON.stringify(measured));
  assert.equal(measured.observation.taskBenefit.benefit, false);
  assert.equal(measured.decision.kind, 'insufficient-evidence',
    `underpowered positive deltas must stay re-measurable, not benefit or permanent no-benefit; got ${measured.decision.kind}`);
});

test('legacy task-coupled artifacts without rounds/statistics cannot be benefits, including repair artifacts', async (t) => {
  const { record } = await taskWorkspace(t, 'legacy-without-statistics');
  const baseline = [1, 2, 3].map((round) => roundRow({
    round, turns: 5, toolCalls: 3, correct: false, exercised: true,
  }));
  const candidate = [1, 2, 3].map((round) => roundRow({
    round, turns: 3, toolCalls: 3, correct: true, exercised: true,
  }));

  const repair = pairedArtifact({
    taskId: record.id,
    hostSha: record.composition.hostSha256,
    mode: 'repair',
    baselineRounds: baseline,
    candidateRounds: candidate,
  });
  delete repair.rounds;
  const repairVerdict = validateTaskBenefit(repair, binding(repair, record.id));
  assert.equal(repairVerdict.benefit, false,
    'a repair artifact without rounds/statistics must not be promoted as a benefit');

  const efficiencyBaseline = [1, 2, 3].map((round) => roundRow({ round, turns: 5, toolCalls: 5, exercised: false }));
  const efficiencyCandidate = [1, 2, 3].map((round) => roundRow({ round, turns: 3, toolCalls: 3, exercised: true }));
  const efficiency = pairedArtifact({
    taskId: record.id,
    hostSha: record.composition.hostSha256,
    baselineRounds: efficiencyBaseline,
    candidateRounds: efficiencyCandidate,
  });
  delete efficiency.rounds;
  const efficiencyVerdict = validateTaskBenefit(efficiency, binding(efficiency, record.id));
  assert.equal(efficiencyVerdict.benefit, false,
    'an efficiency artifact without per-round statistics must not be a benefit');
});

function probeRows(scenario, candidate, targetDurationMs) {
  return Array.from({ length: scenario.repetitions }, (_, repetition) => scenario.steps.map((step, index) => ({
    repetition,
    index,
    step: candidate ? step.candidateName : step.name,
    role: step.role,
    expectedDigest: step.expectedDigest,
    isError: false,
    code: null,
    valueDigest: step.expectedDigest,
    outputBytes: 100,
    durationMs: index === 0
      ? (Array.isArray(targetDurationMs) ? targetDurationMs[repetition] : targetDurationMs)
      : 0,
  }))).flat();
}

test('workflow probe comparison exposes deterministic paired effect statistics without changing gate semantics', () => {
  const scenario = normalizeProbeScenario({
    kind: 'workflow',
    id: 'stats-contract',
    repetitions: 5,
    steps: [
      { name: 'read', candidateName: 'complete_read', role: 'target', arguments: {}, expected: 'complete' },
      { name: 'read', role: 'control', arguments: {}, expected: 'unchanged' },
    ],
  });
  const baseline = { samples: probeRows(scenario, false, 10) };
  const candidate = { samples: probeRows(scenario, true, 2), reference: baseline };

  const comparison = compareWorkflowProbeRuns(baseline, candidate, scenario);
  // Existing benefit/regression/workload fields keep their exact semantics.
  assert.equal(comparison.benefit, true, JSON.stringify(comparison.reasons));
  assert.equal(comparison.regression, false);
  assert.equal(comparison.workload.sufficient, true);
  assert.equal(comparison.workload.efficiency, true);
  assert.equal(comparison.workload.quality, false);
  assert.equal(comparison.workload.durationAcceptable, true);
  assert.deepEqual(comparison.workload.beforeCost.perRepetitionMs, [10, 10, 10, 10, 10]);
  assert.deepEqual(comparison.workload.afterCost.perRepetitionMs, [2, 2, 2, 2, 2]);

  const stats = comparison.statistics;
  assert.equal(typeof stats, 'object', 'compareWorkflowProbeRuns must add a deterministic statistics field');
  assert.ok(stats && stats !== null);
  assert.equal(Array.isArray(stats.pairs), true);
  assert.equal(stats.pairs.length, 5);
  for (const [index, pair] of stats.pairs.entries()) {
    assert.equal(pair.repetition, index);
    assert.equal(pair.baselineMs, 10);
    assert.equal(pair.candidateMs, 2);
    assert.equal(pair.deltaMs, 8, 'deltaMs is baselineMs - candidateMs (positive means faster)');
  }
  assert.equal(stats.medianDeltaMs, 8);
  assert.equal(stats.positivePairs, 5);
  assert.equal(stats.signConsistency, 1);
  assert.equal(typeof stats.effectSize, 'number');
  assert.ok(Number.isFinite(stats.effectSize) && stats.effectSize > 0);
  assert.ok(stats.interval && Number.isFinite(stats.interval.low) && Number.isFinite(stats.interval.high));
  assert.ok(stats.interval.low <= stats.interval.high);

  const again = compareWorkflowProbeRuns(baseline, candidate, scenario);
  assert.deepEqual(again, comparison, 'workflow statistics and comparison are deterministic');

  // Thresholds are not relaxed: a slower candidate remains a regression.
  const slow = compareWorkflowProbeRuns(baseline, { samples: probeRows(scenario, true, 100), reference: baseline }, scenario);
  assert.equal(slow.benefit, false);
  assert.equal(slow.regression, true);
  assert.ok(slow.statistics, 'regressive comparisons still carry statistics');
  assert.equal(slow.statistics.medianDeltaMs, -90);
  assert.equal(slow.statistics.positivePairs, 0);
  assert.equal(slow.statistics.signConsistency, 1);
});


test('workflow probe benefit requires the paired interval to exclude zero, not only median and faster-pair counts', () => {
  const scenario = normalizeProbeScenario({
    kind: 'workflow',
    id: 'stats-uncertainty',
    repetitions: 5,
    steps: [
      { name: 'read', candidateName: 'complete_read', role: 'target', arguments: {}, expected: 'complete' },
      { name: 'read', role: 'control', arguments: {}, expected: 'unchanged' },
    ],
  });
  const baseline = { samples: probeRows(scenario, false, 10) };
  // Four fast repetitions and one noisy slow repetition: the median and
  // fasterPairs still look excellent, while the 95% interval of the paired
  // deltas crosses zero.
  const candidate = { samples: probeRows(scenario, true, [2, 2, 2, 2, 100]), reference: baseline };

  const comparison = compareWorkflowProbeRuns(baseline, candidate, scenario);
  assert.equal(comparison.workload.sufficient, true, JSON.stringify(comparison.reasons));
  assert.equal(comparison.workload.efficiency, true, 'median-based efficiency alone is satisfied by this fixture');
  assert.equal(comparison.regression, false);
  assert.ok(comparison.statistics && comparison.statistics.interval.low <= 0,
    `fixture interval must cross zero: ${JSON.stringify(comparison.statistics?.interval)}`);
  assert.equal(comparison.benefit, false,
    'a workflow benefit must require paired statistics (interval/sign consistency) to support the saving');
  assert.equal(comparison.benefitKind, null);
});

test('underpowered positive efficiency artifact does not write permanent failure learning on a proven revert', async (t) => {
  const baselineRounds = [1, 2, 3].map((round) => roundRow({ round, turns: 5, toolCalls: 5, exercised: false }));
  const candidateRounds = [
    roundRow({ round: 1, turns: 2, toolCalls: 5, usedCandidate: true, exercised: true }),
    roundRow({ round: 2, turns: 4, toolCalls: 5, usedCandidate: true, exercised: true }),
    roundRow({ round: 3, turns: 5, toolCalls: 5, usedCandidate: true, exercised: true }),
  ];
  const { core, record, exec, artifact, measured } = await measureArtifact(t, 'underpowered-revert-learning', (rec) =>
    pairedArtifact({ taskId: rec.id, hostSha: rec.composition.hostSha256, baselineRounds, candidateRounds }));

  const verdict = validateTaskBenefit(artifact, binding(artifact, record.id));
  assert.equal(verdict.ok, true, verdict.issues.join('; '));
  assert.equal(verdict.benefit, false);
  assert.deepEqual(verdict.artifact.statistics?.metrics?.turns?.deltas, [3, 1, 0]);
  assert.equal(measured.ok, true, JSON.stringify(measured));
  assert.equal(measured.decision.kind, 'insufficient-evidence');

  const entriesBefore = core.memory.data.entries.length;
  const failureEventsBefore = (await eventsForExperiment(core, record.id))
    .filter((event) => event.eventType === 'failure-learned').length;
  const reverted = await core.revert({ experimentId: record.id }, exec);
  assert.equal(reverted.ok, true, JSON.stringify(reverted));
  assert.equal(core.memory.data.entries.length, entriesBefore,
    'an underpowered insufficient-evidence revert must not add a durable failure-memory entry');
  const failureEventsAfter = (await eventsForExperiment(core, record.id))
    .filter((event) => event.eventType === 'failure-learned');
  assert.equal(failureEventsAfter.length, failureEventsBefore,
    'an underpowered insufficient-evidence revert must not emit failure-learned');
});

test('repair artifact without paired statistics stays insufficient-evidence and does not learn failure on revert', async (t) => {
  const baselineRounds = [1, 2, 3].map((round) =>
    roundRow({ round, turns: 5, toolCalls: 3, correct: false, exercised: true }));
  const candidateRounds = [1, 2, 3].map((round) =>
    roundRow({ round, turns: 3, toolCalls: 3, correct: true, usedCandidate: true, exercised: true }));
  const { core, record, exec, artifact, measured } = await measureArtifact(t, 'repair-without-statistics', (rec) => {
    const evidence = pairedArtifact({
      taskId: rec.id,
      hostSha: rec.composition.hostSha256,
      mode: 'repair',
      baselineRounds,
      candidateRounds,
    });
    delete evidence.rounds;
    return evidence;
  });

  const verdict = validateTaskBenefit(artifact, binding(artifact, record.id));
  assert.equal(verdict.ok, true, verdict.issues.join('; '));
  assert.equal(verdict.artifact.statistics, undefined, 'fixture must omit paired statistics');
  assert.equal(verdict.artifact.qualityBenefit, true);
  assert.equal(verdict.benefit, false);
  assert.equal(measured.ok, true, JSON.stringify(measured));
  assert.equal(measured.decision.kind, 'insufficient-evidence',
    `a repair artifact without paired statistics is unproven, not a permanent no-benefit; got ${measured.decision.kind}`);

  const entriesBefore = core.memory.data.entries.length;
  const failureEventsBefore = (await eventsForExperiment(core, record.id))
    .filter((event) => event.eventType === 'failure-learned').length;
  const reverted = await core.revert({ experimentId: record.id }, exec);
  assert.equal(reverted.ok, true, JSON.stringify(reverted));
  assert.equal(core.memory.data.entries.length, entriesBefore,
    'an unproven repair without statistics must not add a durable failure-memory entry on revert');
  const failureEventsAfter = (await eventsForExperiment(core, record.id))
    .filter((event) => event.eventType === 'failure-learned');
  assert.equal(failureEventsAfter.length, failureEventsBefore,
    'an unproven repair without statistics must not emit failure-learned on revert');
});

test('a single effective paired round cannot bypass the statistical evidence threshold', async (t) => {
  const baselineRounds = [1, 2, 3].map((round) => roundRow({ round, turns: 5, toolCalls: 5, exercised: false }));
  const candidateRounds = [
    roundRow({ round: 1, turns: 2, toolCalls: 5, usedCandidate: true, exercised: true }),
    roundRow({ round: 2, turns: 5, toolCalls: 5, usedCandidate: false, exercised: false }),
    roundRow({ round: 3, turns: 5, toolCalls: 5, usedCandidate: false, exercised: false }),
  ];
  const { record, artifact, measured } = await measureArtifact(t, 'single-effective-round', (rec) =>
    pairedArtifact({
      taskId: rec.id,
      hostSha: rec.composition.hostSha256,
      baselineRounds,
      candidateRounds,
      adoption: { sessionsUsingCandidate: 1, sessionsExercised: 1 },
    }));

  assert.equal(artifact.adoption.sessionsUsingCandidate, 1);
  const verdict = validateTaskBenefit(artifact, binding(artifact, record.id));
  assert.equal(verdict.ok, true, verdict.issues.join('; '));
  assert.equal(verdict.benefit, false,
    'a single effective paired round is not enough statistical evidence to prove an efficiency benefit');
  assert.equal(measured.ok, true, JSON.stringify(measured));
  assert.equal(measured.decision.kind, 'insufficient-evidence',
    `one effective paired round must stay re-measurable, not benefit or permanent no-benefit; got ${measured.decision.kind}`);
});

test('a three-round paired efficiency interval uses df=2 t=4.303 so [6,4,2] is insufficient, not a benefit', async (t) => {
  const baselineRounds = [
    roundRow({ round: 1, turns: 10, toolCalls: 10, exercised: false }),
    roundRow({ round: 2, turns: 8, toolCalls: 8, exercised: false }),
    roundRow({ round: 3, turns: 6, toolCalls: 6, exercised: false }),
  ];
  const candidateRounds = [1, 2, 3].map((round) =>
    roundRow({ round, turns: 4, toolCalls: 4, exercised: true }));
  const { record, artifact, measured } = await measureArtifact(t, 'small-sample-df', (rec) =>
    pairedArtifact({ taskId: rec.id, hostSha: rec.composition.hostSha256, baselineRounds, candidateRounds }));

  const verdict = validateTaskBenefit(artifact, binding(artifact, record.id));
  assert.equal(verdict.ok, true, verdict.issues.join('; '));
  const turnsStats = verdict.artifact.statistics?.metrics?.turns;
  assert.ok(turnsStats, 'turn statistics must be present');
  assert.deepEqual(turnsStats.deltas, [6, 4, 2]);
  assert.ok(turnsStats.interval && turnsStats.interval.low <= 0,
    `df=2 t=4.303 must leave the 95% interval crossing zero: ${JSON.stringify(turnsStats.interval)}`);
  assert.equal(verdict.benefit, false,
    'three positive deltas with a df=2 interval crossing zero must not be a proven benefit');
  assert.equal(measured.ok, true, JSON.stringify(measured));
  assert.equal(measured.observation.taskBenefit.benefit, false);
  assert.equal(measured.decision.kind, 'insufficient-evidence');
});

test('a ten-round paired efficiency interval uses df=9 t=2.262, so [9,1,1,1,1,1,1,1,1,1] is insufficient, not a benefit', async (t) => {
  // Ten positive deltas: mean 1.8, sample sd 0.8, se 0.8. The df=9 critical
  // value 2.262 gives low = 1.8 - 2.262 * 0.8 = -0.0096 <= 0; a wrong df=10
  // critical value 2.228 would give a positive low (+0.0176) and falsely pass.
  const baselineRounds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((round) =>
    roundRow({ round, turns: 10, toolCalls: 10, exercised: false }));
  const candidateRounds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((round) =>
    roundRow({ round, turns: round === 1 ? 1 : 9, toolCalls: 10, exercised: true }));
  const { record, artifact, measured } = await measureArtifact(t, 'ten-round-df', (rec) =>
    pairedArtifact({ taskId: rec.id, hostSha: rec.composition.hostSha256, baselineRounds, candidateRounds }));

  assert.equal(artifact.baseline.sessions, 10);
  const verdict = validateTaskBenefit(artifact, binding(artifact, record.id));
  assert.equal(verdict.ok, true, verdict.issues.join('; '));
  assert.equal(verdict.artifact.statistics.effectivePairs, 10);
  const turnsStats = verdict.artifact.statistics?.metrics?.turns;
  assert.ok(turnsStats, 'turn statistics must be present');
  assert.deepEqual(turnsStats.deltas, [9, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  assert.equal(turnsStats.medianDelta, 1);
  assert.equal(turnsStats.positiveRounds, 10);
  assert.deepEqual(turnsStats.interval, { low: -0.0096, high: 3.6096 },
    'the 95% interval must use df=9 t=2.262');
  assert.equal(verdict.benefit, false,
    'ten same-direction positive deltas whose df=9 interval crosses zero must not be a proven benefit');
  assert.equal(measured.ok, true, JSON.stringify(measured));
  assert.equal(measured.observation.taskBenefit.benefit, false);
  assert.equal(measured.decision.kind, 'insufficient-evidence');
});

test('eleven paired sessions are rejected by the maxSessions=10 bound', () => {
  const taskId = 'exp-too-many-sessions';
  const hostSha = sha256('candidate-source');
  const rounds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  const baselineRounds = rounds.map((round) =>
    roundRow({ round, turns: 10, toolCalls: 10, exercised: false }));
  const candidateRounds = rounds.map((round) =>
    roundRow({ round, turns: 8, toolCalls: 8, exercised: true }));
  const artifact = pairedArtifact({ taskId, hostSha, baselineRounds, candidateRounds });

  const verdict = validateTaskBenefit(artifact, {
    hostSha256: hostSha,
    taskId,
    improvement: 'context-policy',
    applicability: HOST,
  });
  assert.equal(verdict.ok, false, 'eleven sessions exceed the declared maximum of ten');
  assert.equal(verdict.benefit, false);
  assert.ok(verdict.issues.some((issue) => /3 through 10/.test(issue)),
    `the rejection must name the bounded round count: ${verdict.issues.join('; ')}`);
  assert.ok(verdict.issues.some((issue) => /bounded non-negative integer/.test(issue)),
    `the aggregate session count must be bounded as well: ${verdict.issues.join('; ')}`);
  // n=1 is unreachable through the public entry: validateTaskBenefit requires
  // baseline/candidate sessions >= 3 and rounds length 3..10, so the degenerate
  // single-pair interval is only a defensive internal branch.
});
