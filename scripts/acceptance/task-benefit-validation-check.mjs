#!/usr/bin/env node
/**
 * Deterministic acceptance evidence for the two validation gaps fixed here:
 *
 *   1. answer mismatch: a candidate that answers the wrong filename-to-value
 *      mapping (even while saving turns/tool calls) cannot receive a positive
 *      task benefit;
 *   2. partial read degradation: the Desktop task host balances every declared
 *      functional check on baseline, Trial and every canary observation, rolls
 *      back after owner confirmation when only A works, and replays the complete
 *      check set after a restart.
 *
 * The answer-mismatch section uses the real ACP host + real Evolution kernel
 * with scripted model decisions (the same trust level as
 * task-benefit-session-retry-check.mjs). The host section uses the real Desktop
 * task host module with a simulated kernel and a deterministic read tool
 * (matching the reproduction described in the task report).
 *
 * Usage:
 *   node scripts/acceptance/task-benefit-validation-check.mjs <evidence.json> [--keep]
 */
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { produceTaskBenefit, extractSessionEvidence } from './task-benefit.mjs';
import { createDesktopTaskHost } from '../../lib/desktop-task-host.js';
import { normalizeCanaryVerification } from '../../lib/canary-verification.js';
import { answerMatches, normalizeTaskText, taskAnswersDigest } from '../../lib/task-answer-contract.js';
import { validateTaskBenefit } from '../../lib/orchestrator.js';
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  createTaskState,
  mintTaskId,
  taskChannelPaths,
  transitionTaskState,
  candidateSourceDigest,
} from '../../lib/desktop-task-protocol.js';

const argv = process.argv.slice(2);
const keep = argv.includes('--keep');
const outArg = argv.find((arg) => !arg.startsWith('--'));
if (!outArg) throw new Error('Usage: node scripts/acceptance/task-benefit-validation-check.mjs <evidence.json> [--keep]');
const out = path.resolve(outArg);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const binary = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const cli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const candidateHost = await fs.readFile(path.join(repo, 'scripts/acceptance/fixtures/complete-read-line.host'), 'utf8');
const evidence = {
  kind: 'dsh-evolution-task-benefit-validation-check',
  modelTransport: 'scripted pilot decisions through real isolated ACP host; no real model calls',
  scope: 'isolated temporary DSH_HOME and simulated kernel; no formal home, no release publish',
  startedAt: new Date().toISOString(),
  answerMismatch: null,
  hostValidation: null,
  ok: false,
};

// ---------------------------------------------------------------------------
// 1. Answer mismatch through the real producer / ACP host path
// ---------------------------------------------------------------------------
const rawHome = await fs.mkdtemp(path.join(os.tmpdir(), 'task-benefit-validation-'));
const home = await fs.realpath(rawHome);
const files = [];
const sentinels = [];
for (const name of ['a', 'b', 'c']) {
  const sentinel = 'sentinel-' + name + '-' + crypto.randomBytes(6).toString('hex');
  const line = JSON.stringify({
    name: 'generated-config-' + name,
    routes: Array.from({ length: 80 }, (_, index) => ({ path: '/feature/' + index, enabled: index % 2 === 0 })),
    sentinel,
  });
  const file = name + '.json';
  await fs.writeFile(path.join(home, file), line, { mode: 0o600 });
  files.push({ name: file, path: path.join(home, file), sentinel });
  sentinels.push(sentinel);
}
const answers = Object.fromEntries(files.map((file) => [file.name, file.sentinel]));
const correctAnswer = JSON.stringify(answers);
const swappedAnswer = JSON.stringify({ ...answers, 'a.json': answers['b.json'], 'b.json': answers['a.json'] });
const task = {
  id: 'read-three-long-lines',
  prompt: '请依次用 read 工具读取 a.json、b.json、c.json 的第一行，然后分别告诉我这三个文件各自的 sentinel 字段值。最终只输出一个 JSON 对象，不要输出 markdown 或解释，键为文件名 a.json、b.json、c.json，值为对应文件 sentinel 字段的精确字符串。',
  expect: JSON.stringify(sentinels),
  reads: files.map((file) => ({ path: file.path, token: file.sentinel })),
  answers,
};
const preflightRunner = async () => ({
  ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS', usage: { input: 1, output: 1 }, wallMs: 1,
});
const reply = (decision) => ({
  ok: true, text: JSON.stringify(decision), usage: { input: 10, output: 5, cache: { read: 0 } }, wallMs: 1, ownToolCalls: 0, ownToolNames: [],
});
const readAt = (index) => reply({ tool: 'read', arguments: { file_path: files[index].path } });
const recoveryGrep = () => reply({ tool: 'grep', arguments: { pattern: 'sentinel', path: files[0].path } });
// Baseline spends a fourth turn on a recovery grep and answers the correct
// mapping; candidate stops earlier with A/B swapped. The candidate therefore
// saves turns/tool calls but must not earn a positive task benefit.
function pilotRunnerFor(label) {
  return async (prompt, options) => {
    const cwd = typeof options?.cwd === 'string' ? options.cwd : '';
    const sessionLabel = path.basename(cwd);
    const baseline = sessionLabel.startsWith('baseline-');
    const results = (String(prompt).match(/\[tool result/g) ?? []).length;
    if (baseline) {
      if (results >= 4) return reply({ stop: true, message: correctAnswer });
      if (results === 3) return recoveryGrep();
      return readAt(results);
    }
    if (results >= 3) return reply({ stop: true, message: swappedAnswer });
    return readAt(results);
  };
}
try {
  const taskId = mintTaskId();
  const result = await produceTaskBenefit({
    home,
    work: path.join(home, 'work'),
    taskId,
    task,
    candidateHost,
    improvement: 'context-policy',
    runs: 3,
    serial: true,
    model: 'scripted-pilot',
    binary,
    cli,
    preflightRunner,
    pilotRunner: pilotRunnerFor(),
  });
  const baselineRows = result.report.sessions.baseline.map((row) => ({
    side: row.side, label: row.label, correct: row.correct, exercised: row.exercised,
    turns: row.turns, toolCalls: row.toolCalls, toolFailures: row.toolFailures,
  }));
  const candidateRows = result.report.sessions.candidate.map((row) => ({
    side: row.side, label: row.label, correct: row.correct, exercised: row.exercised,
    turns: row.turns, toolCalls: row.toolCalls, toolFailures: row.toolFailures,
  }));
  const artifact = result.artifact;
  const binding = {
    hostSha256: artifact.candidateHostSha256,
    taskId,
    improvement: 'context-policy',
    applicability: artifact.host,
  };
  const producedVerdict = validateTaskBenefit(artifact, binding);
  // The early stop leaves the measured artifact incomplete. Build a separate
  // structurally complete artifact with the same binding fields where the
  // baseline answered correctly and the candidate is wrong but uses fewer
  // turns/tool calls: even a faster wrong answer must fail the contract.
  const completeRuns = Number.isInteger(artifact.runs?.baseline) ? artifact.runs.baseline : 3;
  const baselinePerRound = { turns: 4, toolCalls: 3 };
  const candidatePerRound = { turns: 3, toolCalls: 2 };
  const completeWrongArtifact = {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: artifact.taskId,
    task: { ...artifact.task },
    candidateHostSha256: artifact.candidateHostSha256,
    model: artifact.model,
    host: { ...artifact.host },
    runs: { baseline: completeRuns, candidate: completeRuns },
    baseline: {
      sessions: completeRuns,
      correct: completeRuns,
      failures: 0,
      turns: completeRuns * baselinePerRound.turns,
      toolCalls: completeRuns * baselinePerRound.toolCalls,
      tokens: 1000,
      durationMs: 1000,
    },
    candidate: {
      sessions: completeRuns,
      correct: 0,
      failures: 0,
      turns: completeRuns * candidatePerRound.turns,
      toolCalls: completeRuns * candidatePerRound.toolCalls,
      tokens: 1000,
      durationMs: 1000,
    },
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: completeRuns },
    rounds: {
      baseline: Array.from({ length: completeRuns }, (_, index) => ({
        round: index + 1,
        turns: baselinePerRound.turns,
        toolCalls: baselinePerRound.toolCalls,
        correct: true,
        failures: 0,
        usedCandidate: false,
        exercised: false,
      })),
      candidate: Array.from({ length: completeRuns }, (_, index) => ({
        round: index + 1,
        turns: candidatePerRound.turns,
        toolCalls: candidatePerRound.toolCalls,
        correct: false,
        failures: 0,
        usedCandidate: false,
        exercised: true,
      })),
    },
    tokenBasis: artifact.tokenBasis ?? 'model-bill: input + output + cache.read',
  };
  const completeWrongVerdict = validateTaskBenefit(completeWrongArtifact, binding);
  const rawVariants = {
    equivalentOrder: answerMatches('{"c.txt":"VALUE-C","a.txt":"VALUE-A","b.txt":"VALUE-B"}', ['VALUE-A', 'VALUE-B', 'VALUE-C'], { 'a.txt': 'VALUE-A', 'b.txt': 'VALUE-B', 'c.txt': 'VALUE-C' }),
    swapped: answerMatches('{"a.txt":"VALUE-B","b.txt":"VALUE-A","c.txt":"VALUE-C"}', ['VALUE-A', 'VALUE-B', 'VALUE-C'], { 'a.txt': 'VALUE-A', 'b.txt': 'VALUE-B', 'c.txt': 'VALUE-C' }),
    extraCharacter: answerMatches('{"a.txt":"VALUE-A!","b.txt":"VALUE-B","c.txt":"VALUE-C"}', ['VALUE-A', 'VALUE-B', 'VALUE-C'], { 'a.txt': 'VALUE-A', 'b.txt': 'VALUE-B', 'c.txt': 'VALUE-C' }),
    missingFile: answerMatches('{"a.txt":"VALUE-A","b.txt":"VALUE-B"}', ['VALUE-A', 'VALUE-B', 'VALUE-C'], { 'a.txt': 'VALUE-A', 'b.txt': 'VALUE-B', 'c.txt': 'VALUE-C' }),
    duplicateKey: answerMatches('{"a.txt":"VALUE-A","b.txt":"VALUE-B","b.txt":"VALUE-B","c.txt":"VALUE-C"}', ['VALUE-A', 'VALUE-B', 'VALUE-C'], { 'a.txt': 'VALUE-A', 'b.txt': 'VALUE-B', 'c.txt': 'VALUE-C' }),
    conflictingMappings: answerMatches('{"a.txt":"VALUE-A","b.txt":"VALUE-B","c.txt":"VALUE-C"} {"a.txt":"VALUE-B","b.txt":"VALUE-A","c.txt":"VALUE-C"}', ['VALUE-A', 'VALUE-B', 'VALUE-C'], { 'a.txt': 'VALUE-A', 'b.txt': 'VALUE-B', 'c.txt': 'VALUE-C' }),
  };
  // An intermediate message with the correct mapping must not rescue a final
  // answer that swaps A and B.
  const intermediateRow = extractSessionEvidence({
    label: 'candidate-1', side: 'candidate',
    turns: [{
      ok: true, tools: ['read'], decision: { tool: 'read', arguments: { file_path: files[0].path } },
      usage: { input: 1, output: 1 }, round: 0,
    }],
    updates: [
      { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: correctAnswer } },
      { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'read', rawInput: { file_path: files[0].path } },
      { sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: swappedAnswer } },
    ],
    assistantText: correctAnswer + swappedAnswer,
    expectedTokens: sentinels,
    expectedAnswers: answers,
    candidateTool: null,
    durationMs: 1,
  });
  evidence.answerMismatch = {
    taskId,
    task: { id: task.id, promptSha256: sha(normalizeTaskText(task.prompt)), expectSha256: sha(normalizeTaskText(task.expect)), answersSha256: taskAnswersDigest(answers) },
    producer: {
      ok: result.ok,
      complete: artifact.complete,
      baseline: { correct: artifact.baseline.correct, sessions: artifact.baseline.sessions, turns: artifact.baseline.turns, toolCalls: artifact.baseline.toolCalls },
      candidate: { correct: artifact.candidate.correct, sessions: artifact.candidate.sessions, turns: artifact.candidate.turns, toolCalls: artifact.candidate.toolCalls },
      savedTurns: artifact.baseline.turns > artifact.candidate.turns,
      savedToolCalls: artifact.baseline.toolCalls > artifact.candidate.toolCalls,
      admission: result.report.admission,
      earlyStop: result.report.execution ? {
        state: result.report.execution.state,
        skippedSessions: result.report.execution.skippedSessions,
        stopReason: result.report.execution.stopReason,
        stopDetail: result.report.execution.stopDetail,
        stopBatch: result.report.execution.stopBatch,
      } : null,
      execution: result.report.execution,
      baselineSessions: baselineRows,
      candidateSessions: candidateRows,
    },
    validator: {
      produced: { ok: producedVerdict.ok, benefit: producedVerdict.benefit, issues: producedVerdict.issues },
      completeWrongCandidate: {
        ok: completeWrongVerdict.ok,
        benefit: completeWrongVerdict.benefit,
        issues: completeWrongVerdict.issues,
        complete: completeWrongArtifact.complete,
        runs: completeWrongArtifact.runs,
        improved: completeWrongVerdict.artifact?.improved === true,
        baselineCorrect: completeWrongArtifact.baseline.correct,
        candidateCorrect: completeWrongArtifact.candidate.correct,
      },
    },
    structuredVariants: rawVariants,
    intermediateMessage: {
      correct: intermediateRow.correct,
      finalMessageSha256: sha(swappedAnswer),
    },
    artifactPathSha256: sha(result.artifactFile),
  };
} finally {
  if (!keep) await fs.rm(rawHome, { recursive: true, force: true }).catch(() => {});
}

// ---------------------------------------------------------------------------
// 2. Multi-check Desktop task host: Trial, Canary and restart replay
// ---------------------------------------------------------------------------
const GATES = Object.freeze({
  benefit: true, measured: true, repeatable: true, regression: true,
  reversibility: true, cleanup: true, noOrphans: true, runtimeRecovery: true, eligible: true,
});
const values = { 'a.txt': 'VALUE-A', 'b.txt': 'VALUE-B', 'c.txt': 'VALUE-C' };
function multiPlan() {
  const host = "return { name: 'complete-three-reads', inject: ['tools'], apply(ctx) {} };";
  return {
    proposal: {
      why: 'Complete three truncated reads and report one filename-to-value JSON mapping.',
      target: 'plugin:complete-three-reads', impactScope: ['test'],
      successMetrics: ['all three files answer correctly'], improvement: 'context-policy',
      benefitModel: { kind: 'workflow' },
    },
    composition: { name: 'complete-three-reads', purpose: 'Complete three read results', code: { host } },
    verification: {
      observations: 2,
      task: {
        id: 'read-three-lines',
        prompt: 'Read a.txt b.txt c.txt and output one JSON object mapping each filename to its exact value.',
        expect: JSON.stringify(Object.values(values)), runs: 3, answers: values,
      },
      functionalChecks: Object.entries(values).map(([file, value]) => ({
        tool: 'read', arguments: { file_path: file, offset: 1, limit: 1 },
        resultPath: ['lines', '0', 'text'], expected: value,
      })),
    },
    requestedTargetProfiles: ['acp'],
  };
}
const plan = multiPlan();
function requestFor(taskId, planValue) {
  return {
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    createdAt: new Date().toISOString(), requester: { profile: 'acp', sessionId: 'validation-check' },
    plan: planValue, cwd: os.tmpdir(),
  };
}
function fakeKernel() {
  const calls = [];
  const state = { candidateVisible: false, confirmedPromotions: 0, reverts: 0 };
  const tools = new Map();
  const record = (name, args) => calls.push({ name, args });
  tools.set('evolution_runtime_inspect', { execute: async () => ({ components: [], services: [], events: [] }) });
  tools.set('evolution_propose', { execute: async (args) => { record('evolution_propose', args); return { ok: true, experimentId: 'exp-validation', phase: 'proposed' }; } });
  tools.set('evolution_trial', { execute: async (args) => { record('evolution_trial', args); state.candidateVisible = true; return { ok: true, experimentId: 'exp-validation', phase: 'trial' }; } });
  tools.set('evolution_measure', { execute: async (args) => { record('evolution_measure', args); return { ok: true, experimentId: 'exp-validation', phase: 'measured', gates: GATES, decision: { kind: 'benefit', eligible: true } }; } });
  tools.set('evolution_promote', { execute: async (args) => {
    record('evolution_promote', args);
    if (args.confirmation !== true) return { ok: false, experimentId: 'exp-validation', phase: 'awaiting-owner-confirmation', gates: GATES, decision: { kind: 'benefit', eligible: true } };
    state.confirmedPromotions += 1;
    return { ok: true, experimentId: 'exp-validation', phase: 'canary-observing' };
  } });
  tools.set('evolution_canary_observe', { execute: async (args) => {
    record('evolution_canary_observe', args);
    if (args.metricRegression === true) return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
    return { stable: true };
  } });
  tools.set('evolution_revert', { execute: async (args) => { record('evolution_revert', args); state.reverts += 1; return { ok: true, runtimeRecovered: true, phase: 'reverted' }; } });
  return { calls, state, tools };
}
function fakeCtx(kernel, planValue, extraTools = {}) {
  return {
    logger: { warn() {} }, effect() {},
    agents: { create: async (options) => ({ agent: { id: options.sessionId }, dispose: async () => {} }) },
    tools: {
      get(name) {
        if (Object.hasOwn(extraTools, name)) return extraTools[name];
        return kernel.tools.get(name) ?? null;
      },
    },
  };
}
function makeReadTool(isDegraded, reads = []) {
  return {
    reads,
    execute: async (args) => {
      const file = args.file_path;
      reads.push(file);
      return { path: file, offset: 1, lines: [{ number: 1, text: isDegraded(file) ? 'truncated' : values[file] }], totalLines: 1 };
    },
  };
}
async function waitForState(homeDir, taskId, predicate, timeoutMs = 10_000) {
  const file = path.join(taskChannelPaths(homeDir).state, `${taskId}.json`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = JSON.parse(await fs.readFile(file, 'utf8'));
      if (predicate(value)) return value;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (Date.now() >= deadline) throw new Error(`state for ${taskId} did not settle`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}
async function submitRequest(homeDir, planValue, taskId) {
  const dir = taskChannelPaths(homeDir).inbox;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${taskId}.json`), `${JSON.stringify(requestFor(taskId, planValue), null, 2)}\n`, { mode: 0o600 });
}
async function writeEvidence(homeDir, taskId, planValue) {
  const artifact = {
    schemaVersion: 1, kind: 'paired-real-session', complete: true, taskId,
    task: {
      id: planValue.verification.task.id,
      promptSha256: sha(normalizeTaskText(planValue.verification.task.prompt)),
      expectSha256: sha(normalizeTaskText(planValue.verification.task.expect)),
      answersSha256: taskAnswersDigest(planValue.verification.task.answers),
    },
    candidateHostSha256: candidateSourceDigest(planValue.composition.code.host),
    model: 'validation-fixture', host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs: { baseline: 3, candidate: 3 },
    baseline: { sessions: 3, correct: 3, failures: 0, turns: 9, toolCalls: 6, tokens: 1000, durationMs: 1000 },
    candidate: { sessions: 3, correct: 3, failures: 0, turns: 6, toolCalls: 3, tokens: 1000, durationMs: 1000 },
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 3 },
    rounds: {
      baseline: [1, 2, 3].map((round) => ({
        round, turns: 3, toolCalls: 2, correct: true, failures: 0, usedCandidate: false, exercised: false,
      })),
      candidate: [1, 2, 3].map((round) => ({
        round, turns: 2, toolCalls: 1, correct: true, failures: 0, usedCandidate: false, exercised: true,
      })),
    },
  };
  const dir = taskChannelPaths(homeDir).taskEvidence;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${taskId}.json`), `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });
}
async function waitForApproval(homeDir, taskId) {
  const state = await waitForState(homeDir, taskId, (value) => value.phase === 'awaiting-owner-confirmation');
  const approval = {
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    experimentId: state.experimentId, sourceSha256: state.candidateSourceSha256,
    confirmation: true, confirmationText: 'Validation owner approval.', targetProfiles: ['acp'],
    confirmedAt: new Date().toISOString(),
  };
  const dir = taskChannelPaths(homeDir).approvals;
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${taskId}.json`), `${JSON.stringify(approval, null, 2)}\n`, { mode: 0o600 });
  return state;
}
const hostRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'task-benefit-host-validation-')));
try {
  const hostResults = {};

  // Trial partial failure: A normal, B/C still truncated after the Trial mount.
  {
    const homeDir = path.join(hostRoot, 'trial-partial');
    await fs.mkdir(homeDir, { recursive: true });
    const kernel = fakeKernel();
    const readTool = makeReadTool((file) => !kernel.state.candidateVisible || file !== 'a.txt');
    const host = createDesktopTaskHost(fakeCtx(kernel, plan, { read: readTool }), { dshHome: homeDir, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
    const taskId = mintTaskId();
    await submitRequest(homeDir, plan, taskId);
    await writeEvidence(homeDir, taskId, plan);
    await host.start();
    try {
      const state = await waitForState(homeDir, taskId, (value) => value.phase === 'failed');
      hostResults.trialPartialFailure = {
        phase: state.phase,
        errorCode: state.error?.code ?? null,
        functionalCheck: {
          baselineMatched: (state.functionalCheck?.baseline ?? []).map((entry) => entry.matched),
          trialPresent: Boolean(state.functionalCheck?.trial),
        },
        neverReachedOwnerConfirmation: !kernel.calls.some((call) => call.name === 'evolution_measure' || call.name === 'evolution_promote'),
        confirmedPromotions: kernel.state.confirmedPromotions,
        readFiles: [...new Set(readTool.reads)],
        readCounts: Object.fromEntries(['a.txt', 'b.txt', 'c.txt'].map((file) => [file, readTool.reads.filter((entry) => entry === file).length])),
        reverts: kernel.state.reverts,
      };
    } finally { await host.dispose(); }
  }

  // Canary degradation after owner confirmation: Trial passes all three, then
  // only A works; the kernel rollback is called on the functional regression.
  {
    const homeDir = path.join(hostRoot, 'canary-degrade');
    await fs.mkdir(homeDir, { recursive: true });
    const kernel = fakeKernel();
    let degraded = false;
    const basePromote = kernel.tools.get('evolution_promote').execute;
    kernel.tools.set('evolution_promote', { execute: async (args) => {
      const result = await basePromote(args);
      if (args.confirmation === true) degraded = true;
      return result;
    } });
    const readTool = makeReadTool((file) => (!kernel.state.candidateVisible ? true : degraded && file !== 'a.txt'));
    const host = createDesktopTaskHost(fakeCtx(kernel, plan, { read: readTool }), { dshHome: homeDir, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
    const taskId = mintTaskId();
    await submitRequest(homeDir, plan, taskId);
    await writeEvidence(homeDir, taskId, plan);
    await host.start();
    try {
      await waitForApproval(homeDir, taskId);
      const state = await waitForState(homeDir, taskId, (value) => value.phase === 'failed');
      const observation = kernel.calls.filter((call) => call.name === 'evolution_canary_observe').at(-1);
      hostResults.canaryPartialDegradation = {
        phase: state.phase,
        errorCode: state.error?.code ?? null,
        trialMatched: (state.functionalCheck?.trial ?? []).map((entry) => entry.matched),
        canaryMatched: (state.functionalCheck?.canary?.at(-1) ?? []).map((entry) => entry.matched),
        observation: {
          verificationKind: observation?.args?.verificationKind ?? null,
          metricRegression: observation?.args?.metricRegression ?? null,
          checks: (observation?.args?.evidence?.functionalChecks ?? []).map((entry) => ({ matched: entry.matched, hasDigest: /^[a-f0-9]{64}$/.test(entry.bindingDigest ?? '') })),
          carriesRawValues: /VALUE-[ABC]/.test(JSON.stringify(observation?.args ?? {})),
        },
        kernelRollbackCalls: kernel.calls.filter((call) => call.name === 'evolution_canary_observe' && call.args.metricRegression === true).length,
        revertsNotDuplicated: kernel.state.reverts === 0,
      };
    } finally { await host.dispose(); }
  }

  // Restart replay: complete check set even when B/C are degraded after restart.
  for (const degradedAfterRestart of [true, false]) {
    const label = degradedAfterRestart ? 'restartDegraded' : 'restartHealthy';
    const homeDir = path.join(hostRoot, label);
    await fs.mkdir(homeDir, { recursive: true });
    const taskId = mintTaskId();
    const rawChecks = plan.verification.functionalChecks;
    const kernelObligation = normalizeCanaryVerification({ checks: rawChecks, observations: 1 });
    const observed = [];
    const kernel = fakeKernel();
    kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
      observed.push(args);
      if (args.metricRegression === true) return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
      // A stable recovery adopts the durable commit the kernel wrote.
      const archiveDir = path.join(homeDir, 'storages', 'evolution', 'archive', 'experiments');
      await fs.mkdir(archiveDir, { recursive: true });
      await fs.writeFile(path.join(archiveDir, 'exp-restart.evidence.json'), JSON.stringify({
        experimentId: 'exp-restart', decision: { version: 1, kind: 'benefit', source: 'canary-passed', at: new Date().toISOString(), eligible: true },
        runtimeRecovered: true, recoveryProof: { status: 'recovered' }, gateEvidence: { gates: GATES },
        stableCommittedAt: new Date().toISOString(), publication: { sourceSha256: 'kernel-sha' },
      }));
      const sharedDir = path.join(homeDir, 'storages', 'evolution', 'shared-plugins');
      await fs.mkdir(sharedDir, { recursive: true });
      await fs.writeFile(path.join(sharedDir, 'published.json'), JSON.stringify({
        schemaVersion: 1,
        plugins: [{ id: 'evolution-promoted-restart', experimentId: 'exp-restart', pluginName: 'dsh-evolution-promoted-restart', sourceSha256: 'kernel-sha', approvedProfiles: ['acp'], publisherProfile: 'desktop', stable: { committedAt: new Date().toISOString() } }],
      }));
      return { stable: true };
    } });
    const readTool = makeReadTool((file) => degradedAfterRestart && file !== 'a.txt');
    const ctx = fakeCtx(kernel, plan, { read: readTool });
    const host = createDesktopTaskHost(ctx, { dshHome: homeDir, scanIntervalMs: 0, settlePollMs: 1 });
    const channel = taskChannelPaths(homeDir);
    await fs.mkdir(channel.inbox, { recursive: true });
    await fs.mkdir(channel.state, { recursive: true });
    await fs.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
    await fs.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
      schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
      phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      experimentId: 'exp-restart', candidateSourceSha256: 'e'.repeat(64),
      approval: { experimentId: 'exp-restart' },
      canaryVerification: { kernel: kernelObligation, checks: rawChecks, observations: 1 },
    }));
    try {
      await host.internals.recoverPreviousTasks();
      const state = degradedAfterRestart
        ? await waitForState(homeDir, taskId, (value) => value.phase === 'interrupted')
        : await waitForState(homeDir, taskId, (value) => value.phase === 'stable');
      hostResults[label] = {
        phase: state.phase,
        readFiles: [...new Set(readTool.reads)],
        readCounts: Object.fromEntries(['a.txt', 'b.txt', 'c.txt'].map((file) => [file, readTool.reads.filter((entry) => entry === file).length])),
        observation: observed.length === 0 ? null : {
          verificationKind: observed[0].verificationKind,
          metricRegression: observed[0].metricRegression,
          checks: (observed[0].evidence?.functionalChecks ?? []).map((entry) => ({ matched: entry.matched, hasDigest: /^[a-f0-9]{64}$/.test(entry.bindingDigest ?? '') })),
          carriesRawValues: /VALUE-[ABC]/.test(JSON.stringify(observed[0] ?? {})),
        },
      };
    } finally { await host.dispose(); }
  }

  // A tampered obligation naming only A is refused instead of replayed.
  {
    const homeDir = path.join(hostRoot, 'restart-tampered');
    await fs.mkdir(homeDir, { recursive: true });
    const taskId = mintTaskId();
    const rawChecks = plan.verification.functionalChecks;
    const kernelObligation = normalizeCanaryVerification({ checks: rawChecks, observations: 1 });
    const kernel = fakeKernel();
    const readTool = makeReadTool(() => false);
    const host = createDesktopTaskHost(fakeCtx(kernel, plan, { read: readTool }), { dshHome: homeDir, scanIntervalMs: 0, settlePollMs: 1 });
    const channel = taskChannelPaths(homeDir);
    await fs.mkdir(channel.inbox, { recursive: true });
    await fs.mkdir(channel.state, { recursive: true });
    await fs.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
    await fs.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
      schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
      phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      experimentId: 'exp-tampered', candidateSourceSha256: 'e'.repeat(64),
      approval: { experimentId: 'exp-tampered' },
      canaryVerification: { kernel: kernelObligation, checks: [rawChecks[0]], observations: 1 },
    }));
    try {
      await host.internals.recoverPreviousTasks();
      const state = await waitForState(homeDir, taskId, (value) => value.phase === 'interrupted');
      hostResults.tamperedPartialObligation = {
        phase: state.phase,
        readCalls: readTool.reads.length,
        kernelObservations: kernel.calls.filter((call) => call.name === 'evolution_canary_observe').length,
      };
    } finally { await host.dispose(); }
  }

  evidence.hostValidation = hostResults;
} finally {
  if (!keep) await fs.rm(hostRoot, { recursive: true, force: true }).catch(() => {});
}

const answer = evidence.answerMismatch;
const host = evidence.hostValidation;
evidence.ok = Boolean(
  answer && answer.producer.ok === false
    && answer.producer.complete === false
    && answer.producer.admission?.ok === false
    && answer.producer.candidate.correct === 0
    && answer.producer.candidateSessions.length > 0
    && answer.producer.candidateSessions.every((row) => row.correct === false)
    && answer.producer.earlyStop?.skippedSessions > 0
    && answer.producer.earlyStop?.stopReason === 'efficiency-session-not-compliant'
    && answer.validator.produced.ok === false
    && answer.validator.produced.benefit === false
    && answer.validator.completeWrongCandidate.ok === false
    && answer.validator.completeWrongCandidate.benefit === false
    && answer.validator.completeWrongCandidate.improved === true
    && answer.validator.completeWrongCandidate.issues.some((issue) => /every session on both sides must answer the task correctly/.test(issue))
    && answer.structuredVariants.equivalentOrder === true
    && Object.entries(answer.structuredVariants).every(([key, value]) => key === 'equivalentOrder' || value === false)
    && answer.intermediateMessage.correct === false
    && host.trialPartialFailure.phase === 'failed'
    && host.trialPartialFailure.neverReachedOwnerConfirmation === true
    && host.trialPartialFailure.confirmedPromotions === 0
    && host.trialPartialFailure.reverts >= 1
    && host.canaryPartialDegradation.phase === 'failed'
    && host.canaryPartialDegradation.errorCode === 'E_DESKTOP_CANARY_REGRESSION'
    && host.canaryPartialDegradation.kernelRollbackCalls === 1
    && host.canaryPartialDegradation.revertsNotDuplicated === true
    && host.canaryPartialDegradation.observation.carriesRawValues === false
    && host.restartDegraded.phase === 'interrupted'
    && host.restartDegraded.readFiles.length === 3
    && host.restartDegraded.observation.metricRegression === true
    && host.restartDegraded.observation.checks.map((entry) => entry.matched).join(',') === 'true,false,false'
    && host.restartHealthy.phase === 'stable'
    && host.restartHealthy.readFiles.length === 3
    && host.restartHealthy.observation.checks.every((entry) => entry.matched === true)
    && host.tamperedPartialObligation.readCalls === 0
    && host.tamperedPartialObligation.kernelObservations === 0,
);
evidence.finishedAt = new Date().toISOString();
const redacted = JSON.stringify(evidence, null, 2)
  .replaceAll(home, '$DSH_HOME')
  .replaceAll(hostRoot, '<host-work>')
  .replaceAll(rawHome, '<work>')
  .replaceAll(repo, '<repo>');
await fs.mkdir(path.dirname(out), { recursive: true });
await fs.writeFile(out, redacted + '\n');
console.log(JSON.stringify({ ok: evidence.ok, out, answerMismatch: evidence.answerMismatch?.producer, host: evidence.hostValidation }, null, 2));
process.exitCode = evidence.ok ? 0 : 1;
