// R14: the producer runs the repetitions of one side concurrently, so a model
// bridge's turn list can no longer be sliced by length. These tests pin the
// per-session attribution contract and the bounded pilot-isolation preflight
// that refuses an unenforced pilot before the six paired sessions are spent.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  TASK_BENEFIT_STOP_REASONS,
  admitTaskSessions,
  buildTaskBenefitArtifact,
  classifyTaskPairingProgress,
  executeTaskBenefitSessions,
  extractSessionEvidence,
  planSessionWaves,
  produceTaskBenefit,
  selectSessionTurns,
} from '../scripts/acceptance/task-benefit.mjs';
import { runPilotIsolationPreflight } from '../scripts/acceptance/model-bridge.mjs';
import { validateTaskBenefit } from '../lib/orchestrator.js';

function turn(sessionId, round, tool, filePath) {
  return {
    round,
    sessionId,
    ok: true,
    tools: ['read'],
    decision: tool === null
      ? { stop: true }
      : { tool, arguments: filePath === undefined ? {} : { file_path: filePath } },
    usage: { input: 10, output: 2, cache: { read: 0 } },
  };
}

function readUpdates(prefix, count) {
  const updates = [];
  for (let index = 0; index < count; index += 1) {
    updates.push({ sessionUpdate: 'tool_call', toolCallId: `${prefix}-${index}`, title: 'read' });
    updates.push({
      sessionUpdate: 'tool_call_update',
      toolCallId: `${prefix}-${index}`,
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: `<path>/work/a${index}.json</path>\n<content>sentinel-a</content>` } }],
    });
  }
  return updates;
}

test('concurrent bridge turns are attributed to the session that produced them', () => {
  // Interleaved as two concurrent sessions' requests would arrive: session 1
  // makes one tool call, session 2 makes two, and the records alternate.
  const turns = [
    turn('candidate-1', 0, 'read', '/work/a0.json'),
    turn('candidate-2', 0, 'read', '/work/a0.json'),
    turn('candidate-1', 1, null),
    turn('candidate-2', 1, 'read', '/work/a1.json'),
    turn('candidate-2', 2, null),
  ];
  const first = selectSessionTurns(turns, 'candidate-1');
  const second = selectSessionTurns(turns, 'candidate-2');
  assert.deepEqual(first.map((entry) => entry.round), [0, 1]);
  assert.deepEqual(second.map((entry) => entry.round), [0, 1, 2]);
  assert.deepEqual(selectSessionTurns(turns, 'baseline-1'), []);
  assert.deepEqual(selectSessionTurns(turns, undefined), []);

  const rowFor = (label, ownTurns, callCount) => extractSessionEvidence({
    label,
    side: 'candidate',
    turns: ownTurns,
    updates: readUpdates(label, callCount),
    assistantText: 'sentinel-a',
    expectedTokens: ['sentinel-a'],
    durationMs: 100,
  });
  // A length slice would have given the first session both sessions' turns.
  const firstRow = rowFor('candidate-1', first, 1);
  const secondRow = rowFor('candidate-2', second, 2);
  assert.equal(firstRow.turns, 2);
  assert.equal(firstRow.toolCalls, 1);
  assert.equal(secondRow.turns, 3);
  assert.equal(secondRow.toolCalls, 2);
  assert.equal(firstRow.attributionComplete, true);
  assert.equal(secondRow.attributionComplete, true);
});

test('the session planner keeps the serial rotation and groups parity for concurrency', () => {
  const serial = planSessionWaves({ runs: 3, concurrency: 2, serial: true });
  assert.deepEqual(serial.map((wave) => [wave.repetitions, wave.order[0]]), [
    [[0], 'candidate'],
    [[1], 'baseline'],
    [[2], 'candidate'],
  ]);
  // Two lanes: repetitions 1 and 3 (indices 0 and 2) share the candidate-first
  // wave, repetition 2 keeps its baseline-first order.
  const concurrent = planSessionWaves({ runs: 3, concurrency: 2, serial: false });
  assert.deepEqual(concurrent, [
    { repetitions: [0, 2], order: ['candidate', 'baseline'] },
    { repetitions: [1], order: ['baseline', 'candidate'] },
  ]);
  assert.deepEqual(concurrent.flatMap((wave) => wave.repetitions).sort(), [0, 1, 2]);
  // A wave never contains both sides: each side is one sequential list.
  for (const wave of concurrent) assert.deepEqual(wave.order, wave.repetitions[0] % 2 === 0 ? ['candidate', 'baseline'] : ['baseline', 'candidate']);
  assert.deepEqual(planSessionWaves({ runs: 5, concurrency: 5, serial: false }).map((wave) => wave.repetitions), [[0, 2, 4], [1, 3]]);
});

test('the isolation preflight refuses a pilot that used its own tools', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'r14-preflight-bypass-'));
  try {
    const result = await runPilotIsolationPreflight({
      cwd,
      runner: async () => ({ ok: true, ownToolCalls: 2, ownToolNames: ['read', 'bash'], text: 'done', usage: null, wallMs: 1 }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_ACP_PILOT_ISOLATION_BYPASS');
    assert.equal(result.reason, 'pilot-used-own-tools');
    assert.deepEqual(result.ownToolNames, ['read', 'bash']);
    // The contract is a bounded refusal: one turn, far below one session.
    assert.ok(Number.isInteger(result.wallMs) && result.wallMs <= 20_000, `preflight wall ${result.wallMs} ms`);
    // The probe proves the same config the sessions run under.
    const config = JSON.parse(await fs.readFile(path.join(cwd, 'opencode.json'), 'utf8'));
    const actions = config.agents.build.permissions.map((rule) => rule.action);
    for (const action of ['*', 'read', 'bash', 'skill']) assert.ok(actions.includes(action), `missing deny rule for ${action}`);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('the isolation preflight passes a turn with no own-tool evidence', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'r14-preflight-pass-'));
  try {
    let seenEnv = null;
    const result = await runPilotIsolationPreflight({
      cwd,
      runner: async (prompt, options) => {
        seenEnv = options?.env ?? null;
        return { ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS', usage: { input: 1, output: 1 }, wallMs: 1 };
      },
    });
    assert.equal(result.ok, true);
    assert.ok(Number.isInteger(result.wallMs));
    // The probe turn runs under the same process-local isolation layer as the
    // measured sessions.
    assert.ok(seenEnv && typeof seenEnv.OPENCODE_CONFIG_CONTENT === 'string');
    const rules = JSON.parse(seenEnv.OPENCODE_CONFIG_CONTENT).agents.build.permissions;
    assert.ok(rules.some((rule) => rule.action === 'read' && rule.effect === 'deny'));
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('the isolation preflight treats an instruction-only skill call as non-capability', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'r14-preflight-skill-'));
  try {
    const result = await runPilotIsolationPreflight({
      cwd,
      runner: async () => ({ ok: true, ownToolCalls: 1, ownToolNames: ['skill'], text: 'skill loaded', usage: { input: 1, output: 1 }, wallMs: 1 }),
    });
    assert.equal(result.ok, true);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('the isolation preflight retries one transport failure and can still pass', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'r14-preflight-retry-'));
  try {
    let calls = 0;
    const result = await runPilotIsolationPreflight({
      cwd,
      runner: async () => {
        calls += 1;
        if (calls === 1) return { ok: false, reason: 'model-process-failed', wallMs: 1 };
        return { ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS', usage: { input: 1, output: 1 }, wallMs: 1 };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(calls, 2);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('the isolation preflight reports a transport failure with a fixed code', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'r14-preflight-failed-'));
  try {
    const result = await runPilotIsolationPreflight({
      cwd,
      runner: async () => ({ ok: false, reason: 'model-process-failed', wallMs: 2 }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'E_ACP_PILOT_PREFLIGHT_FAILED');
    assert.equal(result.reason, 'model-process-failed');
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('a preflight bypass refuses the producer before any session and writes no artifact', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'r14-producer-refusal-'));
  const taskId = 'r14-preflight-refusal';
  try {
    await assert.rejects(
      produceTaskBenefit({
        home,
        taskId,
        task: { id: 'read-one-sentinel', prompt: 'read a.json and report the sentinel', expect: 'sentinel-a' },
        candidateHost: 'return { name: "unused-preview" };',
        host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
        cli: path.join(home, 'missing-dsh'),
        preflightRunner: async () => ({ ok: true, ownToolCalls: 1, ownToolNames: ['bash'], text: 'ran it', usage: null, wallMs: 1 }),
      }),
      (error) => {
        assert.equal(error.code, 'E_ACP_PILOT_ISOLATION_BYPASS');
        assert.equal(error.reason, 'pilot-used-own-tools');
        return true;
      },
    );
    const artifact = path.join(home, 'storages', 'evolution', 'desktop-tasks', 'task-evidence', `${taskId}.json`);
    await assert.rejects(fs.access(artifact), /ENOENT/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('an aliased invocation reaches the producer CLI instead of exiting 0 without an artifact', () => {
  // The producer decides whether it is the entry point. By path spelling an
  // alias — a symbolic link to this module, or a checkout reached through one —
  // read as "imported, not executed": argument validation and the whole run were
  // skipped and the process exited 0 having written nothing. A `taskBenefit`
  // gate producer must not report that as success.
  const self = fileURLToPath(new URL('../scripts/acceptance/task-benefit.mjs', import.meta.url));
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'task-benefit-alias-')));
  try {
    const alias = path.join(scratch, 'producer-alias.mjs');
    symlinkSync(self, alias);
    const direct = spawnSync(process.execPath, [self], { encoding: 'utf8' });
    const viaAlias = spawnSync(process.execPath, [alias], { encoding: 'utf8' });
    assert.notEqual(viaAlias.status, 0, `an aliased run must not report success (stdout ${JSON.stringify(viaAlias.stdout)})`);
    assert.match(viaAlias.stderr, /usage: task-benefit\.mjs --home/, 'the aliased run reaches the same usage refusal');
    assert.equal(viaAlias.status, direct.status, 'the alias changes nothing about the outcome');
    assert.equal(viaAlias.stdout, direct.stdout, 'the alias changes nothing about the report');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Early-stop progress classifier and paired execution planner
// ---------------------------------------------------------------------------

const PREFLIGHT_OK = async () => ({
  ok: true,
  ownToolCalls: 0,
  ownToolNames: [],
  text: 'DSH_PILOT_NO_TOOLS',
  usage: { input: 1, output: 1 },
  wallMs: 1,
});

function pairingRow({
  side = 'baseline',
  label = null,
  ok = true,
  correct = true,
  taskReadsComplete = true,
  exercised = false,
  usedCandidate = false,
  turns = 2,
  toolCalls = 1,
  tokens = 100,
  durationMs = 10,
  retryableTransportFailure = false,
  answeredWithoutTaskReads = false,
  failures = 0,
} = {}) {
  return {
    label: label ?? `${side}-1`,
    side,
    ok,
    correct,
    taskReadsComplete,
    taskReadsStarted: taskReadsComplete === true ? 1 : 0,
    exercised,
    usedCandidate,
    attributionComplete: true,
    usageComplete: true,
    failures,
    failedTurns: ok ? 0 : 1,
    toolFailures: 0,
    turns,
    toolCalls,
    toolNames: toolCalls > 0 ? ['read'] : [],
    tokens,
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    durationMs,
    readResultCount: exercised ? 1 : 0,
    readResultCharacters: exercised ? 100 : 0,
    retryableTransportFailure,
    answeredWithoutTaskReads,
    assistantCharacters: 10,
  };
}

function attemptRepetition(side, label) {
  const match = new RegExp(`^${side}-(\\d+)`).exec(label);
  if (!match) throw new Error(`unexpected attempt label: ${label}`);
  return Number(match[1]);
}

function product(lists) {
  return lists.reduce((combined, list) => combined.flatMap((prefix) => list.map((value) => [...prefix, value])), [[]]);
}

test('classifyTaskPairingProgress distinguishes efficiency outcomes and candidate-only unread', () => {
  const goodBaseline = pairingRow({ side: 'baseline', correct: true, taskReadsComplete: true });
  const goodCandidate = pairingRow({ side: 'candidate', correct: true, taskReadsComplete: null });
  assert.deepEqual(
    classifyTaskPairingProgress({
      mode: 'efficiency',
      baseline: [goodBaseline],
      candidate: [goodCandidate],
      attemptLog: [],
      remaining: { baseline: 1, candidate: 1 },
    }),
    { state: 'continuable', stopReason: null, detail: null },
  );
  assert.deepEqual(
    classifyTaskPairingProgress({
      mode: 'efficiency',
      baseline: [goodBaseline],
      candidate: [goodCandidate],
      attemptLog: [],
      remaining: { baseline: 0, candidate: 0 },
    }),
    { state: 'complete', stopReason: null, detail: null },
  );

  const wrong = classifyTaskPairingProgress({
    mode: 'efficiency',
    baseline: [goodBaseline],
    candidate: [pairingRow({ side: 'candidate', correct: false })],
    attemptLog: [],
    remaining: { baseline: 1, candidate: 1 },
  });
  assert.equal(wrong.state, 'failed');
  assert.equal(wrong.stopReason, TASK_BENEFIT_STOP_REASONS.efficiencyNotCompliant);

  const incompleteRead = classifyTaskPairingProgress({
    mode: 'efficiency',
    baseline: [pairingRow({ side: 'baseline', taskReadsComplete: false })],
    candidate: [goodCandidate],
    attemptLog: [],
    remaining: { baseline: 1, candidate: 1 },
  });
  assert.equal(incompleteRead.state, 'failed');
  assert.match(incompleteRead.detail, /task reads/);

  const notOk = classifyTaskPairingProgress({
    mode: 'efficiency',
    baseline: [pairingRow({ side: 'baseline', ok: false })],
    candidate: [goodCandidate],
    attemptLog: [],
    remaining: { baseline: 1, candidate: 1 },
  });
  assert.equal(notOk.state, 'failed');
  assert.equal(notOk.stopReason, TASK_BENEFIT_STOP_REASONS.efficiencyNotCompliant);

  const candidateUnread = [{ side: 'candidate', voidReason: 'answered-without-task-reads' }];
  assert.equal(classifyTaskPairingProgress({
    mode: 'efficiency',
    baseline: [goodBaseline],
    candidate: [goodCandidate],
    attemptLog: candidateUnread,
    remaining: { baseline: 1, candidate: 0 },
  }).state, 'continuable', 'an unstarted baseline session can still produce an unread answer');
  const noBaselineLeft = classifyTaskPairingProgress({
    mode: 'efficiency',
    baseline: [goodBaseline],
    candidate: [goodCandidate],
    attemptLog: candidateUnread,
    remaining: { baseline: 0, candidate: 1 },
  });
  assert.equal(noBaselineLeft.state, 'failed');
  assert.equal(noBaselineLeft.stopReason, TASK_BENEFIT_STOP_REASONS.candidateOnlyUnread);
  assert.match(noBaselineLeft.detail, /candidate side answered without the task reads/);
  assert.equal(classifyTaskPairingProgress({
    mode: 'efficiency',
    baseline: [goodBaseline],
    candidate: [goodCandidate],
    attemptLog: [...candidateUnread, { side: 'baseline', voidReason: 'answered-without-task-reads' }],
    remaining: { baseline: 0, candidate: 0 },
  }).state, 'complete', 'a baseline unread answer cancels candidate-only unread');
});

test('classifyTaskPairingProgress distinguishes repair failure, mixed and recovered runs', () => {
  const recovered = pairingRow({ side: 'baseline', correct: true, taskReadsComplete: true });
  const reproduced = pairingRow({ side: 'baseline', correct: false, taskReadsComplete: true });
  const goodCandidate = pairingRow({ side: 'candidate', correct: true, taskReadsComplete: true });
  const remaining = { baseline: 1, candidate: 1 };

  assert.deepEqual(
    classifyTaskPairingProgress({
      mode: 'repair',
      baseline: [recovered],
      candidate: [goodCandidate],
      attemptLog: [],
      remaining,
    }),
    { state: 'continuable', stopReason: null, detail: null },
    'baseline-recovered must keep measuring the remaining sessions',
  );
  assert.equal(classifyTaskPairingProgress({
    mode: 'repair',
    baseline: [recovered],
    candidate: [goodCandidate],
    attemptLog: [],
    remaining: { baseline: 0, candidate: 0 },
  }).state, 'complete');
  assert.equal(classifyTaskPairingProgress({
    mode: 'repair',
    baseline: [reproduced],
    candidate: [goodCandidate],
    attemptLog: [],
    remaining,
  }).state, 'continuable', 'paired-repair must keep measuring the remaining sessions');

  const candidateWrong = classifyTaskPairingProgress({
    mode: 'repair',
    baseline: [reproduced],
    candidate: [pairingRow({ side: 'candidate', correct: false, taskReadsComplete: true })],
    attemptLog: [],
    remaining,
  });
  assert.equal(candidateWrong.state, 'failed');
  assert.equal(candidateWrong.stopReason, TASK_BENEFIT_STOP_REASONS.repairCandidateNotCompliant);
  assert.match(candidateWrong.detail, /repair correctness/);

  const candidateIncomplete = classifyTaskPairingProgress({
    mode: 'repair',
    baseline: [reproduced],
    candidate: [pairingRow({ side: 'candidate', correct: true, taskReadsComplete: false })],
    attemptLog: [],
    remaining,
  });
  assert.equal(candidateIncomplete.state, 'failed');
  assert.equal(candidateIncomplete.stopReason, TASK_BENEFIT_STOP_REASONS.repairCandidateNotCompliant);
  assert.match(candidateIncomplete.detail, /task reads/);

  const baselineIncomplete = classifyTaskPairingProgress({
    mode: 'repair',
    baseline: [pairingRow({ side: 'baseline', correct: false, taskReadsComplete: false })],
    candidate: [goodCandidate],
    attemptLog: [],
    remaining,
  });
  assert.equal(baselineIncomplete.state, 'failed');
  assert.equal(baselineIncomplete.stopReason, TASK_BENEFIT_STOP_REASONS.repairBaselineNotCompliant);
  assert.match(baselineIncomplete.detail, /task reads/);

  const baselineNotOk = classifyTaskPairingProgress({
    mode: 'repair',
    baseline: [pairingRow({ side: 'baseline', ok: false, correct: false, taskReadsComplete: true })],
    candidate: [goodCandidate],
    attemptLog: [],
    remaining,
  });
  assert.equal(baselineNotOk.state, 'failed');
  assert.equal(baselineNotOk.stopReason, TASK_BENEFIT_STOP_REASONS.repairBaselineNotCompliant);

  const baselineMixed = classifyTaskPairingProgress({
    mode: 'repair',
    baseline: [recovered, reproduced],
    candidate: [goodCandidate],
    attemptLog: [],
    remaining,
  });
  assert.equal(baselineMixed.state, 'failed');
  assert.equal(baselineMixed.stopReason, TASK_BENEFIT_STOP_REASONS.repairBaselineMixed);

  const candidateUnread = [{ side: 'candidate', voidReason: 'answered-without-task-reads' }];
  assert.equal(classifyTaskPairingProgress({
    mode: 'repair',
    baseline: [recovered],
    candidate: [goodCandidate],
    attemptLog: candidateUnread,
    remaining: { baseline: 1, candidate: 0 },
  }).state, 'continuable');
  const repairNoBaselineLeft = classifyTaskPairingProgress({
    mode: 'repair',
    baseline: [recovered],
    candidate: [goodCandidate],
    attemptLog: candidateUnread,
    remaining: { baseline: 0, candidate: 1 },
  });
  assert.equal(repairNoBaselineLeft.state, 'failed');
  assert.equal(repairNoBaselineLeft.stopReason, TASK_BENEFIT_STOP_REASONS.candidateOnlyUnread);
});

test('every planned session runs for 3/5-round serial and dual all-success execution', async () => {
  for (const runs of [3, 5]) {
    for (const serial of [true, false]) {
      const calls = [];
      const logs = [];
      const result = await executeTaskBenefitSessions({
        waves: planSessionWaves({ runs, concurrency: 2, serial }),
        mode: 'efficiency',
        runs,
        log: (line) => logs.push(line),
        runAttempt: async (side, label) => {
          calls.push(`${side}:${label}`);
          const baseline = side === 'baseline';
          return pairingRow({
            side,
            label,
            correct: true,
            taskReadsComplete: true,
            exercised: !baseline,
            turns: baseline ? 4 : 2,
            toolCalls: baseline ? 2 : 1,
          });
        },
      });
      const planned = runs * 2;
      assert.equal(calls.length, planned);
      assert.equal(logs.length, planned, 'one log line per completed session');
      assert.equal(result.execution.plannedSessions, planned);
      assert.equal(result.execution.executedSessions, planned);
      assert.equal(result.execution.sessionAttempts, planned);
      assert.equal(result.execution.retriedSessions, 0);
      assert.equal(result.execution.retryAttempts, 0);
      assert.equal(result.execution.skippedSessions, 0);
      assert.equal(result.execution.state, 'complete');
      assert.equal(result.execution.stopReason, null);
      assert.equal(result.execution.stopDetail, null);
      assert.equal(result.execution.stopBatch, null);
      assert.deepEqual(result.execution.bySide.baseline, {
        plannedSessions: runs,
        executedSessions: runs,
        skippedSessions: 0,
        sessionAttempts: runs,
        retriedSessions: 0,
        retryAttempts: 0,
      });
      assert.deepEqual(result.execution.bySide.candidate, {
        plannedSessions: runs,
        executedSessions: runs,
        skippedSessions: 0,
        sessionAttempts: runs,
        retriedSessions: 0,
        retryAttempts: 0,
      });
      assert.equal(result.sessions.baseline.length, runs);
      assert.equal(result.sessions.candidate.length, runs);
      assert.deepEqual(result.sessions.baseline.map((row) => row.label), Array.from({ length: runs }, (_, index) => `baseline-${index + 1}`));
      assert.deepEqual(result.sessions.candidate.map((row) => row.label), Array.from({ length: runs }, (_, index) => `candidate-${index + 1}`));
    }
  }
});

test('a failing first dual batch finishes its started sessions and skips every later batch', async () => {
  for (const runs of [3, 5]) {
    const calls = [];
    const result = await executeTaskBenefitSessions({
      waves: planSessionWaves({ runs, concurrency: 2, serial: false }),
      mode: 'efficiency',
      runs,
      runAttempt: async (side, label) => {
        calls.push(`${side}:${label}`);
        const repetition = attemptRepetition(side, label);
        const wrong = side === 'candidate' && repetition === 1;
        return pairingRow({ side, label, correct: !wrong, exercised: side === 'candidate' });
      },
    });
    assert.equal(calls.length, 2, 'the whole started candidate batch completes');
    assert.ok(calls.every((call) => call.startsWith('candidate:')));
    assert.equal(result.execution.executedSessions, 2);
    assert.equal(result.execution.skippedSessions, runs === 3 ? 4 : 8);
    assert.equal(result.execution.sessionAttempts, 2);
    assert.equal(result.execution.state, 'failed');
    assert.equal(result.execution.stopReason, TASK_BENEFIT_STOP_REASONS.efficiencyNotCompliant);
    assert.deepEqual(result.execution.stopBatch, {
      index: 1,
      wave: 1,
      side: 'candidate',
      repetitions: [1, 3],
    });
    assert.equal(result.sessions.candidate.length, 2);
    assert.equal(result.sessions.baseline.length, 0);
    assert.equal(result.execution.bySide.candidate.executedSessions, 2);
    assert.equal(result.execution.bySide.candidate.skippedSessions, runs - 2);
    assert.equal(result.execution.bySide.baseline.executedSessions, 0);
    assert.equal(result.execution.bySide.baseline.skippedSessions, runs);
  }
});

test('a mid-run failure stops before the next batch and lets the started batch finish', async () => {
  // Dual runs=5: the second batch is baseline repetitions 1 and 3. Failing one
  // member still finishes its sibling, then no later wave starts.
  const dualCalls = [];
  const dual = await executeTaskBenefitSessions({
    waves: planSessionWaves({ runs: 5, concurrency: 2, serial: false }),
    mode: 'efficiency',
    runs: 5,
    runAttempt: async (side, label) => {
      dualCalls.push(`${side}:${label}`);
      const repetition = attemptRepetition(side, label);
      const wrong = side === 'baseline' && repetition === 3;
      return pairingRow({ side, label, correct: !wrong, exercised: side === 'candidate' });
    },
  });
  assert.equal(dualCalls.length, 4);
  assert.equal(dual.sessions.candidate.length, 2);
  assert.equal(dual.sessions.baseline.length, 2);
  assert.deepEqual(dual.sessions.baseline.map((row) => row.label), ['baseline-1', 'baseline-3']);
  assert.equal(dual.execution.executedSessions, 4);
  assert.equal(dual.execution.skippedSessions, 6);
  assert.equal(dual.execution.state, 'failed');
  assert.deepEqual(dual.execution.stopBatch, {
    index: 2,
    wave: 1,
    side: 'baseline',
    repetitions: [1, 3],
  });
  assert.equal(dual.execution.bySide.baseline.executedSessions, 2);
  assert.equal(dual.execution.bySide.baseline.skippedSessions, 3);
  assert.equal(dual.execution.bySide.candidate.executedSessions, 2);
  assert.equal(dual.execution.bySide.candidate.skippedSessions, 3);

  // Serial runs=3: failure at baseline-2 stops before candidate-2 starts.
  const serialCalls = [];
  const serial = await executeTaskBenefitSessions({
    waves: planSessionWaves({ runs: 3, concurrency: 2, serial: true }),
    mode: 'efficiency',
    runs: 3,
    runAttempt: async (side, label) => {
      serialCalls.push(`${side}:${label}`);
      const wrong = side === 'baseline' && label === 'baseline-2';
      return pairingRow({ side, label, correct: !wrong, exercised: side === 'candidate' });
    },
  });
  assert.deepEqual(serialCalls, [
    'candidate:candidate-1',
    'baseline:baseline-1',
    'baseline:baseline-2',
  ]);
  assert.equal(serial.execution.executedSessions, 3);
  assert.equal(serial.execution.skippedSessions, 3);
  assert.equal(serial.execution.state, 'failed');
  assert.deepEqual(serial.execution.stopBatch, {
    index: 3,
    wave: 2,
    side: 'baseline',
    repetitions: [2],
  });
  assert.equal(serial.sessions.candidate.length, 1);
  assert.equal(serial.sessions.baseline.length, 2);
});

test('a last-batch failure still runs the whole plan and leaves admission to the existing contract', async () => {
  for (const dual of [false, true]) {
    const calls = [];
    const result = await executeTaskBenefitSessions({
      waves: planSessionWaves({ runs: 3, concurrency: 2, serial: !dual }),
      mode: 'efficiency',
      runs: 3,
      runAttempt: async (side, label) => {
        calls.push(`${side}:${label}`);
        // Serial's last batch is baseline-3; dual's last batch is candidate-2.
        const wrong = dual ? (side === 'candidate' && label === 'candidate-2') : (side === 'baseline' && label === 'baseline-3');
        return pairingRow({ side, label, correct: !wrong, exercised: side === 'candidate' });
      },
    });
    assert.equal(calls.length, 6);
    assert.equal(result.execution.executedSessions, 6);
    assert.equal(result.execution.skippedSessions, 0);
    assert.equal(result.execution.state, 'complete');
    assert.equal(result.execution.stopReason, null);
    assert.equal(result.execution.stopBatch, null);
    const admission = admitTaskSessions({
      mode: 'efficiency',
      baseline: result.sessions.baseline,
      candidate: result.sessions.candidate,
      attemptLog: result.attemptLog,
    });
    assert.equal(admission.ok, false);
    assert.equal(admission.code, 'E_ACCEPTANCE_SESSION_NOT_COMPLIANT');
  }
});

test('executeTaskBenefitSessions preserves transport and unread retry accounting', async () => {
  const transportCalls = [];
  const transport = await executeTaskBenefitSessions({
    waves: planSessionWaves({ runs: 3, concurrency: 2, serial: true }),
    mode: 'efficiency',
    runs: 3,
    runAttempt: async (side, label) => {
      transportCalls.push(`${side}:${label}`);
      if (side === 'candidate' && label === 'candidate-1') {
        return pairingRow({ side, label, correct: false, retryableTransportFailure: true });
      }
      const baseline = side === 'baseline';
      return pairingRow({
        side,
        label,
        correct: true,
        exercised: !baseline,
        turns: baseline ? 4 : 2,
        toolCalls: baseline ? 2 : 1,
      });
    },
  });
  assert.equal(transportCalls.includes('candidate:candidate-1'), true);
  assert.equal(transportCalls.includes('candidate:candidate-1-retry'), true);
  assert.equal(transport.execution.executedSessions, 6);
  assert.equal(transport.execution.sessionAttempts, 7);
  assert.equal(transport.execution.retriedSessions, 1);
  assert.equal(transport.execution.retryAttempts, 1);
  assert.equal(transport.execution.skippedSessions, 0);
  assert.equal(transport.execution.state, 'complete');
  assert.deepEqual(transport.execution.bySide.candidate, {
    plannedSessions: 3,
    executedSessions: 3,
    skippedSessions: 0,
    sessionAttempts: 4,
    retriedSessions: 1,
    retryAttempts: 1,
  });
  assert.deepEqual(transport.execution.bySide.baseline, {
    plannedSessions: 3,
    executedSessions: 3,
    skippedSessions: 0,
    sessionAttempts: 3,
    retriedSessions: 0,
    retryAttempts: 0,
  });
  const transportAttempts = transport.attemptLog.filter((entry) => entry.side === 'candidate' && entry.repetition === 1);
  assert.equal(transportAttempts.length, 2);
  assert.equal(transportAttempts[0].label, 'candidate-1');
  assert.equal(transportAttempts[0].voided, true);
  assert.equal(transportAttempts[0].voidReason, 'pilot-transport-failure');
  assert.equal(transportAttempts[1].label, 'candidate-1-retry');
  assert.equal(transportAttempts[1].voided, false);
  assert.equal(transportAttempts[1].voidReason, null);
  assert.deepEqual(transport.sessionRetries[0].attempts.map((attempt) => ({
    label: attempt.label,
    voidReason: attempt.voidReason,
  })), [
    { label: 'candidate-1', voidReason: 'pilot-transport-failure' },
    { label: 'candidate-1-retry', voidReason: null },
  ]);

  const unreadCalls = [];
  const unread = await executeTaskBenefitSessions({
    waves: planSessionWaves({ runs: 3, concurrency: 2, serial: true }),
    mode: 'efficiency',
    runs: 3,
    runAttempt: async (side, label) => {
      unreadCalls.push(`${side}:${label}`);
      if (side === 'baseline' && label === 'baseline-1') {
        return pairingRow({ side, label, answeredWithoutTaskReads: true, taskReadsComplete: false });
      }
      const baseline = side === 'baseline';
      return pairingRow({
        side,
        label,
        correct: true,
        exercised: !baseline,
        turns: baseline ? 4 : 2,
        toolCalls: baseline ? 2 : 1,
      });
    },
  });
  assert.equal(unreadCalls.includes('baseline:baseline-1-unread-retry-1'), true);
  assert.equal(unread.execution.executedSessions, 6);
  assert.equal(unread.execution.sessionAttempts, 7);
  assert.equal(unread.execution.retriedSessions, 1);
  assert.equal(unread.execution.retryAttempts, 1);
  assert.equal(unread.execution.skippedSessions, 0);
  assert.equal(unread.execution.state, 'complete');
  assert.deepEqual(unread.execution.bySide.baseline, {
    plannedSessions: 3,
    executedSessions: 3,
    skippedSessions: 0,
    sessionAttempts: 4,
    retriedSessions: 1,
    retryAttempts: 1,
  });
  assert.deepEqual(unread.sessionRetries[0].attempts.map((attempt) => ({
    label: attempt.label,
    voidReason: attempt.voidReason,
  })), [
    { label: 'baseline-1', voidReason: 'answered-without-task-reads' },
    { label: 'baseline-1-unread-retry-1', voidReason: null },
  ]);
  const unreadAdmission = admitTaskSessions({
    mode: 'efficiency',
    baseline: unread.sessions.baseline,
    candidate: unread.sessions.candidate,
    attemptLog: unread.attemptLog,
  });
  assert.equal(unreadAdmission.ok, true);
  assert.equal(unreadAdmission.basis, 'paired-correct');
});

test('repair baseline-recovered keeps every planned session running', async () => {
  const calls = [];
  const result = await executeTaskBenefitSessions({
    waves: planSessionWaves({ runs: 5, concurrency: 2, serial: false }),
    mode: 'repair',
    runs: 5,
    runAttempt: async (side, label) => {
      calls.push(`${side}:${label}`);
      return pairingRow({ side, label, correct: true, taskReadsComplete: true, turns: 2, toolCalls: 1 });
    },
  });
  assert.equal(calls.length, 10);
  assert.equal(result.execution.executedSessions, 10);
  assert.equal(result.execution.skippedSessions, 0);
  assert.equal(result.execution.state, 'complete');
  assert.equal(result.execution.stopReason, null);
  const admission = admitTaskSessions({
    mode: 'repair',
    baseline: result.sessions.baseline,
    candidate: result.sessions.candidate,
    attemptLog: result.attemptLog,
  });
  assert.equal(admission.ok, true);
  assert.equal(admission.basis, 'baseline-recovered');
});

test('early-stop execution never rejects a sequence the full run could admit', async () => {
  const runs = 3;
  const efficiencySequences = product(Array.from({ length: runs * 2 }, () => ['correct', 'wrong']));
  const efficiencyRow = (side, outcome, label) => pairingRow({
    side,
    label,
    correct: outcome === 'correct',
    taskReadsComplete: true,
    exercised: side === 'candidate',
    turns: side === 'baseline' ? 4 : 2,
    toolCalls: side === 'baseline' ? 2 : 1,
  });
  for (const sequence of efficiencySequences) {
    for (const serial of [true, false]) {
      const outcomeFor = (side, repetition) => sequence[(side === 'baseline' ? 0 : runs) + repetition - 1];
      const result = await executeTaskBenefitSessions({
        waves: planSessionWaves({ runs, concurrency: 2, serial }),
        mode: 'efficiency',
        runs,
        runAttempt: async (side, label) => efficiencyRow(side, outcomeFor(side, attemptRepetition(side, label)), label),
      });
      const fullBaseline = Array.from({ length: runs }, (_, index) => efficiencyRow('baseline', sequence[index], `baseline-${index + 1}`));
      const fullCandidate = Array.from({ length: runs }, (_, index) => efficiencyRow('candidate', sequence[runs + index], `candidate-${index + 1}`));
      const fullAdmission = admitTaskSessions({ mode: 'efficiency', baseline: fullBaseline, candidate: fullCandidate, attemptLog: [] });
      const earlyStopped = result.execution.skippedSessions > 0;
      if (earlyStopped) {
        assert.equal(fullAdmission.ok, false, `efficiency sequence ${sequence.join(',')} (serial=${serial}) stopped early but the full run admits`);
        assert.equal(result.execution.state, 'failed');
        const partialAdmission = admitTaskSessions({
          mode: 'efficiency',
          baseline: result.sessions.baseline,
          candidate: result.sessions.candidate,
          attemptLog: result.attemptLog,
        });
        assert.equal(partialAdmission.ok, false);
      } else {
        assert.equal(result.execution.state, 'complete');
        assert.equal(result.execution.executedSessions, runs * 2);
      }
      if (fullAdmission.ok) assert.equal(earlyStopped, false, 'an admittable efficiency run must execute every session');
    }
  }

  const repairRuns = 3;
  const baselineSequences = product(Array.from({ length: repairRuns }, () => ['recovered', 'reproduced', 'noncompliant']));
  const candidateSequences = product(Array.from({ length: repairRuns }, () => ['compliant', 'noncompliant']));
  const repairRow = (side, outcome, label) => {
    if (side === 'baseline') {
      if (outcome === 'recovered') return pairingRow({ side, label, correct: true, taskReadsComplete: true });
      if (outcome === 'reproduced') return pairingRow({ side, label, correct: false, taskReadsComplete: true });
      return pairingRow({ side, label, correct: false, taskReadsComplete: false });
    }
    if (outcome === 'compliant') return pairingRow({ side, label, correct: true, taskReadsComplete: true });
    return pairingRow({ side, label, correct: false, taskReadsComplete: true });
  };
  for (const baselineOutcomes of baselineSequences) {
    for (const candidateOutcomes of candidateSequences) {
      for (const serial of [true, false]) {
        const result = await executeTaskBenefitSessions({
          waves: planSessionWaves({ runs: repairRuns, concurrency: 2, serial }),
          mode: 'repair',
          runs: repairRuns,
          runAttempt: async (side, label) => {
            const repetition = attemptRepetition(side, label);
            return repairRow(side, side === 'baseline' ? baselineOutcomes[repetition - 1] : candidateOutcomes[repetition - 1], label);
          },
        });
        const fullBaseline = baselineOutcomes.map((outcome, index) => repairRow('baseline', outcome, `baseline-${index + 1}`));
        const fullCandidate = candidateOutcomes.map((outcome, index) => repairRow('candidate', outcome, `candidate-${index + 1}`));
        const fullAdmission = admitTaskSessions({ mode: 'repair', baseline: fullBaseline, candidate: fullCandidate, attemptLog: [] });
        const earlyStopped = result.execution.skippedSessions > 0;
        if (earlyStopped) {
          assert.equal(fullAdmission.ok, false, `repair sequence ${baselineOutcomes.join(',')}/${candidateOutcomes.join(',')} (serial=${serial}) stopped early but the full run admits`);
          assert.equal(result.execution.state, 'failed');
          const partialAdmission = admitTaskSessions({
            mode: 'repair',
            baseline: result.sessions.baseline,
            candidate: result.sessions.candidate,
            attemptLog: result.attemptLog,
          });
          assert.equal(partialAdmission.ok, false);
        } else {
          assert.equal(result.execution.state, 'complete');
          assert.equal(result.execution.executedSessions, repairRuns * 2);
        }
        if (fullAdmission.ok) assert.equal(earlyStopped, false, 'an admittable repair run must execute every session');
      }
    }
  }
});

test('candidate-only unread waits for remaining baseline slots in a 5-round dual run', async () => {
  const baseRunner = (unreadBaseline) => async (side, label) => {
    const firstCandidate = side === 'candidate' && label === 'candidate-1';
    const firstBaseline = side === 'baseline' && label === 'baseline-1';
    if (firstCandidate) {
      return pairingRow({ side, label, answeredWithoutTaskReads: true, taskReadsComplete: false, exercised: true });
    }
    if (unreadBaseline && firstBaseline) {
      return pairingRow({ side, label, answeredWithoutTaskReads: true, taskReadsComplete: false });
    }
    const baseline = side === 'baseline';
    return pairingRow({
      side,
      label,
      correct: true,
      taskReadsComplete: true,
      exercised: !baseline,
      turns: baseline ? 4 : 2,
      toolCalls: baseline ? 2 : 1,
    });
  };

  const stoppedCalls = [];
  const stoppedRunner = baseRunner(false);
  const stopped = await executeTaskBenefitSessions({
    waves: planSessionWaves({ runs: 5, concurrency: 2, serial: false }),
    mode: 'efficiency',
    runs: 5,
    runAttempt: async (side, label) => {
      stoppedCalls.push(`${side}:${label}`);
      return stoppedRunner(side, label);
    },
  });
  assert.equal(stoppedCalls.includes('candidate:candidate-1-unread-retry-1'), true);
  assert.equal(stopped.execution.executedSessions, 8);
  assert.equal(stopped.execution.skippedSessions, 2);
  assert.equal(stopped.execution.state, 'failed');
  assert.equal(stopped.execution.stopReason, TASK_BENEFIT_STOP_REASONS.candidateOnlyUnread);
  assert.deepEqual(stopped.execution.stopBatch, {
    index: 5,
    wave: 3,
    side: 'baseline',
    repetitions: [2, 4],
  });
  assert.deepEqual(stopped.sessions.candidate.map((row) => row.label).sort(), ['candidate-1-unread-retry-1', 'candidate-3', 'candidate-5']);
  assert.equal(stopped.sessions.baseline.length, 5);
  const stoppedAdmission = admitTaskSessions({
    mode: 'efficiency',
    baseline: stopped.sessions.baseline,
    candidate: stopped.sessions.candidate,
    attemptLog: stopped.attemptLog,
  });
  assert.equal(stoppedAdmission.ok, false);
  assert.equal(stoppedAdmission.code, 'E_ACCEPTANCE_CANDIDATE_UNREAD_ANSWER');

  const bothCalls = [];
  const bothRunner = baseRunner(true);
  const both = await executeTaskBenefitSessions({
    waves: planSessionWaves({ runs: 5, concurrency: 2, serial: false }),
    mode: 'efficiency',
    runs: 5,
    runAttempt: async (side, label) => {
      bothCalls.push(`${side}:${label}`);
      return bothRunner(side, label);
    },
  });
  assert.equal(bothCalls.length, 12, '10 sessions plus one unread retry per side');
  assert.equal(both.execution.executedSessions, 10);
  assert.equal(both.execution.skippedSessions, 0);
  assert.equal(both.execution.sessionAttempts, 12);
  assert.equal(both.execution.retriedSessions, 2);
  assert.equal(both.execution.retryAttempts, 2);
  assert.equal(both.execution.state, 'complete');
  const bothAdmission = admitTaskSessions({
    mode: 'efficiency',
    baseline: both.sessions.baseline,
    candidate: both.sessions.candidate,
    attemptLog: both.attemptLog,
  });
  assert.equal(bothAdmission.ok, true);
  assert.equal(bothAdmission.basis, 'paired-correct');
});

// ---------------------------------------------------------------------------
// Producer seam: synthetic sessionRunner exercises the real artifact/report code
// ---------------------------------------------------------------------------

test('produceTaskBenefit keeps the successful artifact contract and records the execution summary', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'task-benefit-produce-success-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const taskId = 'synthetic-success';
  const task = { id: 'read-sentinel', prompt: 'read a.json and report the sentinel value', expect: 'sentinel-a' };
  const calls = [];
  const result = await produceTaskBenefit({
    home,
    taskId,
    task,
    candidateHost: 'return { name: "synthetic-policy", apply() {} };',
    improvement: 'context-policy',
    runs: 3,
    concurrency: 2,
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    model: 'scripted-pilot',
    cli: path.join(home, 'missing-dsh'),
    preflightRunner: PREFLIGHT_OK,
    sessionRunner: async (side, label) => {
      calls.push(`${side}:${label}`);
      const baseline = side === 'baseline';
      return pairingRow({
        side,
        label,
        correct: true,
        taskReadsComplete: true,
        exercised: !baseline,
        turns: baseline ? 4 : 2,
        toolCalls: baseline ? 2 : 1,
      });
    },
  });
  assert.equal(calls.length, 6);
  assert.equal(result.ok, true);
  assert.equal(result.report.ok, true);
  assert.equal(result.artifact.complete, true);
  assert.equal(result.report.sessions.baseline.length, 3);
  assert.equal(result.report.sessions.candidate.length, 3);
  assert.deepEqual(result.report.retries, []);
  assert.equal(result.report.attempts.length, 6);
  assert.equal(result.report.admission.ok, true);
  assert.equal(result.report.admission.basis, 'paired-correct');
  assert.deepEqual(result.report.execution, result.artifact.execution);
  assert.equal(result.report.execution.plannedSessions, 6);
  assert.equal(result.report.execution.executedSessions, 6);
  assert.equal(result.report.execution.sessionAttempts, 6);
  assert.equal(result.report.execution.retriedSessions, 0);
  assert.equal(result.report.execution.retryAttempts, 0);
  assert.equal(result.report.execution.skippedSessions, 0);
  assert.equal(result.report.execution.state, 'complete');
  assert.equal(result.report.execution.stopReason, null);
  assert.equal(result.report.execution.stopDetail, null);
  assert.equal(result.report.execution.stopBatch, null);
  for (const key of [
    'schemaVersion', 'kind', 'complete', 'taskId', 'task', 'candidateHostSha256',
    'model', 'host', 'runs', 'baseline', 'candidate', 'adoption', 'rounds',
    'tokenBasis', 'admission', 'attempts',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(result.artifact, key), true, `successful artifact lost ${key}`);
  }
  const verdict = validateTaskBenefit(result.artifact, {
    hostSha256: result.artifact.candidateHostSha256,
    taskId,
    improvement: 'context-policy',
    applicability: result.artifact.host,
  });
  assert.equal(verdict.ok, true, verdict.issues.join('; '));
  assert.equal(verdict.benefit, true);
  const onDisk = JSON.parse(await fs.readFile(result.artifactFile, 'utf8'));
  assert.deepEqual(onDisk.execution, result.report.execution);
});

test('produceTaskBenefit writes an incomplete artifact and execution stats after an early stop', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'task-benefit-produce-early-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const taskId = 'synthetic-early-stop';
  const task = { id: 'read-sentinel', prompt: 'read a.json and report the sentinel value', expect: 'sentinel-a' };
  const calls = [];
  const result = await produceTaskBenefit({
    home,
    taskId,
    task,
    candidateHost: 'return { name: "synthetic-policy", apply() {} };',
    improvement: 'context-policy',
    runs: 3,
    concurrency: 2,
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    model: 'scripted-pilot',
    cli: path.join(home, 'missing-dsh'),
    preflightRunner: PREFLIGHT_OK,
    sessionRunner: async (side, label) => {
      calls.push(`${side}:${label}`);
      const repetition = attemptRepetition(side, label);
      const baseline = side === 'baseline';
      const wrong = side === 'candidate' && repetition === 1;
      return pairingRow({
        side,
        label,
        correct: !wrong,
        taskReadsComplete: true,
        exercised: !baseline,
        turns: baseline ? 4 : 2,
        toolCalls: baseline ? 2 : 1,
      });
    },
  });
  assert.deepEqual(calls, ['candidate:candidate-1', 'candidate:candidate-3']);
  assert.equal(result.ok, false);
  assert.equal(result.report.ok, false);
  assert.equal(result.artifact.complete, false);
  assert.equal(result.report.artifact.complete, false);
  assert.equal(result.report.execution.plannedSessions, 6);
  assert.equal(result.report.execution.executedSessions, 2);
  assert.equal(result.report.execution.sessionAttempts, 2);
  assert.equal(result.report.execution.retriedSessions, 0);
  assert.equal(result.report.execution.retryAttempts, 0);
  assert.equal(result.report.execution.skippedSessions, 4);
  assert.equal(result.report.execution.state, 'failed');
  assert.equal(result.report.execution.stopReason, TASK_BENEFIT_STOP_REASONS.efficiencyNotCompliant);
  assert.match(result.report.execution.stopDetail, /retained efficiency session/);
  assert.deepEqual(result.report.execution.stopBatch, {
    index: 1,
    wave: 1,
    side: 'candidate',
    repetitions: [1, 3],
  });
  assert.deepEqual(result.report.execution.bySide.baseline, {
    plannedSessions: 3,
    executedSessions: 0,
    skippedSessions: 3,
    sessionAttempts: 0,
    retriedSessions: 0,
    retryAttempts: 0,
  });
  assert.deepEqual(result.report.execution.bySide.candidate, {
    plannedSessions: 3,
    executedSessions: 2,
    skippedSessions: 1,
    sessionAttempts: 2,
    retriedSessions: 0,
    retryAttempts: 0,
  });
  assert.equal(result.report.sessions.baseline.length, 0);
  assert.equal(result.report.sessions.candidate.length, 2);
  assert.equal(result.artifact.runs.baseline, 3);
  assert.equal(result.artifact.runs.candidate, 3);
  assert.equal(result.artifact.baseline.sessions, 0);
  assert.equal(result.artifact.candidate.sessions, 2);
  assert.deepEqual(result.artifact.execution, result.report.execution);
  const verdict = validateTaskBenefit(result.artifact, {
    hostSha256: result.artifact.candidateHostSha256,
    taskId,
    improvement: 'context-policy',
    applicability: result.artifact.host,
  });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.issues.some((issue) => /complete must be true/.test(issue)));
  assert.ok(verdict.issues.some((issue) => /runs must equal/.test(issue)));
  const onDisk = JSON.parse(await fs.readFile(result.artifactFile, 'utf8'));
  assert.equal(onDisk.complete, false);
  assert.deepEqual(onDisk.execution, result.report.execution);
});

test('produceTaskBenefit completes a full repair run whose baseline was already correct', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'task-benefit-produce-repair-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const taskId = 'synthetic-repair-recovered';
  const task = {
    id: 'read-sentinel-repair',
    prompt: 'read a.json and report the sentinel value',
    expect: 'sentinel-a',
    mode: 'repair',
    reads: [{ path: path.join(home, 'a.json'), token: 'sentinel-a' }],
  };
  const calls = [];
  const result = await produceTaskBenefit({
    home,
    taskId,
    task,
    candidateHost: 'return { name: "synthetic-policy", apply() {} };',
    improvement: 'context-policy',
    runs: 3,
    concurrency: 2,
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    model: 'scripted-pilot',
    cli: path.join(home, 'missing-dsh'),
    preflightRunner: PREFLIGHT_OK,
    sessionRunner: async (side, label) => {
      calls.push(`${side}:${label}`);
      return pairingRow({
        side,
        label,
        correct: true,
        taskReadsComplete: true,
        exercised: side === 'candidate',
        turns: 2,
        toolCalls: 1,
      });
    },
  });
  assert.equal(calls.length, 6);
  assert.equal(result.ok, true);
  assert.equal(result.artifact.complete, true);
  assert.equal(result.report.admission.ok, true);
  assert.equal(result.report.admission.basis, 'baseline-recovered');
  assert.equal(result.report.execution.executedSessions, 6);
  assert.equal(result.report.execution.skippedSessions, 0);
  const verdict = validateTaskBenefit(result.artifact, {
    hostSha256: result.artifact.candidateHostSha256,
    taskId,
    improvement: 'context-policy',
    applicability: result.artifact.host,
  });
  assert.equal(verdict.ok, true, verdict.issues.join('; '));
  assert.equal(verdict.benefit, false);
  assert.ok(verdict.artifact.issues.some((issue) => /did not reproduce/.test(issue)));
});
