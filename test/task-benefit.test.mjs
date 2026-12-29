// Task-coupled evidence (2026-11-18).
//
// The probe can only pair one tool call with identical arguments. A workflow
// claim is now additionally bound to paired real sessions: the same natural
// task and model, run once without the candidate and once with it. This file
// pins the artifact contract, the derived verdict, and the gate/plan rules that
// keep a capability self-test from standing in for it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  EvolutionOrchestrator,
  TASK_BENEFIT_MODES,
  classifyExperimentDecision,
  conclusionMetrics,
  hydrateRecordFromSnapshot,
  mergeMeasurement,
  normalizeImprovement,
  promotionGates,
  snapshotEvidenceFromRecord,
  validateTaskBenefit,
} from '../lib/orchestrator.js';
import { TASK_MODES, validateTaskRequest } from '../lib/desktop-task-protocol.js';
import {
  HOST_CODE, execFor, orchestratorContext, promotionPaths, unitPromotionRuntime,
} from './orchestrator-durability-fixtures.mjs';

const HOST_SHA = 'a'.repeat(64);
const PROMPT_SHA = 'b'.repeat(64);
const EXPECT_SHA = 'c'.repeat(64);

function defaultRounds() {
  return {
    baseline: [4, 4, 4, 4, 4].map((turns, index) => ({
      round: index + 1, turns, toolCalls: 6, correct: true, failures: index === 0 ? 1 : 0,
      usedCandidate: false, exercised: false,
    })),
    candidate: [3, 3, 3, 3, 3].map((turns, index) => ({
      round: index + 1, turns, toolCalls: 4, correct: true, failures: index === 0 ? 1 : 0,
      usedCandidate: false, exercised: true,
    })),
  };
}

function artifact(overrides = {}) {
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: 'task-abc',
    task: { id: 'read-long-line', promptSha256: PROMPT_SHA, expectSha256: EXPECT_SHA },
    candidateHostSha256: HOST_SHA,
    model: 'opencode-go/deepseek-v4.1-flash',
    host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs: { baseline: 5, candidate: 5 },
    baseline: { sessions: 5, correct: 5, failures: 1, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 },
    candidate: { sessions: 5, correct: 5, failures: 1, turns: 15, toolCalls: 20, tokens: 70000, durationMs: 50000 },
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 5 },
    rounds: defaultRounds(),
    ...overrides,
  };
}

const contextPolicy = { hostSha256: HOST_SHA, taskId: 'task-abc', improvement: 'context-policy', applicability: { dsh: '0.2.2-rc.3', cordis: '4.1.0' } };
const toolForm = { ...contextPolicy, improvement: 'tool' };

test('a paired real-session artifact proves a context policy that actually ran', () => {
  const result = validateTaskBenefit(artifact(), contextPolicy);
  assert.equal(result.ok, true, result.issues.join('; '));
  assert.equal(result.artifact.improvement, 'context-policy');
  assert.equal(result.artifact.benefit, true);
  assert.deepEqual(result.artifact.baseline, { sessions: 5, correct: 5, failures: 1, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 });
});

test('a tool-form candidate still needs the model to choose it', () => {
  const unused = validateTaskBenefit(artifact(), toolForm);
  assert.equal(unused.ok, true, unused.issues.join('; '));
  assert.equal(unused.benefit, false);
  assert.match(unused.artifact.issues.join(' '), /never chose the candidate tool/);
  const usedRounds = defaultRounds();
  usedRounds.candidate = usedRounds.candidate.map((row, index) => ({
    ...row, usedCandidate: index < 2, exercised: false,
  }));
  const used = validateTaskBenefit(artifact({
    adoption: { sessionsUsingCandidate: 2, sessionsExercised: 0 },
    rounds: usedRounds,
  }), toolForm);
  assert.equal(used.ok, true, used.issues.join('; '));
  assert.equal(used.benefit, true);
});

test('a context policy that never transformed a step is not attributable', () => {
  const untransformed = defaultRounds();
  untransformed.candidate = untransformed.candidate.map((row) => ({ ...row, exercised: false }));
  const result = validateTaskBenefit(artifact({
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 0 },
    rounds: untransformed,
  }), contextPolicy);
  assert.equal(result.ok, true, result.issues.join('; '));
  assert.equal(result.benefit, false);
  assert.match(result.artifact.issues.join(' '), /never transformed a step/);
});

test('binding, completeness and correctness are hard preconditions', () => {
  const cases = [
    [{ candidateHostSha256: 'd'.repeat(64) }, /does not match the Trial candidate source/],
    [{ taskId: 'task-other' }, /does not match this desktop task/],
    [{ complete: false }, /incomplete run is unknown/],
    [{ runs: { baseline: 3, candidate: 5 } }, /same integer count/],
    [{ baseline: { sessions: 5, correct: 4, failures: 1, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 } }, /every session on both sides/],
    [{ host: { dsh: '0.2.1', cordis: '4.1.0' } }, /does not match this host/],
    [{ host: { dsh: '0.2.2-rc.3', cordis: '4.0.0' } }, /does not match this host/],
    [{ adoption: { sessionsUsingCandidate: 9, sessionsExercised: 0 } }, /between 0 and the candidate session count/],
  ];
  for (const [overrides, pattern] of cases) {
    const result = validateTaskBenefit(artifact(overrides), contextPolicy);
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(overrides)}`);
    assert.match(result.issues.join(' '), pattern);
    assert.equal(result.benefit, false);
  }
});

test('an unprovable host cannot bind real-session evidence', () => {
  const unknown = validateTaskBenefit(artifact(), { ...contextPolicy, applicability: { dsh: 'unknown', cordis: '4.1.0' } });
  assert.equal(unknown.ok, false);
  assert.match(unknown.issues.join(' '), /host applicability is unknown/);
});

test('a workflow probe cannot hide behind a capability benefit model', () => {
  const gates = promotionGates({
    runtimeRecovered: true,
    proposal: { benefitModel: { kind: 'capability' } },
    latestObservation: observation({ probe: { comparison: { benefitKind: 'workflow', workload: { durationAcceptable: true } } } }),
  });
  assert.equal(gates.workflowBenefit, true);
  assert.equal(gates.taskBenefit, false);
  assert.equal(gates.eligible, false);
});

test('task-coupled duration inside its budget is not vetoed by the advisory evaluator', async () => {
  const { domainEvaluationEvidence } = await import('../lib/orchestrator.js');
  const { EvolutionEvaluator } = await import('../lib/dockyard-domain/index.js');
  const observed = observation({
    evidenceKind: 'task-coupled',
    taskBenefit: { benefit: true, regression: false },
    beforeMetrics: { turns: 20, durationMs: 60000 },
    afterMetrics: { turns: 15, durationMs: 60001 },
  });
  const record = { runtimeRecovered: true, proposal: { benefitModel: { kind: 'workflow' } }, latestObservation: observed };
  assert.equal(promotionGates(record).eligible, true);
  const advisory = domainEvaluationEvidence(record);
  assert.equal(Object.hasOwn(advisory.beforeMetrics, 'durationMs'), false, 'the accepted budget owns duration');
  assert.notEqual(new EvolutionEvaluator().evaluate(advisory).decision, 'rollback');
  assert.equal(new EvolutionEvaluator().evaluate(domainEvaluationEvidence({ ...record, latestObservation: { ...observed, taskBenefit: { benefit: false, regression: true } } })).decision === 'rollback', true);
});

test('a canary/restart measurement merge keeps the task evidence', async () => {
  const { mergeMeasurement } = await import('../lib/orchestrator.js');
  const current = { at: 'now', solvesProblem: true, taskBenefit: { benefit: true }, evidenceKind: 'task-coupled' };
  const durable = { at: 'then', solvesProblem: false, reversible: true };
  const merged = mergeMeasurement(current, durable);
  assert.deepEqual(merged.taskBenefit, { benefit: true });
  assert.equal(merged.evidenceKind, 'task-coupled');
  // Legacy measurements keep exactly their old key set.
  const legacy = mergeMeasurement({ at: 'now', solvesProblem: true }, { at: 'then', reversible: true });
  assert.equal(Object.hasOwn(legacy, 'taskBenefit'), false);
  assert.equal(Object.hasOwn(legacy, 'evidenceKind'), false);
});

test('no improvement or a material regression cannot pass', () => {
  const flatRounds = defaultRounds();
  flatRounds.candidate = flatRounds.baseline.map((row) => ({ ...row, exercised: true }));
  const flat = validateTaskBenefit(artifact({
    candidate: { sessions: 5, correct: 5, failures: 1, turns: 20, toolCalls: 30, tokens: 70000, durationMs: 50000 },
    rounds: flatRounds,
  }), contextPolicy);
  assert.equal(flat.benefit, false);
  assert.equal(flat.ok, true, 'a negative verdict is not a contract violation');
  assert.match(flat.artifact.issues.join(' '), /did not reduce turns or tool calls/);
  const slower = validateTaskBenefit(artifact({
    candidate: { sessions: 5, correct: 5, failures: 1, turns: 15, toolCalls: 20, tokens: 400000, durationMs: 50000 },
  }), contextPolicy);
  assert.equal(slower.benefit, false);
  assert.equal(slower.ok, true);
  assert.match(slower.artifact.issues.join(' '), /regressed failures, tokens or wall time/);
});

function observation(extra = {}) {
  return {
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
    // A kernel-derived probe is the only admissible measurement source now;
    // this default keeps the original eight-gate shape for tool experiments.
    probeDerived: true,
    probe: { comparison: { benefit: true, benefitKind: 'capability-self-test' } },
    ...extra,
    // `measure()` writes this marker after a validated paired real-session
    // artifact is bound; fixtures that attach a taskBenefit model that output.
    ...(extra.taskBenefit !== undefined && extra.taskBenefitVerified === undefined
      ? { taskBenefitVerified: true } : {}),
  };
}

test('the gate requires task evidence for every workflow claim', () => {
  const base = { runtimeRecovered: true, proposal: { benefitModel: { kind: 'workflow' } } };
  const workflowProbe = observation({ probe: { comparison: { benefit: true, benefitKind: 'workflow', workload: { durationAcceptable: true } } } });
  const missing = promotionGates({ ...base, latestObservation: workflowProbe });
  assert.equal(missing.workflowBenefit, true);
  assert.equal(missing.taskBenefit, false);
  assert.equal(missing.eligible, false);
  const proven = promotionGates({ ...base, latestObservation: { ...workflowProbe, taskBenefit: { benefit: true }, taskBenefitVerified: true } });
  assert.equal(proven.eligible, true);
  assert.equal(proven.taskBenefit, true);
});

test('a context policy cannot promote on capability samples', () => {
  const gates = promotionGates({
    runtimeRecovered: true,
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: observation({ probe: undefined }),
  });
  assert.equal(gates.taskBenefit, false);
  assert.equal(gates.eligible, false);
});

test('legacy tool experiments keep their gate shape', () => {
  const gates = promotionGates({ runtimeRecovered: true, latestObservation: observation() });
  assert.equal(Object.hasOwn(gates, 'workflowBenefit'), false);
  assert.equal(Object.hasOwn(gates, 'taskBenefit'), false);
  assert.equal(gates.eligible, true);
});

test('the kernel and the plan agree on the repair mode vocabulary', () => {
  // Two modules read the same declaration. A third dimension added to one list
  // would otherwise be a silently different contract on the other side.
  assert.deepEqual([...TASK_BENEFIT_MODES], [...TASK_MODES]);
  assert.deepEqual([...TASK_MODES], ['efficiency', 'repair']);
});

test('the improvement form is a bounded two-value declaration', () => {
  assert.equal(normalizeImprovement(undefined), 'tool');
  assert.equal(normalizeImprovement('CONTEXT-POLICY'), 'context-policy');
  assert.throws(() => normalizeImprovement('component'), /improvement must be/);
});

function contextPlan(overrides = {}) {
  return {
    schemaVersion: 1,
    protocol: 1,
    taskId: 'task-abc',
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp' },
    plan: {
      proposal: {
        why: 'the model recovers from a truncated read line with a shell fallback',
        target: 'read truncation recovery',
        impactScope: ['acp'],
        successMetrics: ['turns'],
        improvement: 'context-policy',
        benefitModel: { kind: 'workflow' },
      },
      composition: { name: 'complete-truncated-read', purpose: 'inject the full line before the next step', code: { host: 'return { name: "x", apply() {} };' } },
      verification: {
        observations: 5,
        task: { id: 'read-long-line', prompt: 'read the config and report the sentinel value', expect: 'sentinel-7', runs: 5 },
        // A context policy registers no tool, so its deterministic effect is
        // observed through an existing read-only tool. Without this the plan
        // would only be able to prove that the plugin was installed.
        functionalCheck: { tool: 'read', arguments: { file_path: 'config.json', offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expected: 'sentinel-7' },
      },
      requestedTargetProfiles: ['acp'],
      ...overrides,
    },
  };
}

test('the plan protocol accepts a task-coupled context policy', () => {
  const result = validateTaskRequest(contextPlan());
  assert.equal(result.ok, true, (result.issues ?? []).join('; '));
});

test('the plan protocol accepts bounded lossKinds and rejects invalid or unknown fields', () => {
  const withKinds = contextPlan();
  withKinds.plan.proposal.lossKinds = ['line-truncated', 'output-capped'];
  const accepted = validateTaskRequest(withKinds);
  assert.equal(accepted.ok, true, (accepted.issues ?? []).join('; '));
  for (const lossKinds of [
    'line-truncated',
    [],
    ['Line Truncated'],
    ['line truncated'],
    Array.from({ length: 9 }, (_, index) => `kind-${index}`),
  ]) {
    const plan = contextPlan();
    plan.plan.proposal.lossKinds = lossKinds;
    const rejected = validateTaskRequest(plan);
    assert.equal(rejected.ok, false, JSON.stringify(lossKinds));
    assert.match(rejected.issues.join(' '), /lossKinds/);
  }
  const unknown = contextPlan();
  unknown.plan.proposal.unexpected = 'x';
  assert.match(validateTaskRequest(unknown).issues.join(' '), /unexpected proposal field: unexpected/);
});

test('a context policy plan may declare a bounded set of functional checks and a structured answer mapping', () => {
  const checks = ['a.txt', 'b.txt', 'c.txt'].map((name) => ({
    tool: 'read',
    arguments: { file_path: name, offset: 1, limit: 2000 },
    resultPath: ['lines', '699', 'text'],
    expected: `sentinel-${name}`,
  }));
  const plan = contextPlan({
    verification: {
      observations: 2,
      task: {
        id: 'read-three-capped-tails',
        prompt: 'read a.txt b.txt c.txt and output a JSON object',
        expect: '["sentinel-a.txt","sentinel-b.txt","sentinel-c.txt"]',
        answers: { 'a.txt': 'sentinel-a.txt', 'b.txt': 'sentinel-b.txt', 'c.txt': 'sentinel-c.txt' },
        runs: 3,
      },
      functionalChecks: checks,
    },
  });
  const accepted = validateTaskRequest(plan);
  assert.equal(accepted.ok, true, (accepted.issues ?? []).join('; '));
  assert.equal(accepted.value.plan.verification.functionalChecks.length, 3);

  const both = structuredClone(plan);
  both.plan.verification.functionalCheck = checks[0];
  assert.equal(validateTaskRequest(both).ok, false);
  assert.match(validateTaskRequest(both).issues.join(' '), /not both/);

  const empty = structuredClone(plan);
  empty.plan.verification.functionalChecks = [];
  assert.equal(validateTaskRequest(empty).ok, false);
  const tooMany = structuredClone(plan);
  tooMany.plan.verification.functionalChecks = Array.from({ length: 9 }, () => checks[0]);
  assert.equal(validateTaskRequest(tooMany).ok, false);
  const badTool = structuredClone(plan);
  badTool.plan.verification.functionalChecks[1].tool = 'bash';
  const rejected = validateTaskRequest(badTool);
  assert.equal(rejected.ok, false);
  assert.match(rejected.issues.join(' '), /functionalChecks\[1\]\.tool must be one of/);
  const toolPlan = contextPlan({
    proposal: { ...contextPlan().plan.proposal, improvement: 'tool' },
    verification: {
      observations: 2, targetTool: 'candidate_tool',
      samples: [{ label: 'a', tool: 'candidate_tool', arguments: {}, expected: 1 }],
      functionalChecks: checks,
    },
  });
  assert.equal(validateTaskRequest(toolPlan).ok, false);
  assert.match(validateTaskRequest(toolPlan).issues.join(' '), /only valid for a context-policy/);

  const missing = structuredClone(plan);
  delete missing.plan.verification.task.answers['c.txt'];
  const missingResult = validateTaskRequest(missing);
  assert.equal(missingResult.ok, false);
  assert.match(missingResult.issues.join(' '), /task\.answers/);
  const unknownValue = structuredClone(plan);
  unknownValue.plan.verification.task.answers['c.txt'] = 'sentinel-other';
  assert.equal(validateTaskRequest(unknownValue).ok, false);
  const oldTaskPlan = contextPlan();
  assert.equal(validateTaskRequest(oldTaskPlan).ok, true, 'plans without answers stay compatible');
});

test('the plan protocol refuses the tool-form verification on a context policy', () => {
  const withSamples = validateTaskRequest(contextPlan({
    verification: { observations: 5, task: { id: 't', prompt: 'p', expect: 'e' }, samples: [{ label: 'a', tool: 'read', arguments: {}, expected: 1 }] },
  }));
  assert.equal(withSamples.ok, false);
  assert.match(withSamples.issues.join(' '), /must not declare capability samples/);
  const noTask = validateTaskRequest(contextPlan({ verification: { observations: 5 } }));
  assert.equal(noTask.ok, false);
  assert.match(noTask.issues.join(' '), /must declare plan.verification.task/);
  const capability = validateTaskRequest(contextPlan({ proposal: { ...contextPlan().plan.proposal, benefitModel: { kind: 'capability' } } }));
  assert.equal(capability.ok, false);
  assert.match(capability.issues.join(' '), /must declare benefitModel.kind = "workflow"/);
});

test('a context policy plan must declare a bounded functional check on a read-only tool', () => {
  const missing = validateTaskRequest(contextPlan({
    verification: { observations: 5, task: { id: 't', prompt: 'p', expect: 'e' } },
  }));
  assert.equal(missing.ok, false);
  assert.match(missing.issues.join(' '), /must declare verification.functionalCheck/);

  for (const tool of ['bash', 'write', 'evolution_promote', 'run_code']) {
    const result = validateTaskRequest(contextPlan({
      verification: {
        observations: 5,
        task: { id: 't', prompt: 'p', expect: 'e' },
        functionalCheck: { tool, arguments: {}, expected: 1 },
      },
    }));
    assert.equal(result.ok, false, `${tool} was accepted as a functional check`);
    assert.match(result.issues.join(' '), /functionalCheck\.tool must be one of/);
  }

  const onToolPlan = validateTaskRequest(contextPlan({
    proposal: { ...contextPlan().plan.proposal, improvement: 'tool' },
    verification: {
      observations: 2,
      targetTool: 'candidate_tool',
      samples: [{ label: 'a', tool: 'candidate_tool', arguments: {}, expected: 1 }],
      functionalCheck: { tool: 'read', arguments: {}, expected: 1 },
    },
  }));
  assert.equal(onToolPlan.ok, false);
  assert.match(onToolPlan.issues.join(' '), /only valid for a context-policy improvement/);
});

test('task-coupled token growth inside its budget is not vetoed by the advisory evaluator', async () => {
  const { domainEvaluationEvidence } = await import('../lib/orchestrator.js');
  const { EvolutionEvaluator } = await import('../lib/dockyard-domain/index.js');
  const observed = observation({
    evidenceKind: 'task-coupled',
    taskBenefit: { benefit: true, regression: false },
    beforeMetrics: { turns: 9, tokens: 10000 },
    afterMetrics: { turns: 6, tokens: 10500 },
  });
  const record = { runtimeRecovered: true, proposal: { benefitModel: { kind: 'workflow' } }, latestObservation: observed };
  assert.equal(promotionGates(record).eligible, true);
  const advisory = domainEvaluationEvidence(record);
  assert.equal(Object.hasOwn(advisory.beforeMetrics, 'tokens'), false, 'the accepted budget owns token growth');
  assert.equal(Object.hasOwn(advisory.afterMetrics, 'tokens'), false);
  assert.notEqual(new EvolutionEvaluator().evaluate(advisory).decision, 'rollback');
  // Raw values remain available for review.
  assert.equal(observed.afterMetrics.tokens, 10500);
});

test('credential-shaped evidence fields are redacted before storage', () => {
  const result = validateTaskBenefit(artifact({
    model: 'sk-abcdefgh12345678',
    task: { id: 'read-long-line', promptSha256: PROMPT_SHA, expectSha256: EXPECT_SHA },
  }), contextPolicy);
  assert.equal(result.ok, true, result.issues.join('; '));
  assert.equal(result.artifact.model, '[redacted]');
  const taskId = validateTaskBenefit(artifact({ taskId: 'sk-abcdefgh12345678' }), { ...contextPolicy, taskId: null });
  assert.equal(taskId.artifact.taskId, '[redacted]');
});

test('the plan protocol pins the task id rule and an explicit target candidate', () => {
  const spaced = validateTaskRequest(contextPlan({
    verification: { observations: 5, task: { id: 'simple task', prompt: 'p', expect: 'e' } },
  }));
  assert.equal(spaced.ok, false);
  assert.match(spaced.issues.join(' '), /task\.id must match/);
  const toolPlan = validateTaskRequest(contextPlan({
    proposal: { ...contextPlan().plan.proposal, improvement: 'tool', benefitModel: { kind: 'workflow' } },
    verification: {
      observations: 5, targetTool: 'candidate_tool',
      samples: [{ label: 'a', tool: 'candidate_tool', arguments: {}, expected: 1 }],
      workload: { kind: 'workflow', id: 'w', repetitions: 5, steps: [
        { name: 'read', role: 'target', arguments: {}, expected: 1 },
        { name: 'read', role: 'control', arguments: {}, expected: 1 },
      ] },
    },
  }));
  assert.equal(toolPlan.ok, false);
  assert.match(toolPlan.issues.join(' '), /target candidateName must match/);
});

test('a credential cut by the field length bound is still redacted', () => {
  // The credential starts at character 54, so the old 60-character cut left
  // only "sk-" plus four characters: below the rule's 8-character minimum, the
  // surviving prefix was no longer redacted.
  const long = 'x'.repeat(52) + '-sk-' + 'abcdefg' + 'x'.repeat(20);
  const result = validateTaskBenefit(artifact({ host: { dsh: long, cordis: '4.1.0' } }), {
    ...contextPolicy, applicability: { dsh: long, cordis: '4.1.0' },
  });
  assert.equal(result.ok, true, result.issues.join('; '));
  assert.equal(result.artifact.host.dsh.includes('sk-'), false);
  assert.ok(result.artifact.host.dsh.length <= 80);
});

// ---------------------------------------------------------------------------
// The repair dimension (quality benefit)
//
// Efficiency evidence compares two correct paths and asks which is shorter. It
// cannot describe the case the channel was built for: the baseline is *wrong*
// (a truncated read line hides the value the task asks for) and the candidate
// answers correctly. Every earlier reader required all-correct sessions on both
// sides, so that measurement was a contract violation, `measure()` derived
// `repeatable: false`, and the producer could not even emit the artifact.
//
// The mode is declared by the plan, never inferred from the numbers: an
// accidental baseline failure must not turn into a quality claim after the run.
function repairArtifact(overrides = {}) {
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: 'task-abc',
    task: { id: 'read-long-line', promptSha256: PROMPT_SHA, expectSha256: EXPECT_SHA, mode: 'repair' },
    candidateHostSha256: HOST_SHA,
    model: 'opencode-go/deepseek-v4.1-flash',
    host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs: { baseline: 5, candidate: 5 },
    // The baseline read every file and still answered incorrectly, and the
    // candidate did not save a turn: a repair claim is not a cost claim.
    baseline: { sessions: 5, correct: 0, failures: 0, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 },
    candidate: { sessions: 5, correct: 5, failures: 0, turns: 20, toolCalls: 30, tokens: 101000, durationMs: 61000 },
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 5 },
    ...overrides,
  };
}

function efficiencyRounds({
  baselineTurns = [4, 4, 4, 4, 4],
  baselineToolCalls = [6, 6, 6, 6, 6],
  baselineCorrect = [true, true, true, true, true],
  candidateTurns = [3, 3, 3, 3, 3],
  candidateToolCalls = [4, 4, 4, 4, 4],
  candidateCorrect = [true, true, true, true, true],
} = {}) {
  const rows = (turnsList, callsList, correctList, exercised) => turnsList.map((turns, index) => ({
    round: index + 1,
    turns,
    toolCalls: callsList[index],
    correct: correctList[index],
    failures: 0,
    usedCandidate: false,
    exercised,
  }));
  return {
    baseline: rows(baselineTurns, baselineToolCalls, baselineCorrect, false),
    candidate: rows(candidateTurns, candidateToolCalls, candidateCorrect, true),
  };
}

test('E1 a declared repair proves a quality benefit without any cost gain', () => {
  // A new benefit requires the paired per-round statistics: the repair rows
  // record the complete baseline failure set and the corrected candidate.
  const rounds = efficiencyRounds({
    baselineCorrect: [false, false, false, false, false],
    candidateCorrect: [true, true, true, true, true],
    candidateTurns: [4, 4, 4, 4, 4],
    candidateToolCalls: [6, 6, 6, 6, 6],
  });
  const result = validateTaskBenefit(repairArtifact({ rounds }), contextPolicy);
  assert.equal(result.ok, true, result.issues.join('; '));
  assert.equal(result.benefit, true);
  assert.equal(result.artifact.qualityBenefit, true);
  assert.equal(result.artifact.correctness.baseline, false);
  assert.equal(result.artifact.correctness.candidate, true);
  assert.equal(result.artifact.task.mode, 'repair');
  // The cost dimensions are still recorded facts, just not the claim.
  assert.equal(result.artifact.improved, false);
  assert.equal(result.artifact.regression, false);
});

test('E2 a repair claim still needs every candidate session to be correct', () => {
  const result = validateTaskBenefit(repairArtifact({ candidate: { ...repairArtifact().candidate, correct: 4 } }), contextPolicy);
  assert.equal(result.ok, false);
  assert.equal(result.benefit, false);
  assert.equal(result.artifact.qualityBenefit, false);
  assert.match(result.issues.join(' '), /every candidate session must answer the task correctly/);
});

test('E3 a partially failing baseline is a valid negative measurement, not a repair', () => {
  const result = validateTaskBenefit(repairArtifact({ baseline: { ...repairArtifact().baseline, correct: 2 } }), contextPolicy);
  assert.equal(result.ok, true, result.issues.join('; '));
  assert.equal(result.benefit, false);
  assert.ok(result.artifact, 'a partial repair measurement must stay recorded');
  assert.equal(result.artifact.qualityBenefit, false);
  assert.match(result.issues.join(' '), /baseline/i);
  assert.match(result.artifact.issues.join(' '), /baseline/i);
});

test('E4 the efficiency contract keeps its exact wording for a failing baseline', () => {
  const efficiency = repairArtifact({
    task: { id: 'read-long-line', promptSha256: PROMPT_SHA, expectSha256: EXPECT_SHA },
    rounds: efficiencyRounds({
      baselineCorrect: [false, false, false, false, false],
      candidateTurns: [4, 4, 4, 4, 4],
      candidateToolCalls: [6, 6, 6, 6, 6],
    }),
  });
  const result = validateTaskBenefit(efficiency, contextPolicy);
  assert.equal(result.ok, false);
  assert.equal(result.benefit, false);
  assert.deepEqual(result.issues, ['every session on both sides must answer the task correctly']);
  assert.equal(rangeMissing(result.artifact), true, 'an artifact without a declared mode must not grow new keys');
});

test('E5 a repair that does not reproduce is a negative result, not an invalid artifact', () => {
  const result = validateTaskBenefit(repairArtifact({ baseline: { ...repairArtifact().baseline, correct: 5 } }), contextPolicy);
  assert.equal(result.ok, true, result.issues.join('; '));
  assert.equal(result.benefit, false);
  assert.equal(result.artifact.qualityBenefit, false);
  assert.match(result.artifact.issues.join(' '), /did not reproduce in the baseline/);
});

test('E5 the declared mode is a bounded two-value contract', () => {
  const invalid = validateTaskBenefit(repairArtifact({ task: { ...repairArtifact().task, mode: 'speed' } }), contextPolicy);
  assert.equal(invalid.ok, false);
  assert.match(invalid.issues.join(' '), /taskBenefit\.task\.mode must be "efficiency" or "repair"/);
  const efficiency = validateTaskBenefit(repairArtifact({
    task: { ...repairArtifact().task, mode: 'efficiency' },
    baseline: { ...repairArtifact().baseline, correct: 5 },
    candidate: { ...repairArtifact().candidate, turns: 15, toolCalls: 20 },
    rounds: efficiencyRounds(),
  }), contextPolicy);
  assert.equal(efficiency.ok, true);
  assert.equal(efficiency.benefit, true, 'an explicit efficiency mode keeps the original contract');
  assert.equal(Object.hasOwn(efficiency.artifact, 'qualityBenefit'), false, 'an efficiency artifact carries no repair verdict key');
});

function rangeMissing(artifact) {
  return !Object.hasOwn(artifact, 'qualityBenefit') && !Object.hasOwn(artifact.task, 'mode');
}

async function repairWorkspace(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'evo-task-repair-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  paths.promotionRuntime = unitPromotionRuntime();
  paths.memoryPath = path.join(root, 'memory.json');
  await fsp.writeFile(paths.compositionPath, '[]\n');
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
    inspectPackage: () => ({ code: { host: HOST_CODE } }),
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
    composition: { name: 'repair', purpose: 'serve the complete line', code: { host: HOST_CODE } },
  }, exec);
  return { core, record, exec, warnings };
}

test('E6 measure() derives a repeatable, regression-free measurement from a repair artifact', async (t) => {
  const { core, record, exec } = await repairWorkspace(t);
  const rounds = efficiencyRounds({
    baselineCorrect: [false, false, false, false, false],
    candidateCorrect: [true, true, true, true, true],
    candidateTurns: [4, 4, 4, 4, 4],
    candidateToolCalls: [6, 6, 6, 6, 6],
  });
  const artifact = repairArtifact({ taskId: record.id, candidateHostSha256: record.composition.hostSha256, rounds });
  const measured = core.measure({
    experimentId: record.id,
    taskId: record.id,
    observation: {
      solvesProblem: false,
      orphanResources: ['none'],
      reversible: true,
      cleanupEvidence: 'promotion disposes the Trial before the commit',
      repeatable: false,
      regressionPassed: false,
      taskBenefit: artifact,
    },
  }, exec);
  assert.equal(measured.ok, true);
  assert.equal(measured.observation.taskBenefit.qualityBenefit, true);
  assert.equal(measured.observation.solvesProblem, true);
  assert.equal(measured.observation.repeatable, true);
  assert.equal(measured.observation.regressionPassed, true);
  assert.deepEqual(measured.observation.metrics, { taskSessions: 5, taskTurns: 20, taskToolCalls: 30, taskBenefit: 1 });
  // The efficiency derivation is untouched: the same run without a repair mode
  // is measurable but not repeatable, exactly as before this channel existed.
  assert.equal(measured.gates.qualityControl, false, 'no workload probe means no quality control');
});

test('E6 an efficiency task artifact keeps the old repeatability rule byte for byte', async (t) => {
  const { core, record, exec } = await repairWorkspace(t);
  const artifact = repairArtifact({
    taskId: record.id,
    candidateHostSha256: record.composition.hostSha256,
    task: { id: 'read-long-line', promptSha256: PROMPT_SHA, expectSha256: EXPECT_SHA },
    baseline: { sessions: 5, correct: 5, failures: 0, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 },
    candidate: { sessions: 5, correct: 5, failures: 0, turns: 15, toolCalls: 20, tokens: 90000, durationMs: 50000 },
    rounds: efficiencyRounds(),
  });
  const measured = core.measure({
    experimentId: record.id,
    taskId: record.id,
    observation: { solvesProblem: false, orphanResources: ['none'], reversible: true, cleanupEvidence: 'disposed', taskBenefit: artifact },
  }, exec);
  assert.equal(measured.ok, true);
  assert.equal(measured.observation.repeatable, true);
  assert.equal(measured.observation.regressionPassed, true);
  assert.equal(Object.hasOwn(measured.observation.taskBenefit, 'qualityBenefit'), false);
});

test('E7 the ninth gate appears only for a repair benefit and needs a stable quality control', () => {
  const repairObservation = observation({
    evidenceKind: 'task-coupled',
    taskBenefit: { benefit: true, qualityBenefit: true, regression: false, mechanismRan: true },
    probe: undefined,
  });
  const withoutProbe = promotionGates({ runtimeRecovered: true, proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } }, latestObservation: repairObservation });
  assert.equal(withoutProbe.qualityControl, false);
  assert.equal(withoutProbe.eligible, false);

  const unstable = promotionGates({
    runtimeRecovered: true,
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: observation({
      evidenceKind: 'task-coupled',
      taskBenefit: { benefit: true, qualityBenefit: true, regression: false, mechanismRan: true },
      probe: { comparison: { benefitKind: 'workflow', controlStable: false, workload: { durationAcceptable: true, quality: true } } },
    }),
  });
  assert.equal(unstable.workflowBenefit, true);
  assert.equal(unstable.taskBenefit, true);
  assert.equal(unstable.qualityControl, false);
  assert.equal(unstable.eligible, false);

  const proven = promotionGates({
    runtimeRecovered: true,
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: observation({
      evidenceKind: 'task-coupled',
      taskBenefit: { benefit: true, qualityBenefit: true, regression: false, mechanismRan: true },
      probe: { comparison: { benefitKind: 'workflow', controlStable: true, workload: { durationAcceptable: true, quality: true } } },
    }),
  });
  assert.equal(proven.qualityControl, true);
  assert.equal(proven.eligible, true);

  // Efficiency evidence keeps the eight unconditional gates plus the existing
  // workflow/task ones, with no ninth identifier.
  const efficiency = promotionGates({
    runtimeRecovered: true,
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: observation({ evidenceKind: 'task-coupled', taskBenefit: { benefit: true, regression: false, mechanismRan: true }, probe: undefined }),
  });
  assert.equal(Object.hasOwn(efficiency, 'qualityControl'), false);
  assert.equal(efficiency.eligible, true);
});

test('E7 the shared conclusion projects the correction delta only for a repair benefit', () => {
  const before = { sessions: 5, correct: 0, failures: 0, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 };
  const after = { sessions: 5, correct: 5, failures: 0, turns: 18, toolCalls: 27, tokens: 90000, durationMs: 50000 };
  // The correction is projected from the validated artifact itself: a repair
  // measurement always carries a workload probe, so the probe basis is what the
  // projection would otherwise use and it has no session counts.
  const repairTask = { benefit: true, qualityBenefit: true, mechanismRan: true, regression: false,
    baseline: { ...before }, candidate: { ...after } };
  const observationWith = (taskBenefit) => ({
    solvesProblem: true,
    evidenceKind: 'task-coupled',
    taskBenefit,
    beforeMetrics: { ...before },
    afterMetrics: { ...after },
  });
  const repair = conclusionMetrics({
    decision: { kind: 'benefit', source: 'measure' },
    latestObservation: observationWith(repairTask),
  });
  assert.deepEqual(repair, {
    failuresDelta: 0, turnsDelta: -2, toolCallsDelta: -3, tokensDelta: -10000, durationMsDelta: -10000, correctDelta: 5,
  });
  // An efficiency artifact never sets qualityBenefit, so its conclusion keeps
  // the historical key set and bytes even when both sides carry `correct`.
  const efficiencyArtifact = { benefit: true, mechanismRan: true, regression: false,
    baseline: { ...before }, candidate: { ...after } };
  const efficiency = conclusionMetrics({
    decision: { kind: 'benefit', source: 'measure' },
    latestObservation: observationWith(efficiencyArtifact),
  });
  assert.equal(Object.hasOwn(efficiency, 'correctDelta'), false);
  assert.deepEqual(Object.keys(efficiency), ['failuresDelta', 'turnsDelta', 'toolCallsDelta', 'tokensDelta', 'durationMsDelta']);
});

test('historical stored taskBenefit observations without per-round rows stay readable and explainable', () => {
  const { rounds: _rounds, ...stored } = artifact();
  const legacyStored = {
    ...stored,
    improvement: 'context-policy',
    correctness: { baseline: true, candidate: true },
    improved: true,
    regression: false,
    mechanismRan: true,
    benefit: true,
    issues: [],
  };
  assert.equal(Object.hasOwn(legacyStored, 'rounds'), false);
  assert.equal(Object.hasOwn(legacyStored, 'efficiencyAttribution'), false);
  const observation = {
    at: '2026-01-02T00:00:00.000Z',
    solvesProblem: true,
    sideEffects: [],
    orphanResources: ['none'],
    reversible: true,
    cleanupEvidence: 'disposed',
    repeatable: true,
    regressionPassed: true,
    evidenceKind: 'task-coupled',
    taskBenefitVerified: true,
    metrics: { taskSessions: 5, taskTurns: 15, taskToolCalls: 20, taskBenefit: 1 },
    beforeMetrics: { sessions: 5, correct: 5, failures: 1, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 },
    afterMetrics: { sessions: 5, correct: 5, failures: 1, turns: 15, toolCalls: 20, tokens: 70000, durationMs: 50000 },
    observationWindow: 'task:read-long-line',
    sampleCount: 5,
    taskBenefit: legacyStored,
  };
  const record = {
    runtimeRecovered: true,
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' }, target: 'read-long-line' },
    latestObservation: observation,
    observations: [observation],
  };
  const gates = promotionGates(record);
  assert.equal(gates.taskBenefit, true);
  assert.equal(gates.workflowBenefit, true);
  assert.equal(gates.eligible, true);
  const decision = classifyExperimentDecision(record, { source: 'restored' });
  assert.equal(decision.kind, 'benefit');
  assert.equal(decision.eligible, true);

  const merged = mergeMeasurement(
    { at: 'now', solvesProblem: true, evidenceKind: 'task-coupled', taskBenefit: legacyStored },
    { at: 'then', reversible: true },
  );
  assert.deepEqual(merged.taskBenefit, legacyStored);
  assert.equal(Object.hasOwn(merged.taskBenefit, 'rounds'), false);
  const snapshot = snapshotEvidenceFromRecord(record);
  const hydrated = hydrateRecordFromSnapshot({ id: 'exp-legacy-stored' }, snapshot);
  assert.deepEqual(hydrated.latestObservation.taskBenefit, legacyStored);
  assert.equal(promotionGates({ ...record, latestObservation: hydrated.latestObservation }).taskBenefit, true);

  // The same stored shape is not accepted as a new efficiency submission.
  const resubmitted = validateTaskBenefit(legacyStored, contextPolicy);
  assert.equal(resubmitted.ok, false);
  assert.equal(resubmitted.benefit, false);
  assert.match(resubmitted.issues.join(' '), /taskBenefit\.rounds is required for efficiency evidence/);
});

test('repair evidence with supplied per-round rows still validates their consistency', () => {
  const invalid = repairArtifact({
    rounds: {
      baseline: defaultRounds().baseline,
      candidate: defaultRounds().candidate,
    },
  });
  // The repair sample has zero correct baseline sessions; the supplied rows
  // claim every baseline round was correct, so round consistency rejects it.
  const result = validateTaskBenefit(invalid, contextPolicy);
  assert.equal(result.ok, false);
  assert.equal(result.benefit, false);
  assert.match(result.issues.join(' '), /rounds\.baseline correct must equal the aggregate/);
});

// Every artifact that ships in docs/evidence predates per-round attribution.
// It remains historical evidence on disk, but it must not be accepted as a new
// efficiency submission; historical read paths are covered above without
// re-running the new-submission validator.
const LEGACY_EVIDENCE_FILES = [
  'task-benefit-0.2.12-20261118.json',
  'task-benefit-0.2.16-adoption-chain-20261123.json',
  'task-benefit-0.2.16-capped-tail-20261124-run1-incomplete.json',
  'task-benefit-0.2.16-capped-tail-20261124-run10-debug-source.json',
  'task-benefit-0.2.16-capped-tail-20261124-run11-pre-review.json',
  'task-benefit-0.2.16-capped-tail-20261124-run12-pilot-turn.json',
  'task-benefit-0.2.16-capped-tail-20261124-run14-pilot-turn.json',
  'task-benefit-0.2.16-capped-tail-20261124-run2-functional-check.json',
  'task-benefit-0.2.16-capped-tail-20261124-run4-trial-check.json',
  'task-benefit-0.2.16-capped-tail-20261124-run5-pilot-turn.json',
  'task-benefit-0.2.16-capped-tail-20261124.json',
  'task-benefit-0.2.16-plan-driven-form-final-20261124.json',
  'task-benefit-0.2.2-rc.3-20261118.json',
  'task-benefit-0.2.2-rc.5-20261119.json',
  'task-benefit-0.2.2-rc.5-ptc-0.2.15-20261120.json',
  'task-benefit-0.2.2-rc.5-ptc-20261120.json',
];

test('E11 shipped legacy task-benefit artifacts cannot be resubmitted as new efficiency evidence', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'evidence');
  for (const file of LEGACY_EVIDENCE_FILES) {
    const doc = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const artifact = doc?.producer?.artifact;
    assert.ok(artifact, `${file} must still carry the produced artifact`);
    assert.equal(artifact.schemaVersion, 1, file);
    assert.equal(Object.hasOwn(artifact, 'rounds'), false, `${file} is historical evidence without rounds`);
    const result = validateTaskBenefit(artifact, {
      hostSha256: artifact.candidateHostSha256 ?? null,
      taskId: artifact.taskId ?? null,
      improvement: artifact.improvement ?? 'context-policy',
      applicability: artifact.host ?? null,
    });
    assert.equal(result.ok, false, `${file} must be rejected as a new efficiency submission`);
    assert.equal(result.benefit, false, file);
    assert.match(result.issues.join(' '), /taskBenefit\.rounds is required for efficiency evidence/, file);
    assert.equal(rangeMissing(result.artifact), true, `${file} must not grow new keys`);
  }
});

// ---------------------------------------------------------------------------
// Same-metric efficiency attribution
// ---------------------------------------------------------------------------

const FIVE_ROUND_BASELINE = Array.from({ length: 5 }, (_, index) => ({
  round: index + 1, turns: 4, toolCalls: 6, correct: true,
  failures: index === 0 ? 1 : 0, usedCandidate: false, exercised: false,
}));

function fiveRoundArtifact({
  improvement = 'context-policy',
  effective = { turns: 5, toolCalls: 5 },
  unattended = { turns: 3, toolCalls: 7 },
  overrides = {},
} = {}) {
  const contextPolicy = improvement === 'context-policy';
  const candidateRounds = Array.from({ length: 5 }, (_, index) => {
    const on = index < 2;
    const values = on ? effective : unattended;
    return {
      round: index + 1, turns: values.turns, toolCalls: values.toolCalls,
      correct: true, failures: index === 0 ? 1 : 0,
      usedCandidate: !contextPolicy && on,
      exercised: contextPolicy && on,
    };
  });
  const total = (key) => candidateRounds.reduce((sum, row) => sum + row[key], 0);
  return artifact({
    baseline: { sessions: 5, correct: 5, failures: 1, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 },
    candidate: {
      sessions: 5, correct: 5, failures: 1,
      turns: total('turns'), toolCalls: total('toolCalls'),
      tokens: 100000, durationMs: 60000,
    },
    adoption: contextPolicy
      ? { sessionsUsingCandidate: 0, sessionsExercised: 2 }
      : { sessionsUsingCandidate: 2, sessionsExercised: 0 },
    rounds: { baseline: FIVE_ROUND_BASELINE.map((row) => ({ ...row })), candidate: candidateRounds },
    ...overrides,
  });
}

test('five-round efficiency attribution requires same-metric aggregate and effective savings', () => {
  const cases = [
    {
      name: 'A effective 5/5, unattended 3/7',
      effective: { turns: 5, toolCalls: 5 }, unattended: { turns: 3, toolCalls: 7 },
      benefit: false, outcome: 'unattributed', unattributed: true,
      aggregateSavings: { turns: 1, toolCalls: -1 },
      effectiveSavings: { turns: -2, toolCalls: 2 },
      qualifyingMetrics: [], turnsSaved: 0, toolCallsSaved: 2,
    },
    {
      name: 'B effective 3/7, unattended 5/5',
      effective: { turns: 3, toolCalls: 7 }, unattended: { turns: 5, toolCalls: 5 },
      benefit: false, outcome: 'unattributed', unattributed: true,
      aggregateSavings: { turns: -1, toolCalls: 1 },
      effectiveSavings: { turns: 2, toolCalls: -2 },
      qualifyingMetrics: [], turnsSaved: 2, toolCallsSaved: 0,
    },
    {
      name: 'C effective 3/5, unattended 4/6',
      effective: { turns: 3, toolCalls: 5 }, unattended: { turns: 4, toolCalls: 6 },
      benefit: true, outcome: 'attributed', unattributed: false,
      aggregateSavings: { turns: 2, toolCalls: 2 },
      effectiveSavings: { turns: 2, toolCalls: 2 },
      qualifyingMetrics: ['turns', 'toolCalls'], turnsSaved: 2, toolCallsSaved: 2,
    },
    {
      name: 'D effective 4/6, unattended 3/5',
      effective: { turns: 4, toolCalls: 6 }, unattended: { turns: 3, toolCalls: 5 },
      benefit: false, outcome: 'unattributed', unattributed: true,
      aggregateSavings: { turns: 3, toolCalls: 3 },
      effectiveSavings: { turns: 0, toolCalls: 0 },
      qualifyingMetrics: [], turnsSaved: 0, toolCallsSaved: 0,
    },
    {
      name: 'E no improvement',
      effective: { turns: 4, toolCalls: 6 }, unattended: { turns: 4, toolCalls: 6 },
      benefit: false, outcome: 'no-improvement', unattributed: false,
      aggregateSavings: { turns: 0, toolCalls: 0 },
      effectiveSavings: { turns: 0, toolCalls: 0 },
      qualifyingMetrics: [], turnsSaved: 0, toolCallsSaved: 0,
    },
    {
      name: 'F only unattended rounds improved, effective rounds regressed',
      effective: { turns: 5, toolCalls: 7 }, unattended: { turns: 3, toolCalls: 5 },
      benefit: false, outcome: 'unattributed', unattributed: true,
      aggregateSavings: { turns: 1, toolCalls: 1 },
      effectiveSavings: { turns: -2, toolCalls: -2 },
      qualifyingMetrics: [], turnsSaved: 0, toolCallsSaved: 0,
    },
  ];
  for (const improvement of ['context-policy', 'tool']) {
    const binding = improvement === 'context-policy' ? contextPolicy : toolForm;
    for (const item of cases) {
      const result = validateTaskBenefit(fiveRoundArtifact({
        improvement, effective: item.effective, unattended: item.unattended,
      }), binding);
      const label = `${improvement} ${item.name}`;
      assert.equal(result.ok, true, `${label}: ${result.issues.join('; ')}`);
      assert.equal(result.benefit, item.benefit, label);
      const attribution = result.artifact.efficiencyAttribution;
      assert.equal(attribution.outcome, item.outcome, label);
      assert.equal(attribution.attributed, item.outcome === 'attributed', label);
      assert.equal(attribution.unattributedSavings, item.unattributed, label);
      assert.deepEqual(attribution.aggregateSavings, item.aggregateSavings, label);
      assert.deepEqual(attribution.effectiveSavings, item.effectiveSavings, label);
      assert.deepEqual(attribution.qualifyingMetrics, item.qualifyingMetrics, label);
      assert.equal(attribution.turnsSaved, item.turnsSaved, label);
      assert.equal(attribution.toolCallsSaved, item.toolCallsSaved, label);
      assert.deepEqual(attribution.effectiveRounds, [1, 2], label);
      if (item.outcome === 'no-improvement') {
        assert.match(result.artifact.issues.join(' '), /did not reduce turns or tool calls/, label);
      } else if (item.outcome === 'unattributed') {
        assert.match(result.artifact.issues.join(' '), /not observed on rounds where it took effect; efficiency benefit is unattributed/, label);
        assert.doesNotMatch(result.artifact.issues.join(' '), /did not reduce turns or tool calls/, label);
      } else {
        assert.doesNotMatch(result.artifact.issues.join(' '), /did not reduce turns|not observed on rounds/, label);
      }
    }
  }
});

test('efficiency regression and wrong answers stay distinct for both improvement forms', () => {
  for (const improvement of ['context-policy', 'tool']) {
    const binding = improvement === 'context-policy' ? contextPolicy : toolForm;
    const base = fiveRoundArtifact({
      improvement,
      effective: { turns: 3, toolCalls: 5 },
      unattended: { turns: 4, toolCalls: 6 },
    });
    for (const [label, candidate] of [
      ['tokens', { ...base.candidate, tokens: 200000 }],
      ['duration', { ...base.candidate, durationMs: 130000 }],
    ]) {
      const regression = validateTaskBenefit({ ...base, candidate }, binding);
      assert.equal(regression.ok, true, `${improvement} ${label} regression: ${regression.issues.join('; ')}`);
      assert.equal(regression.benefit, false, `${improvement} ${label}`);
      assert.equal(regression.artifact.regression, true, `${improvement} ${label}`);
      assert.match(regression.artifact.issues.join(' '), /regressed failures, tokens or wall time/, `${improvement} ${label}`);
    }
    const wrong = JSON.parse(JSON.stringify(base));
    wrong.candidate.correct = 4;
    wrong.rounds.candidate[0].correct = false;
    const wrongResult = validateTaskBenefit(wrong, binding);
    assert.equal(wrongResult.ok, false, improvement);
    assert.equal(wrongResult.benefit, false, improvement);
    assert.match(wrongResult.issues.join(' '), /every session on both sides must answer the task correctly/, improvement);
  }
});

test('missing rounds and inconsistent per-round evidence stay invalid for both improvement forms', () => {
  for (const improvement of ['context-policy', 'tool']) {
    const binding = improvement === 'context-policy' ? contextPolicy : toolForm;
    const base = fiveRoundArtifact({
      improvement,
      effective: { turns: 3, toolCalls: 5 },
      unattended: { turns: 4, toolCalls: 6 },
    });
    const missing = JSON.parse(JSON.stringify(base));
    delete missing.rounds;
    const missingResult = validateTaskBenefit(missing, binding);
    assert.equal(missingResult.ok, false, improvement);
    assert.equal(missingResult.benefit, false, improvement);
    assert.match(missingResult.issues.join(' '), /taskBenefit\.rounds is required for efficiency evidence/, improvement);
    assert.equal(Object.hasOwn(missingResult.artifact, 'efficiencyAttribution'), false, improvement);

    const duplicate = JSON.parse(JSON.stringify(base));
    duplicate.rounds.candidate[1].round = 1;
    const duplicateResult = validateTaskBenefit(duplicate, binding);
    assert.equal(duplicateResult.ok, false, improvement);
    assert.equal(duplicateResult.benefit, false, improvement);
    assert.match(duplicateResult.issues.join(' '), /duplicate round 1/, improvement);

    const adoption = JSON.parse(JSON.stringify(base));
    if (improvement === 'context-policy') adoption.adoption.sessionsExercised = 1;
    else adoption.adoption.sessionsUsingCandidate = 1;
    const adoptionResult = validateTaskBenefit(adoption, binding);
    assert.equal(adoptionResult.ok, false, improvement);
    assert.equal(adoptionResult.benefit, false, improvement);
    assert.match(adoptionResult.issues.join(' '), /count must equal taskBenefit\.adoption/, improvement);

    const sumMismatch = JSON.parse(JSON.stringify(base));
    sumMismatch.rounds.candidate[0].turns += 1;
    const sumResult = validateTaskBenefit(sumMismatch, binding);
    assert.equal(sumResult.ok, false, improvement);
    assert.equal(sumResult.benefit, false, improvement);
    assert.match(sumResult.issues.join(' '), /rounds\.candidate turns must equal the aggregate/, improvement);
  }
});

test('repair artifacts keep qualityBenefit independent of efficiency attribution', () => {
  const repair = repairArtifact({
    baseline: { sessions: 5, correct: 0, failures: 0, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 },
    candidate: { sessions: 5, correct: 5, failures: 0, turns: 25, toolCalls: 35, tokens: 100000, durationMs: 60000 },
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 5 },
    rounds: {
      baseline: Array.from({ length: 5 }, (_, index) => ({
        round: index + 1, turns: 4, toolCalls: 6, correct: false, failures: 0,
        usedCandidate: false, exercised: false,
      })),
      candidate: Array.from({ length: 5 }, (_, index) => ({
        round: index + 1, turns: 5, toolCalls: 7, correct: true, failures: 0,
        usedCandidate: false, exercised: true,
      })),
    },
  });
  const result = validateTaskBenefit(repair, contextPolicy);
  assert.equal(result.ok, true, result.issues.join('; '));
  assert.equal(result.benefit, true);
  assert.equal(result.artifact.qualityBenefit, true);
  assert.equal(result.artifact.improved, false, 'the repair saved no cost');
  assert.equal(Object.hasOwn(result.artifact, 'efficiencyAttribution'), false);

  const recovered = validateTaskBenefit(repairArtifact({
    baseline: { ...repairArtifact().baseline, correct: 5 },
  }), contextPolicy);
  assert.equal(recovered.ok, true, recovered.issues.join('; '));
  assert.equal(recovered.benefit, false);
  assert.equal(recovered.artifact.qualityBenefit, false);
  assert.match(recovered.artifact.issues.join(' '), /did not reproduce in the baseline/);
});
