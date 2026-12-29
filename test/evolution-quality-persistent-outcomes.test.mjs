// P2/M10 acceptance: persistent denominators across process/collector restarts,
// recovery facts still gated by the clean-success threshold, bounded write
// budget, no tool payload leakage, no timers, and structured degradation
// detection for the two declared `read` outcomes.
//
// Separate cross-module fixture: it drives the real lightweight collector over
// a temporary SQLite store, disposes and re-creates the collector to simulate a
// restart, then feeds the persisted projection into the planner.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { mock } from 'node:test';
import { Context } from '@deepseek-ai/cordis';

import { apply as applyCollector, detectDegradation } from '../lib/experience-collector.js';
import { planEvolutionCandidates } from '../lib/experience-plan.js';
import { sharedExperienceLocation } from '../lib/shared-experience.js';

const PLANNER_NOW = Date.UTC(2026, 10, 1, 0, 10, 0);

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-persistent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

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

const failed = (code = 'CODE_RUN_FAILED') => ({ isError: true, error: { message: 'failed', info: { code } } });
const succeeded = () => ({ isError: false });

function emitFailures(app, agent, prefix, count) {
  for (let index = 0; index < count; index += 1) {
    app.emit('tools/result', { agent, name: 'read', callId: `${prefix}-fail-${index}` }, failed());
  }
}

function emitSuccesses(app, agent, prefix, count) {
  for (let index = 0; index < count; index += 1) {
    app.emit('tools/result', { agent, name: 'read', callId: `${prefix}-ok-${index}` }, succeeded());
  }
}

const recoveryRows = (records) => records.filter((row) => row.issueType === 'tool recovery');

function targetRecords(records) {
  return records.filter((row) => row.scope === 'tool read' || row.problem === 'tool read');
}

test('three failures then two clean successes remain visible after a collector restart without faking recovery', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const agent = { id: 'persist-below-threshold' };
    const first = await openCollectorAt(root);
    emitFailures(first.app, agent, 'below-fail', 3);
    mock.timers.setTime(t0 + 1000);
    emitSuccesses(first.app, agent, 'below-ok', 2);
    await first.fiber.dispose();

    // Process restart: new Cordis context, new SQLite connection, empty LRU.
    const second = await openCollectorAt(root);
    t.after(async () => { await second.fiber.dispose(); });
    const records = second.store.discover().records;

    assert.equal(recoveryRows(records).length, 0,
      'two clean successes are below the recovery threshold and must not write a tool/recovery fact');

    const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
    const candidate = plan.candidates.find((row) => row.problemKey === 'tool read');
    assert.equal(plan.rejected.some((row) => row.problemKey === 'tool read' && row.reason === 'already-resolved'), false,
      'below-threshold successes must not resolve the target');
    assert.ok(candidate, `tool read should still be a candidate after restart: ${JSON.stringify(plan)}`);

    const persistedSuccessCount = targetRecords(records)
      .filter((row) => row.issueType !== 'tool recovery')
      .reduce((total, row) => total + (Number.isFinite(Number(row.successCount)) ? Number(row.successCount) : 0), 0);
    const observedSuccesses = Number.isFinite(Number(candidate.observedSuccesses)) ? Number(candidate.observedSuccesses) : 0;
    const denominatorVisible = persistedSuccessCount >= 2
      || observedSuccesses >= 2
      || (typeof candidate.observedFailureRate === 'number'
        && candidate.observedFailureRate < 1
        && observedSuccesses >= 2);
    assert.ok(denominatorVisible,
      `persisted denominator must retain the two clean successes across restart: persistedSuccessCount=${persistedSuccessCount} observedSuccesses=${observedSuccesses} observedFailureRate=${candidate.observedFailureRate}`);
  } finally {
    mock.timers.reset();
  }
});

test('five clean successes split across a collector restart write one recovery fact', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const agent = { id: 'persist-recovery-split' };
    const first = await openCollectorAt(root);
    emitFailures(first.app, agent, 'split-fail', 2);
    mock.timers.setTime(t0 + 1000);
    emitSuccesses(first.app, agent, 'split-a', 3);
    await first.fiber.dispose();

    const second = await openCollectorAt(root);
    t.after(async () => { await second.fiber.dispose(); });
    mock.timers.setTime(t0 + 2000);
    emitSuccesses(second.app, agent, 'split-b', 2);
    const records = second.store.discover().records;

    assert.equal(recoveryRows(records).length, 1,
      'the persisted three plus the two new clean successes must reach the recovery threshold across the restart');
    const plan = planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: PLANNER_NOW });
    assert.equal(plan.candidates.some((row) => row.problemKey === 'tool read'), false,
      `a recovered target must not stay a candidate: ${JSON.stringify(plan)}`);
    assert.equal(plan.rejected.find((row) => row.problemKey === 'tool read')?.reason, 'already-resolved',
      `the durable recovery must resolve the target strictly after the failure: ${JSON.stringify(plan)}`);
  } finally {
    mock.timers.reset();
  }
});

test('twenty clean successes after a failure stay inside a bounded write budget', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const collector = await openCollectorAt(root);
    t.after(async () => { await collector.fiber.dispose(); });
    const agent = { id: 'persist-budget' };
    emitFailures(collector.app, agent, 'budget-fail', 5);
    const before = collector.store.stats();
    mock.timers.setTime(t0 + 1000);
    emitSuccesses(collector.app, agent, 'budget-ok', 20);
    const after = collector.store.stats();

    const deltaEvents = after.events - before.events;
    const deltaKnowledge = after.knowledge - before.knowledge;
    assert.ok(deltaEvents >= 1, 'the recovery episode must persist at least one success fact');
    assert.ok(deltaEvents <= 6, `success writes must be bounded, got ${deltaEvents} event rows for 20 successes`);
    assert.ok(deltaKnowledge >= 0 && deltaKnowledge <= 3,
      `success knowledge rows must stay bounded, got ${deltaKnowledge} new rows for 20 successes`);
  } finally {
    mock.timers.reset();
  }
});

test('collected outcomes do not copy tool payloads, run synchronously, or schedule timers', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  const SENTINEL = 'SENTINEL-persistent-outcome-payload-9f3c';
  const root = temporary(t);
  const collector = await openCollectorAt(root);
  t.after(async () => { await collector.fiber.dispose(); });
  const agent = { id: 'persist-leak' };
  const originalSetTimeout = globalThis.setTimeout;
  const originalSetInterval = globalThis.setInterval;
  let timersScheduled = 0;
  globalThis.setTimeout = (...args) => { timersScheduled += 1; return originalSetTimeout(...args); };
  globalThis.setInterval = (...args) => { timersScheduled += 1; return originalSetInterval(...args); };
  try {
    for (let index = 0; index < 2; index += 1) {
      collector.app.emit('tools/result',
        { agent, name: 'read', callId: `leak-fail-${index}`, arguments: { secret: SENTINEL } },
        { isError: true, error: { message: SENTINEL, info: { code: 'CODE_RUN_FAILED' } }, content: [{ text: SENTINEL }], value: { text: SENTINEL } });
    }
    mock.timers.setTime(t0 + 1000);
    for (let index = 0; index < 5; index += 1) {
      collector.app.emit('tools/result',
        { agent, name: 'read', callId: `leak-ok-${index}`, arguments: { secret: SENTINEL } },
        { isError: false, content: [{ text: SENTINEL }], value: { path: `/tmp/${SENTINEL}`, lines: [{ text: SENTINEL }] } });
    }
    // Synchronous receipt: the store already contains the facts with no awaited
    // background pass.
    assert.ok(collector.store.stats().events > 0, 'collection must commit synchronously from the event handler');
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.setInterval = originalSetInterval;
  }
  assert.equal(timersScheduled, 0, 'the collector must not schedule timers or background work');

  const { file } = sharedExperienceLocation(path.join(root, 'shared-experience'), { create: false });
  const db = new DatabaseSync(file);
  let bodies;
  try {
    bodies = db.prepare('SELECT body FROM knowledge').all().map((row) => row.body);
  } finally { db.close(); }
  assert.ok(bodies.length > 0);
  for (const body of bodies) {
    assert.equal(String(body).includes(SENTINEL), false, 'tool payload sentinel must never enter the shared store');
  }
  assert.equal(JSON.stringify(collector.store.discover()).includes(SENTINEL), false);
  mock.timers.reset();
});

test('detectDegradation keeps structured read contracts and rejects unknown tools', () => {
  const truncated = detectDegradation({ name: 'read' }, {
    isError: false,
    value: { path: '/tmp/truncated.json', lines: [{ text: `${'x'.repeat(2000)}... (line truncated to 2000 chars)` }] },
  });
  assert.deepEqual(truncated, { target: 'tool:read', kind: 'line-truncated', path: '/tmp/truncated.json' });

  const capped = detectDegradation({ name: 'read' }, {
    isError: false,
    content: [{ text: 'body\n(Output capped. Showing lines 1-100. Use offset=101 to continue.)\n</content>' }],
  });
  assert.deepEqual(capped, { target: 'tool:read', kind: 'output-capped', path: null });

  // Same text under another tool is not a declared structured contract.
  assert.equal(detectDegradation({ name: 'grep' }, {
    isError: false,
    content: [{ text: 'body\n(Output capped. Showing lines 1-100. Use offset=101 to continue.)\n</content>' }],
  }), null);
  assert.equal(detectDegradation({ name: 'bash' }, {
    isError: false,
    value: { lines: [{ text: `${'x'.repeat(2000)}... (line truncated to 2000 chars)` }] },
  }), null);
  // Keyword-shaped prose that is not the structured footer must not trigger.
  assert.equal(detectDegradation({ name: 'read' }, {
    isError: false,
    content: [{ text: 'Output capped earlier but this is ordinary file content' }],
  }), null);
  assert.equal(detectDegradation({ name: 'read' }, {
    isError: true,
    value: { path: '/tmp/x', lines: [{ text: '... (line truncated to 2000 chars)' }] },
  }), null);
});


test('a success checkpoint bound to an older failure cannot satisfy a newer failure episode', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const agentA = { id: 'checkpoint-old-episode-a' };
    const first = await openCollectorAt(root);
    t.after(async () => { await first.fiber.dispose(); });

    // Failure episode F1, then two clean successes persist a checkpoint for F1.
    emitFailures(first.app, agentA, 'f1', 3);
    mock.timers.setTime(t0 + 1000);
    emitSuccesses(first.app, agentA, 'f1-ok', 2);

    // Another path/connection records a newer failure F2 after the checkpoint.
    mock.timers.setTime(t0 + 2000);
    const second = await openCollectorAt(root);
    const agentB = { id: 'checkpoint-newer-failure-b' };
    emitFailures(second.app, agentB, 'f2', 1);
    await second.fiber.dispose();

    // Collector A keeps writing clean successes for its stale local episode.
    // Those successes and checkpoints belong to F1 (or at most the new calls
    // after F2); the two F1 successes must never be added to F2's denominator.
    mock.timers.setTime(t0 + 3000);
    emitSuccesses(first.app, agentA, 'after-f2-a1', 1);
    mock.timers.setTime(t0 + 4000);
    emitSuccesses(first.app, agentA, 'after-f2-a2', 1);

    const afterA = first.store.discover().records;
    assert.equal(recoveryRows(afterA).length, 0,
      'real successes after F2 are below the threshold; no recovery fact may be written yet');
    const planAfterA = planEvolutionCandidates({ knowledge: afterA, failureMemory: [] }, { now: PLANNER_NOW, minOccurrences: 3 });
    const candidateAfterA = planAfterA.candidates.find((row) => row.problemKey === 'tool read');
    assert.ok(candidateAfterA, `the newer failure must stay a candidate: ${JSON.stringify(planAfterA)}`);
    assert.equal(planAfterA.rejected.some((row) => row.problemKey === 'tool read' && row.reason === 'already-resolved'), false);
    const successesAfterA = Number(candidateAfterA.observedSuccesses ?? 0);
    assert.ok(successesAfterA <= 2,
      `F2 must count at most the two post-F2 successes, not the two F1 checkpoint successes (got ${successesAfterA})`);

    // A fresh collector restores from the persisted checkpoint on lookup. A F1
    // checkpoint must not contribute four successes to F2 and trip the
    // five-success recovery threshold after only one new clean success.
    mock.timers.setTime(t0 + 5000);
    const third = await openCollectorAt(root);
    t.after(async () => { await third.fiber.dispose(); });
    const agentC = { id: 'checkpoint-restart-c' };
    emitSuccesses(third.app, agentC, 'after-f2-c1', 1);
    const afterC = third.store.discover().records;

    assert.equal(recoveryRows(afterC).length, 0,
      'only three real successes happened after F2 (A2 + C1); an older checkpoint must not satisfy the threshold');
    const planAfterC = planEvolutionCandidates({ knowledge: afterC, failureMemory: [] }, { now: PLANNER_NOW, minOccurrences: 3 });
    assert.equal(planAfterC.rejected.some((row) => row.problemKey === 'tool read' && row.reason === 'already-resolved'), false,
      `F2 must not be marked already-resolved by an older episode's checkpoint: ${JSON.stringify(planAfterC)}`);
    const candidateAfterC = planAfterC.candidates.find((row) => row.problemKey === 'tool read');
    assert.ok(candidateAfterC, `the unresolved newer failure must remain actionable: ${JSON.stringify(planAfterC)}`);
    const successesAfterC = Number(candidateAfterC.observedSuccesses ?? 0);
    assert.ok(successesAfterC <= 3,
      `only the three post-F2 successes may count for F2 (got ${successesAfterC})`);
  } finally {
    mock.timers.reset();
  }
});
