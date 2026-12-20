// A tool failure can be followed by a long run of successes. Before this fix
// those successes lived only in the collector's in-process LRU, so the shared
// store kept `attempts=5, successes=0` and the planner reported a 100% observed
// failure rate for a target that had already recovered. The collector now writes
// one bounded `tool/recovery` success fact after five consecutive clean successes
// in a failure episode, giving the planner a durable resolution.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import test, { mock } from 'node:test';
import { Context } from '@deepseek-ai/cordis';

import { apply as applyCollector } from '../lib/experience-collector.js';
import { planEvolutionCandidates } from '../lib/experience-plan.js';
import {
  experienceEventId, openSharedExperience,
  TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_NAME,
  TOOL_SCOPE_INDEX_SQL, TOOL_SCOPE_IRREGULAR_INDEX_SQL,
} from '../lib/shared-experience.js';
import { installToolScopeIndexes } from '../lib/shared-experience-migration.js';
import { normalizeKnowledgeEvent, mergeKnowledgeEntry } from '../lib/dockyard-domain/knowledge.js';

// `planEvolutionCandidates()` refuses to read a clock: `now` is a required
// input, so this suite passes one explicit timestamp for every plan it builds
// instead of relying on the removed `Date.now()` fallback.
const PLANNER_NOW = Date.now();

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function mounted(t) {
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, { dshHome: temporary(t) });
  await fiber.await();
  t.after(async () => { await fiber.dispose(); });
  return app;
}

// Manually disposed collector for close/remount scenarios on one shared store.
async function openCollectorAt(root) {
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, {
    dshHome: path.join(root, 'home'),
    experienceRoot: path.join(root, 'shared-experience'),
  });
  await fiber.await();
  return { app, fiber, store: app.get('evolutionExperience').store };
}

// Two real collector instances, each with its own SQLite connection, sharing
// one temporary experience database: the cross-instance recovery boundary.
async function mountedAt(t, root) {
  const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(applyCollector, {
    dshHome: path.join(root, 'home'),
    experienceRoot: path.join(root, 'shared-experience'),
  });
  await fiber.await();
  t.after(async () => { await fiber.dispose(); });
  return { app, store: app.get('evolutionExperience').store };
}

const RECOVERY_STORE_VARIANTS = Object.freeze([
  Object.freeze({ label: 'schema2-indexed', schema: 2, indexed: true }),
  Object.freeze({ label: 'schema2-unindexed', schema: 2, indexed: false }),
  Object.freeze({ label: 'schema1-indexed', schema: 1, indexed: true }),
  Object.freeze({ label: 'schema1-unindexed', schema: 1, indexed: false }),
]);

async function prepareRecoveryStore(root, variant) {
  const experienceRoot = path.join(root, 'shared-experience');
  if (variant.schema === 1) {
    const { openSharedExperienceV1Baseline } = await import('./fixtures/shared-experience-v1.js');
    const seed = openSharedExperienceV1Baseline(experienceRoot);
    seed.close();
  } else {
    const store = openSharedExperience(experienceRoot);
    store.close();
  }
  if (variant.indexed && variant.schema === 1) {
    installToolScopeIndexes(experienceRoot);
  } else if (!variant.indexed) {
    const db = new DatabaseSync(path.join(experienceRoot, 'experience.sqlite'));
    try {
      db.exec(`DROP INDEX IF EXISTS ${TOOL_SCOPE_INDEX_NAME}; DROP INDEX IF EXISTS ${TOOL_SCOPE_IRREGULAR_INDEX_NAME};`);
    } finally { db.close(); }
  }
}

async function withRecoveryPair(t, variant, fn) {
  const root = temporary(t);
  await prepareRecoveryStore(root, variant);
  const a = await openCollectorAt(root);
  const b = await openCollectorAt(root);
  try {
    assert.equal(a.store.schemaVersion, variant.schema, `${variant.label}: schema mismatch`);
    return await fn({ a, b });
  } finally {
    await a.fiber.dispose();
    await b.fiber.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Insert one failure event through the same on-disk schema contract as
// recordFailure(), so a test can commit a newer failure while another writer
// is waiting for the SQLite write lock.
function insertFailureRaw(db, id, { code = 'CODE_RUN_FAILED', target = 'tool:read' } = {}) {
  const base = {
    type: 'tool/error', code, componentId: target, severity: 'error', status: 'failed',
    message: `Official operation failed (${code})`,
  };
  const contentDigest = createHash('sha256').update(JSON.stringify(base)).digest('hex');
  const normalized = normalizeKnowledgeEvent({ ...base, eventId: id }, { sourceCollection: 'observations' });
  const previous = db.prepare('SELECT body FROM knowledge WHERE key=?').get(normalized.knowledgeKey);
  const next = mergeKnowledgeEntry(previous ? JSON.parse(previous.body) : null, normalized);
  db.prepare('INSERT INTO events VALUES (?,?)').run(Buffer.from(id, 'hex'), Buffer.from(contentDigest, 'hex'));
  db.exec('UPDATE clock SET value=value+1');
  db.prepare('INSERT INTO knowledge VALUES (?,?,(SELECT value FROM clock)) ON CONFLICT(key) DO UPDATE SET body=excluded.body, revision=excluded.revision')
    .run(normalized.knowledgeKey, JSON.stringify(next));
}

const failed = (code = 'CODE_RUN_FAILED') => ({ isError: true, error: { message: 'failed', info: { code } } });
const succeeded = () => ({ isError: false });
const truncatedRead = () => ({
  isError: false,
  value: { path: '/tmp/truncated.json', offset: 1, lines: [{ number: 1, text: `${'x'.repeat(2000)}... (line truncated to 2000 chars)` }], totalLines: 1 },
});

function emitRun(app, agent, prefix, failures, successes) {
  for (let index = 0; index < failures; index += 1) {
    app.emit('tools/result', { agent, name: 'read', callId: `${prefix}-fail-${index}` }, failed());
  }
  for (let index = 0; index < successes; index += 1) {
    app.emit('tools/result', { agent, name: 'read', callId: `${prefix}-ok-${index}` }, succeeded());
  }
}

// The official bash tool reports a non-zero foreground exit with isError:false.
// Those receipts are failures, not clean successes, even though the host calls
// them results.
const bashExited = (exitCode) => ({ isError: false, value: { exitCode } });

function emitBashRun(app, agent, prefix, failures, exits) {
  for (let index = 0; index < failures; index += 1) {
    app.emit('tools/result', { agent, name: 'bash', callId: `${prefix}-fail-${index}` }, failed());
  }
  for (let index = 0; index < exits; index += 1) {
    app.emit('tools/result', { agent, name: 'bash', callId: `${prefix}-exit-${index}` }, bashExited(1));
  }
}

const recoveryRows = (records) => records.filter((row) => row.issueType === 'tool recovery');

// Pin the projected timestamps so a recovery fact is strictly newer than every
// failure/loss row. Real host events can share one millisecond, which is a
// separate (timing) question from the S2 loss-vs-recovery question.
const pinRecoveryLater = (records) => records.map((row) => ({
  ...row,
  lastSeen: row.issueType === 'tool recovery'
    ? '2026-11-10T00:00:00.000Z'
    : '2026-11-01T00:00:00.000Z',
}));

test('five failures then five successes write a recovery fact and resolve the target', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const app = await mounted(t);
    const agent = { id: 'recovery-five' };
    emitRun(app, agent, 'five', 5, 5);
    // A recovery in the failure's own millisecond is never written; the next
    // clean success in a later millisecond commits the same episode.
    mock.timers.setTime(t0 + 1000);
    app.emit('tools/result', { agent, name: 'read', callId: 'five-later' }, succeeded());
    const store = app.get('evolutionExperience').store;
    const records = store.discover().records;
    const [recovery] = recoveryRows(records);
    assert.ok(recovery, 'a recovery fact must be discoverable after five successes');
    assert.equal(recovery.scope, 'tool read');
    assert.equal(recovery.failureCount, 0, 'a recovery is not a failure');
    assert.ok(recovery.successCount >= 1, 'a recovery is a success');
    const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(plan.selected, null, 'the recovered target must not be selected');
    const rejected = plan.rejected.find((row) => row.problemKey === 'tool read');
    assert.ok(rejected, `tool read should be rejected, got ${JSON.stringify(plan)}`);
    assert.equal(rejected.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});

test('four successes stay in the window and keep the target a candidate', async (t) => {
  const app = await mounted(t);
  const agent = { id: 'recovery-four' };
  emitRun(app, agent, 'four', 5, 4);
  const records = app.get('evolutionExperience').store.discover().records;
  assert.equal(recoveryRows(records).length, 0, 'below the threshold no recovery fact is written');
  const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
  const candidate = plan.candidates.find((row) => row.problemKey === 'tool read');
  assert.ok(candidate, `tool read should still be a candidate: ${JSON.stringify(plan)}`);
});

test('four clean successes plus one truncated success do not write a recovery fact', async (t) => {
  const app = await mounted(t);
  const agent = { id: 'recovery-clean-only' };
  emitRun(app, agent, 'clean', 5, 4);
  app.emit('tools/result', { agent, name: 'read', callId: 'clean-truncated' }, truncatedRead());
  const records = app.get('evolutionExperience').store.discover().records;
  assert.equal(recoveryRows(records).length, 0, 'a degraded success does not count toward recovery');
  const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
  assert.ok(plan.candidates.some((row) => row.problemKey === 'tool read'),
    `tool read should still be a candidate: ${JSON.stringify(plan)}`);
});

test('a new failure reopens the target and a second episode writes a second recovery fact', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const app = await mounted(t);
    const agent = { id: 'recovery-twice' };
    emitRun(app, agent, 'episode-1', 5, 5);
    mock.timers.setTime(t0 + 1000);
    app.emit('tools/result', { agent, name: 'read', callId: 'episode-1-later' }, succeeded());
    const store = app.get('evolutionExperience').store;
    const afterFirst = store.stats().events;
    assert.deepEqual(recoveryRows(store.discover().records).map((row) => row.successCount), [1]);

    mock.timers.setTime(t0 + 2000);
    emitRun(app, agent, 'episode-2', 5, 0);
    const reopened = planEvolutionCandidates({ knowledge: store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.ok(reopened.candidates.some((row) => row.problemKey === 'tool read'),
      `a fresh failure must reopen the target: ${JSON.stringify(reopened.rejected)}`);
    emitRun(app, agent, 'episode-2-ok', 0, 5);
    mock.timers.setTime(t0 + 3000);
    app.emit('tools/result', { agent, name: 'read', callId: 'episode-2-later' }, succeeded());

    // Five new failure events and one new recovery event: a duplicate recovery id
    // would not insert a new ledger row.
    assert.equal(store.stats().events, afterFirst + 6);
    const recoveries = recoveryRows(store.discover().records);
    assert.equal(recoveries.length, 1, 'both recovery facts merge into one canonical row');
    assert.equal(recoveries[0].successCount, 2, 'the second event is counted in the same row');
    const settled = planEvolutionCandidates({ knowledge: store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(settled.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});

test('successes beyond the threshold do not repeat the recovery event', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const app = await mounted(t);
    const agent = { id: 'recovery-long' };
    emitRun(app, agent, 'long', 5, 5);
    // The remaining 195 successes land in a later millisecond: the first one
    // writes the recovery, none of the rest may repeat it.
    mock.timers.setTime(t0 + 1000);
    emitRun(app, agent, 'long-later', 0, 195);
    const store = app.get('evolutionExperience').store;
    const recoveries = recoveryRows(store.discover().records);
    assert.equal(recoveries.length, 1);
    assert.equal(recoveries[0].successCount, 1, 'one episode writes exactly one recovery fact');
    assert.equal(store.stats().events, 6, 'five failures plus one recovery event');
  } finally {
    mock.timers.reset();
  }
});

// S1: the official bash tool signals a failed foreground command with
// `isError:false` and a non-zero `exitCode`. It must not be mistaken for a
// clean success and write a recovery fact for the failing target.
test('a bash non-zero exit does not count as a clean success or write recovery', async (t) => {
  const app = await mounted(t);
  const agent = { id: 'recovery-bash-exit' };
  emitBashRun(app, agent, 'bash-exit', 5, 5);
  const records = app.get('evolutionExperience').store.discover().records;
  assert.equal(recoveryRows(records).length, 0, 'a failed bash exit must not write a recovery fact');
  const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
  assert.ok(plan.candidates.some((row) => row.problemKey === 'tool bash'),
    `tool bash should still be a candidate: ${JSON.stringify(plan)}`);
});

// S2 (collector half): a successful call that still lost data must break the
// consecutive clean streak. Four clean + one truncated + one clean is five
// successes in the window but only two consecutive clean calls at the end.
test('a truncated success breaks the clean streak before a recovery is durable', async (t) => {
  const app = await mounted(t);
  const agent = { id: 'recovery-streak' };
  emitRun(app, agent, 'streak', 5, 4);
  app.emit('tools/result', { agent, name: 'read', callId: 'streak-truncated' }, truncatedRead());
  app.emit('agent/turn-stopping', { agent });
  app.emit('tools/result', { agent, name: 'read', callId: 'streak-final' }, succeeded());
  const records = app.get('evolutionExperience').store.discover().records;
  assert.equal(recoveryRows(records).length, 0, 'the streak was broken by the truncated read');
  const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
  assert.ok(plan.candidates.some((row) => row.problemKey === 'tool read'),
    `tool read should still be a candidate: ${JSON.stringify(plan)}`);
});

// S2 (planner half): a legitimate recovery streak can be followed by more
// loss. The recovery fact must not suppress a loss that reached the actionable
// floor. Times are pinned so this isolates S2 from the S3 timing rule.
test('a qualifying loss stays a candidate even when a later recovery exists', async (t) => {
  const app = await mounted(t);
  const agent = { id: 'recovery-with-loss' };
  emitRun(app, agent, 'loss', 5, 0);
  for (let index = 0; index < 5; index += 1) {
    app.emit('tools/result', { agent, name: 'read', callId: `loss-trunc-${index}` }, truncatedRead());
  }
  app.emit('agent/turn-stopping', { agent });
  emitRun(app, agent, 'loss-clean', 0, 5);
  for (let index = 0; index < 4; index += 1) {
    app.emit('tools/result', { agent, name: 'read', callId: `loss-trunc2-${index}` }, truncatedRead());
  }
  app.emit('agent/turn-stopping', { agent });
  const records = app.get('evolutionExperience').store.discover().records;
  assert.equal(recoveryRows(records).length, 1, 'the clean streak still writes a recovery fact');
  assert.ok(records.some((row) => row.issueType === 'tool degradation'), 'the losses must be durable');
  const plan = planEvolutionCandidates({ knowledge: pinRecoveryLater(records), failureMemory: [] }, { now: PLANNER_NOW });
  const candidate = plan.candidates.find((row) => row.problemKey === 'tool read');
  assert.ok(candidate, `a qualifying loss must keep the target a candidate: ${JSON.stringify(plan)}`);
  assert.ok(candidate.loss && candidate.loss.occurrences >= 3, 'the loss evidence must be preserved');
  assert.notEqual(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
});

// S3: a recovery is a resolution only when it is strictly newer than the
// latest failure. Ordinary success/adopted/canary rows keep the inclusive
// comparison (covered by experience-plan.test.mjs).
test('plan: recovery only resolves a target strictly newer than the latest failure', () => {
  const now = Date.parse('2026-11-05T00:00:00.000Z');
  const at = '2026-11-01T00:00:00.000Z';
  const failure = { key: 'knowledge:fail', scope: 'tool read', failureCount: 5, occurrences: 5, lastSeen: at };
  const recovery = (lastSeen) => ({ key: 'knowledge:recovery', scope: 'tool read', issueType: 'tool recovery', successCount: 1, occurrences: 1, lastSeen });

  const same = planEvolutionCandidates({ knowledge: [failure, recovery(at)], failureMemory: [] }, { now });
  assert.ok(same.candidates.some((row) => row.problemKey === 'tool read'),
    `a same-millisecond recovery must not resolve the failure: ${JSON.stringify(same)}`);

  const later = planEvolutionCandidates({ knowledge: [failure, recovery('2026-11-01T00:00:01.000Z')], failureMemory: [] }, { now });
  assert.equal(later.candidates.some((row) => row.problemKey === 'tool read'), false);
  assert.equal(later.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
});

// R2-1: a recovery written in the same millisecond as its failure can never
// satisfy the planner's strict timing rule. Writing it anyway spends the
// episode, so the remaining successes cannot emit a later fact and the target
// stays at a 100% observed failure rate forever.
test('a same-millisecond recovery waits for a later clean success and stays one episode', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const app = await mounted(t);
    const agent = { id: 'recovery-clock' };
    const store = app.get('evolutionExperience').store;
    emitRun(app, agent, 'clock', 5, 5);

    // Five clean successes in the failure's millisecond are counted but not
    // committed: a same-instant recovery can never resolve the target.
    assert.equal(recoveryRows(store.discover().records).length, 0,
      'a same-millisecond recovery must not be written');
    assert.equal(store.stats().events, 5, 'five failures and no recovery event');

    mock.timers.setTime(t0 + 1000);
    app.emit('tools/result', { agent, name: 'read', callId: 'clock-later' }, succeeded());
    const after = store.discover().records;
    assert.equal(recoveryRows(after).length, 1, 'the first later-millisecond clean success writes recovery');
    const settled = planEvolutionCandidates({ knowledge: after, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(settled.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');

    const events = store.stats().events;
    for (let index = 0; index < 10; index += 1) {
      app.emit('tools/result', { agent, name: 'read', callId: `clock-extra-${index}` }, succeeded());
    }
    assert.equal(store.stats().events, events, 'extra successes must not flush another episode');
    assert.equal(recoveryRows(store.discover().records).length, 1);
  } finally {
    mock.timers.reset();
  }
});

// --- Cross-instance recovery boundary -------------------------------------
// Two collectors on the same shared store: one instance's older failure
// episode must not write a recovery that closes the other instance's newer
// failure. The store checks identity inside the recovery write transaction.

test('cross-instance: a stale collector cannot close a newer failure and the fresh batch recovers after five clean successes', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const a = await mountedAt(t, root);
    const b = await mountedAt(t, root);
    assert.notEqual(a.store, b.store, 'the two collectors must use independent connections');
    const agentA = { id: 'cross-a' };
    const agentB = { id: 'cross-b' };
    emitRun(a.app, agentA, 'cross-a', 3, 4);

    mock.timers.setTime(t0 + 1000);
    emitRun(b.app, agentB, 'cross-b', 1, 0);
    mock.timers.setTime(t0 + 2000);
    a.app.emit('tools/result', { agent: agentA, name: 'read', callId: 'cross-a-stale' }, succeeded());

    const stale = a.store.discover().records;
    assert.equal(recoveryRows(stale).length, 0, 'A must not persist a recovery for its superseded failure episode');
    const stalePlan = planEvolutionCandidates({ knowledge: stale, failureMemory: [] }, { now: PLANNER_NOW });
    assert.ok(stalePlan.candidates.some((row) => row.problemKey === 'tool read'),
      `the newer failure must stay visible: ${JSON.stringify(stalePlan)}`);

    mock.timers.setTime(t0 + 3000);
    emitRun(b.app, agentB, 'cross-b-ok', 0, 5);
    const recovered = a.store.discover().records;
    const recoveries = recoveryRows(recovered);
    assert.equal(recoveries.length, 1, 'the fresh five-success batch writes one recovery');
    assert.equal(recoveries[0].successCount, 1);
    const settled = planEvolutionCandidates({ knowledge: recovered, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(settled.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');

    const events = a.store.stats().events;
    mock.timers.setTime(t0 + 4000);
    emitRun(a.app, agentA, 'cross-a-extra', 0, 3);
    emitRun(b.app, agentB, 'cross-b-extra', 0, 3);
    assert.equal(a.store.stats().events, events, 'continuing clean successes must not write another recovery');
    assert.equal(recoveryRows(a.store.discover().records)[0].successCount, 1);
  } finally {
    mock.timers.reset();
  }
});

test('cross-instance: a stale episode neither inherits pre-failure successes nor consumes the new batch recovery', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const a = await mountedAt(t, root);
    const b = await mountedAt(t, root);
    const agentA = { id: 'consume-a' };
    const agentB = { id: 'consume-b' };
    emitRun(a.app, agentA, 'consume-a', 3, 4);
    mock.timers.setTime(t0 + 1000);
    emitRun(b.app, agentB, 'consume-b-fail', 1, 0);
    mock.timers.setTime(t0 + 2000);
    a.app.emit('tools/result', { agent: agentA, name: 'read', callId: 'consume-a-stale' }, succeeded());
    assert.equal(recoveryRows(a.store.discover().records).length, 0,
      'the stale success is not inherited as recovery');
    // The stale rejection reset A to the newest failure with only the current
    // clean success counted; four more clean successes complete a fresh batch.
    mock.timers.setTime(t0 + 3000);
    emitRun(a.app, agentA, 'consume-a-fresh', 0, 4);
    const recoveries = recoveryRows(a.store.discover().records);
    assert.equal(recoveries.length, 1, 'A must remain able to recover the newer failure batch');
    assert.equal(recoveries[0].successCount, 1);
    const settled = planEvolutionCandidates({ knowledge: a.store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(settled.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});

test('cross-instance: a cold counter does not count pre-failure successes toward the recovery threshold', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const a = await mountedAt(t, root);
    const b = await mountedAt(t, root);
    const agentA = { id: 'cold-streak-a' };
    const agentB = { id: 'cold-streak-b' };
    // Three clean successes belong to the cold counter's pre-failure streak.
    emitRun(a.app, agentA, 'cold-streak-a-before', 0, 3);
    mock.timers.setTime(t0 + 1000);
    // Another instance records a failure for the same target after those
    // successes; A has not observed an in-process failure episode.
    emitRun(b.app, agentB, 'cold-streak-b-fail', 1, 0);
    mock.timers.setTime(t0 + 2000);
    // Only two clean successes follow the failure: the combined cold streak is
    // five, but the post-failure streak is not.
    emitRun(a.app, agentA, 'cold-streak-a-after', 0, 2);
    assert.equal(recoveryRows(a.store.discover().records).length, 0,
      'pre-failure successes must not complete the recovery threshold');
    assert.ok(a.store.latestToolFailure('tool:read')?.id, 'the newer failure must remain unresolved');
    mock.timers.setTime(t0 + 3000);
    // Three more make exactly five clean successes after the failure.
    emitRun(a.app, agentA, 'cold-streak-a-complete', 0, 3);
    const recoveries = recoveryRows(a.store.discover().records);
    assert.equal(recoveries.length, 1, 'the fifth post-failure clean success writes the recovery');
    assert.equal(a.store.latestToolFailure('tool:read'), null);
  } finally {
    mock.timers.reset();
  }
});

test('cross-instance: two failures in the same millisecond stay distinguishable by event identity', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const a = await mountedAt(t, root);
    const b = await mountedAt(t, root);
    const agentA = { id: 'same-ms-a' };
    const agentB = { id: 'same-ms-b' };
    emitRun(a.app, agentA, 'same-ms-a', 3, 4);
    // Same target, same code and the same millisecond, but a newer commit.
    emitRun(b.app, agentB, 'same-ms-b', 1, 0);
    mock.timers.setTime(t0 + 1000);
    a.app.emit('tools/result', { agent: agentA, name: 'read', callId: 'same-ms-stale' }, succeeded());
    assert.equal(recoveryRows(a.store.discover().records).length, 0,
      'equal timestamps must not let the older failure batch close the newer one');
    mock.timers.setTime(t0 + 2000);
    emitRun(b.app, agentB, 'same-ms-b-ok', 0, 5);
    const recoveries = recoveryRows(a.store.discover().records);
    assert.equal(recoveries.length, 1);
    assert.equal(planEvolutionCandidates({ knowledge: a.store.discover().records, failureMemory: [] }, { now: PLANNER_NOW })
      .rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});

test('cross-instance: a newer failure committed while the recovery write waits for the lock rejects the recovery', async (t) => {
  const root = temporary(t);
  const shared = path.join(root, 'shared-experience');
  const store = openSharedExperience(shared);
  t.after(() => { try { store.close(); } catch { /* closed */ } });
  const failureId = experienceEventId('race-failure', 1);
  store.recordFailure({ id: failureId, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
  const newerFailureId = experienceEventId('race-failure', 2);
  const recoveryId = experienceEventId('race-recovery');
  const db = new DatabaseSync(path.join(shared, 'experience.sqlite'));
  t.after(() => { try { db.close(); } catch { /* closed */ } });
  db.exec('BEGIN IMMEDIATE');
  const moduleUrl = new URL('../lib/shared-experience.js', import.meta.url).href;
  const script = `
    import { openSharedExperience } from ${JSON.stringify(moduleUrl)};
    const store = openSharedExperience(${JSON.stringify(shared)});
    process.stdout.write('ready\\n');
    const result = store.recordToolRecovery({
      id: ${JSON.stringify(recoveryId)},
      target: 'tool:read',
      expectedFailureId: ${JSON.stringify(failureId)},
    });
    process.stdout.write(JSON.stringify(result) + '\\n');
    store.close();`;
  const child = spawn(process.execPath, ['--max-old-space-size=4096', '--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stderr.on('data', (value) => { stderr += value; });
  let markReady;
  const ready = new Promise((resolve) => { markReady = resolve; });
  child.stdout.on('data', (value) => {
    stdout += value;
    if (stdout.includes('ready')) markReady();
  });
  const exited = once(child, 'exit');
  try {
    await ready;
    // Commit the newer failure while the child's recovery write is blocked on
    // the database write lock. The guard must run after the lock is acquired.
    insertFailureRaw(db, newerFailureId, { code: 'CODE_RUN_FAILED', target: 'tool:read' });
    db.exec('COMMIT');
    const [code] = await exited;
    assert.equal(code, 0, stderr);
  } finally {
    try { db.exec('ROLLBACK'); } catch { /* already committed */ }
  }
  const resultLine = stdout.split('\n').find((line) => line.startsWith('{'));
  assert.ok(resultLine, `child output missing result: ${stdout} ${stderr}`);
  const result = JSON.parse(resultLine);
  assert.equal(result.committed, false, `the recovery must reject the superseded failure: ${resultLine}`);
  assert.equal(result.stale, true);
  assert.equal(recoveryRows(store.discover().records).length, 0);
});

test('cross-instance: a failure on another target does not block recovery of this target', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const a = await mountedAt(t, root);
    const b = await mountedAt(t, root);
    const agentA = { id: 'targets-a' };
    const agentB = { id: 'targets-b' };
    emitRun(a.app, agentA, 'targets-a', 3, 4);
    mock.timers.setTime(t0 + 1000);
    emitBashRun(b.app, agentB, 'targets-b', 3, 0);
    mock.timers.setTime(t0 + 2000);
    a.app.emit('tools/result', { agent: agentA, name: 'read', callId: 'targets-a-ok' }, succeeded());
    const records = a.store.discover().records;
    assert.equal(recoveryRows(records).length, 1, 'another target failure must not reject this recovery');
    const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
    assert.ok(plan.candidates.some((row) => row.problemKey === 'tool bash'));
  } finally {
    mock.timers.reset();
  }
});

test('SPEC A: 4 successes, external failure batch, 1 success stays unresolved; 4 more recover once', async (t) => {
  for (const variant of RECOVERY_STORE_VARIANTS) {
    await withRecoveryPair(t, variant, async ({ a, b }) => {
      const t0 = Date.parse('2026-11-01T00:00:00.000Z');
      mock.timers.enable({ apis: ['Date'], now: t0 });
      try {
        const agentA = { id: `spec-a-s1-a-${variant.label}` };
        const agentB = { id: `spec-a-s1-b-${variant.label}` };
        emitRun(a.app, agentA, 'spec-a-s1-before', 0, 4);
        mock.timers.setTime(t0 + 1000);
        emitRun(b.app, agentB, 'spec-a-s1-fail', 5, 0);
        mock.timers.setTime(t0 + 2000);
        emitRun(a.app, agentA, 'spec-a-s1-after1', 0, 1);
        const before = a.store.discover().records;
        assert.equal(recoveryRows(before).length, 0, `${variant.label}: one post-failure success cannot recover`);
        const open = planEvolutionCandidates({ knowledge: before, failureMemory: [] }, { now: PLANNER_NOW });
        assert.ok(open.candidates.some((row) => row.problemKey === 'tool read'),
          `${variant.label}: the failed target must stay a candidate: ${JSON.stringify(open)}`);

        mock.timers.setTime(t0 + 3000);
        emitRun(a.app, agentA, 'spec-a-s1-after4', 0, 4);
        const recovered = a.store.discover().records;
        assert.equal(recoveryRows(recovered).length, 1, `${variant.label}: five post-failure successes recover once`);
        const settled = planEvolutionCandidates({ knowledge: recovered, failureMemory: [] }, { now: PLANNER_NOW });
        assert.equal(settled.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved', variant.label);
      } finally {
        mock.timers.reset();
      }
    });
  }
});

test('SPEC A: 5 healthy successes, external failure batch, 10 successes recover once', async (t) => {
  for (const variant of RECOVERY_STORE_VARIANTS) {
    await withRecoveryPair(t, variant, async ({ a, b }) => {
      const t0 = Date.parse('2026-11-01T00:00:00.000Z');
      mock.timers.enable({ apis: ['Date'], now: t0 });
      try {
        const agentA = { id: `spec-a-s2-a-${variant.label}` };
        const agentB = { id: `spec-a-s2-b-${variant.label}` };
        emitRun(a.app, agentA, 'spec-a-s2-healthy', 0, 5);
        assert.equal(recoveryRows(a.store.discover().records).length, 0);
        mock.timers.setTime(t0 + 1000);
        emitRun(b.app, agentB, 'spec-a-s2-fail', 5, 0);
        mock.timers.setTime(t0 + 2000);
        emitRun(a.app, agentA, 'spec-a-s2-after', 0, 10);
        const records = a.store.discover().records;
        assert.equal(recoveryRows(records).length, 1, `${variant.label}: one recovery fact`);
        const events = a.store.stats().events;
        assert.equal(events, 6, `${variant.label}: 5 external failures plus one recovery`);
        const settled = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
        assert.equal(settled.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved', variant.label);
      } finally {
        mock.timers.reset();
      }
    });
  }
});

test('SPEC A: a recovered target and a new external failure batch recover independently', async (t) => {
  for (const variant of RECOVERY_STORE_VARIANTS) {
    await withRecoveryPair(t, variant, async ({ a, b }) => {
      const t0 = Date.parse('2026-11-01T00:00:00.000Z');
      mock.timers.enable({ apis: ['Date'], now: t0 });
      try {
        const agentA = { id: `spec-a-s3-a-${variant.label}` };
        const agentB = { id: `spec-a-s3-b-${variant.label}` };
        emitRun(b.app, agentB, 'spec-a-s3-f1', 5, 0);
        mock.timers.setTime(t0 + 1000);
        emitRun(a.app, agentA, 'spec-a-s3-ok1', 0, 5);
        assert.equal(recoveryRows(a.store.discover().records).length, 1);
        assert.equal(a.store.stats().events, 6, `${variant.label}: first failure batch + recovery`);
        assert.equal(a.store.latestToolFailure('tool:read'), null);

        mock.timers.setTime(t0 + 2000);
        emitRun(b.app, agentB, 'spec-a-s3-f2', 5, 0);
        assert.equal(a.store.stats().events, 11, `${variant.label}: second failure generation recorded`);
        assert.ok(a.store.latestToolFailure('tool:read')?.id, `${variant.label}: new failure reopens the target`);

        mock.timers.setTime(t0 + 3000);
        emitRun(a.app, agentA, 'spec-a-s3-ok2', 0, 5);
        const records = a.store.discover().records;
        assert.equal(recoveryRows(records).length, 1, `${variant.label}: canonical recovery row`);
        assert.equal(a.store.stats().events, 12, `${variant.label}: one independent second recovery event`);
        assert.equal(a.store.latestToolFailure('tool:read'), null);
        const settled = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
        assert.equal(settled.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved', variant.label);
      } finally {
        mock.timers.reset();
      }
    });
  }
});

test('SPEC A: healthy calls and unrelated target changes stay bounded and write no recovery', async (t) => {
  for (const variant of RECOVERY_STORE_VARIANTS) {
    await withRecoveryPair(t, variant, async ({ a, b }) => {
      const originalPrepare = DatabaseSync.prototype.prepare;
      let knowledgeQueries = 0;
      DatabaseSync.prototype.prepare = function countedPrepare(sql, ...args) {
        const statement = originalPrepare.call(this, sql, ...args);
        if (!String(sql).includes('FROM knowledge')) return statement;
        return new Proxy(statement, {
          get(target, property) {
            const value = Reflect.get(target, property, target);
            if (property === 'get' || property === 'all' || property === 'run') {
              return (...callArgs) => {
                knowledgeQueries += 1;
                return value.apply(target, callArgs);
              };
            }
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
      try {
        const agentA = { id: `spec-a-bounded-a-${variant.label}` };
        const agentB = { id: `spec-a-bounded-b-${variant.label}` };
        emitRun(a.app, agentA, 'spec-a-bounded-healthy', 0, 40);
        assert.ok(knowledgeQueries <= 4,
          `${variant.label}: the cold healthy lookup must stay bounded (queries=${knowledgeQueries})`);
        assert.equal(recoveryRows(a.store.discover().records).length, 0);

        emitBashRun(b.app, agentB, 'spec-a-bounded-other', 3, 0);
        const eventsBefore = a.store.stats().events;
        assert.equal(eventsBefore, 3);
        knowledgeQueries = 0;
        emitRun(a.app, agentA, 'spec-a-bounded-after', 0, 40);
        assert.ok(knowledgeQueries <= 4,
          `${variant.label}: unrelated target changes must not cause a query per success (queries=${knowledgeQueries})`);
        assert.equal(a.store.stats().events, eventsBefore, `${variant.label}: healthy successes write no recovery`);
        assert.equal(recoveryRows(a.store.discover().records).length, 0);
      } finally {
        DatabaseSync.prototype.prepare = originalPrepare;
      }
    });
  }
});

test('SPEC A: a failure-path concurrent commit before the token read still recovers at the fifth success', async (t) => {
  for (const variant of RECOVERY_STORE_VARIANTS) {
    await withRecoveryPair(t, variant, async ({ a, b }) => {
      const t0 = Date.parse('2026-11-01T00:00:00.000Z');
      mock.timers.enable({ apis: ['Date'], now: t0 });
      const originalPrepare = DatabaseSync.prototype.prepare;
      let pragmaCalls = 0;
      let injectedFailureId = null;
      DatabaseSync.prototype.prepare = function capturedPrepare(sql, ...args) {
        const statement = originalPrepare.call(this, sql, ...args);
        if (!String(sql).includes('PRAGMA data_version')) return statement;
        return new Proxy(statement, {
          get(target, property) {
            const value = Reflect.get(target, property, target);
            if (property === 'get') {
              return (...callArgs) => {
                pragmaCalls += 1;
                // Failure path: call 1 captures the pre-commit token, call 2
                // reads the post-commit token. Commit a newer failure between
                // them, exactly like another connection beating the token read.
                if (pragmaCalls === 2 && injectedFailureId === null) {
                  injectedFailureId = experienceEventId('spec-a-race', 'concurrent-failure');
                  b.store.recordFailure({
                    id: injectedFailureId, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read',
                  });
                }
                return value.apply(target, callArgs);
              };
            }
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
      try {
        const agentA = { id: `spec-a-race-a-${variant.label}` };
        emitRun(a.app, agentA, 'spec-a-race-f1', 1, 0);
        assert.ok(injectedFailureId, `${variant.label}: the concurrent failure must have been injected`);
        mock.timers.setTime(t0 + 1000);
        emitRun(a.app, agentA, 'spec-a-race-ok', 0, 5);
        const records = a.store.discover().records;
        const recoveries = recoveryRows(records);
        assert.equal(recoveries.length, 1, `${variant.label}: five later successes recover the concurrent failure`);
        assert.equal(recoveries[0].resolvedFailureId, injectedFailureId, `${variant.label}: recovery bound to the newer failure`);
        assert.equal(a.store.latestToolFailure('tool:read'), null);
        assert.equal(a.store.stats().events, 3, `${variant.label}: two failures plus one recovery`);
      } finally {
        DatabaseSync.prototype.prepare = originalPrepare;
        mock.timers.reset();
      }
    });
  }
});

test('healthy successes without any failure never write to the shared store', async (t) => {
  const root = temporary(t);
  const collector = await mountedAt(t, root);
  const agent = { id: 'healthy' };
  emitRun(collector.app, agent, 'healthy-read', 0, 20);
  for (let index = 0; index < 10; index += 1) {
    collector.app.emit('tools/result', { agent, name: 'bash', callId: `healthy-bash-${index}` }, bashExited(0));
  }
  assert.deepEqual(collector.store.stats(), { events: 0, knowledge: 0 });
});

// P2-1: a fresh counter window (cold start or LRU eviction) must recognize an
// unresolved failure already present in the shared store. Five consecutive
// clean successes still gate the one recovery fact.
test('recovery after remount: five clean successes recover a failure left in the shared store', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const agent = { id: 'remount-recovery' };
    const first = await openCollectorAt(root);
    emitRun(first.app, agent, 'remount', 5, 0);
    await first.fiber.dispose();

    const second = await openCollectorAt(root);
    try {
      mock.timers.setTime(t0 + 1000);
      for (let index = 1; index <= 4; index += 1) {
        second.app.emit('tools/result', { agent, name: 'read', callId: `remount-ok-${index}` }, succeeded());
      }
      assert.equal(recoveryRows(second.store.discover().records).length, 0,
        'the fourth clean success must not recover the pending failure');
      second.app.emit('tools/result', { agent, name: 'read', callId: 'remount-ok-5' }, succeeded());
      let recoveries = recoveryRows(second.store.discover().records);
      assert.equal(recoveries.length, 1, 'the fifth clean success must recover the shared failure batch');
      assert.equal(recoveries[0].successCount, 1);
      assert.equal(second.store.stats().events, 6, 'five failures plus one recovery event');
      for (let index = 6; index <= 10; index += 1) {
        second.app.emit('tools/result', { agent, name: 'read', callId: `remount-ok-${index}` }, succeeded());
      }
      recoveries = recoveryRows(second.store.discover().records);
      assert.equal(recoveries.length, 1);
      assert.equal(recoveries[0].successCount, 1, 'the tenth clean success must not repeat the recovery write');
      assert.equal(second.store.stats().events, 6);
      const plan = planEvolutionCandidates({ knowledge: second.store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
      assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
    } finally {
      await second.fiber.dispose();
    }
  } finally {
    mock.timers.reset();
  }
});

test('recovery after cache eviction: five clean successes recover a failure evicted from the counter LRU', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const collector = await openCollectorAt(root);
    try {
      const agent = { id: 'evicted-recovery' };
      emitRun(collector.app, agent, 'evict', 5, 0);
      for (let index = 0; index < 256; index += 1) {
        collector.app.emit('tools/result', { agent, name: `other_${index}`, callId: `evict-other-${index}` }, succeeded());
      }
      mock.timers.setTime(t0 + 1000);
      for (let index = 1; index <= 4; index += 1) {
        collector.app.emit('tools/result', { agent, name: 'read', callId: `evict-ok-${index}` }, succeeded());
      }
      assert.equal(recoveryRows(collector.store.discover().records).length, 0,
        'the fourth clean success must not recover the evicted failure episode');
      collector.app.emit('tools/result', { agent, name: 'read', callId: 'evict-ok-5' }, succeeded());
      let recoveries = recoveryRows(collector.store.discover().records);
      assert.equal(recoveries.length, 1, 'the fifth clean success must recover the evicted failure batch');
      assert.equal(collector.store.stats().events, 6);
      for (let index = 6; index <= 10; index += 1) {
        collector.app.emit('tools/result', { agent, name: 'read', callId: `evict-ok-${index}` }, succeeded());
      }
      recoveries = recoveryRows(collector.store.discover().records);
      assert.equal(recoveries.length, 1);
      assert.equal(recoveries[0].successCount, 1);
      assert.equal(collector.store.stats().events, 6);
      const plan = planEvolutionCandidates({ knowledge: collector.store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
      assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
    } finally {
      await collector.fiber.dispose();
    }
  } finally {
    mock.timers.reset();
  }
});

// P2-2: the recovery binding and the planner's effective failure evidence must
// both ignore caller-input failures for a mixed target.
test('real store: a newer caller-input failure does not reopen a recovered tool target', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const collector = await openCollectorAt(root);
    try {
      const agent = { id: 'caller-input-mixed' };
      emitRun(collector.app, agent, 'mixed', 5, 0);
      mock.timers.setTime(t0 + 1000);
      emitRun(collector.app, agent, 'mixed-ok', 0, 5);
      assert.equal(recoveryRows(collector.store.discover().records).length, 1);
      const resolved = planEvolutionCandidates({ knowledge: collector.store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
      assert.equal(resolved.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');

      mock.timers.setTime(t0 + 2000);
      collector.app.emit('tools/result', { agent, name: 'read', callId: 'mixed-invalid-args' }, {
        isError: true, error: { message: 'invalid args', info: { code: 'INVALID_ARGS' } },
      });
      const afterCallerInput = planEvolutionCandidates({ knowledge: collector.store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
      assert.equal(afterCallerInput.candidates.some((row) => row.problemKey === 'tool read'), false,
        `a caller-input failure must not reopen the recovered target: ${JSON.stringify(afterCallerInput)}`);
      assert.equal(afterCallerInput.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');

      mock.timers.setTime(t0 + 3000);
      emitRun(collector.app, agent, 'mixed-real-again', 1, 0);
      const reopened = planEvolutionCandidates({ knowledge: collector.store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
      assert.ok(reopened.candidates.some((row) => row.problemKey === 'tool read'),
        `a new real failure must reopen the target: ${JSON.stringify(reopened)}`);
    } finally {
      await collector.fiber.dispose();
    }
  } finally {
    mock.timers.reset();
  }
});

test('real store: caller-input failures and later clean successes keep a recovered target resolved', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const collector = await openCollectorAt(root);
    try {
      const agent = { id: 'caller-input-successes' };
      emitRun(collector.app, agent, 'successes', 5, 0);
      mock.timers.setTime(t0 + 1000);
      emitRun(collector.app, agent, 'successes-ok', 0, 5);
      const before = collector.store.stats().events;
      mock.timers.setTime(t0 + 2000);
      collector.app.emit('tools/result', { agent, name: 'read', callId: 'successes-invalid-args' }, {
        isError: true, error: { message: 'invalid args', info: { code: 'INVALID_ARGS' } },
      });
      mock.timers.setTime(t0 + 3000);
      emitRun(collector.app, agent, 'successes-after-args', 0, 5);
      const records = collector.store.discover().records;
      assert.equal(recoveryRows(records).length, 1);
      assert.equal(collector.store.stats().events, before + 1,
        'only the caller-input failure is added; no recovery is rewritten for it');
      const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
      assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
    } finally {
      await collector.fiber.dispose();
    }
  } finally {
    mock.timers.reset();
  }
});

test('guarded recovery ignores newer caller-input rows but still rejects a newer real failure batch', async (t) => {
  const root = temporary(t);
  const store = openSharedExperience(path.join(root, 'shared-experience'));
  t.after(() => { try { store.close(); } catch { /* closed */ } });
  const realFailureId = experienceEventId('guard-real', 1);
  store.recordFailure({ id: realFailureId, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
  const firstRecovery = store.recordToolRecovery({
    id: experienceEventId('guard-recovery', 1), target: 'tool:read', expectedFailureId: realFailureId,
  });
  assert.equal(firstRecovery.committed, true);
  const callerFailureId = experienceEventId('guard-caller', 1);
  store.recordFailure({ id: callerFailureId, type: 'tool/error', code: 'INVALID_ARGS', target: 'tool:read' });
  const allowed = store.recordToolRecovery({
    id: experienceEventId('guard-recovery', 2), target: 'tool:read', expectedFailureId: realFailureId,
  });
  assert.equal(allowed.stale, undefined, 'a newer caller-input failure must not reject the real batch recovery');
  assert.equal(allowed.committed, true);
  const newerRealFailureId = experienceEventId('guard-real', 2);
  store.recordFailure({ id: newerRealFailureId, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
  const stale = store.recordToolRecovery({
    id: experienceEventId('guard-recovery', 3), target: 'tool:read', expectedFailureId: realFailureId,
  });
  assert.equal(stale.stale, true, 'a newer real failure must still reject the stale recovery');
  assert.equal(stale.latestFailure?.id, newerRealFailureId);
});

// P2-2 follow-up: shared failure selection must match the planner's effective
// evidence grouping. An actionable failure stays the effective failure even
// when a newer generic (no mode/rootCause) row exists.
test('real store: generic failure after actionable keeps selection and guarded recovery on the actionable batch', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(path.join(root, 'shared-experience'));
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const realIds = [1, 2, 3, 4, 5].map((index) => experienceEventId('generic-after-real', index));
    for (const id of realIds) {
      store.recordFailure({ id, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
    }
    const realFailureId = realIds.at(-1);
    mock.timers.setTime(t0 + 1000);
    const genericId = experienceEventId('generic-after-real', 'generic');
    store.recordFailure({ id: genericId, type: 'tool/error', code: null, target: 'tool:read' });

    const latest = store.latestToolFailure('tool:read');
    assert.equal(latest?.id, realFailureId, 'latestToolFailure must keep the actionable failure over a newer generic row');

    mock.timers.setTime(t0 + 2000);
    const wrong = store.recordToolRecovery({
      id: experienceEventId('generic-after-real-recovery', 'wrong'),
      target: 'tool:read',
      expectedFailureId: genericId,
    });
    assert.equal(wrong.stale, true, 'a recovery bound to the generic row must be rejected when an actionable row exists');
    assert.equal(wrong.latestFailure?.id, realFailureId);

    const recovery = store.recordToolRecovery({
      id: experienceEventId('generic-after-real-recovery', 'right'),
      target: 'tool:read',
      expectedFailureId: realFailureId,
    });
    assert.equal(recovery.stale, undefined);
    assert.equal(recovery.committed, true);

    const records = store.discover().records;
    const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(plan.candidates.some((row) => row.problemKey === 'tool read'), false, JSON.stringify(plan));
    assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});

test('real store: collector recovery after a generic failure binds to the actionable failure batch', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const agent = { id: 'collector-generic-after-real' };
    const first = await openCollectorAt(root);
    emitRun(first.app, agent, 'collector-generic', 5, 0);
    mock.timers.setTime(t0 + 500);
    first.app.emit('tools/result', { agent, name: 'read', callId: 'collector-generic-no-code' }, {
      isError: true, error: { message: 'failed' },
    });
    const before = first.store.discover().records;
    const actionableId = before.find((row) => row.issueType === 'tool failure' && /code run/.test(row.problem || ''))?.latestEventId;
    assert.ok(actionableId, 'the actionable failure row must expose its latest event id');
    assert.ok(before.some((row) => row.issueType === 'tool failure' && /host operation/.test(row.problem || '')),
      'the code-less failure must be stored as a generic row');
    await first.fiber.dispose();

    const second = await openCollectorAt(root);
    try {
      mock.timers.setTime(t0 + 1000);
      emitRun(second.app, agent, 'collector-generic-ok', 0, 5);
      const records = second.store.discover().records;
      const recoveries = recoveryRows(records);
      assert.equal(recoveries.length, 1);
      assert.equal(recoveries[0].resolvedFailureId, actionableId,
        'the recovery fact must bind to the actionable failure event id');
      const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
      assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
    } finally {
      await second.fiber.dispose();
    }
  } finally {
    mock.timers.reset();
  }
});

test('real store: a generic-only failure still recovers and resolves the target', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(path.join(root, 'shared-experience'));
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const ids = [1, 2, 3, 4, 5].map((index) => experienceEventId('generic-only', index));
    for (const id of ids) {
      store.recordFailure({ id, type: 'tool/error', code: null, target: 'tool:read' });
    }
    const genericFailureId = ids.at(-1);
    assert.equal(store.latestToolFailure('tool:read')?.id, genericFailureId);
    mock.timers.setTime(t0 + 1000);
    const recovery = store.recordToolRecovery({
      id: experienceEventId('generic-only-recovery'),
      target: 'tool:read',
      expectedFailureId: genericFailureId,
    });
    assert.equal(recovery.committed, true);
    assert.equal(recovery.stale, undefined);
    const plan = planEvolutionCandidates({ knowledge: store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});

test('real store: caller-input plus generic selects the generic row, while caller-only keeps its latest row', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(path.join(root, 'shared-experience'));
    t.after(() => { try { store.close(); } catch { /* closed */ } });

    const genericIds = [1, 2, 3].map((index) => experienceEventId('caller-generic', `g${index}`));
    for (const id of genericIds) {
      store.recordFailure({ id, type: 'tool/error', code: null, target: 'tool:alpha' });
    }
    const callerIds = [1, 2, 3].map((index) => experienceEventId('caller-generic', `c${index}`));
    for (const id of callerIds) {
      store.recordFailure({ id, type: 'tool/error', code: 'INVALID_ARGS', target: 'tool:alpha' });
    }
    const mixedGenericId = genericIds.at(-1);
    assert.equal(store.latestToolFailure('tool:alpha')?.id, mixedGenericId,
      'without an actionable row, the newest generic row is the effective failure beside caller-input rows');

    const callerOnlyIds = [1, 2, 3].map((index) => experienceEventId('caller-only', index));
    for (const id of callerOnlyIds) {
      store.recordFailure({ id, type: 'tool/error', code: 'INVALID_ARGS', target: 'tool:beta' });
    }
    const callerOnlyId = callerOnlyIds.at(-1);
    assert.equal(store.latestToolFailure('tool:beta')?.id, callerOnlyId,
      'a caller-only target keeps its latest caller-input failure identity');

    mock.timers.setTime(t0 + 1000);
    const mixedRecovery = store.recordToolRecovery({
      id: experienceEventId('caller-generic-recovery', 'alpha'),
      target: 'tool:alpha',
      expectedFailureId: mixedGenericId,
    });
    assert.equal(mixedRecovery.committed, true);
    assert.equal(mixedRecovery.stale, undefined);
    const callerRecovery = store.recordToolRecovery({
      id: experienceEventId('caller-only-recovery'),
      target: 'tool:beta',
      expectedFailureId: callerOnlyId,
    });
    assert.equal(callerRecovery.committed, true);
    assert.equal(callerRecovery.stale, undefined);

    const plan = planEvolutionCandidates({ knowledge: store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(plan.rejected.find((row) => row.problemKey === 'tool alpha')?.reason, 'already-resolved');
    assert.equal(plan.rejected.find((row) => row.problemKey === 'tool beta')?.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});

test('real store: a newer real failure after recovery reopens and still fails the stale guard', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(path.join(root, 'shared-experience'));
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const firstIds = [1, 2, 3, 4, 5].map((index) => experienceEventId('reopen-real', index));
    for (const id of firstIds) {
      store.recordFailure({ id, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
    }
    const firstFailureId = firstIds.at(-1);
    mock.timers.setTime(t0 + 1000);
    const firstRecovery = store.recordToolRecovery({
      id: experienceEventId('reopen-real-recovery', 1),
      target: 'tool:read',
      expectedFailureId: firstFailureId,
    });
    assert.equal(firstRecovery.committed, true);

    mock.timers.setTime(t0 + 2000);
    store.recordFailure({ id: experienceEventId('reopen-real', 'generic-1'), type: 'tool/error', code: null, target: 'tool:read' });
    assert.equal(store.latestToolFailure('tool:read'), null,
      'the resolved actionable row stays effective while the newer generic row is ignored');

    mock.timers.setTime(t0 + 3000);
    const newerRealId = experienceEventId('reopen-real-new', 2);
    store.recordFailure({ id: newerRealId, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
    mock.timers.setTime(t0 + 4000);
    store.recordFailure({ id: experienceEventId('reopen-real', 'generic-2'), type: 'tool/error', code: null, target: 'tool:read' });
    assert.equal(store.latestToolFailure('tool:read')?.id, newerRealId,
      'the newest actionable batch stays effective after a newer generic row');

    const stale = store.recordToolRecovery({
      id: experienceEventId('reopen-real-recovery', 2),
      target: 'tool:read',
      expectedFailureId: firstFailureId,
    });
    assert.equal(stale.stale, true);
    assert.equal(stale.latestFailure?.id, newerRealId);
    const plan = planEvolutionCandidates({ knowledge: store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.ok(plan.candidates.some((row) => row.problemKey === 'tool read'),
      `the newer real failure must reopen the target: ${JSON.stringify(plan)}`);
  } finally {
    mock.timers.reset();
  }
});

test('real store: a legacy recovery without a failure identity still resolves a mixed target', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(path.join(root, 'shared-experience'));
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const ids = [1, 2, 3, 4, 5].map((index) => experienceEventId('legacy-recovery', index));
    for (const id of ids) {
      store.recordFailure({ id, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
    }
    mock.timers.setTime(t0 + 500);
    store.recordFailure({ id: experienceEventId('legacy-recovery', 'generic'), type: 'tool/error', code: null, target: 'tool:read' });
    mock.timers.setTime(t0 + 1000);
    const legacy = store.recordToolRecovery({
      id: experienceEventId('legacy-recovery', 'legacy'),
      target: 'tool:read',
    });
    assert.equal(legacy.committed, true);
    assert.equal(store.latestToolFailure('tool:read'), null);
    const plan = planEvolutionCandidates({ knowledge: store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});


test('guarded recovery followed by a newer legacy recovery clears the old binding', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(path.join(root, 'shared-experience'));
    t.after(() => { try { store.close(); } catch { /* closed */ } });
    const firstFailure = experienceEventId('legacy-over-guarded', 'first');
    store.recordFailure({ id: firstFailure, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
    mock.timers.setTime(t0 + 100);
    const guarded = store.recordToolRecovery({
      id: experienceEventId('legacy-over-guarded', 'guarded'),
      target: 'tool:read',
      expectedFailureId: firstFailure,
    });
    assert.equal(guarded.committed, true);
    assert.equal(store.latestToolFailure('tool:read'), null);
    let lastFailure = null;
    mock.timers.setTime(t0 + 200);
    for (let index = 0; index < 5; index += 1) {
      lastFailure = experienceEventId('legacy-over-guarded', `new-failure-${index}`);
      store.recordFailure({ id: lastFailure, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
    }
    assert.equal(store.latestToolFailure('tool:read')?.id, lastFailure);
    mock.timers.setTime(t0 + 1000);
    const legacy = store.recordToolRecovery({
      id: experienceEventId('legacy-over-guarded', 'legacy'),
      target: 'tool:read',
    });
    assert.equal(legacy.committed, true, 'the newer legacy recovery commits');
    assert.equal(store.latestToolFailure('tool:read'), null,
      'the newer legacy recovery must resolve the newer failure instead of keeping the older guarded binding');
    const plan = planEvolutionCandidates({ knowledge: store.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});

// --- Tool-scope index equivalence (cold recovery lookup) --------------------
// The lookup indexes are additive: new stores create them, historical stores
// keep the original full scan until the explicit offline installer adds them.
// Every scenario below compares a store with both indexes against a byte copy
// of the same store with both indexes dropped, so the SQL fast path and the
// original scan must agree on results, errors and writes.

function outcomeOfCall(fn) {
  try { return { ok: true, value: fn() }; }
  catch (error) {
    return { ok: false, name: error?.name ?? null, code: error?.code ?? null, message: String(error?.message ?? error) };
  }
}

function copyStoreRoot(sourceRoot, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(root, 0o700);
  fs.copyFileSync(path.join(sourceRoot, 'experience.sqlite'), path.join(root, 'experience.sqlite'));
  fs.chmodSync(path.join(root, 'experience.sqlite'), 0o600);
  return root;
}

function storeWithoutToolScopeIndexes(sourceRoot, prefix) {
  const root = copyStoreRoot(sourceRoot, prefix);
  const db = new DatabaseSync(path.join(root, 'experience.sqlite'));
  try {
    db.exec(`DROP INDEX ${TOOL_SCOPE_INDEX_NAME}; DROP INDEX ${TOOL_SCOPE_IRREGULAR_INDEX_NAME};`);
  } finally { db.close(); }
  return root;
}

function withStorePair(t, sourceRoot, fn) {
  const indexedRoot = copyStoreRoot(sourceRoot, 'evolution-scope-indexed-');
  const plainRoot = storeWithoutToolScopeIndexes(sourceRoot, 'evolution-scope-plain-');
  t.after(() => {
    fs.rmSync(indexedRoot, { recursive: true, force: true });
    fs.rmSync(plainRoot, { recursive: true, force: true });
  });
  const indexed = openSharedExperience(indexedRoot);
  const plain = openSharedExperience(plainRoot);
  t.after(() => { try { indexed.close(); } catch { /* closed */ } });
  t.after(() => { try { plain.close(); } catch { /* closed */ } });
  return fn({ indexed, plain, indexedRoot, plainRoot });
}

test('new stores create both tool-scope indexes and ordinary reads leave the database untouched', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  const failureId = experienceEventId('scope-index', 'failure');
  store.recordFailure({ id: failureId, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
  store.close();
  const file = path.join(root, 'experience.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => { try { db.close(); } catch { /* closed */ } });
  for (const [name, sql] of [
    [TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_INDEX_SQL],
    [TOOL_SCOPE_IRREGULAR_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_SQL],
  ]) {
    const row = db.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND name=?").get(name);
    assert.deepEqual({ name: row?.name, tbl_name: row?.tbl_name, sql: row?.sql }, { name, tbl_name: 'knowledge', sql });
  }
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  db.close();
  const before = fs.readFileSync(file);
  const reopened = openSharedExperience(root);
  assert.equal(reopened.latestToolFailure('tool:read')?.id, failureId);
  assert.equal(reopened.latestToolFailure('tool:read')?.id, failureId);
  reopened.close();
  assert.deepEqual(fs.readFileSync(file), before, 'ordinary lookups must not rewrite the database bytes');
});

test('indexed and unindexed stores agree on failure selection, recovery resolution and planning', (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(root);
    const fail = (id, target, code) => store.recordFailure({
      id: experienceEventId('scope-matrix', id), type: 'tool/error', code, target,
    });
    // Mixed actionable/generic/caller-input rows across several scopes.
    fail('read-real', 'tool:read', 'CODE_RUN_FAILED');
    mock.timers.setTime(t0 + 1);
    fail('read-generic', 'tool:read', null);
    mock.timers.setTime(t0 + 2);
    fail('read-caller', 'tool:read', 'INVALID_ARGS');
    fail('alpha-generic', 'tool:alpha', null);
    fail('alpha-caller', 'tool:alpha', 'INVALID_ARGS');
    fail('beta-caller', 'tool:beta', 'INVALID_ARGS');
    fail('gamma-real', 'tool:gamma', 'CODE_RUN_FAILED');
    mock.timers.setTime(t0 + 3);
    store.recordToolRecovery({
      id: experienceEventId('scope-matrix', 'gamma-recovery'),
      target: 'tool:gamma',
      expectedFailureId: experienceEventId('scope-matrix', 'gamma-real-fixed'),
    });
    // Unbound legacy recovery (no binding) in a strictly later millisecond.
    fail('delta-real', 'tool:delta', 'CODE_RUN_FAILED');
    mock.timers.setTime(t0 + 4);
    store.recordToolRecovery({ id: experienceEventId('scope-matrix', 'delta-recovery'), target: 'tool:delta' });
    // Same-millisecond legacy recovery must not resolve the failure.
    fail('same-real', 'tool:same', 'CODE_RUN_FAILED');
    store.recordToolRecovery({ id: experienceEventId('scope-matrix', 'same-recovery'), target: 'tool:same' });
    // Recovery followed by a newer real failure reused after another instance.
    fail('reopen-real-1', 'tool:reopen', 'CODE_RUN_FAILED');
    mock.timers.setTime(t0 + 5);
    store.recordToolRecovery({ id: experienceEventId('scope-matrix', 'reopen-recovery'), target: 'tool:reopen' });
    mock.timers.setTime(t0 + 6);
    fail('reopen-real-2', 'tool:reopen', 'CODE_RUN_FAILED');
    for (let i = 0; i < 12; i += 1) fail(`noise-${i}`, `tool:noise_${i}`, 'CODE_RUN_FAILED');
    // Failure denominator fields must round-trip identically on both paths.
    store.recordFailure({
      id: experienceEventId('scope-matrix', 'metrics'),
      type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:metrics',
      metrics: { attemptsSinceFailure: 4, successesSinceFailure: 3 },
    });
    store.close();
    const targets = ['tool:read', 'tool:alpha', 'tool:beta', 'tool:gamma', 'tool:delta', 'tool:same', 'tool:reopen', 'tool:missing', 'tool:read_file'];
    withStorePair(t, root, ({ indexed, plain }) => {
      for (const target of targets) {
        assert.deepEqual(outcomeOfCall(() => indexed.latestToolFailure(target)),
          outcomeOfCall(() => plain.latestToolFailure(target)), `latestToolFailure mismatch for ${target}`);
      }
      // Both paths keep the whole canonical projection, effect stats and
      // failure denominator identical.
      assert.deepEqual(indexed.discover().records, plain.discover().records);
      assert.equal(indexed.discover().records.find(row => row.scope === 'tool metrics')?.metrics.attemptssincefailure.sum, 4);
      const indexedPlan = planEvolutionCandidates({ knowledge: indexed.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
      const plainPlan = planEvolutionCandidates({ knowledge: plain.discover().records, failureMemory: [] }, { now: PLANNER_NOW });
      assert.deepEqual(indexedPlan, plainPlan);
    });
  } finally {
    mock.timers.reset();
  }
});

test('indexed and unindexed stores agree on guarded recovery writes and stale rejection', (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(root);
    const realId = experienceEventId('scope-write', 'real');
    store.recordFailure({ id: realId, type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
    mock.timers.setTime(t0 + 1);
    store.recordFailure({ id: experienceEventId('scope-write', 'caller'), type: 'tool/error', code: 'INVALID_ARGS', target: 'tool:read' });
    const wrongId = experienceEventId('scope-write', 'wrong');
    const rightId = experienceEventId('scope-write', 'right');
    store.close();
    withStorePair(t, root, ({ indexed, plain }) => {
      const indexedStale = indexed.recordToolRecovery({
        id: experienceEventId('scope-write', 'stale'), target: 'tool:read', expectedFailureId: wrongId,
      });
      const plainStale = plain.recordToolRecovery({
        id: experienceEventId('scope-write', 'stale'), target: 'tool:read', expectedFailureId: wrongId,
      });
      assert.equal(indexedStale.stale, true);
      assert.deepEqual(indexedStale, plainStale);
      assert.deepEqual(indexed.discover().records.map(row => row.key).sort(),
        plain.discover().records.map(row => row.key).sort());
      mock.timers.setTime(t0 + 2);
      const indexedOk = indexed.recordToolRecovery({
        id: experienceEventId('scope-write', 'ok'), target: 'tool:read', expectedFailureId: realId,
      });
      const plainOk = plain.recordToolRecovery({
        id: experienceEventId('scope-write', 'ok'), target: 'tool:read', expectedFailureId: realId,
      });
      assert.deepEqual(indexedOk, plainOk);
      assert.equal(indexedOk.committed, true);
      assert.equal(indexed.latestToolFailure('tool:read'), null);
      assert.equal(plain.latestToolFailure('tool:read'), null);
      assert.deepEqual(indexed.stats(), plain.stats());
    });
  } finally {
    mock.timers.reset();
  }
});

test('indexed lookups fall back to the original scan on irregular or malformed rows and still agree', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  store.recordFailure({ id: experienceEventId('irregular', 'base'), type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
  store.close();
  const file = path.join(root, 'experience.sqlite');
  const db = new DatabaseSync(file);
  const insert = (key, body, revision) => db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run(key, body, revision);
  const goodId = experienceEventId('irregular', 'inserted');
  // Pretty-printed JSON does not contain the exact canonical marker substring,
  // so neither path may match it.
  insert('knowledge:pretty', `{ "issueType": "tool failure", "scope": "tool:pretty", "lastSeen": "2026-11-01T00:00:00.000Z", "eventIds": ["${goodId}"] }`, 100);
  // Escaped scope decodes to the same value but lacks the exact marker text.
  insert('knowledge:escaped', JSON.stringify({ issueType: 'tool failure', scope: 'tool escaped', lastSeen: '2026-11-01T00:00:00.000Z', eventIds: [goodId] }).replace('tool escaped', 'tool\\u0020escaped'), 101);
  // Duplicate scope key: the original scan matches either marker occurrence and
  // JSON.parse keeps the last value; the irregular index routes this to it.
  insert('knowledge:duplicate-scope', `{"issueType":"tool failure","scope":"tool write","scope":"tool dup","lastSeen":"2026-11-01T00:00:00.000Z","eventIds":["${goodId}"]}`, 102);
  // Nested marker with a different top-level issueType: the original `instr`
  // matches the nested text, JSON.parse classifies the top-level fields.
  insert('knowledge:nested', JSON.stringify({
    issueType: 'other', lastSeen: '2026-11-01T00:00:00.000Z', eventIds: [goodId],
    nested: { issueType: 'tool failure', scope: 'tool nested' },
  }), 103);
  // Malformed body that still contains both marker substrings: both paths must
  // reach JSON.parse and reject identically instead of silently skipping it.
  insert('knowledge:malformed', '{"issueType":"tool failure","scope":"tool malformed",', 104);
  // Malformed recovery row for a scope with a real failure.
  db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:bad-recovery',
    '{"issueType":"tool recovery","scope":"tool read",', 105);
  db.close();
  withStorePair(t, root, ({ indexed, plain }) => {
    for (const target of ['tool:read', 'tool:pretty', 'tool escaped', 'tool write', 'tool dup', 'tool nested', 'tool malformed', 'tool:missing']) {
      const indexedOutcome = outcomeOfCall(() => indexed.latestToolFailure(target));
      const plainOutcome = outcomeOfCall(() => plain.latestToolFailure(target));
      assert.deepEqual(indexedOutcome, plainOutcome, `irregular lookup mismatch for ${target}`);
    }
    assert.equal(outcomeOfCall(() => indexed.latestToolFailure('tool:read')).ok, false,
      'a malformed matching recovery row is rejected, not skipped');
  });
});

test('historical schema 1 stores without indexes keep working and can install the tool-scope indexes offline', async (t) => {
  const { openSharedExperienceV1Baseline } = await import('./fixtures/shared-experience-v1.js');
  const root = temporary(t);
  const seed = openSharedExperienceV1Baseline(root);
  seed.recordFailure({ id: experienceEventId('v1-scope', 1), type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:read' });
  seed.close();
  const beforeStore = openSharedExperience(root);
  assert.equal(beforeStore.schemaVersion, 1);
  const failureId = beforeStore.latestToolFailure('tool:read')?.id;
  assert.ok(failureId);
  beforeStore.close();
  const report = installToolScopeIndexes(root);
  assert.equal(report.installed, true);
  assert.deepEqual(report.installedIndexes.sort(), [TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_NAME].sort());
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.userVersionBefore, 1);
  assert.equal(report.userVersionAfter, 1);
  const afterStore = openSharedExperience(root);
  try {
    assert.equal(afterStore.schemaVersion, 1);
    assert.equal(afterStore.latestToolFailure('tool:read')?.id, failureId);
    assert.equal(afterStore.recordToolRecovery({ id: experienceEventId('v1-scope', 2), target: 'tool:read' }).committed, true);
    assert.equal(afterStore.latestToolFailure('tool:read'), null);
  } finally { afterStore.close(); }
});


test('many same-scope failure rows keep selection and guarded recovery identical across paths', (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(root);
    const alpha = (index) => {
      let n = index + 1; let out = '';
      while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(97 + r) + out; n = Math.floor((n - 1) / 26); }
      return out;
    };
    let latestActionableId = null;
    for (let i = 0; i < 120; i += 1) {
      latestActionableId = experienceEventId('bulk-scope', i);
      store.recordFailure({
        id: latestActionableId, type: 'tool/error', code: `CODE_${alpha(i).toUpperCase()}`, target: 'tool:bulk',
      });
    }
    mock.timers.setTime(t0 + 100);
    const genericId = experienceEventId('bulk-scope', 'generic');
    store.recordFailure({ id: genericId, type: 'tool/error', code: null, target: 'tool:bulk' });
    mock.timers.setTime(t0 + 200);
    const callerId = experienceEventId('bulk-scope', 'caller');
    store.recordFailure({ id: callerId, type: 'tool/error', code: 'INVALID_ARGS', target: 'tool:bulk' });
    store.close();
    withStorePair(t, root, ({ indexed, plain }) => {
      assert.equal(indexed.latestToolFailure('tool:bulk')?.id, latestActionableId);
      assert.deepEqual(indexed.latestToolFailure('tool:bulk'), plain.latestToolFailure('tool:bulk'));
      assert.deepEqual(indexed.discover().records, plain.discover().records);
      const indexedStale = indexed.recordToolRecovery({
        id: experienceEventId('bulk-scope', 'stale-recovery'), target: 'tool:bulk', expectedFailureId: callerId,
      });
      const plainStale = plain.recordToolRecovery({
        id: experienceEventId('bulk-scope', 'stale-recovery'), target: 'tool:bulk', expectedFailureId: callerId,
      });
      assert.equal(indexedStale.stale, true);
      assert.deepEqual(indexedStale, plainStale);
      mock.timers.setTime(t0 + 300);
      const indexedOk = indexed.recordToolRecovery({
        id: experienceEventId('bulk-scope', 'recovery'), target: 'tool:bulk', expectedFailureId: latestActionableId,
      });
      const plainOk = plain.recordToolRecovery({
        id: experienceEventId('bulk-scope', 'recovery'), target: 'tool:bulk', expectedFailureId: latestActionableId,
      });
      assert.deepEqual(indexedOk, plainOk);
      assert.equal(indexedOk.committed, true);
      assert.equal(indexed.latestToolFailure('tool:bulk'), null);
      assert.equal(plain.latestToolFailure('tool:bulk'), null);
    });
  } finally {
    mock.timers.reset();
  }
});


test('a lone nested issueType marker without a top-level issueType still falls back', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  store.close();
  const id = createHash('sha256').update('only-nested-issue-marker').digest('hex');
  const db = new DatabaseSync(path.join(root, 'experience.sqlite'));
  db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:only-nested-issue-marker', JSON.stringify({
    scope: 'tool read',
    lastSeen: '2026-11-01T00:00:00.000Z',
    eventIds: [id],
    payload: { issueType: 'tool failure' },
  }), 1);
  db.close();
  withStorePair(t, root, ({ indexed, plain }) => {
    assert.deepEqual(outcomeOfCall(() => indexed.latestToolFailure('tool:read')),
      outcomeOfCall(() => plain.latestToolFailure('tool:read')),
      'indexed and unindexed stores must agree on the lone nested-marker row');
    assert.equal(indexed.latestToolFailure('tool:read')?.id, id,
      'the raw marker the legacy scan matches must remain visible through the indexed store');
  });
});

test('nested, spaced, escaped, duplicate and aliased scope markers fall back and match unindexed', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  store.close();
  const db = new DatabaseSync(path.join(root, 'experience.sqlite'));
  const at = (second) => `2026-11-01T00:00:${String(second).padStart(2, '0')}.000Z`;
  const event = (name) => createHash('sha256').update(`scope-marker:${name}`).digest('hex');
  const insert = (key, body, revision) => db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run(key, body, revision);
  // Exact reported regression: top-level issueType matches, no top-level scope,
  // nested payload marker is the scope the original `instr` scan matches.
  insert('knowledge:nested-no-top', JSON.stringify({
    issueType: 'tool failure', lastSeen: at(1), eventIds: [event('nested-no-top')],
    payload: { scope: 'tool nested scope' },
  }), 1);
  // Top-level scope key has whitespace and a different value; the nested
  // canonical marker is what the original scan matches.
  insert('knowledge:nested-spaced', JSON.stringify({
    issueType: 'tool failure', scope: 'tool spaced outer', lastSeen: at(2), eventIds: [event('nested-spaced')],
    payload: { scope: 'tool nested spaced' },
  }).replace('"scope":"tool spaced outer"', '"scope": "tool spaced outer"'), 2);
  // Escaped top-level scope key decodes differently from the nested canonical
  // marker; the single raw `"scope":` occurrence is nested, not top-level.
  insert('knowledge:nested-escaped-key', `{"issueType":"tool failure","sc\\u006fpe":"top level value","payload":{"scope":"tool nested escaped"},"lastSeen":${JSON.stringify(at(3))},"eventIds":[${JSON.stringify(event('nested-escaped'))}]}`, 3);
  // Duplicate scope keys: both raw markers exist and JSON.parse keeps the last.
  insert('knowledge:duplicate-scope', `{"issueType":"tool failure","scope":"tool first scope","scope":"tool duplicate scope","lastSeen":${JSON.stringify(at(4))},"eventIds":[${JSON.stringify(event('duplicate'))}]}`, 4);
  // IssueType alias: only a nested marker matches the old raw `instr` scan.
  insert('knowledge:nested-issue-alias', JSON.stringify({
    issueType: 'other', lastSeen: at(5), eventIds: [event('alias')],
    payload: { issueType: 'tool failure', scope: 'tool alias scope' },
  }), 5);
  // Canonical failure plus a nested recovery row resolves the target.
  insert('knowledge:nested-recovered-failure', JSON.stringify({
    issueType: 'tool failure', scope: 'tool nested recovered', lastSeen: at(6), eventIds: [event('nested-recovered-failure')],
  }), 6);
  insert('knowledge:nested-recovered-recovery', JSON.stringify({
    issueType: 'tool recovery', lastSeen: at(7), eventIds: [event('nested-recovered-recovery')],
    payload: { scope: 'tool nested recovered' },
  }), 7);
  // Escaped scope value alone: raw marker does not exist for "tool escaped",
  // and both paths must agree that it is absent.
  insert('knowledge:escaped-scope-value', JSON.stringify({
    issueType: 'tool failure', scope: 'tool escaped', lastSeen: at(8), eventIds: [event('escaped-value')],
  }).replace('tool escaped', 'tool\\u0020escaped'), 8);
  // No top-level issueType (its SQL comparison is NULL), top-level canonical
  // scope, and a nested marker the original raw scan still matches. The SQL
  // regular-row predicate must not let NULL look "not irregular".
  insert('knowledge:nested-issue-marker-no-top', JSON.stringify({
    scope: 'tool nested issue marker', lastSeen: at(9), eventIds: [event('nested-issue-marker')],
    payload: { issueType: 'tool failure' },
  }), 9);
  db.close();

  withStorePair(t, root, ({ indexed, plain }) => {
    const targets = [
      'tool:nested_scope', 'tool:nested_spaced', 'tool:nested_escaped', 'tool:first_scope',
      'tool:duplicate_scope', 'tool:alias_scope', 'tool:nested_recovered', 'tool:escaped',
      'tool:nested_issue_marker', 'tool:missing',
    ];
    for (const target of targets) {
      const indexedOutcome = outcomeOfCall(() => indexed.latestToolFailure(target));
      const plainOutcome = outcomeOfCall(() => plain.latestToolFailure(target));
      assert.deepEqual(indexedOutcome, plainOutcome, `marker fallback mismatch for ${target}`);
    }
    for (const target of ['tool:nested_scope', 'tool:nested_spaced', 'tool:nested_escaped',
      'tool:first_scope', 'tool:duplicate_scope', 'tool:alias_scope', 'tool:nested_issue_marker']) {
      const result = indexed.latestToolFailure(target);
      assert.ok(result?.id, `expected a failure for ${target}, got ${JSON.stringify(result)}`);
    }
    assert.equal(indexed.latestToolFailure('tool:nested_recovered'), null,
      'a nested-marker recovery newer than its failure must resolve the target');
    assert.equal(plain.latestToolFailure('tool:nested_recovered'), null);
    assert.equal(indexed.latestToolFailure('tool:escaped'), null);
    assert.equal(plain.latestToolFailure('tool:escaped'), null);
  });
});
