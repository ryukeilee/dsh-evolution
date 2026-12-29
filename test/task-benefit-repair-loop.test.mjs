// The repair-line pilot, scripted: admission -> artifact -> kernel -> gates.
//
// `run-task-benefit-loop.mjs --scenario repair-line` is the real-model proof and
// needs the Desktop app plus provider inference. This file drives the same
// production functions with scripted sessions and scripted probe samples, so CI
// can pin the wiring the pilot depends on: a declared repair that is admitted,
// validated, derived by `measure()` and accepted by the promotion gates only
// when the deterministic workload control holds.
//
// It replaces neither the real run nor a semantic judgement of model behaviour.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { admitTaskSessions, buildTaskBenefitArtifact, classifyRepairRun } from '../scripts/acceptance/task-benefit.mjs';
import {
  EvolutionOrchestrator,
  compareWorkflowProbeRuns,
  conclusionMetrics,
  normalizeProbeScenario,
  promotionGates,
  validateTaskBenefit,
} from '../lib/orchestrator.js';
import { execFor, orchestratorContext, promotionPaths, unitPromotionRuntime } from './orchestrator-durability-fixtures.mjs';

const CANDIDATE_HOST = 'return { name: "complete-repair-line", apply() {} };';
const CANDIDATE_HOST_SHA = hostSha(CANDIDATE_HOST);
const HOST = { dsh: '0.2.2-rc.3', cordis: '4.1.0' };
const TASK = { id: 'read-three-long-lines', prompt: 'read a.json b.json c.json and report every sentinel', expect: '["s1","s2","s3"]', mode: 'repair' };

function hostSha(code) {
  return crypto.createHash('sha256').update(code).digest('hex');
}

function sessionRow({ correct, taskReadsComplete = true }) {
  return {
    ok: true,
    side: correct ? 'candidate' : 'baseline',
    correct,
    taskReadsComplete,
    exercised: true,
    usedCandidate: false,
    failures: 0,
    turns: 2,
    toolCalls: 1,
    tokens: 100,
    durationMs: 10,
  };
}

function repairArtifact({ taskId, baseline, candidate, runs }) {
  return buildTaskBenefitArtifact({
    taskId,
    task: TASK,
    candidateHost: CANDIDATE_HOST,
    model: 'opencode-go/deepseek-v4.1-flash',
    host: HOST,
    runs,
    baseline,
    candidate,
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: runs },
  });
}

function validate(artifact, taskId) {
  return validateTaskBenefit(artifact, {
    hostSha256: CANDIDATE_HOST_SHA,
    taskId,
    improvement: 'context-policy',
    applicability: HOST,
  });
}

function probeScenario(runs) {
  return normalizeProbeScenario({
    kind: 'workflow',
    id: 'repair-line-control',
    repetitions: runs,
    steps: [
      { name: 'read', role: 'target', arguments: { file_path: 'a.json', offset: 1, limit: 1 }, expected: '{"sentinel":"s1"}' },
      { name: 'read', role: 'control', arguments: { file_path: 'control.json', offset: 1, limit: 1 }, expected: '{"sentinel":"control"}' },
    ],
  });
}

/** Samples in the shape the official pipeline records (see `probeSummary`). */
function probeSamples(scenario, { targetSucceeds }) {
  const samples = [];
  for (let repetition = 0; repetition < scenario.repetitions; repetition += 1) {
    scenario.steps.forEach((step, index) => {
      const fails = step.role === 'target' && !targetSucceeds;
      samples.push({
        index,
        repetition,
        step: step.name,
        role: step.role,
        expectedDigest: step.expectedDigest,
        valueDigest: fails ? `sha256:${'0'.repeat(64)}` : step.expectedDigest,
        isError: fails,
        code: fails ? 'E_EVOLUTION_PROBE_INCORRECT' : null,
        outputBytes: 128,
        durationMs: 1,
      });
    });
  }
  return samples;
}

async function repairWorkspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-repair-pilot-'));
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
      const pluginId = `repair-plugin-${sequence}`;
      live.add(pluginId);
      return { pluginId, packageId: `repair-package-${sequence}` };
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
  const exec = execFor('repair-owner');
  const proposed = core.propose({
    why: 'a truncated read line hides the sentinel, so the answer is incomplete',
    target: 'read truncation repair',
    impactScope: ['acp'],
    successMetrics: ['correct'],
    improvement: 'context-policy',
    benefitModel: { kind: 'workflow' },
  }, exec);
  const record = core.experiments.get(proposed.experimentId);
  await core.trial({ experimentId: record.id, composition: { name: 'repair', purpose: 'serve the complete line', code: { host: CANDIDATE_HOST } } }, exec);
  return { core, record, exec, warnings };
}

test('repair pilot: admission, artifact, probe and gates agree end to end', async (t) => {
  const runs = 5;
  const baseline = Array.from({ length: runs }, () => sessionRow({ correct: false }));
  const candidate = Array.from({ length: runs }, () => sessionRow({ correct: true }));
  const admission = admitTaskSessions({ mode: 'repair', baseline, candidate, attemptLog: [] });
  assert.equal(admission.ok, true, admission.reason ?? '');
  assert.equal(admission.basis, 'paired-repair');

  const { core, record, exec } = await repairWorkspace(t);
  const artifact = validate(repairArtifact({ taskId: record.id, baseline, candidate, runs }), record.id);
  assert.equal(artifact.ok, true, artifact.issues.join('; '));
  assert.equal(artifact.benefit, true);
  assert.equal(artifact.artifact.qualityBenefit, true);
  assert.equal(artifact.artifact.task.mode, 'repair');

  // The probe is derived by the production comparator from raw samples: the
  // baseline target step fails and the candidate side matches the expectation,
  // while the control step succeeds on both sides.
  const scenario = probeScenario(runs);
  const baselineSamples = probeSamples(scenario, { targetSucceeds: false });
  const candidateSamples = probeSamples(scenario, { targetSucceeds: true });
  const comparison = compareWorkflowProbeRuns(
    { samples: baselineSamples },
    { samples: candidateSamples, reference: { samples: baselineSamples } },
    scenario,
  );
  assert.equal(comparison.workload.quality, true, JSON.stringify(comparison.workload));
  assert.equal(comparison.controlStable, true);
  assert.equal(comparison.benefit, true, JSON.stringify(comparison.reasons));

  record.probe = {
    scenario,
    scenarioDigest: null,
    versions: { dsh: HOST.dsh, cordis: HOST.cordis },
    baseline: { samples: baselineSamples },
    candidate: { samples: candidateSamples, reference: { samples: baselineSamples } },
    comparison,
  };
  record.runtimeRecovered = true;
  const measured = core.measure({
    experimentId: record.id,
    taskId: record.id,
    observation: {
      solvesProblem: false,
      orphanResources: ['none'],
      reversible: true,
      cleanupEvidence: 'promotion disposes the Trial before the commit',
      // The probe is authoritative for repeatability and the regression verdict;
      // the caller's own claim only participates through the same conjunction
      // every other probe measurement uses.
      regressionPassed: true,
      taskBenefit: artifact.artifact,
    },
  }, exec);
  assert.equal(measured.ok, true);
  assert.equal(measured.observation.taskBenefit.qualityBenefit, true);
  assert.equal(measured.gates.taskBenefit, true);
  assert.equal(measured.gates.qualityControl, true);
  assert.equal(measured.gates.eligible, true);
  assert.equal(measured.decision.kind, 'benefit');
  const metrics = conclusionMetrics(record);
  assert.equal(metrics.correctDelta, runs, 'the shared conclusion must record the correction');
});

test('repair pilot: a recovered baseline claims no benefit', () => {
  const runs = 5;
  const baseline = Array.from({ length: runs }, () => sessionRow({ correct: true }));
  const candidate = Array.from({ length: runs }, () => sessionRow({ correct: true }));
  const admission = admitTaskSessions({ mode: 'repair', baseline, candidate, attemptLog: [] });
  assert.equal(admission.ok, true);
  assert.equal(admission.basis, 'baseline-recovered');
  const artifact = validate(repairArtifact({ taskId: 'task-recovered', baseline, candidate, runs }), 'task-recovered');
  assert.equal(artifact.ok, true);
  assert.equal(artifact.benefit, false);
  assert.match(artifact.artifact.issues.join(' '), /did not reproduce in the baseline/);
});

test('repair pilot: a baseline row that never read the task files is refused', () => {
  const runs = 5;
  const baseline = Array.from({ length: runs }, () => sessionRow({ correct: false, taskReadsComplete: false }));
  const candidate = Array.from({ length: runs }, () => sessionRow({ correct: true }));
  const admission = admitTaskSessions({ mode: 'repair', baseline, candidate, attemptLog: [] });
  assert.equal(admission.ok, false);
  assert.equal(admission.code, 'E_ACCEPTANCE_SESSION_NOT_COMPLIANT');
  assert.match(admission.reason, /did not complete the task reads required for attribution/);
});

test('repair pilot: a recovered baseline is insufficient evidence, not an acceptance failure', async () => {
  const runs = 5;
  // The shipped pilot shape: every baseline answer was correct, but one session
  // reported `ok: false`, so admission refused the run before it could report
  // `baseline-recovered`.
  const baseline = Array.from({ length: runs }, () => sessionRow({ correct: true }));
  baseline[0].ok = false;
  const candidate = Array.from({ length: runs }, () => sessionRow({ correct: true }));
  const admission = admitTaskSessions({ mode: 'repair', baseline, candidate, attemptLog: [] });
  assert.equal(admission.ok, false);
  assert.equal(admission.basis, null);
  const artifact = repairArtifact({ taskId: 'task-recovered', baseline, candidate, runs });
  assert.deepEqual(classifyRepairRun({ artifact, admission }), { insufficient: true, reason: 'baseline-recovered' });
  // The runner must consume that classification before its reproduction
  // assertions, and must label the file it writes as `insufficient`.
  const source = await fs.readFile(new URL('../scripts/acceptance/run-task-benefit-loop.mjs', import.meta.url), 'utf8');
  const classifyAt = source.indexOf('classifyRepairRun({ artifact: producer.artifact');
  const reproduceAssertAt = source.indexOf('repair-line expects baseline.correct===0');
  assert.ok(classifyAt > 0 && reproduceAssertAt > classifyAt, 'the insufficient branch must be reachable before the assertion');
  assert.match(source, /evidence\.outcome = 'insufficient'/);
  // The retained rows are what separates a recovered baseline from an
  // unmeasured candidate; dropping this argument silently widens the label.
  assert.match(source, /classifyRepairRun\(\{[^}]*sessions: producer\.report\.sessions/);
});

test('repair pilot: the fresh consumer proof only requires the declared task files', async () => {
  const source = await fs.readFile(new URL('../scripts/acceptance/run-task-benefit-loop.mjs', import.meta.url), 'utf8');
  // The repair scenario adds a control.json workload fixture beside the task
  // files. The fresh consumer only answers the declared task, so requiring a
  // start read of every fixture (including the control) would fail after a
  // successful promotion.
  assert.match(source, /let taskFiles = \[\];/);
  assert.match(source, /taskFiles = files\.filter\(\(f\) => !f\.isControl\);/);
  assert.match(source, /for \(const file of taskFiles\) \{/);
  assert.doesNotMatch(source, /for \(const file of files\) \{/);
});

test('repair pilot: the no-benefit negative control makes the repair unproven instead of only equalizing turns', async () => {
  const source = await fs.readFile(new URL('../scripts/acceptance/run-task-benefit-loop.mjs', import.meta.url), 'utf8');
  // A repair benefit is correctness, not a turn saving: equalizing turns on a
  // repaired baseline still satisfies benefit=true and the runner's expected
  // E_DESKTOP_BENEFIT_UNPROVEN code would never occur. The repair control must
  // turn the baseline into the recovered (no-reproduction) negative result.
  assert.match(source, /if \(copy\.task\?\.mode === 'repair'\) \{[\s\S]*?copy\.baseline\.correct = copy\.baseline\.sessions;[\s\S]*?for \(const row of copy\.rounds\?\.baseline \?\? \[\]\) row\.correct = true;[\s\S]*?return;[\s\S]*?\}/);
  assert.match(source, /let repair = false;|const repair = copy\.task\?\.mode === 'repair';|copy\.task\?\.mode === 'repair'/);
});

test('repair pilot: a control-less workload cannot satisfy the quality gate alone', () => {
  // `compareWorkflowProbeRuns` treats an empty control set as stable, so
  // `qualityControl` can be true on a probe the comparator calls insufficient.
  // The gate name is therefore not a promotion credential on its own: the
  // proposal-level gates still refuse it.
  const runs = 5;
  const scenario = normalizeProbeScenario({
    kind: 'workflow',
    id: 'repair-line-no-control',
    repetitions: runs,
    steps: [{ name: 'read', role: 'target', arguments: { file_path: 'a.json', offset: 1, limit: 1 }, expected: '{"sentinel":"s1"}' }],
  });
  const baselineSamples = probeSamples(scenario, { targetSucceeds: false });
  const candidateSamples = probeSamples(scenario, { targetSucceeds: true });
  const comparison = compareWorkflowProbeRuns(
    { samples: baselineSamples },
    { samples: candidateSamples, reference: { samples: baselineSamples } },
    scenario,
  );
  assert.equal(comparison.workload.quality, true);
  assert.equal(comparison.workload.sufficient, false);
  assert.equal(comparison.controlStable, true);
  const before = { sessions: runs, correct: 0, failures: 0, turns: 2, toolCalls: 1, tokens: 100, durationMs: 10 };
  const after = { sessions: runs, correct: runs, failures: 0, turns: 2, toolCalls: 1, tokens: 100, durationMs: 10 };
  const gates = promotionGates({
    runtimeRecovered: true,
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: {
      // measure() replaces solvesProblem with the probe verdict, which is false
      // for an insufficient pair.
      solvesProblem: comparison.benefit,
      repeatable: true,
      regressionPassed: true,
      reversible: true,
      cleanupEvidence: 'disposed',
      orphanResources: ['none'],
      evidenceKind: 'task-coupled',
      probeDerived: true,
      taskBenefitVerified: true,
      taskBenefit: { benefit: true, qualityBenefit: true, regression: false, mechanismRan: true, baseline: before, candidate: after },
      probe: { comparison: { benefitKind: comparison.benefitKind, controlStable: comparison.controlStable, workload: comparison.workload } },
    },
  });
  assert.equal(gates.qualityControl, true);
  assert.equal(gates.taskBenefit, true);
  assert.equal(gates.realBenefit, false);
  assert.equal(gates.eligible, false);
});
