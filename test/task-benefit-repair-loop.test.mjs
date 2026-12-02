// Repair scenario pilot: end-to-end from admission to promotion gates (no real model).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';

import {
  admitTaskSessions,
  buildTaskBenefitArtifact,
} from '../scripts/acceptance/task-benefit.mjs';
import {
  EvolutionOrchestrator,
  compareWorkflowProbeRuns,
  deriveProbeObservation,
  validateTaskBenefit,
} from '../lib/orchestrator.js';
import { execFor, orchestratorContext, promotionPaths, unitPromotionRuntime } from './orchestrator-durability-fixtures.mjs';

const CANDIDATE_HOST_STR = 'x'.repeat(64);
const HOST_SHA = crypto.createHash('sha256').update(CANDIDATE_HOST_STR).digest('hex');
const PROMPT_SHA = 'b'.repeat(64);
const EXPECT_SHA = 'c'.repeat(64);

function makeSessionRow({ ok = true, correct, taskReadsComplete = true }) {
  return { ok, correct, taskReadsComplete, failures: ok ? 0 : 1, turns: 2, toolCalls: 1, tokens: 100, durationMs: 10 };
}

test('repair pilot: admit -> artifact -> validateTaskBenefit -> probe compare -> measure/gate', async (t) => {
  // Step 1: admission + artifact + validateTaskBenefit
  const runs = 5;
  const baseline = Array.from({ length: runs }, () => makeSessionRow({ correct: false, taskReadsComplete: true }));
  const candidate = Array.from({ length: runs }, () => makeSessionRow({ correct: true, taskReadsComplete: true }));
  const admission = admitTaskSessions({ mode: 'repair', baseline, candidate, attemptLog: [] });
  assert.equal(admission.ok, true);
  assert.equal(admission.basis, 'paired-repair');

  const task = { id: 'repair-line-task', prompt: 'read a.json b.json c.json first lines', expect: JSON.stringify(['s1', 's2', 's3']), mode: 'repair', reads: [] };
  // buildTaskBenefitArtifact expects reads mapped? No, task.reads in artifact task is stored as task.id/promptSha/expectSha/mode; reads not stored. The task object passed in must be normalized? Let’s check: buildTaskBenefitArtifact calls normalizeTask internally? Let me look up buildTaskBenefitArtifact signature again.
  // From task-benefit.mjs: buildTaskBenefitArtifact({ taskId, task, candidateHost, model, host, runs, baseline, candidate, adoption }) — it does `task: { id: task.id, promptSha256: sha256(task.prompt), expectSha256: sha256(task.expect), mode: task.mode }`. It does not call normalizeTask; normalizeTask is called in produceTaskBenefit. So we can pass a plain object. But better to be consistent. Also validateTaskBenefit will validate the artifact.
  const artifact = buildTaskBenefitArtifact({
    taskId: 'task-repair-1',
    task,
    candidateHost: CANDIDATE_HOST_STR,
    model: 'm',
    host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs,
    baseline,
    candidate,
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 3 },
  });
  const vt = validateTaskBenefit(artifact, { hostSha256: HOST_SHA, taskId: 'task-repair-1', improvement: 'context-policy', applicability: { dsh: '0.2.2-rc.3', cordis: '4.1.0' } });
  if (!vt.ok) { console.error('VT issues:', vt.issues); }
  assert.equal(vt.ok, true, vt.issues?.join('; ') ?? JSON.stringify(vt));
  assert.equal(vt.benefit, true);
  assert.equal(vt.artifact.qualityBenefit, true);

  // Step 2: probe comparison via real comparator
  const { normalizeProbeScenario } = await import('../lib/orchestrator.js');
  const scenario = normalizeProbeScenario({
    kind: 'workflow',
    id: 'repair-line-control',
    repetitions: runs,
    steps: [
      { name: 'read', role: 'target', arguments: { file_path: 'a.json', offset: 1, limit: 1 }, expected: 'COMPLETE_LINE_A' },
      { name: 'read', role: 'control', arguments: { file_path: 'control.json', offset: 1, limit: 1 }, expected: 'CONTROL_LINE' },
    ],
  });
  const makeSamples = (candidateSide) => {
    const samples = [];
    for (let repetition = 0; repetition < runs; repetition++) {
      for (let index = 0; index < scenario.steps.length; index++) {
        const step = scenario.steps[index];
        const isTarget = step.role === 'target';
        const isError = !candidateSide && isTarget; // baseline target errors
        samples.push({
          index,
          repetition,
          step: step.name,
          role: step.role,
          expectedDigest: step.expectedDigest,
          isError,
          code: isError ? 'E_EVOLUTION_PROBE_INCORRECT' : null,
          valueDigest: isError ? null : step.expectedDigest,
          outputBytes: 100,
          durationMs: 1,
        });
      }
    }
    return samples;
  };
  const baselineSamples = makeSamples(false);
  const candidateSamples = makeSamples(true);
  const comparison = compareWorkflowProbeRuns(
    { samples: baselineSamples },
    { samples: candidateSamples, reference: { samples: baselineSamples } },
    scenario,
  );
  assert.equal(comparison.workload.quality, true);
  assert.equal(comparison.controlStable, true);
  assert.equal(comparison.benefit, true);

  // Step 3: measure with probe + taskBenefit repair artifact -> gates
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-repair-loop-'));
  try {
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
      inspectPackage: () => ({ code: { host: CANDIDATE_HOST_STR } }),
    };
    const core = new EvolutionOrchestrator(ctx, {
      ...paths,
      startupDrift: false,
      driftStatePath: path.join(root, 'drift.json'),
      runtimeVersions: { host: '0.2.2-rc.3', cordis: '4.1.0', evolution: '0.2.30' },
    });
    const exec = execFor('repair-owner');
    const proposed = core.propose({
      why: 'a truncated read line hides the value the task asks for, so the answer is incomplete',
      target: 'read truncation repair',
      impactScope: ['acp'],
      successMetrics: ['correct'],
      improvement: 'context-policy',
      benefitModel: { kind: 'workflow' },
    }, exec);
    const record = core.experiments.get(proposed.experimentId);
    await core.trial({
      experimentId: record.id,
      composition: { name: 'repair', purpose: 'serve the complete line', code: { host: CANDIDATE_HOST_STR } },
    }, exec);

    record.probe = {
      scenario,
      scenarioDigest: scenario.scenarioDigest ?? 'sha256:' + '0'.repeat(64),
      versions: { dsh: '0.2.2-rc.3', cordis: '4.1.0', host: '0.2.2-rc.3' },
      baseline: { samples: baselineSamples },
      candidate: { samples: candidateSamples, reference: { samples: baselineSamples } },
      comparison,
    };
    const artifact2 = buildTaskBenefitArtifact({
      taskId: record.id,
      task: { id: 'repair-line-task', prompt: 'read a.json b.json c.json first lines', expect: JSON.stringify(['s1', 's2', 's3']), mode: 'repair' },
      candidateHost: CANDIDATE_HOST_STR,
      model: 'm',
      host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
      runs,
      baseline,
      candidate,
      adoption: { sessionsUsingCandidate: 0, sessionsExercised: runs },
    });
    record.runtimeRecovered = true;
    const measured = core.measure({
      experimentId: record.id,
      taskId: record.id,
      observation: {
        solvesProblem: false,
        orphanResources: ['none'],
        reversible: true,
        cleanupEvidence: 'disposed',
        repeatable: true,
        regressionPassed: true,
        taskBenefit: artifact2,
      },
    }, exec);
    assert.equal(measured.ok, true);
    assert.equal(measured.observation?.taskBenefit?.qualityBenefit, true);
    if (measured.gates?.qualityControl !== true || measured.gates?.eligible !== true) {
      console.error('GATES:', JSON.stringify(measured.gates, null, 2));
      console.error('OBS.probe.comparison:', JSON.stringify(measured.observation?.probe?.comparison, null, 2));
    }
    assert.equal(measured.gates?.taskBenefit === true, true);
    assert.equal(measured.gates?.qualityControl === true, true);
    assert.equal(measured.gates?.eligible === true, true);
    const rec = core.experiments.get(record.id);
    const obs = rec?.latestObservation ?? measured.observation ?? {};
    const metrics = obs?.metrics ?? measured.metrics ?? {};
    if (typeof metrics.correctDelta !== 'undefined') {
      assert.equal(metrics.correctDelta, runs);
    } else if (rec?.conclusion?.metrics && typeof rec.conclusion.metrics.correctDelta !== 'undefined') {
      assert.equal(rec.conclusion.metrics.correctDelta, runs);
    } else {
      assert.ok(measured.gates?.eligible === true);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('repair pilot negative: baseline all correct => baseline-recovered', () => {
  const runs = 5;
  const baseline = Array.from({ length: runs }, () => makeSessionRow({ correct: true, taskReadsComplete: true }));
  const candidate = Array.from({ length: runs }, () => makeSessionRow({ correct: true, taskReadsComplete: true }));
  const admission = admitTaskSessions({ mode: 'repair', baseline, candidate, attemptLog: [] });
  assert.equal(admission.ok, true);
  assert.equal(admission.basis, 'baseline-recovered');

  const task = { id: 'repair-line-task', prompt: 'read', expect: JSON.stringify(['s1']), mode: 'repair' };
  const artifact = buildTaskBenefitArtifact({
    taskId: 'task-repair-neg',
    task,
    candidateHost: CANDIDATE_HOST_STR,
    model: 'm',
    host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs,
    baseline,
    candidate,
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 3 },
  });
  const vt = validateTaskBenefit(artifact, { hostSha256: HOST_SHA, taskId: 'task-repair-neg', improvement: 'context-policy', applicability: { dsh: '0.2.2-rc.3', cordis: '4.1.0' } });
  if (!vt.ok) { console.error('VT2 issues:', vt.issues); }
  assert.equal(vt.ok, true);
  assert.equal(vt.benefit, false); // baseline recovered => no benefit claimed
});

test('repair pilot runner wiring check (static)', async () => {
  const fs = await import('node:fs/promises');
  const src = await fs.readFile(new URL('../scripts/acceptance/run-task-benefit-loop.mjs', import.meta.url), 'utf8');
  assert.ok(src.includes("'repair-line'") || src.includes('"repair-line"') || src.includes("repair-line"), 'should mention repair-line scenario');
  assert.ok(src.includes("taskMode") || src.includes("mode: 'repair'") || src.includes('mode: "repair"'), 'should set repair mode');
  assert.ok(src.includes('repetitions: 5'), 'workload should declare repetitions: 5');
});
