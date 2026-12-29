// P2/M11 acceptance: read-only conclusion-index status, explicit offline index
// recommendation in the unified review, bounded discovery truncation facts, and
// no automatic history deletion / index installation / background retention.
//
// Separate cross-module fixture: it drives the real shared-experience SQLite
// store plus the real orchestrator.reviewSelfEvolution/plan hand-off over
// isolated temporary homes and stores.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { EvolutionOrchestrator } from '../lib/orchestrator.js';
import {
  CONCLUSION_INDEX_NAME,
  openSharedExperience,
  sharedExperienceLocation,
} from '../lib/shared-experience.js';
import { openSharedExperienceV1Baseline } from './fixtures/shared-experience-v1.js';
import { resolveEvolutionPaths } from '../lib/diagnostics.js';
import { context } from './fixtures/runtime-inspect.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-discovery-capacity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const hash = (value) => createHash('sha256').update(value).digest('hex');

let seedSequence = 0;
function seedFailure(store, target) {
  seedSequence += 1;
  store.recordFailure({
    id: hash(`capacity-seed-${seedSequence}-${target}`),
    type: 'tool/error',
    code: 'HOST_OPERATION_FAILED',
    target,
  });
}

function dropConclusionIndex(storeRoot) {
  const { file } = sharedExperienceLocation(storeRoot, { create: false });
  const db = new DatabaseSync(file);
  try {
    db.exec(`DROP INDEX IF EXISTS ${CONCLUSION_INDEX_NAME}`);
  } finally { db.close(); }
}

function databaseState(storeRoot) {
  const { file } = sharedExperienceLocation(storeRoot, { create: false });
  const db = new DatabaseSync(file);
  try {
    const indexes = db.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' ORDER BY name").all();
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const userVersion = db.prepare('PRAGMA user_version').get().user_version;
    const events = db.prepare('SELECT count(*) AS n FROM events').get().n;
    const knowledge = db.prepare('SELECT count(*) AS n FROM knowledge').get().n;
    const files = ['experience.sqlite', 'experience.sqlite-wal']
      .map((name) => {
        const full = path.join(storeRoot, name);
        if (!fs.existsSync(full)) return { name, present: false };
        const stat = fs.statSync(full);
        return { name, present: true, size: stat.size, mtimeMs: stat.mtimeMs };
      });
    return { indexes, tables, userVersion, events, knowledge, files };
  } finally { db.close(); }
}

function storedIndexNames(state) {
  return state.indexes.map((row) => row.name);
}

test('conclusionIndexStatus reports a fresh schema 2 index without writing', (t) => {
  const storeRoot = path.join(temporary(t), 'store');
  const store = openSharedExperience(storeRoot);
  t.after(() => { try { store.close(); } catch { /* closed by test */ } });
  assert.equal(typeof store.conclusionIndexStatus, 'function',
    'openSharedExperience() must expose conclusionIndexStatus()');
  const before = databaseState(storeRoot);
  const status = store.conclusionIndexStatus();
  const again = store.conclusionIndexStatus();
  assert.equal(status.schemaVersion, 2);
  assert.ok(status.conclusionIndex && typeof status.conclusionIndex === 'object');
  assert.equal(typeof status.conclusionIndex.installed, 'boolean');
  assert.equal(status.conclusionIndex.installed, true);
  assert.deepEqual(again, status, 'conclusionIndexStatus must be deterministic');
  assert.ok(storedIndexNames(before).includes(CONCLUSION_INDEX_NAME));
  assert.deepEqual(databaseState(storeRoot), before,
    'reading conclusionIndexStatus must not create/drop indexes or write the store');
});

test('conclusionIndexStatus reports missing for a dropped schema 2 index and a schema 1 store', async (t) => {
  // Schema 2 with the additive index dropped before reopen.
  const droppedRoot = path.join(temporary(t), 'dropped');
  const created = openSharedExperience(droppedRoot);
  created.close();
  dropConclusionIndex(droppedRoot);
  const dropped = openSharedExperience(droppedRoot);
  t.after(() => { try { dropped.close(); } catch { /* closed by test */ } });
  const beforeDropped = databaseState(droppedRoot);
  assert.equal(storedIndexNames(beforeDropped).includes(CONCLUSION_INDEX_NAME), false);
  const droppedStatus = dropped.conclusionIndexStatus();
  assert.equal(droppedStatus.schemaVersion, 2);
  assert.equal(droppedStatus.conclusionIndex.installed, false);
  assert.deepEqual(dropped.conclusionIndexStatus(), droppedStatus);
  const afterDropped = databaseState(droppedRoot);
  assert.deepEqual(afterDropped, beforeDropped,
    'reading status must not silently install the missing conclusion index');
  assert.equal(storedIndexNames(afterDropped).includes(CONCLUSION_INDEX_NAME), false);

  // Genuine schema 1 store from the frozen baseline fixture.
  const legacyRoot = path.join(temporary(t), 'legacy');
  const legacySeed = openSharedExperienceV1Baseline(legacyRoot);
  legacySeed.close();
  const legacy = openSharedExperience(legacyRoot);
  t.after(() => { try { legacy.close(); } catch { /* closed by test */ } });
  const beforeLegacy = databaseState(legacyRoot);
  const legacyStatus = legacy.conclusionIndexStatus();
  assert.equal(legacyStatus.schemaVersion, 1);
  assert.equal(legacyStatus.conclusionIndex.installed, false);
  assert.deepEqual(databaseState(legacyRoot), beforeLegacy,
    'reading status on a schema 1 store must not migrate or write');
});

// Minimal orchestrator context mirroring the real review hand-off, without
// touching any real DSH home or profile.
function stubbedContext() {
  const ctx = context();
  ctx.get = (name) => {
    if (name === 'pluginPackages') return { packageOf: () => null };
    if (name === 'profileContext') return { name: 'desktop' };
    return { list: () => [] };
  };
  ctx.dynamicCordisRunner = { snapshot: () => [] };
  return ctx;
}

async function reviewFixture(t, { schema = 2, unindexed = false, seedCount = 4 } = {}) {
  const root = temporary(t);
  const home = path.join(root, 'home');
  const dataRoot = path.join(root, 'data');
  fs.mkdirSync(dataRoot, { recursive: true });
  const paths = resolveEvolutionPaths({ dshHome: home, dataRoot });
  const storeRoot = path.join(root, 'experience');

  if (schema === 1) {
    const seed = openSharedExperienceV1Baseline(storeRoot);
    seed.close();
  } else {
    const seed = openSharedExperience(storeRoot);
    seed.close();
  }
  if (unindexed) dropConclusionIndex(storeRoot);

  const store = openSharedExperience(storeRoot);
  t.after(() => { try { store.close(); } catch { /* closed by test */ } });
  for (let index = 0; index < seedCount; index += 1) seedFailure(store, `tool:seed-${index}`);

  const core = new EvolutionOrchestrator(stubbedContext(), {
    dshHome: home,
    presetDir: dataRoot,
    startupDrift: false,
    sharedExperience: store,
    eventBridge: { emit: () => ({}) },
    eventBridgePath: path.join(dataRoot, 'events.jsonl'),
    eventBridgeKey: 'k'.repeat(32),
    driftStatePath: path.join(root, 'drift.json'),
    memoryPath: path.join(dataRoot, 'memory.json'),
  });
  return { root, home, dataRoot, paths, storeRoot, store, core };
}

function storageSignalOf(reviewed) {
  const signals = reviewed?.selfEvolution?.productionSignals;
  assert.ok(signals && typeof signals === 'object' && !Array.isArray(signals),
    `selfEvolution.productionSignals must be an additive object: ${JSON.stringify(reviewed?.selfEvolution)}`);
  const storage = signals.storage;
  assert.ok(storage && typeof storage === 'object' && !Array.isArray(storage),
    `selfEvolution.productionSignals.storage must be an additive object: ${JSON.stringify(signals)}`);
  assert.ok(Object.hasOwn(storage, 'conclusionIndex'),
    `productionSignals.storage.conclusionIndex is required: ${JSON.stringify(storage)}`);
  assert.ok(['installed', 'missing', 'unknown'].includes(storage.conclusionIndex),
    `conclusionIndex must use the closed vocabulary installed/missing/unknown: ${JSON.stringify(storage)}`);
  assert.equal(typeof storage.recommendation, 'string',
    `productionSignals.storage.recommendation must be a string: ${JSON.stringify(storage)}`);
  return storage;
}

test('review exposes an installed conclusion index without writing or deleting history', async (t) => {
  const env = await reviewFixture(t, { schema: 2, seedCount: 4 });
  const before = databaseState(env.storeRoot);
  const first = await env.core.reviewSelfEvolution();
  const second = await env.core.reviewSelfEvolution();
  const storage = storageSignalOf(first);
  assert.equal(storage.conclusionIndex, 'installed');
  assert.equal(storage.recommendation.includes('--install-conclusion-index'), false,
    'an installed index must not recommend the offline installation command');
  assert.deepEqual(storageSignalOf(second), storage);
  assert.deepEqual(second.selfEvolution.productionSignals, first.selfEvolution.productionSignals,
    'repeated review calls must be deterministic');
  assert.deepEqual(databaseState(env.storeRoot), before,
    'review must not install/drop indexes, write rows, or change file mtimes');
});

test('review recommends the explicit offline index command when the index is missing', async (t) => {
  for (const variant of [
    { label: 'schema2-unindexed', schema: 2, unindexed: true },
    { label: 'schema1-legacy', schema: 1, unindexed: false },
  ]) {
    const env = await reviewFixture(t, { schema: variant.schema, unindexed: variant.unindexed, seedCount: 4 });
    const before = databaseState(env.storeRoot);
    assert.equal(storedIndexNames(before).includes(CONCLUSION_INDEX_NAME), false, `${variant.label}: precondition`);
    const reviewed = await env.core.reviewSelfEvolution();
    const storage = storageSignalOf(reviewed);
    assert.equal(storage.conclusionIndex, 'missing', `${variant.label}: missing index must be reported`);
    assert.ok(storage.recommendation.includes('--install-conclusion-index'),
      `${variant.label}: missing index must point at the explicit offline command: ${storage.recommendation}`);
    const again = await env.core.reviewSelfEvolution();
    assert.deepEqual(storageSignalOf(again), storage, `${variant.label}: repeated review must be deterministic`);
    const after = databaseState(env.storeRoot);
    assert.deepEqual(after, before,
      `${variant.label}: review must not auto-install the index, write, or change mtimes`);
    assert.equal(storedIndexNames(after).includes(CONCLUSION_INDEX_NAME), false,
      `${variant.label}: no automatic index installation`);
  }
});

test('discover exposes bounded window/scanned facts and keeps small reads untruncated', (t) => {
  const root = temporary(t);
  const storeRoot = path.join(root, 'store');
  const store = openSharedExperience(storeRoot);
  t.after(() => { try { store.close(); } catch { /* closed by test */ } });
  for (let index = 0; index < 6; index += 1) seedFailure(store, `tool:window-${index}`);
  const before = databaseState(storeRoot);

  const truncated = store.discover({ window: 3 });
  assert.equal(truncated.source, 'shared-knowledge');
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.count, 6);
  assert.equal(truncated.considered, 3);
  assert.equal(truncated.window, 3,
    'discover() must expose the bounded window as an additive field');
  assert.ok(Number.isInteger(truncated.scanned)
    && truncated.scanned >= truncated.considered
    && truncated.scanned <= truncated.count,
  `discover() must expose bounded scanned rows: ${JSON.stringify({ scanned: truncated.scanned, count: truncated.count, considered: truncated.considered })}`);
  assert.deepEqual(store.discover({ window: 3 }), truncated, 'discover must be deterministic');
  assert.deepEqual(databaseState(storeRoot), before, 'discover must remain read-only');

  const smallRoot = path.join(root, 'small');
  const small = openSharedExperience(smallRoot);
  t.after(() => { try { small.close(); } catch { /* closed by test */ } });
  for (let index = 0; index < 2; index += 1) seedFailure(small, `tool:small-${index}`);
  const complete = small.discover({ window: 10 });
  assert.equal(complete.truncated, false);
  assert.equal(complete.count, 2);
  assert.equal(complete.considered, 2);
  assert.equal(complete.window, 10);
  assert.equal(complete.scanned, 2);
});

test('plan surfaces the bounded discovery truncation without writing or deleting history', async (t) => {
  const env = await reviewFixture(t, { schema: 2, seedCount: 505 });
  const before = databaseState(env.storeRoot);
  const plan = env.core.plan({});
  assert.equal(plan.ok, true);
  assert.equal(plan.sources.truncated, true,
    'plan must keep reporting a truncated bounded discovery window through sources.truncated');
  assert.ok(plan.sources.shared <= 500,
    `plan must stay inside its bounded discovery window: ${plan.sources.shared}`);
  assert.equal(databaseState(env.storeRoot).events, before.events);
  assert.equal(databaseState(env.storeRoot).knowledge, before.knowledge);
  assert.deepEqual(databaseState(env.storeRoot), before,
    'plan must not auto-install indexes, delete history, or write the store');
});
