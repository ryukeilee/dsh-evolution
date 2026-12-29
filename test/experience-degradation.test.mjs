// Non-error degradation observations (2026-11-18).
//
// The discovery side used to see only failures, so a read that silently
// truncated a long line was invisible even though real sessions paid an extra
// tool call to recover. These tests pin the classifier, the neutral fact family
// (it must not enter the failure denominator), the recovery cost projection,
// and the planner's loss-aware ranking.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';

import { openSharedExperience, experienceEventId } from '../lib/shared-experience.js';
import { apply as applyCollector, detectDegradation } from '../lib/experience-collector.js';
import { finalizeExperienceRecall } from '../lib/experience-recall.js';
import { planEvolutionCandidates } from '../lib/experience-plan.js';
import { withVerificationCall } from '../lib/verification-call.js';

// `planEvolutionCandidates()` refuses to read a clock: `now` is a required
// input, so this suite passes one explicit timestamp for every plan it builds
// instead of relying on the removed `Date.now()` fallback.
const PLANNER_NOW = Date.now();

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-degradation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const truncatedRead = {
  isError: false,
  value: { path: '/tmp/generated.json', offset: 1, lines: [{ number: 1, text: `${'x'.repeat(2000)}... (line truncated to 2000 chars)` }], totalLines: 1 },
};
const completeRead = {
  isError: false,
  value: { path: '/tmp/generated.json', offset: 1, lines: [{ number: 1, text: 'x'.repeat(3135) }], totalLines: 1 },
};

test('the collector classifies only a successful read that lost data', () => {
  assert.deepEqual(detectDegradation({ name: 'read' }, truncatedRead), { target: 'tool:read', kind: 'line-truncated', path: '/tmp/generated.json' });
  assert.equal(detectDegradation({ name: 'read' }, completeRead), null);
  assert.equal(detectDegradation({ name: 'bash' }, truncatedRead), null);
  assert.equal(detectDegradation({ name: 'read' }, { isError: true, error: { message: 'boom' } }), null);
  const capped = { isError: false, content: [{ type: 'text', text: '<content>1: x\n\n(Output capped. Showing lines 1-1. Use offset=2 to continue.)\n</content>' }] };
  assert.deepEqual(detectDegradation({ name: 'read' }, capped), { target: 'tool:read', kind: 'output-capped', path: null });
  const prose = { isError: false, content: [{ type: 'text', text: '<content>1: prose mentions (Output capped. Showing lines 1-1. Use offset=2 to continue.) but is not a footer\n</content>' }] };
  assert.equal(detectDegradation({ name: 'read' }, prose), null);
  const spoofed = { isError: false, content: [{ type: 'text', text: '<content>1: normal\n(Output capped. Showing lines 1-1. Use offset=2 to continue.) extra\n</content>' }] };
  assert.equal(detectDegradation({ name: 'read' }, spoofed), null);
});

test('verification roots cannot create or recover workflow losses on the same agent', async (t) => {
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, { dshHome: temporary(t) });
  await fiber.await();
  t.after(() => fiber.dispose());
  const agent = { id: 'shared-agent' };
  const emit = (name, callId, result, identity = {}) => app.emit('tools/result', { agent, name, callId, ...identity }, result);
  const error = { isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } };
  const success = { isError: false };
  const { promise: hold, resolve: release } = Promise.withResolvers();
  const { promise: started, resolve: start } = Promise.withResolvers();
  const probe = withVerificationCall(agent, 'verification-a', async () => {
    emit('read', 'verification-a', error);
    emit('read', 'inner-a', truncatedRead, { rootCallId: 'verification-a' });
    start();
    await hold;
    emit('grep', 'inner-recovery', success, { rootCallId: 'verification-a' });
    emit('read', undefined, error, { rootCallId: 'verification-a' });
  });
  await started;
  await assert.rejects(withVerificationCall(agent, 'verification-b', async () => {
    emit('read', 'inner-b', truncatedRead, { rootCallId: 'verification-b' });
    throw new Error('verification failed');
  }), /verification failed/);

  emit('read', 'ordinary-truncated', truncatedRead, { rootCallId: 'ordinary-ptc' });
  // A rejected batch releases its ID; normal results can omit root metadata.
  emit('grep', 'verification-b', error);
  release();
  await probe;
  emit('read', 'verification-a', completeRead);
  emit('read', undefined, { isError: false, content: [{
    type: 'text', text: '<content>1: x\n(Output capped. Showing lines 1-1. Use offset=2 to continue.)\n</content>',
  }] });
  emit('grep', 'ordinary-recovery-2', success);

  const store = app.get('evolutionExperience').store;
  // Two degradation facts, one ordinary grep failure and the bounded clean
  // success checkpoint written after that local failure episode.
  assert.equal(store.stats().events, 4);
  const { records } = store.discover();
  const losses = records.filter((row) => row.issueType === 'tool degradation');
  assert.deepEqual(losses.map((row) => [row.failureMode, row.occurrences, row.recoveryTool, row.metrics.recoverycalls.sum]), [
    ['line-truncated', 1, 'tool:read', 1],
    ['output-capped', 1, 'tool:grep', 1],
  ]);
  const failure = records.find((row) => row.failureCount > 0);
  assert.equal(failure.scope, 'tool grep');
  assert.equal(failure.metrics.attemptssincefailure.sum, 1);
  const plan = planEvolutionCandidates({ knowledge: records }, { now: PLANNER_NOW });
  assert.equal(plan.selected, null);
  assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read').occurrences, 2);
});

test('a degradation is a neutral fact with a measured recovery call', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  t.after(() => store.close());
  for (let index = 0; index < 3; index += 1) {
    store.recordDegradation({
      id: experienceEventId('degradation', index),
      target: 'tool:read',
      kind: 'line-truncated',
      recoveryTool: 'bash',
      recoveryCalls: 1,
    });
  }
  const discovered = store.discover();
  const row = discovered.records.find((record) => record.issueType === 'tool degradation');
  assert.ok(row, 'the degradation fact must be discoverable');
  assert.equal(row.failureCount, 0, 'a degradation is not a failure');
  assert.equal(row.successCount, 0, 'a degradation is not a resolution');
  assert.equal(row.occurrences, 3);
  assert.equal(row.failureMode, 'line-truncated');
  assert.equal(row.recoveryTool, 'tool:bash');
  assert.equal(row.metrics.recoverycalls.sum, 3);
  // The error path must still be a separate fact and denominator.
  store.recordFailure({ id: experienceEventId('failure', 1), type: 'tool/error', code: 'FS_NOT_FOUND', target: 'tool:read' });
  const after = store.discover();
  const errorRow = after.records.find((record) => record.failureCount > 0);
  assert.ok(errorRow, 'the error fact must survive next to the degradation');
});

test('finalizeExperienceRecall keeps degradation recovery evidence and failure window metrics', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  t.after(() => store.close());
  store.recordDegradation({
    id: experienceEventId('degradation-finalize', 0),
    target: 'tool:read',
    kind: 'line-truncated',
    recoveryTool: 'bash',
    recoveryCalls: 1,
  });
  store.recordFailure({
    id: experienceEventId('failure-finalize', 0),
    type: 'tool/error',
    code: 'FS_NOT_FOUND',
    target: 'tool:read',
    metrics: { attemptsSinceFailure: 3, successesSinceFailure: 1 },
  });
  const input = { target: 'tool:read' };
  const discovered = store.discover();
  const recalled = store.recall(input);
  const final = finalizeExperienceRecall(input, [recalled]);
  const lossSource = discovered.records.find((record) => record.issueType === 'tool degradation');
  const lossRecall = recalled.records.find((record) => record.issueType === 'tool degradation');
  const loss = final.failures.find((record) => record.issueType === 'tool degradation');
  assert.ok(lossSource && lossRecall && loss);
  assert.equal(loss.recoveryStatus, lossSource.recoveryStatus);
  assert.equal(loss.recoveryTool, lossSource.recoveryTool);
  assert.deepEqual(loss.metrics, lossSource.metrics);
  assert.equal(loss.recoveryStatus, lossRecall.recoveryStatus);
  assert.equal(loss.recoveryTool, lossRecall.recoveryTool);
  assert.deepEqual(loss.metrics, lossRecall.metrics);
  assert.equal(loss.recoveryTool, 'tool:bash');
  assert.equal(loss.metrics.recoverycalls.sum, 1);

  const failureSource = discovered.records.find((record) => record.failureCount > 0);
  const failure = final.failures.find((record) => record.failureCount > 0);
  assert.ok(failureSource && failure);
  assert.deepEqual(failure.metrics, failureSource.metrics);
  assert.equal(failure.metrics.attemptssincefailure.sum, 3);
  assert.equal(failure.metrics.successessincefailure.sum, 1);
});

test('the planner ranks a degradation by frequency, recovery cost and recoverability', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  t.after(() => store.close());
  for (let index = 0; index < 6; index += 1) {
    store.recordDegradation({
      id: experienceEventId('degradation-plan', index),
      target: 'tool:read',
      kind: 'line-truncated',
      recoveryTool: index < 4 ? 'bash' : 'run_code',
      recoveryCalls: 1,
    });
  }
  const planned = planEvolutionCandidates({ knowledge: store.discover().records, failureMemory: [] }, { now: PLANNER_NOW, minOccurrences: 3 });
  const candidate = planned.candidates.find((entry) => entry.problemKey === 'tool read');
  assert.ok(candidate, `no tool read candidate: ${JSON.stringify(planned)}`);
  assert.equal(candidate.attribution, 'classified');
  assert.deepEqual(candidate.loss.kinds, ['line-truncated']);
  assert.equal(candidate.loss.occurrences, 6);
  assert.equal(candidate.loss.recoveryCalls, 6);
  assert.equal(candidate.loss.averageRecoveryCalls, 1);
  assert.equal(candidate.loss.recoverable, true);
  // The canonical row keeps the most recent observed recovery path; the
  // per-event recovery count is the metric sum above.
  assert.ok(candidate.loss.recoveryTools.includes('run_code'));
  // The observed recovery path decides the capability *form*: a new tool would
  // require the model to abandon its bash/run_code fallback by choice.
  assert.equal(candidate.improvement, 'context-policy');
  assert.equal(candidate.hook, 'tools/post-execute');
  assert.equal(candidate.verificationKind, 'paired-real-session');
  assert.deepEqual(candidate.baselinePath, {
    kind: 'observed-recovery',
    lossKinds: ['line-truncated'],
    recoveryTools: ['run_code'],
    recoveryCalls: 6,
    recoveryCallsBasis: 'cumulative',
    recoveryToolBasis: 'recorded',
  });
  assert.match(candidate.improvementReason, /累计恢复调用 6 次/);
  assert.match(candidate.improvementReason, /run_code/);
  assert.match(candidate.whyCordisPlugin, /tools\/post-execute/);
  assert.doesNotMatch(candidate.whyCordisPlugin, /工具注册/);
  assert.deepEqual(candidate.benefitModel, { kind: 'workflow', metric: 'failureRate' });
  assert.ok(candidate.acceptanceMetrics.some((metric) => metric.name === 'recoveryCalls' && metric.direction === 'lower'));
  assert.ok(candidate.score > 0);
  // The loss-aware score must prefer the more expensive loss when frequency
  // and recency are equal.
  const withCost = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:costly', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
      occurrences: 3, failureCount: 0, successCount: 0, lastSeen: new Date().toISOString(),
      metrics: { recoverycalls: { sum: 9, count: 3 } }, recoveryTool: 'tool:bash',
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  const withNoCost = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:free', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
      occurrences: 3, failureCount: 0, successCount: 0, lastSeen: new Date().toISOString(),
      metrics: { recoverycalls: { sum: 0, count: 3 } }, recoveryTool: '',
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  assert.ok(withCost.candidates[0].score > withNoCost.candidates[0].score);
});

test('cumulative recovery calls are never attributed to one recorded recovery tool', () => {
  const planned = planEvolutionCandidates({
    knowledge: [
      {
        key: 'knowledge:bash-recoveries', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
        occurrences: 4, failureCount: 0, successCount: 0, lastSeen: '2026-11-20T00:00:00.000Z',
        metrics: { recoverycalls: { sum: 4, count: 4 } }, recoveryTool: 'tool:bash',
      },
      {
        key: 'knowledge:grep-recoveries', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
        occurrences: 2, failureCount: 0, successCount: 0, lastSeen: '2026-11-21T00:00:00.000Z',
        metrics: { recoverycalls: { sum: 2, count: 2 } }, recoveryTool: 'tool:grep',
      },
    ],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  const candidate = planned.candidates[0];
  assert.ok(candidate);
  assert.equal(candidate.improvement, 'context-policy');
  assert.equal(candidate.loss.recoveryCalls, 6);
  assert.deepEqual(candidate.baselinePath.recoveryTools, ['bash', 'grep']);
  assert.match(candidate.improvementReason, /累计恢复调用 6 次/);
  assert.match(candidate.improvementReason, /工具：bash\/grep/);
  assert.doesNotMatch(candidate.improvementReason, /grep 兜底 6 次/);
});

test('each loss kind keeps its own occurrence and recovery evidence', () => {
  const planned = planEvolutionCandidates({
    knowledge: [
      {
        key: 'knowledge:truncated', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
        occurrences: 5, failureCount: 0, successCount: 0, lastSeen: '2026-11-20T00:00:00.000Z',
        metrics: { recoverycalls: { sum: 5, count: 5 } }, recoveryTool: 'tool:bash',
      },
      {
        key: 'knowledge:capped-1', scope: 'tool read', issueType: 'tool degradation', failureMode: 'output-capped',
        occurrences: 2, failureCount: 0, successCount: 0, lastSeen: '2026-11-21T00:00:00.000Z',
        metrics: { recoverycalls: { sum: 2, count: 2 } }, recoveryTool: 'tool:run_code',
      },
      {
        key: 'knowledge:capped-2', scope: 'tool read', issueType: 'tool degradation', failureMode: 'output-capped',
        occurrences: 1, failureCount: 0, successCount: 0, lastSeen: '2026-11-22T00:00:00.000Z',
        metrics: { recoverycalls: { sum: 1, count: 1 } }, recoveryTool: 'tool:read',
      },
    ],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  const candidate = planned.candidates[0];
  assert.ok(candidate, JSON.stringify(planned.rejected));
  assert.deepEqual(candidate.loss.kinds.sort(), ['line-truncated', 'output-capped']);
  // The merged total stays available, but a consumer can now see that the
  // capped kind is a separate loss with its own (smaller) recovery cost.
  assert.equal(candidate.loss.occurrences, 8);
  const capped = candidate.loss.breakdown.find((row) => row.kind === 'output-capped');
  assert.deepEqual({ occurrences: capped.occurrences, recoveryCalls: capped.recoveryCalls },
    { occurrences: 3, recoveryCalls: 3 });
  // Reported in code-unit order, so the same rows describe the same tools in
  // every store rather than in the order the rows arrived.
  assert.deepEqual(capped.recoveryTools, ['read', 'run_code']);
  assert.equal(capped.firstSeen, '2026-11-21T00:00:00.000Z');
  assert.equal(capped.lastSeen, '2026-11-22T00:00:00.000Z');
  const truncated = candidate.loss.breakdown.find((row) => row.kind === 'line-truncated');
  assert.deepEqual({ occurrences: truncated.occurrences, recoveryCalls: truncated.recoveryCalls },
    { occurrences: 5, recoveryCalls: 5 });
  // The breakdown is ordered by its own occurrence count, not the record order.
  assert.deepEqual(candidate.loss.breakdown.map((row) => row.kind), ['line-truncated', 'output-capped']);
});

test('a degradation outside the tool hook scope keeps the tool form and its existing gate', () => {
  const planned = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:agent-loss', scope: 'agent session', issueType: 'tool degradation', failureMode: 'line-truncated',
      occurrences: 5, failureCount: 0, successCount: 0, lastSeen: new Date().toISOString(),
      metrics: { recoverycalls: { sum: 3, count: 5 } }, recoveryTool: 'tool:bash',
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  const candidate = planned.candidates[0];
  assert.ok(candidate);
  assert.equal(candidate.improvement, 'tool');
  assert.equal(candidate.hook, null);
  assert.equal(candidate.verificationKind, 'capability-probe');
  assert.equal(candidate.benefitModel, undefined);
  assert.match(candidate.whyCordisPlugin, /工具注册/);
  assert.doesNotMatch(candidate.whyCordisPlugin, /pre-step|post-execute/);

  const invalidTool = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:invalid-tool', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
      occurrences: 5, failureCount: 0, successCount: 0, lastSeen: new Date().toISOString(),
      metrics: { recoverycalls: { sum: 3, count: 5 } }, recoveryTool: 'free text with spaces',
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  assert.equal(invalidTool.candidates[0].improvement, 'tool');

  const failedRecovery = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:failed-recovery', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
      occurrences: 5, failureCount: 0, successCount: 0, lastSeen: new Date().toISOString(),
      metrics: { recoverycalls: { sum: 3, count: 5 } }, recoveryStatus: 'failed', recoveryTool: 'tool:timeout',
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  assert.equal(failedRecovery.candidates[0].improvement, 'tool');
  assert.equal(failedRecovery.candidates[0].baselinePath, null);

  const bareReason = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:bare-reason', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
      occurrences: 5, failureCount: 0, successCount: 0, lastSeen: new Date().toISOString(),
      metrics: { recoverycalls: { sum: 3, count: 5 } }, recoveryStatus: 'observed', recoveryTool: 'timeout',
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  assert.equal(bareReason.candidates[0].improvement, 'tool');
});

test('an ordinary capability failure still recommends a tool, not a policy hook', () => {
  const planned = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:missing-capability', scope: 'tool edge-cache',
      problem: 'official operation failure unknown tool not registered',
      failureCount: 5, occurrences: 5, lastSeen: new Date().toISOString(),
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  const candidate = planned.candidates[0];
  assert.ok(candidate);
  assert.equal(candidate.improvement, 'tool');
  assert.equal(candidate.hook, null);
  assert.equal(candidate.baselinePath, null);
  // The pre-existing workflow declaration still requires paired evidence.
  assert.deepEqual(candidate.benefitModel, { kind: 'workflow', metric: 'failureRate' });
  assert.equal(candidate.verificationKind, 'paired-real-session');
  assert.match(candidate.whyCordisPlugin, /官方 Cordis 工具注册/);
});

test('a loss without an observed recovery path is not promoted to a policy hook', () => {
  const planned = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:no-recovery', scope: 'tool read', issueType: 'tool degradation', failureMode: 'output-capped',
      occurrences: 5, failureCount: 0, successCount: 0, lastSeen: new Date().toISOString(),
      metrics: { recoverycalls: { sum: 0, count: 5 } },
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  const candidate = planned.candidates[0];
  assert.ok(candidate);
  assert.equal(candidate.loss.recoverable, false);
  assert.equal(candidate.improvement, 'tool');
  assert.equal(candidate.baselinePath, null);
});

test('a rare degradation stays rejected below the evidence floor', () => {
  const planned = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:rare', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
      occurrences: 2, failureCount: 0, successCount: 0, lastSeen: new Date().toISOString(),
      metrics: { recoverycalls: { sum: 2, count: 2 } },
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  assert.equal(planned.candidates.length, 0);
  assert.equal(planned.rejected[0].reason, 'insufficient-evidence');
});

test('an unrelated caller-input error does not discard a qualifying degradation', () => {
  const now = new Date().toISOString();
  const planned = planEvolutionCandidates({
    knowledge: [
      {
        key: 'knowledge:loss', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
        occurrences: 8, failureCount: 0, successCount: 0, lastSeen: now,
        metrics: { recoverycalls: { sum: 3, count: 8 } }, recoveryTool: 'tool:bash',
      },
      {
        key: 'knowledge:error', scope: 'tool read', problem: 'official operation failure fs not found',
        failureCount: 1, occurrences: 1, lastSeen: now,
      },
    ],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  const candidate = planned.candidates.find((entry) => entry.problemKey === 'tool read');
  assert.ok(candidate, `the degradation was discarded: ${JSON.stringify(planned.rejected)}`);
  assert.ok(candidate.loss);
  assert.notEqual(candidate.origin, 'caller-input');
  // The same caller-input signal without any degradation still stays rejected.
  const pureError = planEvolutionCandidates({
    knowledge: [{
      key: 'knowledge:patch', scope: 'tool apply patch', problem: 'official operation failure fs patch mismatch',
      failureCount: 5, occurrences: 5, lastSeen: now,
    }],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  assert.equal(pureError.candidates.length, 0);
});

test('a single degradation cannot borrow unrelated errors to cross the threshold', () => {
  const now = new Date().toISOString();
  const planned = planEvolutionCandidates({
    knowledge: [
      {
        key: 'knowledge:one-loss', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
        occurrences: 1, failureCount: 0, successCount: 0, lastSeen: now,
        metrics: { recoverycalls: { sum: 1, count: 1 } }, recoveryTool: 'tool:bash',
      },
      {
        key: 'knowledge:errors', scope: 'tool read', problem: 'official operation failure fs not found',
        failureCount: 8, occurrences: 8, lastSeen: now,
      },
    ],
    failureMemory: [],
  }, { now: PLANNER_NOW, minOccurrences: 3 });
  assert.equal(planned.candidates.length, 0);
  const rejected = planned.rejected.find((entry) => entry.problemKey === 'tool read');
  assert.ok(rejected);
  assert.equal(rejected.reason, 'caller-input');
});

test('a below-threshold degradation does not change an ordinary failure candidate', () => {
  const now = new Date().toISOString();
  const errors = [{
    key: 'knowledge:read-errors', scope: 'tool read', problem: 'official operation failure host operation failure',
    failureCount: 8, occurrences: 8, lastSeen: now,
  }];
  const truncation = {
    key: 'knowledge:one-truncation', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
    occurrences: 1, failureCount: 0, successCount: 0, lastSeen: now,
    metrics: { recoverycalls: { sum: 0, count: 1 } },
  };
  const withLoss = planEvolutionCandidates({ knowledge: [...errors, truncation], failureMemory: [] }, { now: PLANNER_NOW, minOccurrences: 3 });
  const without = planEvolutionCandidates({ knowledge: errors, failureMemory: [] }, { now: PLANNER_NOW, minOccurrences: 3 });
  const candidate = withLoss.candidates.find((entry) => entry.problemKey === 'tool read');
  assert.ok(candidate);
  assert.equal(candidate.loss, null);
  assert.equal(candidate.attribution, 'unattributed');
  assert.equal(candidate.benefitModel, undefined);
  assert.equal(candidate.score, without.candidates.find((entry) => entry.problemKey === 'tool read').score);
});

test('a below-threshold degradation does not refresh recency or reopen a resolved target', () => {
  const now = Date.parse('2026-11-18T00:00:00Z');
  const errors = [{
    key: 'knowledge:read-errors', scope: 'tool read', problem: 'official operation failure host operation failure',
    failureCount: 8, occurrences: 8, lastSeen: '2026-11-08T00:00:00.000Z',
  }];
  const truncation = {
    key: 'knowledge:one-truncation', scope: 'tool read', issueType: 'tool degradation', failureMode: 'line-truncated',
    occurrences: 1, failureCount: 0, successCount: 0, lastSeen: '2026-11-17T00:00:00.000Z',
    metrics: { recoverycalls: { sum: 0, count: 1 } },
    evidenceRefs: ['observations:deadbeef'], regressionCount: 2,
  };
  const withLoss = planEvolutionCandidates({ knowledge: [...errors, truncation], failureMemory: [] }, { minOccurrences: 3, now });
  const without = planEvolutionCandidates({ knowledge: errors, failureMemory: [] }, { minOccurrences: 3, now });
  const candidate = withLoss.candidates.find((entry) => entry.problemKey === 'tool read');
  const baseline = without.candidates.find((entry) => entry.problemKey === 'tool read');
  assert.equal(candidate.score, baseline.score, 'a below-threshold loss must not refresh the error score');
  assert.equal(candidate.lastSeen, baseline.lastSeen);
  assert.deepEqual(candidate.evidenceRefs, baseline.evidenceRefs, 'a below-threshold loss must not add evidence');
  assert.equal(candidate.regressionCount, baseline.regressionCount, 'a below-threshold loss must not add regressions');

  const resolved = planEvolutionCandidates({
    knowledge: [
      { key: 'knowledge:error', scope: 'tool read', problem: 'official operation failure host operation failure', failureCount: 8, occurrences: 8, lastSeen: '2026-11-01T00:00:00.000Z' },
      { key: 'knowledge:resolved', scope: 'tool read', successCount: 1, occurrences: 1, lastSeen: '2026-11-05T00:00:00.000Z' },
      { ...truncation, lastSeen: '2026-11-10T00:00:00.000Z' },
    ],
    failureMemory: [],
  }, { minOccurrences: 3, now });
  assert.equal(resolved.candidates.some((entry) => entry.problemKey === 'tool read'), false, 'the loss reopened a resolved target');
  assert.equal(resolved.rejected.find((entry) => entry.problemKey === 'tool read')?.reason, 'already-resolved');
});

test('the mounted collector defers a degradation to the next call and flushes it at turn end', async (t) => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { apply: applyCollector } = await import('../lib/experience-collector.js');
  const root = temporary(t);
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, { dshHome: root });
  await fiber.await();
  try {
    const agent = { id: 'degradation-agent' };
    app.emit('tools/result', { callId: 'read-1', name: 'read', agent }, truncatedRead);
    app.emit('tools/result', { callId: 'bash-1', name: 'bash', agent }, { isError: false, value: { exitCode: 0 } });
    app.emit('tools/result', { callId: 'read-2', name: 'read', agent }, truncatedRead);
    app.emit('agent/turn-stopping', { agent });
    const store = app.get('evolutionExperience').store;
    // Both events share the same degradation identity, so the canonical row
    // counts both occurrences; the metric carries the one observed recovery
    // call while the projected recovery path stays the latest observed one.
    const rows = store.discover().records.filter((record) => record.issueType === 'tool degradation');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].occurrences, 2);
    assert.equal(rows[0].recoveryTool, 'tool:bash');
    assert.equal(rows[0].metrics.recoverycalls.sum, 1);
  } finally {
    await fiber.dispose();
  }
});

test('recovery cost counts one successful associated call, not a failure or another file', async (t) => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { apply: applyCollector } = await import('../lib/experience-collector.js');
  const root = temporary(t);
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, { dshHome: root });
  await fiber.await();
  try {
    const agent = { id: 'recovery-agent' };
    app.emit('tools/result', { callId: 'read-a', name: 'read', agent }, {
      isError: false,
      value: { path: '/tmp/a.json', offset: 1, lines: [{ number: 1, text: 'x'.repeat(2000) + '... (line truncated to 2000 chars)' }], totalLines: 1 },
    });
    app.emit('tools/result', { callId: 'bash-failed', name: 'bash', agent }, { isError: true, error: { message: 'failed' } });
    app.emit('tools/result', { callId: 'read-b', name: 'read', agent }, {
      isError: false,
      value: { path: '/tmp/b.json', offset: 1, lines: [{ number: 1, text: 'x'.repeat(2000) + '... (line truncated to 2000 chars)' }], totalLines: 1 },
    });
    app.emit('tools/result', { callId: 'read-c', name: 'read', agent }, {
      isError: false,
      value: { path: '/tmp/c.json', offset: 1, lines: [{ number: 1, text: 'short' }], totalLines: 1 },
    });
    app.emit('tools/result', { callId: 'bash-nonzero', name: 'bash', agent }, { isError: false, value: { exitCode: 1 } });
    app.emit('tools/result', { callId: 'bash-ok', name: 'bash', agent }, { isError: false, value: { exitCode: 0 } });
    app.emit('agent/turn-stopping', { agent });
    const rows = app.get('evolutionExperience').store.discover().records.filter((record) => record.issueType === 'tool degradation');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].occurrences, 2);
    assert.equal(rows[0].metrics.recoverycalls.sum, 1, 'the failed call and the other-file read are not recoveries');
    assert.equal(rows[0].recoveryTool, 'tool:bash');
  } finally {
    await fiber.dispose();
  }
});

test('a bash that exits non-zero does not settle a pending degradation', async (t) => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { apply: applyCollector } = await import('../lib/experience-collector.js');
  const root = temporary(t);
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, { dshHome: root });
  await fiber.await();
  try {
    const agent = { id: 'nonzero-agent' };
    app.emit('tools/result', { callId: 'read-1', name: 'read', agent }, {
      isError: false,
      value: { path: '/tmp/a.json', offset: 1, lines: [{ number: 1, text: 'x'.repeat(2000) + '... (line truncated to 2000 chars)' }], totalLines: 1 },
    });
    app.emit('tools/result', { callId: 'bash-1', name: 'bash', agent }, { isError: false, value: { exitCode: 1 } });
    app.emit('agent/turn-stopping', { agent });
    const [row] = app.get('evolutionExperience').store.discover().records.filter((record) => record.issueType === 'tool degradation');
    assert.equal(row.metrics.recoverycalls.sum, 0, 'a non-zero foreground exit is not a recovery');
    assert.equal(row.recoveryTool, '');
  } finally {
    await fiber.dispose();
  }
});

test('PTC envelopes and unrelated roots do not claim read recovery', async (t) => {
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, { dshHome: temporary(t) });
  await fiber.await();
  try {
    const agent = { id: 'ptc-agent' };
    const emit = (name, callId, rootCallId, result) =>
      app.emit('tools/result', { agent, name, callId, rootCallId }, result);
    const store = app.get('evolutionExperience').store;
    emit('read', 'ptc-read', 'ptc-root', truncatedRead);
    emit('run_code', 'ptc-root', undefined, { isError: false });
    emit('bash', 'unrelated-bash', 'other-root', { isError: false, value: { exitCode: 0 } });
    emit('run_code', 'other-root', undefined, { isError: false });
    assert.equal(store.stats().events, 0);
    app.emit('agent/turn-stopping', { agent });
    const [unrecovered] = store.discover().records;
    assert.equal(unrecovered.occurrences, 1);
    assert.equal(unrecovered.metrics.recoverycalls.sum, 0);
    assert.equal(unrecovered.recoveryTool, '');

    emit('read', 'second-read', 'second-root', truncatedRead);
    emit('bash', 'fallback-bash', 'second-root', { isError: false, value: { exitCode: 0 } });
    emit('run_code', 'second-root', undefined, { isError: false });
    app.emit('agent/turn-stopping', { agent });
    const [recovered] = store.discover().records;
    assert.equal(recovered.occurrences, 2);
    assert.equal(recovered.metrics.recoverycalls.sum, 1);
    assert.equal(recovered.recoveryTool, 'tool:bash');
  } finally {
    await fiber.dispose();
  }
});

test('a successful re-read of the same path is an associated recovery', async (t) => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { apply: applyCollector } = await import('../lib/experience-collector.js');
  const root = temporary(t);
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, { dshHome: root });
  await fiber.await();
  try {
    const agent = { id: 'reread-agent' };
    app.emit('tools/result', { callId: 'read-1', name: 'read', agent }, {
      isError: false,
      value: { path: '/tmp/a.json', offset: 1, lines: [{ number: 1, text: 'x'.repeat(2000) + '... (line truncated to 2000 chars)' }], totalLines: 1 },
    });
    app.emit('tools/result', { callId: 'read-2', name: 'read', agent }, {
      isError: false,
      value: { path: '/tmp/a.json', offset: 1, lines: [{ number: 1, text: 'complete line' }], totalLines: 1 },
    });
    app.emit('agent/turn-stopping', { agent });
    const [row] = app.get('evolutionExperience').store.discover().records.filter((record) => record.issueType === 'tool degradation');
    assert.equal(row.occurrences, 1);
    assert.equal(row.metrics.recoverycalls.sum, 1);
    assert.equal(row.recoveryTool, 'tool:read');
  } finally {
    await fiber.dispose();
  }
});

// ---------------------------------------------------------------------------
// Scoped success facts resolve only the loss kinds they verified
// ---------------------------------------------------------------------------

const SCOPED_VERSIONS = Object.freeze({ dsh: '3.1.0', cordis: '0.2.5', evolution: '0.2.3' });

function seedTwoLossKinds(store) {
  for (let index = 0; index < 5; index += 1) {
    store.recordDegradation({
      id: experienceEventId('scoped-line', index),
      target: 'tool:read',
      kind: 'line-truncated',
      recoveryTool: 'bash',
      recoveryCalls: 1,
    });
  }
  for (let index = 0; index < 3; index += 1) {
    store.recordDegradation({
      id: experienceEventId('scoped-capped', index),
      target: 'tool:read',
      kind: 'output-capped',
      recoveryTool: 'run_code',
      recoveryCalls: 1,
    });
  }
}

function planToolRead(store, versions = SCOPED_VERSIONS, now = Date.now() + 60_000) {
  return planEvolutionCandidates({ knowledge: store.discover({ window: 500 }).records, failureMemory: [], versions }, {
    now,
    minOccurrences: 3,
  });
}

function toolReadCandidate(plan) {
  return plan.candidates.find((candidate) => candidate.problemKey === 'tool read') ?? null;
}

test('a scoped adopted conclusion resolves only its verified loss kind (store roundtrip)', (t) => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  seedTwoLossKinds(store);
  const before = toolReadCandidate(planToolRead(store));
  assert.ok(before);
  assert.deepEqual(before.loss.breakdown.map((row) => row.kind).sort(), ['line-truncated', 'output-capped']);
  assert.equal(before.loss.occurrences, 8);

  const firstSuccessAt = new Date(Date.now() + 30_000).toISOString();
  store.recordConclusion({
    experimentId: 'exp-scoped-line',
    target: 'tool:read',
    strategy: 'complete the truncated line',
    strategyFingerprint: 'abcdef0123456789',
    rootCause: '',
    failureMode: '',
    decision: 'adopted',
    applicability: SCOPED_VERSIONS,
    verifiedLossKinds: ['line-truncated'],
    occurredAt: firstSuccessAt,
  }, 'scoped-origin');
  const afterLine = toolReadCandidate(planToolRead(store));
  assert.ok(afterLine, 'output-capped must remain a candidate when only line-truncated was verified');
  assert.deepEqual(afterLine.loss.kinds, ['output-capped']);
  assert.equal(afterLine.loss.occurrences, 3);
  assert.equal(afterLine.loss.recoveryCalls, 3);
  assert.deepEqual(afterLine.loss.breakdown.map((row) => row.kind), ['output-capped']);
  assert.equal(afterLine.failureModes.includes('line-truncated'), false);

  // A capped loss happening again grows/reopens only capped; the resolved line
  // kind stays resolved.
  store.recordDegradation({
    id: experienceEventId('scoped-capped-reopen', 0),
    target: 'tool:read',
    kind: 'output-capped',
    recoveryTool: 'run_code',
    recoveryCalls: 1,
  });
  const afterRecurrence = toolReadCandidate(planToolRead(store));
  assert.ok(afterRecurrence);
  assert.deepEqual(afterRecurrence.loss.kinds, ['output-capped']);
  assert.equal(afterRecurrence.loss.occurrences, 4);
  assert.equal(afterRecurrence.loss.recoveryCalls, 4);

  // Verifying the second kind closes the target: all declared kinds resolved.
  store.recordConclusion({
    experimentId: 'exp-scoped-capped',
    target: 'tool:read',
    strategy: 'complete the capped output',
    strategyFingerprint: 'abcdef0123456790',
    rootCause: '',
    failureMode: '',
    decision: 'adopted',
    applicability: SCOPED_VERSIONS,
    verifiedLossKinds: ['output-capped'],
    occurredAt: new Date(Date.now() + 40_000).toISOString(),
  }, 'scoped-origin');
  const resolved = planToolRead(store);
  assert.equal(resolved.candidates.some((candidate) => candidate.problemKey === 'tool read'), false);
  assert.equal(resolved.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');

  // A success fact for another version triple cannot close this version's kinds.
  const otherVersion = planToolRead(store, { ...SCOPED_VERSIONS, dsh: '9.9.9' });
  const otherCandidate = toolReadCandidate(otherVersion);
  assert.ok(otherCandidate, 'another version keeps the target open');
  assert.deepEqual(otherCandidate.loss.kinds.sort(), ['line-truncated', 'output-capped']);
  assert.equal(otherCandidate.loss.occurrences, 9);
});

test('a scoped canary-passed promotion fact resolves only its verified loss kind (store roundtrip)', (t) => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  seedTwoLossKinds(store);
  const firstAt = new Date(Date.now() + 30_000).toISOString();
  const first = store.recordEvolution({
    eventType: 'canary-passed',
    eventId: 'scoped-canary-line',
    target: 'tool:read',
    applicability: SCOPED_VERSIONS,
    verifiedLossKinds: ['line-truncated'],
    audit: { at: firstAt },
  }, 'scoped-origin', { sequence: 1, writer: 'scoped-writer' });
  assert.equal(first.committed, true);
  const afterLine = toolReadCandidate(planToolRead(store));
  assert.ok(afterLine, 'output-capped must stay open after a line-scoped canary success');
  assert.deepEqual(afterLine.loss.kinds, ['output-capped']);
  assert.equal(afterLine.loss.occurrences, 3);

  store.recordDegradation({
    id: experienceEventId('scoped-canary-capped-reopen', 0),
    target: 'tool:read',
    kind: 'output-capped',
    recoveryTool: 'run_code',
    recoveryCalls: 1,
  });
  const reopened = toolReadCandidate(planToolRead(store));
  assert.ok(reopened);
  assert.deepEqual(reopened.loss.kinds, ['output-capped']);
  assert.equal(reopened.loss.occurrences, 4);

  const second = store.recordEvolution({
    eventType: 'canary-passed',
    eventId: 'scoped-canary-capped',
    target: 'tool:read',
    applicability: SCOPED_VERSIONS,
    verifiedLossKinds: ['output-capped'],
    audit: { at: new Date(Date.now() + 40_000).toISOString() },
  }, 'scoped-origin', { sequence: 2, writer: 'scoped-writer' });
  assert.equal(second.committed, true);
  const resolved = planToolRead(store);
  assert.equal(resolved.candidates.some((candidate) => candidate.problemKey === 'tool read'), false);
  assert.equal(resolved.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');

  const other = toolReadCandidate(planToolRead(store, { ...SCOPED_VERSIONS, cordis: '9.9.9' }));
  assert.ok(other);
  assert.deepEqual(other.loss.kinds.sort(), ['line-truncated', 'output-capped']);
  assert.equal(other.loss.occurrences, 9);
});

test('an older unscoped success backfilled after a scoped success keeps the newer verification scope', (t) => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  seedTwoLossKinds(store);
  const newerAt = new Date(Date.now() + 30_000).toISOString();
  store.recordConclusion({
    experimentId: 'exp-backfill-newer-scoped',
    target: 'tool:read',
    strategy: 'complete the truncated line',
    strategyFingerprint: 'abcdef0123456789',
    rootCause: '',
    failureMode: '',
    decision: 'adopted',
    applicability: SCOPED_VERSIONS,
    verifiedLossKinds: ['line-truncated'],
    occurredAt: newerAt,
  }, 'backfill-origin');
  assert.deepEqual(toolReadCandidate(planToolRead(store)).loss.kinds, ['output-capped']);

  // A late-arriving older success for the same canonical consequence must not
  // clear or widen the newer scoped verification.
  store.recordConclusion({
    experimentId: 'exp-backfill-older-unscoped',
    target: 'tool:read',
    strategy: 'complete the truncated line',
    strategyFingerprint: 'abcdef0123456789',
    rootCause: '',
    failureMode: '',
    decision: 'adopted',
    applicability: SCOPED_VERSIONS,
    occurredAt: new Date(Date.now() - 60_000).toISOString(),
  }, 'backfill-origin');
  const row = store.discover({ window: 500 }).records.find((record) => record.issueType === 'experiment-conclusion');
  assert.deepEqual(row.verifiedLossKinds, ['line-truncated'], 'the newer scoped verification survives the older backfill');
  assert.equal(row.verifiedLossScopes?.[0]?.at, newerAt);
  const candidate = toolReadCandidate(planToolRead(store));
  assert.ok(candidate, 'output-capped must remain open after the older unscoped backfill');
  assert.deepEqual(candidate.loss.kinds, ['output-capped']);
});

test('an older scoped success backfilled after a newer one keeps the newer verification time', (t) => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  seedTwoLossKinds(store);
  const newerAt = new Date(Date.now() + 30_000).toISOString();
  const olderAt = new Date(Date.now() - 60_000).toISOString();
  const conclusion = (experimentId, occurredAt) => ({
    experimentId,
    target: 'tool:read',
    strategy: 'complete the truncated line',
    strategyFingerprint: 'abcdef0123456789',
    rootCause: '',
    failureMode: '',
    decision: 'adopted',
    applicability: SCOPED_VERSIONS,
    verifiedLossKinds: ['line-truncated'],
    occurredAt,
  });
  store.recordConclusion(conclusion('exp-backfill-newer', newerAt), 'backfill-origin');
  store.recordConclusion(conclusion('exp-backfill-older', olderAt), 'backfill-origin');
  const row = store.discover({ window: 500 }).records.find((record) => record.issueType === 'experiment-conclusion');
  assert.equal(row.verifiedLossScopes?.length, 1, 'the same scope stays one canonical verification entry');
  assert.equal(row.verifiedLossScopes[0].at, newerAt, 'the older backfill cannot downgrade the verification timestamp');
  const candidate = toolReadCandidate(planToolRead(store));
  assert.ok(candidate);
  assert.deepEqual(candidate.loss.kinds, ['output-capped'], 'line-truncated stays resolved by the newer verification');
});

test('scoped success validation refuses invalid kinds and legacy rows keep no new fields', (t) => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  seedTwoLossKinds(store);
  const base = {
    experimentId: 'exp-scoped-invalid',
    target: 'tool:read',
    strategy: 'bad scope',
    strategyFingerprint: 'abcdef0123456789',
    decision: 'adopted',
    applicability: SCOPED_VERSIONS,
    occurredAt: new Date(Date.now() + 30_000).toISOString(),
  };
  assert.throws(() => store.recordConclusion({ ...base, verifiedLossKinds: ['Line Truncated'] }, 'scope'), /E_EXPERIENCE_CONCLUSION_LOSS_KINDS/);
  assert.throws(() => store.recordConclusion({ ...base, verifiedLossKinds: [] }, 'scope'), /E_EXPERIENCE_CONCLUSION_LOSS_KINDS/);
  assert.throws(() => store.recordConclusion({ ...base, verifiedLossKinds: Array.from({ length: 9 }, (_, index) => `kind-${index}`) }, 'scope'), /E_EXPERIENCE_CONCLUSION_LOSS_KINDS/);
  const ignored = store.recordEvolution({
    eventType: 'canary-passed', eventId: 'scoped-invalid', target: 'tool:read',
    applicability: SCOPED_VERSIONS, verifiedLossKinds: ['not a kind'], audit: { at: new Date().toISOString() },
  }, 'scope', { sequence: 1, writer: 'w' });
  assert.deepEqual(ignored, { ignored: true, reason: 'invalid-verification-scope' });

  // A legacy success row without scope stores no scope fields and still
  // resolves the whole target through the old contract.
  store.recordConclusion({
    experimentId: 'exp-legacy-success', target: 'tool:read', strategy: 'legacy fix',
    strategyFingerprint: 'fedcba9876543210', decision: 'adopted', applicability: SCOPED_VERSIONS,
    occurredAt: new Date(Date.now() + 50_000).toISOString(),
  }, 'scope');
  const conclusionRows = store.discover({ window: 500 }).records.filter((row) =>
    row.issueType === 'experiment-conclusion');
  assert.equal(conclusionRows.length, 1);
  assert.equal(Object.hasOwn(conclusionRows[0], 'verifiedLossKinds'), false);
  assert.equal(Object.hasOwn(conclusionRows[0], 'verifiedLossScopes'), false);
  assert.equal(Object.hasOwn(conclusionRows[0], 'applicability'), false);
  // An unscoped legacy adopted conclusion keeps its whole-target resolution
  // only while no qualifying loss remains unresolved. Both seeded loss kinds
  // still qualify, so the target stays actionable instead of being masked.
  const stillOpen = toolReadCandidate(planToolRead(store));
  assert.ok(stillOpen, 'an unscoped adopted conclusion cannot mask qualifying unresolved loss kinds');
  assert.deepEqual(stillOpen.loss.kinds.sort(), ['line-truncated', 'output-capped']);
});

test('a re-read settles only its own path and keeps the other loss pending', async (t) => {
  const { Context } = await import('@deepseek-ai/cordis');
  const { apply: applyCollector } = await import('../lib/experience-collector.js');
  const root = temporary(t);
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, { dshHome: root });
  await fiber.await();
  try {
    const agent = { id: 'paths-agent' };
    const truncated = (path) => ({ isError: false, value: { path, offset: 1, lines: [{ number: 1, text: 'x'.repeat(2000) + '... (line truncated to 2000 chars)' }], totalLines: 1 } });
    app.emit('tools/result', { callId: 'read-a', name: 'read', agent }, truncated('/tmp/a.json'));
    app.emit('tools/result', { callId: 'read-b', name: 'read', agent }, truncated('/tmp/b.json'));
    app.emit('tools/result', { callId: 'read-b2', name: 'read', agent }, { isError: false, value: { path: '/tmp/b.json', offset: 1, lines: [{ number: 1, text: 'complete b' }], totalLines: 1 } });
    app.emit('agent/turn-stopping', { agent });
    const [row] = app.get('evolutionExperience').store.discover().records.filter((record) => record.issueType === 'tool degradation');
    assert.equal(row.occurrences, 2);
    assert.equal(row.metrics.recoverycalls.sum, 1, 'only the matching path is settled; A stays unrecovered');
    assert.equal(row.recoveryTool, 'tool:read');
  } finally {
    await fiber.dispose();
  }
});
