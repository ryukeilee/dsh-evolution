import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  EXPERIENCE_LEGACY_SCHEMA_VERSION,
  EXPERIENCE_SCHEMA_VERSION,
  experienceEventId,
  openSharedExperience,
} from '../lib/shared-experience.js';
import { inspectSharedExperience, migrateSharedExperience } from '../lib/shared-experience-migration.js';
import { openSharedExperienceV1Baseline } from './fixtures/shared-experience-v1.js';

const migrationModuleUrl = new URL('../lib/shared-experience-migration.js', import.meta.url).href;

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-experience-migration-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const databaseFile = root => path.join(root, 'experience.sqlite');
const backupFile = root => `${databaseFile(root)}.v1-backup`;

function failure(n, code = 'ENOENT', target = 'tool:read_file') {
  return { id: experienceEventId('migration', n), type: 'tool/error', code, target };
}

function readOnly(file) {
  return new DatabaseSync(file, { readOnly: true });
}

function rawLedger(file) {
  const db = readOnly(file);
  try {
    return {
      version: db.prepare('PRAGMA user_version').get().user_version,
      events: db.prepare('SELECT id, digest FROM events ORDER BY id').all().map(row => ({ id: row.id, digest: row.digest })),
      knowledge: db.prepare('SELECT key, body, revision FROM knowledge ORDER BY key').all()
        .map(row => ({ key: row.key, body: row.body, revision: row.revision })),
      tables: db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name),
    };
  } finally { db.close(); }
}

function hexLedger(file) {
  const db = readOnly(file);
  try {
    return db.prepare('SELECT hex(id) AS id, hex(digest) AS digest FROM events ORDER BY id').all()
      .map(row => ({ id: row.id.toLowerCase(), digest: row.digest.toLowerCase() }));
  } finally { db.close(); }
}

function inspectDatabase(file) {
  const db = readOnly(file);
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
    return {
      integrity: db.prepare('PRAGMA integrity_check').get().integrity_check,
      version: db.prepare('PRAGMA user_version').get().user_version,
      tables,
      eventsSql: db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='events'").get()?.sql || '',
      events: tables.includes('events') ? db.prepare('SELECT count(*) AS n FROM events').get().n : null,
      knowledge: tables.includes('knowledge') ? db.prepare('SELECT count(*) AS n FROM knowledge').get().n : null,
    };
  } finally { db.close(); }
}

function legacySnapshot(root) {
  buildLegacyStore(root);
  return rawLedger(databaseFile(root));
}

/** A populated schema 1 store that exercises every existing write family. */
function buildLegacyStore(root) {
  const seed = openSharedExperienceV1Baseline(root);
  seed.close();
  const store = openSharedExperience(root);
  assert.equal(store.schemaVersion, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  for (let n = 0; n < 420; n += 1) {
    const target = n % 4 === 0 ? 'tool:read_file' : `tool:op-${n % 40}`;
    store.recordFailure({ id: experienceEventId('legacy', n), type: 'tool/error', code: n % 7 ? 'ENOENT' : 'EACCES', target });
  }
  for (let n = 0; n < 60; n += 1) {
    store.recordFailure({ id: experienceEventId('legacy', n), type: 'tool/error', code: n % 7 ? 'ENOENT' : 'EACCES', target: n % 4 === 0 ? 'tool:read_file' : `tool:op-${n % 40}` });
  }
  store.recordEvolution({ eventType: 'canary-passed', target: 'tool:stable', eventId: 'evolution:canary-passed:exp-1' },
    '/bridge/execution-events.jsonl', { writer: 'dsh-evolution-orchestrator', sequence: 1 });
  store.recordEvolution({ eventType: 'canary-failed', target: 'tool:stable', eventId: 'evolution:canary-failed:exp-1' },
    '/bridge/execution-events.jsonl', { writer: 'dsh-evolution-orchestrator', sequence: 2 });
  store.recordConclusion({
    experimentId: 'exp-conclusion', decision: 'no-benefit', strategyFingerprint: 'deadbeef',
    strategy: 'increase retries', target: 'tool:edge-cache', occurredAt: '2026-11-10T00:00:00.000Z',
    rootCause: 'stale cache', applicability: { dsh: '0.2.4', cordis: '4.1.0', evolution: '0.2.4' },
  }, 'desktop');
  store.close();
}

function captureCapabilities(root) {
  const store = openSharedExperience(root);
  try {
    return {
      stats: store.stats(),
      recall: store.recall({ problem: 'read_file' }),
      conclusions: store.findConclusions({
        target: 'tool:edge-cache',
        applicability: { dsh: '0.2.4', cordis: '4.1.0', evolution: '0.2.4' },
        strategyFingerprint: 'deadbeef',
      }),
      evolution: store.recall({ target: 'tool:stable' }),
    };
  } finally { store.close(); }
}

test('conversion keeps every event identity and knowledge row; capabilities still answer', t => {
  const root = temporary(t);
  const before = legacySnapshot(root);
  const beforeCapabilities = captureCapabilities(root);
  const beforeBytes = fs.statSync(databaseFile(root)).size;
  assert.equal(before.version, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  // 420 failure facts + 2 evolution facts + 1 conclusion; 60 replays add no rows.
  assert.equal(before.events.length, 423);

  const report = migrateSharedExperience(root);
  assert.equal(report.migrated, true);
  assert.equal(report.fromVersion, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.equal(report.toVersion, EXPERIENCE_SCHEMA_VERSION);
  assert.equal(report.events.before, before.events.length);
  assert.equal(report.events.after, before.events.length);
  assert.equal(report.knowledge.before, before.knowledge.length);
  assert.equal(report.knowledge.after, before.knowledge.length);
  assert.equal(report.reclaimed.vacuumed, true);
  assert.equal(report.bytes.after.freelistCount, 0);
  assert.equal(report.bytes.after.walBytes, 0, 'the report is measured after a unified checkpoint state');

  // The backup is a complete, private schema 1 snapshot of the converted ledger.
  assert.ok(report.backup?.verified);
  assert.equal(report.backup.path, backupFile(root));
  assert.equal(fs.statSync(backupFile(root)).mode & 0o077, 0, 'the backup is private');
  const backup = rawLedger(backupFile(root));
  assert.equal(backup.version, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.deepEqual(backup.events, before.events);
  assert.deepEqual(backup.knowledge, before.knowledge);
  assert.equal(fs.statSync(backupFile(root)).size, beforeBytes);

  const after = rawLedger(databaseFile(root));
  assert.equal(after.version, EXPERIENCE_SCHEMA_VERSION);
  assert.deepEqual(after.tables, ['clock', 'events', 'knowledge']);
  assert.deepEqual(hexLedger(databaseFile(root)), before.events);
  assert.deepEqual(after.knowledge, before.knowledge, 'knowledge rows are byte-identical after conversion');
  const wal = `${databaseFile(root)}-wal`;
  assert.ok(!fs.existsSync(wal) || fs.statSync(wal).size === 0, 'the WAL is checkpointed and truncated');
  const migratedBytes = fs.statSync(databaseFile(root)).size;
  assert.ok(migratedBytes < beforeBytes, `main database ${migratedBytes} should be smaller than ${beforeBytes}`);

  const store = openSharedExperience(root);
  t.after(() => store.close());
  assert.equal(store.schemaVersion, EXPERIENCE_SCHEMA_VERSION);
  assert.deepEqual(store.stats(), beforeCapabilities.stats);
  assert.deepEqual(store.recall({ problem: 'read_file' }), beforeCapabilities.recall);
  assert.deepEqual(store.recall({ target: 'tool:stable' }), beforeCapabilities.evolution);
  assert.deepEqual(store.findConclusions({
    target: 'tool:edge-cache',
    applicability: { dsh: '0.2.4', cordis: '4.1.0', evolution: '0.2.4' },
    strategyFingerprint: 'deadbeef',
  }), beforeCapabilities.conclusions);
  const replay = { id: experienceEventId('post-migration-replay'), type: 'tool/error', code: 'ENOENT', target: 'tool:read_file' };
  assert.equal(store.recordFailure(replay).duplicate, false);
  assert.equal(store.recordFailure(replay).duplicate, true);
  // Same id, different content is still a conflict after the layout change.
  assert.throws(() => store.recordFailure({ ...replay, code: 'EACCES' }), /E_EXPERIENCE_EVENT_CONFLICT/);
  assert.equal(store.stats().events, before.events.length + 1);
});

test('conversion is idempotent and a second run changes no bytes', t => {
  const root = temporary(t);
  buildLegacyStore(root);
  const first = migrateSharedExperience(root);
  assert.equal(first.migrated, true);
  const afterFirst = rawLedger(databaseFile(root));
  const bytesAfterFirst = [databaseFile(root), backupFile(root)].map(file => fs.statSync(file).size);
  const second = migrateSharedExperience(root);
  assert.equal(second.migrated, false);
  assert.equal(second.alreadyMigrated, true);
  assert.equal(second.schemaVersion, EXPERIENCE_SCHEMA_VERSION);
  assert.deepEqual(second.events, first.events.after);
  assert.deepEqual(rawLedger(databaseFile(root)), afterFirst);
  assert.deepEqual([databaseFile(root), backupFile(root)].map(file => fs.statSync(file).size), bytesAfterFirst);
  const third = migrateSharedExperience(root);
  assert.equal(third.alreadyMigrated, true);
  assert.deepEqual(rawLedger(databaseFile(root)), afterFirst);
});

test('a malformed legacy row aborts before any change and the store still recovers', t => {
  const root = temporary(t);
  buildLegacyStore(root);
  const db = new DatabaseSync(databaseFile(root));
  db.prepare('INSERT INTO events VALUES (?,?)').run('not-a-sha256', 'a'.repeat(64));
  db.close();
  const before = rawLedger(databaseFile(root));
  const beforeBytes = fs.statSync(databaseFile(root)).size;

  assert.throws(() => migrateSharedExperience(root), (error) => {
    assert.match(error.message, /E_EXPERIENCE_MIGRATION_DATA/);
    assert.equal(error.migrationPhase, 'lock');
    return true;
  });
  const afterFailure = rawLedger(databaseFile(root));
  assert.equal(afterFailure.version, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.match(dbSql(databaseFile(root)), /id TEXT PRIMARY KEY/i);
  assert.deepEqual(afterFailure.events, before.events);
  assert.deepEqual(afterFailure.knowledge, before.knowledge);
  assert.equal(fs.statSync(databaseFile(root)).size, beforeBytes);
  assert.equal(fs.existsSync(backupFile(root)), false, 'validation runs before the backup is written');
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('events_next') || name.includes('.tmp-')), false);

  // Removing the unrepresentable row makes the same store convertible.
  const cleanup = new DatabaseSync(databaseFile(root));
  cleanup.prepare('DELETE FROM events WHERE id = ?').run('not-a-sha256');
  cleanup.close();
  const report = migrateSharedExperience(root);
  assert.equal(report.migrated, true);
  assert.equal(report.events.before, before.events.length - 1);
  assert.deepEqual(hexLedger(databaseFile(root)), before.events.filter(row => row.id !== 'not-a-sha256'));
  assert.deepEqual(rawLedger(databaseFile(root)).knowledge, before.knowledge);
});

function dbSql(file) {
  const db = readOnly(file);
  try { return db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='events'").get()?.sql || ''; }
  finally { db.close(); }
}

test('an existing backup that does not match the ledger is refused, not overwritten', t => {
  const root = temporary(t);
  buildLegacyStore(root);
  const staleRoot = path.join(os.tmpdir(), `evolution-experience-stale-${process.pid}-${Date.now()}`);
  fs.mkdirSync(staleRoot, { recursive: true, mode: 0o700 });
  try {
    const stale = openSharedExperienceV1Baseline(staleRoot);
    stale.recordFailure(failure(1));
    stale.close();
    fs.copyFileSync(databaseFile(staleRoot), backupFile(root));
    fs.chmodSync(backupFile(root), 0o600);
  } finally { fs.rmSync(staleRoot, { recursive: true, force: true }); }
  const backupBytes = fs.readFileSync(backupFile(root));
  const before = rawLedger(databaseFile(root));

  assert.throws(() => migrateSharedExperience(root), /E_EXPERIENCE_MIGRATION_BACKUP/);
  assert.equal(rawLedger(databaseFile(root)).version, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.deepEqual(rawLedger(databaseFile(root)).events, before.events);
  assert.deepEqual(fs.readFileSync(backupFile(root)), backupBytes, 'the refused backup file is left untouched');
});

test('conversion refuses a store another process is writing and leaves it untouched', t => {
  const root = temporary(t);
  buildLegacyStore(root);
  const before = rawLedger(databaseFile(root));
  const holder = new DatabaseSync(databaseFile(root));
  try {
    holder.exec('BEGIN IMMEDIATE');
    assert.throws(() => migrateSharedExperience(root, { busyTimeoutMs: 50 }), (error) => {
      assert.match(error.message, /E_EXPERIENCE_MIGRATION_BUSY/);
      return true;
    });
  } finally { holder.exec('ROLLBACK'); holder.close(); }
  const after = rawLedger(databaseFile(root));
  assert.equal(after.version, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.deepEqual(after.events, before.events);
  assert.equal(fs.existsSync(backupFile(root)), false);

  const report = migrateSharedExperience(root);
  assert.equal(report.migrated, true);
  assert.deepEqual(hexLedger(databaseFile(root)), before.events);
});

test('dry run reports the pending conversion and writes no files', t => {
  const root = temporary(t);
  buildLegacyStore(root);
  const entriesBefore = fs.readdirSync(root).sort();
  const fileBytes = fs.readFileSync(databaseFile(root));
  const view = inspectSharedExperience(root);
  assert.equal(view.schemaVersion, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.equal(view.pending, true);
  assert.equal(view.migrated, false);
  assert.ok(view.events > 0);
  const dry = migrateSharedExperience(root, { dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.pending, true);
  assert.equal(dry.events, view.events);
  // A read-only SQLite connection may create WAL/SHM sidecars next to the live
  // store; they are not migration artifacts and must never be unlinked by an
  // inspection. The database bytes and the absence of a backup are the contract.
  assert.ok(!fs.readdirSync(root).some(name => name.endsWith('.v1-backup') || name.includes('.tmp-')
    || name === 'events_next'));
  assert.deepEqual(fs.readFileSync(databaseFile(root)), fileBytes);
  assert.equal(fs.existsSync(backupFile(root)), false);
});

test('inspection never unlinks the live WAL/SHM sidecars and reads their committed rows', t => {
  const root = temporary(t);
  let store = openSharedExperience(root);
  store.recordFailure(failure(1));
  // Keep the writer connection open so the second commit stays in the WAL and
  // the WAL/SHM files exist for the duration of the read-only inspection.
  store.recordFailure(failure(2));
  const wal = `${databaseFile(root)}-wal`;
  const shm = `${databaseFile(root)}-shm`;
  const walBytes = fs.readFileSync(wal);
  assert.ok(walBytes.length > 0);

  const view = inspectSharedExperience(root);
  assert.equal(view.schemaVersion, EXPERIENCE_SCHEMA_VERSION);
  assert.equal(view.events, 2, 'the read-only inspection sees the committed WAL rows');
  assert.deepEqual(fs.readFileSync(wal), walBytes, 'inspection must not unlink or rewrite the live WAL');
  assert.equal(fs.existsSync(shm), true, 'inspection must not unlink the live shared-memory index');

  store.close();
  store = null;
  const reopened = openSharedExperience(root);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.stats(), { events: 2, knowledge: 1 });
});

test('inspection does not remove the WAL/SHM sidecars its own read creates', t => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  store.recordFailure(failure(1));
  store.close();
  const wal = `${databaseFile(root)}-wal`;
  const shm = `${databaseFile(root)}-shm`;
  assert.equal(fs.existsSync(wal), false, 'a cleanly closed store has no sidecars');
  assert.equal(fs.existsSync(shm), false);
  // The old implementation tracked sidecars that did not exist before its
  // read-only open and unlinked "new" ones on close. That is the same deletion
  // window that could discard a concurrent writer's committed WAL frames; a
  // read-only inspection must leave every file SQLite creates in place.
  const view = inspectSharedExperience(root);
  assert.equal(view.events, 1);
  assert.equal(fs.existsSync(wal), true, 'inspection leaves the WAL file it created');
  assert.equal(fs.existsSync(shm), true, 'inspection leaves the SHM file it created');
});

test('a backup that relies on uncheckpointed WAL frames is refused and left untouched', t => {
  const root = temporary(t);
  buildLegacyStore(root);
  const before = rawLedger(databaseFile(root));
  // Build a schema 1 backup whose main file is complete on its own, then add a
  // committed row that lives only in its WAL and keep the writer connection
  // open: the main file alone can no longer prove the full ledger.
  const seedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-experience-backup-wal-'));
  t.after(() => fs.rmSync(seedRoot, { recursive: true, force: true }));
  const seed = openSharedExperienceV1Baseline(seedRoot);
  seed.recordFailure(failure(1));
  seed.close();
  fs.copyFileSync(databaseFile(seedRoot), backupFile(root));
  fs.chmodSync(backupFile(root), 0o600);
  const writer = new DatabaseSync(backupFile(root));
  try {
    const digest = createHash('sha256').update(JSON.stringify({ wal: 'backup-only' })).digest('hex');
    writer.prepare('INSERT INTO events VALUES (?,?)').run(experienceEventId('wal-backup'), digest);
    const wal = `${backupFile(root)}-wal`;
    assert.ok(fs.statSync(wal).size > 0, 'the extra row is still in the backup WAL');
    const walBytes = fs.readFileSync(wal);

    assert.throws(() => migrateSharedExperience(root), (error) => {
      assert.match(error.message, /E_EXPERIENCE_MIGRATION_BACKUP/);
      assert.match(error.message, /WAL frames/i);
      return true;
    });
    assert.equal(rawLedger(databaseFile(root)).version, EXPERIENCE_LEGACY_SCHEMA_VERSION);
    assert.deepEqual(rawLedger(databaseFile(root)).events, before.events);
    assert.deepEqual(fs.readFileSync(wal), walBytes, 'the refused backup WAL is not deleted or rewritten');
    assert.equal(fs.existsSync(`${backupFile(root)}-shm`), true);
    // The writer still sees its committed row after the refusal.
    assert.equal(writer.prepare('SELECT count(*) AS n FROM events').get().n, 2);
  } finally { writer.close(); }
});

test('SIGKILL during conversion never leaves a partial ledger', async t => {
  const source = temporary(t);
  const seed = openSharedExperienceV1Baseline(source);
  for (let n = 0; n < 6000; n += 1) seed.recordFailure({
    id: experienceEventId('crash', n), type: 'tool/error', code: 'ENOENT', target: `tool:target-${n % 300}`,
  });
  seed.close();
  const expected = inspectDatabase(databaseFile(source));
  assert.equal(expected.version, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.equal(expected.events, 6000);

  const delays = [70, 100, 130, 170, 220, 280, 350];
  for (const delay of delays) {
    const attempt = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-experience-crash-'));
    try {
      fs.copyFileSync(databaseFile(source), databaseFile(attempt));
      fs.chmodSync(databaseFile(attempt), 0o600);
      const code = `import { migrateSharedExperience } from ${JSON.stringify(migrationModuleUrl)};
        try { const report = migrateSharedExperience(${JSON.stringify(attempt)});
          console.log(JSON.stringify({ ok: true, migrated: report.migrated, already: Boolean(report.alreadyMigrated) })); }
        catch (error) { console.log(JSON.stringify({ ok: false, error: String(error?.message || error) })); }`;
      const child = spawn(process.execPath, ['--max-old-space-size=4096', '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', value => { stdout += value; });
      child.stderr.on('data', value => { stderr += value; });
      const exited = once(child, 'exit');
      await new Promise(resolve => setTimeout(resolve, delay));
      if (child.exitCode === null) child.kill('SIGKILL');
      const [code_] = await exited;
      assert.ok(code_ === 0 || code_ === null || code_ === 137 || code_ === 'SIGKILL', `unexpected child exit ${code_}: ${stderr}`);

      const interrupted = inspectDatabase(databaseFile(attempt));
      assert.equal(interrupted.integrity, 'ok', `database must stay readable after SIGKILL at ${delay} ms`);
      assert.ok(interrupted.version === EXPERIENCE_LEGACY_SCHEMA_VERSION || interrupted.version === EXPERIENCE_SCHEMA_VERSION,
        `unexpected schema version ${interrupted.version}`);
      assert.equal(interrupted.events, 6000, 'no event may be lost or duplicated by an interrupted conversion');
      assert.deepEqual(interrupted.tables, ['clock', 'events', 'knowledge'], 'no half-installed side table may survive');
      if (interrupted.version === EXPERIENCE_LEGACY_SCHEMA_VERSION) {
        assert.match(interrupted.eventsSql, /id TEXT PRIMARY KEY/i);
      } else {
        assert.match(interrupted.eventsSql, /WITHOUT ROWID/i);
      }

      const finished = migrateSharedExperience(attempt);
      assert.equal(finished.events.after ?? finished.events, 6000);
      const complete = inspectDatabase(databaseFile(attempt));
      assert.equal(complete.version, EXPERIENCE_SCHEMA_VERSION);
      assert.equal(complete.events, 6000);
      assert.deepEqual(complete.tables, ['clock', 'events', 'knowledge']);
      assert.equal(fs.readdirSync(attempt).some(name => name.includes('.tmp-')), false, 'stale backup temporaries are cleaned');
    } finally { fs.rmSync(attempt, { recursive: true, force: true }); }
  }
});

test('the schema 1 backup restores the exact pre-conversion ledger', t => {
  const root = temporary(t);
  const before = legacySnapshot(root);
  const report = migrateSharedExperience(root);
  assert.equal(report.migrated, true);
  assert.ok(report.backup?.path);

  // Stop everything, then replace the schema 2 database with the backup.
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.rmSync(`${databaseFile(root)}${suffix}`, { force: true }); } catch { /* absent */ }
  }
  fs.copyFileSync(backupFile(root), databaseFile(root));
  fs.chmodSync(databaseFile(root), 0o600);

  const restored = inspectDatabase(databaseFile(root));
  assert.equal(restored.integrity, 'ok');
  assert.equal(restored.version, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.equal(restored.events, before.events.length);
  assert.deepEqual(rawLedger(databaseFile(root)).events, before.events);
  assert.deepEqual(rawLedger(databaseFile(root)).knowledge, before.knowledge);
  const legacy = openSharedExperienceV1Baseline(root);
  legacy.close();
  const reopened = openSharedExperience(root);
  assert.equal(reopened.schemaVersion, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.deepEqual(reopened.stats(), { events: before.events.length, knowledge: before.knowledge.length });
  reopened.close();
});

// --- Explicit offline conclusion-index installation --------------------------
import { installConclusionIndex, installToolScopeIndexes } from '../lib/shared-experience-migration.js';
import {
  CONCLUSION_INDEX_NAME, CONCLUSION_INDEX_SQL,
  TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_INDEX_SQL,
  TOOL_SCOPE_IRREGULAR_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_SQL,
  LEGACY_TOOL_SCOPE_IRREGULAR_INDEX_SQL,
} from '../lib/shared-experience.js';

function indexState(file) {
  const db = readOnly(file);
  try {
    return {
      userVersion: db.prepare('PRAGMA user_version').get().user_version,
      tables: db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name),
      indexes: db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' ORDER BY name").all()
        .map(row => ({ name: row.name, sql: row.sql })),
      events: db.prepare('SELECT count(*) AS n FROM events').get().n,
      knowledge: db.prepare('SELECT count(*) AS n FROM knowledge').get().n,
      integrity: db.prepare('PRAGMA integrity_check').get().integrity_check,
    };
  } finally { db.close(); }
}

function populatedConclusionStore(root, schema) {
  if (schema === 1) {
    const seed = openSharedExperienceV1Baseline(root);
    seed.close();
  }
  const store = openSharedExperience(root);
  assert.equal(store.schemaVersion, schema);
  for (let n = 0; n < 20; n += 1) store.recordFailure({ id: experienceEventId('index-failure', n), type: 'tool/error', code: 'ENOENT', target: `tool:op-${n}` });
  store.recordConclusion({
    experimentId: 'exp-index', decision: 'no-benefit', strategyFingerprint: 'deadbeef',
    strategy: 'increase retries', target: 'tool:edge-cache', occurredAt: '2026-11-10T00:00:00.000Z',
    rootCause: 'stale cache', applicability: { dsh: '0.2.4', cordis: '4.1.0', evolution: '0.2.4' },
  }, 'desktop');
  store.close();
  if (schema === 2) {
    // New schema 2 stores already ship with the index; drop it to model an
    // existing pre-index store.
    const db = new DatabaseSync(databaseFile(root));
    db.exec(`DROP INDEX ${CONCLUSION_INDEX_NAME}`);
    db.close();
  }
}

test('offline conclusion index install is idempotent, read-only on dry run, and keeps schema 1/2 unchanged', t => {
  for (const schema of [2, 1]) {
    const root = temporary(t);
    populatedConclusionStore(root, schema);
    const file = databaseFile(root);
    const beforeState = indexState(file);
    const beforeBytes = fs.readFileSync(file);
    const beforeView = captureCapabilities(root);

    const dry = installConclusionIndex(root, { dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.schemaVersion, schema);
    assert.equal(dry.indexPresent, false);
    assert.equal(dry.wouldInstall, true);
    assert.deepEqual(fs.readFileSync(file), beforeBytes, `schema ${schema}: dry run changed no database byte`);
    assert.equal(fs.existsSync(backupFile(root)), false, 'index install writes no backup');

    const report = installConclusionIndex(root);
    assert.equal(report.installed, true);
    assert.equal(report.alreadyPresent, false);
    assert.equal(report.schemaVersion, schema);
    assert.equal(report.userVersionBefore, schema);
    assert.equal(report.userVersionAfter, schema);
    const afterState = indexState(file);
    assert.equal(afterState.userVersion, schema);
    assert.deepEqual(afterState.tables, beforeState.tables);
    assert.equal(afterState.events, beforeState.events);
    assert.equal(afterState.knowledge, beforeState.knowledge);
    assert.equal(afterState.integrity, 'ok');
    assert.ok(!beforeState.indexes.some(row => row.name === CONCLUSION_INDEX_NAME));
    assert.deepEqual(afterState.indexes.find(row => row.name === CONCLUSION_INDEX_NAME),
      { name: CONCLUSION_INDEX_NAME, sql: CONCLUSION_INDEX_SQL });
    assert.equal(fs.existsSync(backupFile(root)), false, 'index install writes no backup');
    assert.deepEqual(captureCapabilities(root), beforeView, `schema ${schema}: capabilities unchanged`);

    const bytesAfterFirst = fs.readFileSync(file);
    const again = installConclusionIndex(root);
    assert.equal(again.installed, false);
    assert.equal(again.alreadyPresent, true);
    assert.equal(again.schemaVersion, schema);
    assert.equal(again.userVersionAfter, schema);
    assert.deepEqual(fs.readFileSync(file), bytesAfterFirst, 'second install is a byte no-op');

    // DROP INDEX is the documented rollback for a pure additive index.
    const db = new DatabaseSync(file);
    db.exec(`DROP INDEX ${CONCLUSION_INDEX_NAME}`);
    db.close();
    const afterDrop = indexState(file);
    assert.equal(afterDrop.tables.join(','), beforeState.tables.join(','));
    assert.equal(afterDrop.userVersion, schema);
    assert.equal(afterDrop.knowledge, beforeState.knowledge);
  }
});

test('offline conclusion index install refuses unknown versions, wrong shapes and busy stores without changing them', t => {
  const busyRoot = temporary(t);
  populatedConclusionStore(busyRoot, 2);
  const beforeBusy = indexState(databaseFile(busyRoot));
  const holder = new DatabaseSync(databaseFile(busyRoot));
  try {
    holder.exec('BEGIN IMMEDIATE');
    assert.throws(() => installConclusionIndex(busyRoot, { busyTimeoutMs: 50 }), (error) => {
      assert.match(error.message, /E_EXPERIENCE_MIGRATION_BUSY/);
      return true;
    });
  } finally { holder.exec('ROLLBACK'); holder.close(); }
  assert.deepEqual(indexState(databaseFile(busyRoot)), beforeBusy);
  assert.equal(fs.existsSync(backupFile(busyRoot)), false);

  const unknownRoot = temporary(t);
  populatedConclusionStore(unknownRoot, 2);
  let db = new DatabaseSync(databaseFile(unknownRoot));
  db.exec('PRAGMA user_version=3');
  db.close();
  const unknownBytes = fs.readFileSync(databaseFile(unknownRoot));
  assert.throws(() => installConclusionIndex(unknownRoot), /E_EXPERIENCE_SCHEMA/);
  assert.throws(() => installConclusionIndex(unknownRoot, { dryRun: true }), /E_EXPERIENCE_SCHEMA/);
  assert.deepEqual(fs.readFileSync(databaseFile(unknownRoot)), unknownBytes);

  const wrongShapeRoot = temporary(t);
  fs.mkdirSync(wrongShapeRoot, { recursive: true, mode: 0o700 });
  fs.writeFileSync(databaseFile(wrongShapeRoot), '');
  fs.chmodSync(databaseFile(wrongShapeRoot), 0o600);
  db = new DatabaseSync(databaseFile(wrongShapeRoot));
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE events (id TEXT PRIMARY KEY, digest TEXT NOT NULL);'
    + 'CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);'
    + 'CREATE INDEX knowledge_recent ON knowledge(revision);'
    + 'CREATE TABLE clock (value INTEGER NOT NULL); INSERT INTO clock VALUES (0);'
    + 'PRAGMA user_version=2;');
  db.close();
  const wrongBytes = fs.readFileSync(databaseFile(wrongShapeRoot));
  assert.throws(() => installConclusionIndex(wrongShapeRoot), /E_EXPERIENCE_UNKNOWN_DATABASE/);
  assert.throws(() => installConclusionIndex(wrongShapeRoot, { dryRun: true }), /E_EXPERIENCE_UNKNOWN_DATABASE/);
  assert.deepEqual(fs.readFileSync(databaseFile(wrongShapeRoot)), wrongBytes);

  const wrongIndexRoot = temporary(t);
  populatedConclusionStore(wrongIndexRoot, 2);
  db = new DatabaseSync(databaseFile(wrongIndexRoot));
  db.exec(`CREATE INDEX ${CONCLUSION_INDEX_NAME} ON knowledge(key)`);
  db.close();
  const wrongIndexBefore = indexState(databaseFile(wrongIndexRoot));
  assert.throws(() => installConclusionIndex(wrongIndexRoot), /E_EXPERIENCE_UNKNOWN_DATABASE/);
  assert.throws(() => installConclusionIndex(wrongIndexRoot, { dryRun: true }), /E_EXPERIENCE_UNKNOWN_DATABASE/);
  assert.deepEqual(indexState(databaseFile(wrongIndexRoot)), wrongIndexBefore);

  const malformedShapes = [
    {
      name: 'schema 1 event identity is INTEGER',
      sql: 'CREATE TABLE events (id INTEGER PRIMARY KEY, digest TEXT NOT NULL);'
        + 'CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);'
        + 'CREATE INDEX knowledge_recent ON knowledge(revision);'
        + 'CREATE TABLE clock (value INTEGER NOT NULL); INSERT INTO clock VALUES (0);'
        + 'PRAGMA user_version=1;',
    },
    {
      name: 'schema 2 knowledge carries an unknown column',
      sql: 'CREATE TABLE events (id BLOB PRIMARY KEY, digest BLOB NOT NULL, CHECK (length(id) = 32 AND length(digest) = 32)) STRICT, WITHOUT ROWID;'
        + 'CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL, extra TEXT);'
        + 'CREATE INDEX knowledge_recent ON knowledge(revision);'
        + 'CREATE TABLE clock (value INTEGER NOT NULL); INSERT INTO clock VALUES (0);'
        + 'PRAGMA user_version=2;',
    },
    {
      name: 'schema 1 clock has an unexpected column shape',
      sql: 'CREATE TABLE events (id TEXT PRIMARY KEY, digest TEXT NOT NULL);'
        + 'CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);'
        + 'CREATE INDEX knowledge_recent ON knowledge(revision);'
        + 'CREATE TABLE clock (value TEXT NOT NULL); INSERT INTO clock VALUES (0);'
        + 'PRAGMA user_version=1;',
    },
  ];
  for (const shape of malformedShapes) {
    const root = temporary(t);
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    fs.writeFileSync(databaseFile(root), '');
    fs.chmodSync(databaseFile(root), 0o600);
    const malformed = new DatabaseSync(databaseFile(root));
    malformed.exec('PRAGMA journal_mode=WAL');
    malformed.exec(shape.sql);
    malformed.close();
    const before = fs.readFileSync(databaseFile(root));
    assert.throws(() => installConclusionIndex(root), /E_EXPERIENCE_UNKNOWN_DATABASE/, shape.name);
    assert.throws(() => installConclusionIndex(root, { dryRun: true }), /E_EXPERIENCE_UNKNOWN_DATABASE/, shape.name);
    assert.deepEqual(fs.readFileSync(databaseFile(root)), before, `${shape.name}: refused install changed no byte`);
    const missingIndex = indexState(databaseFile(root));
    assert.ok(!missingIndex.indexes.some(row => row.name === CONCLUSION_INDEX_NAME), `${shape.name}: no index installed`);
  }

  const missingRoot = path.join(temporary(t), 'missing');
  const missing = installConclusionIndex(missingRoot);
  assert.equal(missing.missing, true);
  assert.equal(missing.installed, false);
  assert.equal(fs.existsSync(missingRoot), false, 'inspection never creates the store root');
  const emptyRoot = temporary(t);
  fs.writeFileSync(databaseFile(emptyRoot), '');
  fs.chmodSync(databaseFile(emptyRoot), 0o600);
  const empty = installConclusionIndex(emptyRoot);
  assert.equal(empty.empty, true);
  assert.equal(empty.installed, false);
  assert.equal(fs.statSync(databaseFile(emptyRoot)).size, 0);
});

function addGeneratedColumn(root, table, kind, expression) {
  const type = table === 'clock' ? 'INTEGER' : 'TEXT';
  const column = `generated_${kind.toLowerCase()}`;
  const db = new DatabaseSync(databaseFile(root));
  try {
    if (kind === 'VIRTUAL') {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type} GENERATED ALWAYS AS (${expression}) ${kind}`);
      return;
    }
    // SQLite refuses ALTER TABLE ADD COLUMN for a STORED generated column on a
    // non-empty table, so rebuild the table with the same rows and indexes.
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table).sql;
    const columns = db.prepare(`PRAGMA table_xinfo(${table})`).all()
      .filter(row => Number(row.hidden) === 0).map(row => row.name).join(', ');
    const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL")
      .all(table).map(row => row.sql);
    const end = sql.lastIndexOf(')');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE ${table}_generated ${sql.slice(sql.indexOf('('), end)}, ${column} ${type} GENERATED ALWAYS AS (${expression}) ${kind}${sql.slice(end)}`);
      db.exec(`INSERT INTO ${table}_generated (${columns}) SELECT ${columns} FROM ${table}`);
      db.exec(`DROP TABLE ${table}; ALTER TABLE ${table}_generated RENAME TO ${table}`);
      for (const index of indexes) db.exec(index);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* transaction may already be gone */ }
      throw error;
    }
  } finally { db.close(); }
}

test('offline conclusion index install rejects generated and hidden columns on every store table', t => {
  const cases = [
    { name: 'schema 1 knowledge virtual generated column', schema: 1, table: 'knowledge', kind: 'VIRTUAL', expression: 'length(body)' },
    { name: 'schema 1 knowledge stored generated column', schema: 1, table: 'knowledge', kind: 'STORED', expression: 'upper(body)' },
    { name: 'schema 2 knowledge virtual generated column', schema: 2, table: 'knowledge', kind: 'VIRTUAL', expression: 'length(body)' },
    { name: 'schema 2 knowledge stored generated column', schema: 2, table: 'knowledge', kind: 'STORED', expression: 'upper(body)' },
    { name: 'schema 1 events virtual generated column', schema: 1, table: 'events', kind: 'VIRTUAL', expression: 'length(digest)' },
    { name: 'schema 2 events virtual generated column', schema: 2, table: 'events', kind: 'VIRTUAL', expression: 'length(digest)' },
    { name: 'schema 1 clock virtual generated column', schema: 1, table: 'clock', kind: 'VIRTUAL', expression: 'value + 1' },
    { name: 'schema 2 clock stored generated column', schema: 2, table: 'clock', kind: 'STORED', expression: 'value + 1' },
  ];
  for (const shape of cases) {
    const root = temporary(t);
    populatedConclusionStore(root, shape.schema);
    addGeneratedColumn(root, shape.table, shape.kind, shape.expression);
    const file = databaseFile(root);
    const before = fs.readFileSync(file);
    const beforeState = indexState(file);
    assert.ok(!beforeState.indexes.some(row => row.name === CONCLUSION_INDEX_NAME), shape.name);
    const assertRefused = (options) => assert.throws(() => installConclusionIndex(root, options), (error) => {
      assert.equal(error.code, 'E_EXPERIENCE_UNKNOWN_DATABASE', shape.name);
      assert.match(error.message, /E_EXPERIENCE_UNKNOWN_DATABASE/, shape.name);
      return true;
    }, shape.name);
    assertRefused({ dryRun: true });
    assertRefused();
    assert.deepEqual(fs.readFileSync(file), before, `${shape.name}: refused install changed no byte`);
    const afterState = indexState(file);
    assert.equal(afterState.userVersion, shape.schema, shape.name);
    assert.deepEqual(afterState.tables, beforeState.tables, shape.name);
    assert.equal(afterState.events, beforeState.events, shape.name);
    assert.equal(afterState.knowledge, beforeState.knowledge, shape.name);
    assert.equal(afterState.integrity, 'ok', shape.name);
    assert.ok(!afterState.indexes.some(row => row.name === CONCLUSION_INDEX_NAME), `${shape.name}: no index installed`);
  }
});

test('migration CLI --install-conclusion-index is dry-run safe, idempotent and reports JSON', t => {
  const cli = new URL('../scripts/migrate-experience-store.mjs', import.meta.url).pathname;
  const run = (args) => spawnSync(process.execPath, ['--max-old-space-size=4096', cli, ...args], { encoding: 'utf8' });
  const root = temporary(t);
  populatedConclusionStore(root, 2);
  const file = databaseFile(root);
  const bytesBefore = fs.readFileSync(file);
  const dry = run(['--root', root, '--install-conclusion-index', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  const dryReport = JSON.parse(dry.stdout);
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.indexPresent, false);
  assert.equal(dryReport.wouldInstall, true);
  assert.deepEqual(fs.readFileSync(file), bytesBefore);

  const install = run(['--root', root, '--install-conclusion-index', '--json']);
  assert.equal(install.status, 0, install.stderr);
  const installReport = JSON.parse(install.stdout);
  assert.equal(installReport.installed, true);
  assert.equal(installReport.userVersionBefore, 2);
  assert.equal(installReport.userVersionAfter, 2);
  assert.equal(fs.existsSync(backupFile(root)), false);

  const human = run(['--root', root, '--install-conclusion-index']);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /already present/);

  const unknown = temporary(t);
  populatedConclusionStore(unknown, 2);
  const db = new DatabaseSync(databaseFile(unknown));
  db.exec('PRAGMA user_version=9');
  db.close();
  const refused = run(['--root', unknown, '--install-conclusion-index', '--json']);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).code, 'E_EXPERIENCE_SCHEMA');

  const schema1 = temporary(t);
  populatedConclusionStore(schema1, 1);
  const install1 = run(['--root', schema1, '--install-conclusion-index', '--json']);
  assert.equal(install1.status, 0, install1.stderr);
  assert.equal(JSON.parse(install1.stdout).schemaVersion, 1);
  assert.equal(indexState(databaseFile(schema1)).userVersion, 1);
});


// --- Explicit offline tool-scope index installation --------------------------
function populatedToolScopeStore(root, schema) {
  populatedConclusionStore(root, schema);
  const db = new DatabaseSync(databaseFile(root));
  try {
    db.exec(`DROP INDEX IF EXISTS ${TOOL_SCOPE_INDEX_NAME}; DROP INDEX IF EXISTS ${TOOL_SCOPE_IRREGULAR_INDEX_NAME};`);
  } finally { db.close(); }
}

test('offline tool-scope index install is idempotent, read-only on dry run, and keeps schema 1/2 unchanged', t => {
  const expectedIndexes = [
    { name: TOOL_SCOPE_INDEX_NAME, sql: TOOL_SCOPE_INDEX_SQL },
    { name: TOOL_SCOPE_IRREGULAR_INDEX_NAME, sql: TOOL_SCOPE_IRREGULAR_INDEX_SQL },
  ];
  for (const schema of [2, 1]) {
    const root = temporary(t);
    populatedToolScopeStore(root, schema);
    const file = databaseFile(root);
    const beforeState = indexState(file);
    const beforeBytes = fs.readFileSync(file);
    const beforeView = captureCapabilities(root);
    const beforeFailure = (() => { const s = openSharedExperience(root); try { return s.latestToolFailure('tool:op-1'); } finally { s.close(); } })();
    assert.ok(beforeFailure?.id, 'fixture has a readable failure before installing indexes');
    assert.ok(!beforeState.indexes.some(row => row.name === TOOL_SCOPE_INDEX_NAME));
    assert.ok(!beforeState.indexes.some(row => row.name === TOOL_SCOPE_IRREGULAR_INDEX_NAME));

    const dry = installToolScopeIndexes(root, { dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.schemaVersion, schema);
    assert.equal(dry.indexPresent, false);
    assert.equal(dry.wouldInstall, true);
    assert.equal(dry.alreadyPresent, false);
    assert.deepEqual(dry.indexes, [TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_NAME]);
    assert.deepEqual(fs.readFileSync(file), beforeBytes, `schema ${schema}: dry run changed no database byte`);
    assert.equal(fs.existsSync(backupFile(root)), false, 'index install writes no backup');

    const report = installToolScopeIndexes(root);
    assert.equal(report.installed, true);
    assert.equal(report.alreadyPresent, false);
    assert.equal(report.schemaVersion, schema);
    assert.equal(report.userVersionBefore, schema);
    assert.equal(report.userVersionAfter, schema);
    assert.equal(report.indexPresent, true);
    assert.deepEqual([...report.installedIndexes].sort(), expectedIndexes.map(row => row.name).sort());
    const afterState = indexState(file);
    assert.equal(afterState.userVersion, schema);
    assert.deepEqual(afterState.tables, beforeState.tables);
    assert.equal(afterState.events, beforeState.events);
    assert.equal(afterState.knowledge, beforeState.knowledge);
    assert.equal(afterState.integrity, 'ok');
    for (const expected of expectedIndexes) {
      assert.deepEqual(afterState.indexes.find(row => row.name === expected.name), expected);
      assert.equal(report.indexStates[expected.name].present, true);
      assert.equal(report.indexStates[expected.name].installed, true);
    }
    assert.equal(fs.existsSync(backupFile(root)), false, 'index install writes no backup');
    assert.deepEqual(captureCapabilities(root), beforeView, `schema ${schema}: capabilities unchanged`);
    const afterStore = openSharedExperience(root);
    try {
      assert.deepEqual(afterStore.latestToolFailure('tool:op-1'), beforeFailure);
    } finally { afterStore.close(); }

    const bytesAfterFirst = fs.readFileSync(file);
    const again = installToolScopeIndexes(root);
    assert.equal(again.installed, false);
    assert.equal(again.alreadyPresent, true);
    assert.equal(again.schemaVersion, schema);
    assert.equal(again.userVersionAfter, schema);
    assert.equal(again.indexPresent, true);
    assert.deepEqual(again.installedIndexes, []);
    assert.deepEqual(fs.readFileSync(file), bytesAfterFirst, 'second install is a byte no-op');

    const dryAgain = installToolScopeIndexes(root, { dryRun: true });
    assert.equal(dryAgain.alreadyPresent, true);
    assert.equal(dryAgain.wouldInstall, false);
    assert.equal(dryAgain.indexPresent, true);
    assert.deepEqual(fs.readFileSync(file), bytesAfterFirst);

    // DROP INDEX is the documented rollback for the additive indexes.
    const db = new DatabaseSync(file);
    db.exec(`DROP INDEX ${TOOL_SCOPE_INDEX_NAME}; DROP INDEX ${TOOL_SCOPE_IRREGULAR_INDEX_NAME};`);
    db.close();
    const afterDrop = indexState(file);
    assert.deepEqual(afterDrop.tables, beforeState.tables);
    assert.equal(afterDrop.userVersion, schema);
    assert.equal(afterDrop.knowledge, beforeState.knowledge);
    assert.ok(!afterDrop.indexes.some(row => row.name === TOOL_SCOPE_INDEX_NAME || row.name === TOOL_SCOPE_IRREGULAR_INDEX_NAME));

    if (schema === 1) {
      // The frozen v0.2.4 opener still writes a schema 1 store with these
      // extra indexes, and the current opener then sees the new fact.
      installToolScopeIndexes(root);
      const frozen = openSharedExperienceV1Baseline(root);
      try {
        assert.equal(frozen.recordFailure({ id: experienceEventId('scope-legacy-write', 1), type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:legacy' }).committed, true);
      } finally { frozen.close(); }
      const current = openSharedExperience(root);
      try {
        assert.equal(current.schemaVersion, 1);
        assert.ok(current.latestToolFailure('tool:legacy')?.id);
      } finally { current.close(); }
    }
  }
});

test('offline tool-scope install replaces the recognized legacy irregular index and open falls back until then', t => {
  const root = temporary(t);
  populatedToolScopeStore(root, 2);
  const file = databaseFile(root);
  let db = new DatabaseSync(file);
  db.exec(TOOL_SCOPE_INDEX_SQL);
  db.exec(LEGACY_TOOL_SCOPE_IRREGULAR_INDEX_SQL);
  db.close();
  const beforeStore = openSharedExperience(root);
  let beforeFailure;
  try { beforeFailure = beforeStore.latestToolFailure('tool:op-1'); } finally { beforeStore.close(); }
  assert.ok(beforeFailure?.id, 'the legacy index definition is treated as unindexed, so the original scan still answers');

  const dry = installToolScopeIndexes(root, { dryRun: true });
  assert.equal(dry.wouldInstall, true, 'an outdated known index definition needs replacement');
  assert.equal(dry.indexPresent, false);
  const report = installToolScopeIndexes(root);
  assert.equal(report.installed, true);
  assert.deepEqual(report.installedIndexes, [TOOL_SCOPE_IRREGULAR_INDEX_NAME]);
  assert.equal(report.indexStates[TOOL_SCOPE_INDEX_NAME].alreadyPresent, true);
  assert.equal(report.indexStates[TOOL_SCOPE_IRREGULAR_INDEX_NAME].installed, true);
  const state = indexState(file);
  assert.deepEqual(state.indexes.find(row => row.name === TOOL_SCOPE_IRREGULAR_INDEX_NAME),
    { name: TOOL_SCOPE_IRREGULAR_INDEX_NAME, sql: TOOL_SCOPE_IRREGULAR_INDEX_SQL });
  const afterStore = openSharedExperience(root);
  try { assert.deepEqual(afterStore.latestToolFailure('tool:op-1'), beforeFailure); } finally { afterStore.close(); }
  assert.equal(installToolScopeIndexes(root).alreadyPresent, true);
});

test('offline tool-scope index install refuses unknown versions, wrong shapes, mismatched indexes and busy stores', t => {
  const busyRoot = temporary(t);
  populatedToolScopeStore(busyRoot, 2);
  const beforeBusy = indexState(databaseFile(busyRoot));
  const holder = new DatabaseSync(databaseFile(busyRoot));
  try {
    holder.exec('BEGIN IMMEDIATE');
    assert.throws(() => installToolScopeIndexes(busyRoot, { busyTimeoutMs: 50 }), (error) => {
      assert.match(error.message, /E_EXPERIENCE_MIGRATION_BUSY/);
      return true;
    });
  } finally { holder.exec('ROLLBACK'); holder.close(); }
  assert.deepEqual(indexState(databaseFile(busyRoot)), beforeBusy);
  assert.equal(fs.existsSync(backupFile(busyRoot)), false);

  const unknownRoot = temporary(t);
  populatedToolScopeStore(unknownRoot, 2);
  let db = new DatabaseSync(databaseFile(unknownRoot));
  db.exec('PRAGMA user_version=3');
  db.close();
  const unknownBytes = fs.readFileSync(databaseFile(unknownRoot));
  assert.throws(() => installToolScopeIndexes(unknownRoot), /E_EXPERIENCE_SCHEMA/);
  assert.throws(() => installToolScopeIndexes(unknownRoot, { dryRun: true }), /E_EXPERIENCE_SCHEMA/);
  assert.deepEqual(fs.readFileSync(databaseFile(unknownRoot)), unknownBytes);

  const wrongIndexRoot = temporary(t);
  populatedToolScopeStore(wrongIndexRoot, 2);
  db = new DatabaseSync(databaseFile(wrongIndexRoot));
  db.exec(`CREATE INDEX ${TOOL_SCOPE_INDEX_NAME} ON knowledge(key)`);
  db.close();
  const wrongIndexBefore = indexState(databaseFile(wrongIndexRoot));
  assert.throws(() => installToolScopeIndexes(wrongIndexRoot), /E_EXPERIENCE_UNKNOWN_DATABASE/);
  assert.throws(() => installToolScopeIndexes(wrongIndexRoot, { dryRun: true }), /E_EXPERIENCE_UNKNOWN_DATABASE/);
  assert.deepEqual(indexState(databaseFile(wrongIndexRoot)), wrongIndexBefore);

  const generatedRoot = temporary(t);
  populatedToolScopeStore(generatedRoot, 2);
  addGeneratedColumn(generatedRoot, 'knowledge', 'VIRTUAL', 'length(body)');
  const generatedBefore = fs.readFileSync(databaseFile(generatedRoot));
  assert.throws(() => installToolScopeIndexes(generatedRoot), /E_EXPERIENCE_UNKNOWN_DATABASE/);
  assert.throws(() => installToolScopeIndexes(generatedRoot, { dryRun: true }), /E_EXPERIENCE_UNKNOWN_DATABASE/);
  assert.deepEqual(fs.readFileSync(databaseFile(generatedRoot)), generatedBefore);
  assert.ok(!indexState(databaseFile(generatedRoot)).indexes.some(row => row.name === TOOL_SCOPE_INDEX_NAME));

  const missingRoot = path.join(temporary(t), 'missing');
  const missing = installToolScopeIndexes(missingRoot);
  assert.equal(missing.missing, true);
  assert.equal(missing.installed, false);
  assert.equal(fs.existsSync(missingRoot), false, 'inspection never creates the store root');
});

test('migration CLI --install-tool-scope-indexes is dry-run safe, idempotent and reports JSON', t => {
  const cli = new URL('../scripts/migrate-experience-store.mjs', import.meta.url).pathname;
  const run = (args) => spawnSync(process.execPath, ['--max-old-space-size=4096', cli, ...args], { encoding: 'utf8' });
  const root = temporary(t);
  populatedToolScopeStore(root, 2);
  const file = databaseFile(root);
  const bytesBefore = fs.readFileSync(file);
  const dry = run(['--root', root, '--install-tool-scope-indexes', '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  const dryReport = JSON.parse(dry.stdout);
  assert.equal(dryReport.dryRun, true);
  assert.equal(dryReport.indexPresent, false);
  assert.equal(dryReport.wouldInstall, true);
  assert.deepEqual(fs.readFileSync(file), bytesBefore);

  const install = run(['--root', root, '--install-tool-scope-indexes', '--json']);
  assert.equal(install.status, 0, install.stderr);
  const installReport = JSON.parse(install.stdout);
  assert.equal(installReport.installed, true);
  assert.equal(installReport.userVersionBefore, 2);
  assert.equal(installReport.userVersionAfter, 2);
  assert.equal(installReport.indexPresent, true);
  assert.equal(fs.existsSync(backupFile(root)), false);

  const human = run(['--root', root, '--install-tool-scope-indexes']);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /already present/);

  const dryHuman = (() => {
    const fresh = temporary(t);
    populatedToolScopeStore(fresh, 2);
    const result = run(['--root', fresh, '--install-tool-scope-indexes', '--dry-run']);
    assert.equal(result.status, 0, result.stderr);
    return result;
  })();
  assert.match(dryHuman.stdout, /would install/);

  const conflict = run(['--root', root, '--install-conclusion-index', '--install-tool-scope-indexes']);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /separate offline actions/);

  const unknown = temporary(t);
  populatedToolScopeStore(unknown, 2);
  const db = new DatabaseSync(databaseFile(unknown));
  db.exec('PRAGMA user_version=9');
  db.close();
  const refused = run(['--root', unknown, '--install-tool-scope-indexes', '--json']);
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).code, 'E_EXPERIENCE_SCHEMA');

  const schema1 = temporary(t);
  populatedToolScopeStore(schema1, 1);
  const install1 = run(['--root', schema1, '--install-tool-scope-indexes', '--json']);
  assert.equal(install1.status, 0, install1.stderr);
  assert.equal(JSON.parse(install1.stdout).schemaVersion, 1);
  assert.equal(indexState(databaseFile(schema1)).userVersion, 1);
});

// --- Strict shape validation on inspection, migration and backup checks -----
const MIGRATION_CLI = new URL('../scripts/migrate-experience-store.mjs', import.meta.url).pathname;
function runMigrationCli(args) {
  return spawnSync(process.execPath, ['--max-old-space-size=4096', MIGRATION_CLI, ...args], { encoding: 'utf8' });
}

function createRawStore(t, sql, statements = []) {
  const root = temporary(t);
  const file = databaseFile(root);
  fs.writeFileSync(file, '');
  fs.chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    db.exec(sql);
    for (const statement of statements) db.prepare(statement.sql).run(...statement.params);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
  return root;
}

function schemaSnapshot(file) {
  const db = readOnly(file);
  try {
    return db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all();
  } finally { db.close(); }
}

test('inspection, dry run and migration strictly reject unknown store shapes before touching the database', t => {
  const baseKnowledge = 'CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);'
    + 'CREATE INDEX knowledge_recent ON knowledge(revision);';
  const baseClock = 'CREATE TABLE clock (value INTEGER NOT NULL); INSERT INTO clock VALUES (0);';
  const schema1Events = 'CREATE TABLE events (id TEXT PRIMARY KEY, digest TEXT NOT NULL);';
  const schema2Events = 'CREATE TABLE events (id BLOB PRIMARY KEY, digest BLOB NOT NULL, CHECK (length(id) = 32 AND length(digest) = 32)) STRICT, WITHOUT ROWID;';
  const validId = 'a'.repeat(64);
  const validDigest = 'b'.repeat(64);
  const shapes = [
    {
      name: 'schema 1 events carries an extra note column',
      sql: 'CREATE TABLE events (id TEXT PRIMARY KEY, digest TEXT NOT NULL, note TEXT);'
        + baseKnowledge + baseClock + 'PRAGMA user_version=1;',
      statements: [{ sql: 'INSERT INTO events VALUES (?,?,?)', params: [validId, validDigest, 'keep-note'] }],
      check: (file) => {
        const db = readOnly(file);
        try {
          assert.ok(db.prepare('PRAGMA table_info(events)').all().some(row => row.name === 'note'));
          assert.equal(db.prepare('SELECT note FROM events').get().note, 'keep-note');
        } finally { db.close(); }
      },
    },
    {
      name: 'schema 1 knowledge carries an extra column',
      sql: schema1Events + 'CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL, note TEXT);'
        + 'CREATE INDEX knowledge_recent ON knowledge(revision);' + baseClock + 'PRAGMA user_version=1;',
      statements: [{ sql: 'INSERT INTO knowledge VALUES (?,?,?,?)', params: ['knowledge:note', '{}', 1, 'keep-knowledge-note'] }],
    },
    {
      name: 'schema 1 clock carries an extra column',
      sql: schema1Events + baseKnowledge + 'CREATE TABLE clock (value INTEGER NOT NULL, note TEXT);'
        + "INSERT INTO clock VALUES (0, 'keep-clock-note'); PRAGMA user_version=1;",
    },
    {
      name: 'schema 1 events has a wrong declared type',
      sql: 'CREATE TABLE events (id TEXT PRIMARY KEY, digest INTEGER NOT NULL);'
        + baseKnowledge + baseClock + 'PRAGMA user_version=1;',
    },
    {
      name: 'schema 1 knowledge carries a generated column',
      sql: schema1Events + 'CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL, '
        + 'generated_length TEXT GENERATED ALWAYS AS (length(body)) VIRTUAL);'
        + 'CREATE INDEX knowledge_recent ON knowledge(revision);' + baseClock + 'PRAGMA user_version=1;',
      statements: [{ sql: 'INSERT INTO knowledge (key, body, revision) VALUES (?,?,?)', params: ['knowledge:gen', '{}', 1] }],
    },
    {
      name: 'schema 1 events has the wrong STRICT layout',
      sql: 'CREATE TABLE events (id TEXT PRIMARY KEY, digest TEXT NOT NULL) STRICT;'
        + baseKnowledge + baseClock + 'PRAGMA user_version=1;',
    },
    {
      name: 'schema 2 knowledge has the wrong STRICT layout',
      sql: schema2Events
        + 'CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL) STRICT;'
        + 'CREATE INDEX knowledge_recent ON knowledge(revision);' + baseClock + 'PRAGMA user_version=2;',
    },
    {
      name: 'schema 2 events lacks WITHOUT ROWID',
      sql: 'CREATE TABLE events (id BLOB PRIMARY KEY, digest BLOB NOT NULL, CHECK (length(id) = 32 AND length(digest) = 32)) STRICT;'
        + baseKnowledge + baseClock + 'PRAGMA user_version=2;',
    },
  ];
  for (const shape of shapes) {
    const root = createRawStore(t, shape.sql, shape.statements);
    const file = databaseFile(root);
    const beforeBytes = fs.readFileSync(file);
    const beforeSchema = schemaSnapshot(file);
    const assertRefused = (error) => {
      assert.equal(error.code, 'E_EXPERIENCE_UNKNOWN_DATABASE', shape.name);
      assert.match(error.message, /E_EXPERIENCE_UNKNOWN_DATABASE/, shape.name);
      return true;
    };
    assert.throws(() => inspectSharedExperience(root), assertRefused, shape.name);
    assert.throws(() => migrateSharedExperience(root, { dryRun: true }), assertRefused, shape.name);
    assert.throws(() => migrateSharedExperience(root), assertRefused, shape.name);
    assert.deepEqual(fs.readFileSync(file), beforeBytes, `${shape.name}: apply refusal changed the main database`);
    assert.deepEqual(schemaSnapshot(file), beforeSchema, `${shape.name}: no column or table was removed`);
    assert.equal(fs.existsSync(backupFile(root)), false, `${shape.name}: no backup was created`);
    shape.check?.(file);

    for (const args of [['--dry-run', '--json'], ['--json']]) {
      const result = runMigrationCli(['--root', root, ...args]);
      assert.equal(result.status, 1, `${shape.name}: ${result.stderr || result.stdout}`);
      const report = JSON.parse(result.stdout);
      assert.equal(report.code, 'E_EXPERIENCE_UNKNOWN_DATABASE', shape.name);
      if (args.includes('--dry-run')) assert.equal(report.migrationPhase, null, `${shape.name}: dry-run has no apply phase`);
      assert.deepEqual(fs.readFileSync(file), beforeBytes, `${shape.name}: CLI refusal changed the main database`);
      assert.equal(fs.existsSync(backupFile(root)), false, `${shape.name}: CLI refusal wrote no backup`);
    }
  }
});

test('unknown user_version is refused consistently by dry run and apply without changing the store', t => {
  const root = createRawStore(t,
    'CREATE TABLE events (id TEXT PRIMARY KEY, digest TEXT NOT NULL);'
    + 'CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);'
    + 'CREATE INDEX knowledge_recent ON knowledge(revision);'
    + 'CREATE TABLE clock (value INTEGER NOT NULL); INSERT INTO clock VALUES (0); PRAGMA user_version=3;');
  const file = databaseFile(root);
  const beforeBytes = fs.readFileSync(file);
  for (const action of [
    () => inspectSharedExperience(root),
    () => migrateSharedExperience(root, { dryRun: true }),
    () => migrateSharedExperience(root),
  ]) {
    assert.throws(action, (error) => {
      assert.equal(error.code, 'E_EXPERIENCE_SCHEMA');
      assert.match(error.message, /E_EXPERIENCE_SCHEMA/);
      return true;
    });
    assert.deepEqual(fs.readFileSync(file), beforeBytes);
    assert.equal(fs.existsSync(backupFile(root)), false);
  }
  for (const args of [['--dry-run', '--json'], ['--json']]) {
    const result = runMigrationCli(['--root', root, ...args]);
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).code, 'E_EXPERIENCE_SCHEMA');
    assert.deepEqual(fs.readFileSync(file), beforeBytes);
    assert.equal(fs.existsSync(backupFile(root)), false);
  }
});

test('zero-table stores refuse unknown non-zero user_version consistently and keep schema 0 uninitialized handling', t => {
  for (const version of [3, 99]) {
    const root = createRawStore(t,
      `CREATE TABLE temporary_probe (value INTEGER); DROP TABLE temporary_probe; PRAGMA user_version=${version};`);
    const file = databaseFile(root);
    const beforeBytes = fs.readFileSync(file);
    assert.ok(beforeBytes.length > 0, `fixture ${version}: file is non-zero`);
    const read = readOnly(file);
    try {
      assert.equal(read.prepare('PRAGMA user_version').get().user_version, version);
      assert.equal(read.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n, 0);
    } finally { read.close(); }
    for (const action of [
      () => inspectSharedExperience(root),
      () => migrateSharedExperience(root, { dryRun: true }),
      () => migrateSharedExperience(root),
    ]) {
      assert.throws(action, (error) => {
        assert.equal(error.code, 'E_EXPERIENCE_SCHEMA');
        assert.match(error.message, /E_EXPERIENCE_SCHEMA/);
        return true;
      }, `zero-table user_version=${version}`);
      assert.deepEqual(fs.readFileSync(file), beforeBytes);
      assert.equal(fs.existsSync(backupFile(root)), false);
    }
    for (const args of [['--dry-run', '--json'], ['--json']]) {
      const result = runMigrationCli(['--root', root, ...args]);
      assert.equal(result.status, 1, `zero-table user_version=${version}: ${result.stderr || result.stdout}`);
      assert.equal(JSON.parse(result.stdout).code, 'E_EXPERIENCE_SCHEMA');
      assert.deepEqual(fs.readFileSync(file), beforeBytes);
      assert.equal(fs.existsSync(backupFile(root)), false);
    }
  }

  // A zero-table store whose user_version really is 0 remains uninitialized.
  const uninitialized = createRawStore(t, 'CREATE TABLE temporary_probe (value INTEGER); DROP TABLE temporary_probe; PRAGMA user_version=0;');
  const uninitializedFile = databaseFile(uninitialized);
  const uninitializedBytes = fs.readFileSync(uninitializedFile);
  const view = inspectSharedExperience(uninitialized);
  assert.equal(view.present, true);
  assert.equal(view.schemaVersion, 0);
  assert.equal(view.migrated, false);
  assert.equal(view.pending, false);
  const dry = runMigrationCli(['--root', uninitialized, '--dry-run', '--json']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).schemaVersion, 0);
  const apply = runMigrationCli(['--root', uninitialized, '--json']);
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(JSON.parse(apply.stdout).empty, true);
  assert.deepEqual(fs.readFileSync(uninitializedFile), uninitializedBytes);
  assert.equal(fs.existsSync(backupFile(uninitialized)), false);
  // The existing zero-byte uninitialized path is unchanged too.
  const zeroByte = temporary(t);
  fs.writeFileSync(databaseFile(zeroByte), '');
  fs.chmodSync(databaseFile(zeroByte), 0o600);
  const zeroView = inspectSharedExperience(zeroByte);
  assert.equal(zeroView.empty, true);
  assert.equal(zeroView.schemaVersion, 0);
});

test('an existing backup with an unknown shape is refused instead of reused', t => {
  const root = temporary(t);
  const seed = openSharedExperienceV1Baseline(root);
  seed.recordFailure(failure(1));
  seed.close();
  const file = databaseFile(root);
  fs.copyFileSync(file, backupFile(root));
  fs.chmodSync(backupFile(root), 0o600);
  const backupDb = new DatabaseSync(backupFile(root));
  backupDb.exec('ALTER TABLE events ADD COLUMN note TEXT');
  backupDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  backupDb.close();
  assert.equal(fs.existsSync(`${backupFile(root)}-wal`), false);
  const beforeLive = rawLedger(file);
  const beforeBackup = fs.readFileSync(backupFile(root));

  assert.throws(() => migrateSharedExperience(root), (error) => {
    assert.equal(error.code, 'E_EXPERIENCE_UNKNOWN_DATABASE');
    assert.match(error.message, /E_EXPERIENCE_UNKNOWN_DATABASE/);
    return true;
  });
  const afterLive = rawLedger(file);
  assert.equal(afterLive.version, EXPERIENCE_LEGACY_SCHEMA_VERSION);
  assert.deepEqual(afterLive.events, beforeLive.events);
  assert.deepEqual(afterLive.knowledge, beforeLive.knowledge);
  assert.deepEqual(fs.readFileSync(backupFile(root)), beforeBackup, 'the refused backup is left untouched');
});

// --- Index installation reports derive rollback from actual changes --------
function installToolScopeFixture(root, presentNames) {
  populatedToolScopeStore(root, 2);
  if (presentNames.length === 0) return;
  const db = new DatabaseSync(databaseFile(root));
  try {
    for (const name of presentNames) {
      db.exec(name === TOOL_SCOPE_INDEX_NAME ? TOOL_SCOPE_INDEX_SQL : TOOL_SCOPE_IRREGULAR_INDEX_SQL);
    }
  } finally { db.close(); }
}

function executeStatements(file, statements) {
  const db = new DatabaseSync(file);
  try { db.exec(statements.join('; ')); } finally { db.close(); }
}

function humanUndoStatements(stdout) {
  const line = stdout.split('\n').find(entry => entry.startsWith('undo: '));
  assert.ok(line, `human output has an undo line:\n${stdout}`);
  return line.slice('undo: '.length);
}

test('tool-scope install reports and human undo touch only the missing index in both directions', t => {
  const specSql = {
    [TOOL_SCOPE_INDEX_NAME]: TOOL_SCOPE_INDEX_SQL,
    [TOOL_SCOPE_IRREGULAR_INDEX_NAME]: TOOL_SCOPE_IRREGULAR_INDEX_SQL,
  };
  for (const keep of [TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_NAME]) {
    const install = keep === TOOL_SCOPE_INDEX_NAME ? TOOL_SCOPE_IRREGULAR_INDEX_NAME : TOOL_SCOPE_INDEX_NAME;
    const jsonRoot = temporary(t);
    installToolScopeFixture(jsonRoot, [keep]);
    const jsonFile = databaseFile(jsonRoot);
    const jsonBefore = indexState(jsonFile);
    const jsonResult = runMigrationCli(['--root', jsonRoot, '--install-tool-scope-indexes', '--json']);
    assert.equal(jsonResult.status, 0, jsonResult.stderr);
    const report = JSON.parse(jsonResult.stdout);
    assert.equal(report.installed, true);
    assert.deepEqual(report.installedIndexes, [install], `${keep}: installed only the missing index`);
    assert.deepEqual(report.replacedIndexes, []);
    assert.deepEqual(report.alreadyPresentIndexes, [keep]);
    assert.deepEqual(report.rollback.dropIndexes, [install]);
    assert.deepEqual(report.rollback.restoreIndexes, []);
    assert.deepEqual(report.rollback.statements, [`DROP INDEX ${install}`]);
    assert.equal(report.indexStates[install].installed, true);
    assert.equal(report.indexStates[install].alreadyPresent, false);
    assert.equal(report.indexStates[keep].alreadyPresent, true);
    assert.equal(report.indexStates[keep].installed, false);
    assert.deepEqual(indexState(jsonFile).indexes.find(row => row.name === install), { name: install, sql: specSql[install] });
    executeStatements(jsonFile, report.rollback.statements);
    assert.deepEqual(indexState(jsonFile).indexes, jsonBefore.indexes, `${keep}: rollback restores the pre-install index set`);

    const humanRoot = temporary(t);
    installToolScopeFixture(humanRoot, [keep]);
    const humanFile = databaseFile(humanRoot);
    const humanBefore = indexState(humanFile);
    const humanResult = runMigrationCli(['--root', humanRoot, '--install-tool-scope-indexes']);
    assert.equal(humanResult.status, 0, humanResult.stderr);
    const undo = humanUndoStatements(humanResult.stdout);
    assert.match(undo, new RegExp(`DROP INDEX ${install}`));
    assert.doesNotMatch(undo, new RegExp(`DROP INDEX ${keep}`), `${keep}: undo must not drop an index that was already present`);
    executeStatements(humanFile, [undo]);
    assert.deepEqual(indexState(humanFile).indexes, humanBefore.indexes, `${keep}: human undo restores the exact pre-install state`);
  }
});

test('tool-scope install reports no changes when both indexes are present and rolls back both when both were missing', t => {
  const noChangeRoot = temporary(t);
  installToolScopeFixture(noChangeRoot, [TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_NAME]);
  const noChangeFile = databaseFile(noChangeRoot);
  const noChangeBefore = indexState(noChangeFile);
  const noChangeBytes = fs.readFileSync(noChangeFile);
  const noChangeJson = runMigrationCli(['--root', noChangeRoot, '--install-tool-scope-indexes', '--json']);
  assert.equal(noChangeJson.status, 0, noChangeJson.stderr);
  const noChangeReport = JSON.parse(noChangeJson.stdout);
  assert.equal(noChangeReport.installed, false);
  assert.deepEqual(noChangeReport.installedIndexes, []);
  assert.deepEqual(noChangeReport.replacedIndexes, []);
  assert.deepEqual(noChangeReport.rollback.statements, []);
  const noChangeHuman = runMigrationCli(['--root', noChangeRoot, '--install-tool-scope-indexes']);
  assert.equal(noChangeHuman.status, 0, noChangeHuman.stderr);
  assert.match(noChangeHuman.stdout, /already present/);
  assert.doesNotMatch(noChangeHuman.stdout, /undo:/);
  assert.doesNotMatch(noChangeHuman.stdout, /DROP INDEX/);
  assert.deepEqual(fs.readFileSync(noChangeFile), noChangeBytes, 'a no-change run leaves the database bytes unchanged');
  assert.deepEqual(indexState(noChangeFile), noChangeBefore);

  const missingRoot = temporary(t);
  installToolScopeFixture(missingRoot, []);
  const missingFile = databaseFile(missingRoot);
  const missingBefore = indexState(missingFile);
  const missingJson = runMigrationCli(['--root', missingRoot, '--install-tool-scope-indexes', '--json']);
  assert.equal(missingJson.status, 0, missingJson.stderr);
  const missingReport = JSON.parse(missingJson.stdout);
  assert.deepEqual(missingReport.installedIndexes, [TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_NAME]);
  assert.deepEqual(missingReport.replacedIndexes, []);
  assert.deepEqual(missingReport.alreadyPresentIndexes, []);
  assert.deepEqual(missingReport.rollback.dropIndexes, [TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_NAME]);
  assert.deepEqual(missingReport.rollback.restoreIndexes, []);
  assert.deepEqual(missingReport.rollback.statements, [
    `DROP INDEX ${TOOL_SCOPE_INDEX_NAME}`, `DROP INDEX ${TOOL_SCOPE_IRREGULAR_INDEX_NAME}`,
  ]);
  const humanRoot = temporary(t);
  installToolScopeFixture(humanRoot, []);
  const humanFile = databaseFile(humanRoot);
  const humanBefore = indexState(humanFile);
  const humanInstall = runMigrationCli(['--root', humanRoot, '--install-tool-scope-indexes']);
  assert.equal(humanInstall.status, 0, humanInstall.stderr);
  const undo = humanUndoStatements(humanInstall.stdout);
  assert.match(undo, new RegExp(`DROP INDEX ${TOOL_SCOPE_INDEX_NAME}`));
  assert.match(undo, new RegExp(`DROP INDEX ${TOOL_SCOPE_IRREGULAR_INDEX_NAME}`));
  executeStatements(humanFile, [undo]);
  assert.deepEqual(indexState(humanFile).indexes, humanBefore.indexes, 'undo restores the state with both indexes missing');
  executeStatements(missingFile, missingReport.rollback.statements);
  assert.deepEqual(indexState(missingFile).indexes, missingBefore.indexes);
});

test('tool-scope legacy replacement reports the replacement and restores the legacy definition on undo', t => {
  const setup = () => {
    const root = temporary(t);
    installToolScopeFixture(root, []);
    const db = new DatabaseSync(databaseFile(root));
    try {
      db.exec(TOOL_SCOPE_INDEX_SQL);
      db.exec(LEGACY_TOOL_SCOPE_IRREGULAR_INDEX_SQL);
    } finally { db.close(); }
    return root;
  };

  const dryRoot = setup();
  const dryJson = runMigrationCli(['--root', dryRoot, '--install-tool-scope-indexes', '--dry-run', '--json']);
  assert.equal(dryJson.status, 0, dryJson.stderr);
  const dryReport = JSON.parse(dryJson.stdout);
  assert.equal(dryReport.wouldInstall, true);
  assert.equal(dryReport.wouldReplace, true);
  assert.deepEqual(dryReport.wouldReplaceIndexes, [TOOL_SCOPE_IRREGULAR_INDEX_NAME]);
  assert.deepEqual(dryReport.rollback.statements, []);
  assert.equal(dryReport.indexStates[TOOL_SCOPE_INDEX_NAME].wouldInstall, false);
  assert.equal(dryReport.indexStates[TOOL_SCOPE_IRREGULAR_INDEX_NAME].wouldReplace, true);
  const dryHuman = runMigrationCli(['--root', dryRoot, '--install-tool-scope-indexes', '--dry-run']);
  assert.equal(dryHuman.status, 0, dryHuman.stderr);
  assert.match(dryHuman.stdout, /would replace/);
  assert.doesNotMatch(dryHuman.stdout, /undo:/);

  const jsonRoot = setup();
  const jsonFile = databaseFile(jsonRoot);
  const reportResult = runMigrationCli(['--root', jsonRoot, '--install-tool-scope-indexes', '--json']);
  assert.equal(reportResult.status, 0, reportResult.stderr);
  const report = JSON.parse(reportResult.stdout);
  assert.equal(report.installed, true);
  assert.deepEqual(report.installedIndexes, [TOOL_SCOPE_IRREGULAR_INDEX_NAME]);
  assert.deepEqual(report.replacedIndexes, [TOOL_SCOPE_IRREGULAR_INDEX_NAME]);
  assert.deepEqual(report.alreadyPresentIndexes, [TOOL_SCOPE_INDEX_NAME]);
  assert.equal(report.indexStates[TOOL_SCOPE_INDEX_NAME].alreadyPresent, true);
  assert.equal(report.indexStates[TOOL_SCOPE_INDEX_NAME].replaced, false);
  assert.equal(report.indexStates[TOOL_SCOPE_IRREGULAR_INDEX_NAME].installed, true);
  assert.equal(report.indexStates[TOOL_SCOPE_IRREGULAR_INDEX_NAME].replaced, true);
  assert.deepEqual(report.rollback.dropIndexes, [TOOL_SCOPE_IRREGULAR_INDEX_NAME]);
  assert.deepEqual(report.rollback.restoreIndexes, [{ name: TOOL_SCOPE_IRREGULAR_INDEX_NAME, sql: LEGACY_TOOL_SCOPE_IRREGULAR_INDEX_SQL }]);
  assert.deepEqual(report.rollback.statements, [
    `DROP INDEX ${TOOL_SCOPE_IRREGULAR_INDEX_NAME}`, LEGACY_TOOL_SCOPE_IRREGULAR_INDEX_SQL,
  ]);
  const afterInstall = indexState(jsonFile);
  assert.deepEqual(afterInstall.indexes.find(row => row.name === TOOL_SCOPE_IRREGULAR_INDEX_NAME),
    { name: TOOL_SCOPE_IRREGULAR_INDEX_NAME, sql: TOOL_SCOPE_IRREGULAR_INDEX_SQL });
  const bytesAfterInstall = fs.readFileSync(jsonFile);
  const repeat = runMigrationCli(['--root', jsonRoot, '--install-tool-scope-indexes', '--json']);
  assert.equal(repeat.status, 0, repeat.stderr);
  const repeatReport = JSON.parse(repeat.stdout);
  assert.equal(repeatReport.alreadyPresent, true);
  assert.deepEqual(repeatReport.installedIndexes, []);
  assert.deepEqual(repeatReport.replacedIndexes, []);
  assert.deepEqual(repeatReport.rollback.statements, []);
  assert.deepEqual(fs.readFileSync(jsonFile), bytesAfterInstall, 'a repeated run is a byte no-op');

  const humanRoot = setup();
  const humanFile = databaseFile(humanRoot);
  const beforeHuman = indexState(humanFile);
  const humanResult = runMigrationCli(['--root', humanRoot, '--install-tool-scope-indexes']);
  assert.equal(humanResult.status, 0, humanResult.stderr);
  assert.match(humanResult.stdout, /replaced knowledge_tool_scope_irregular/);
  const undo = humanUndoStatements(humanResult.stdout);
  assert.doesNotMatch(undo, /DROP INDEX knowledge_tool_scope_recent/);
  assert.match(undo, /knowledge_tool_scope_irregular/);
  assert.match(undo, /CREATE INDEX knowledge_tool_scope_irregular/);
  executeStatements(humanFile, [undo]);
  assert.deepEqual(indexState(humanFile).indexes, beforeHuman.indexes,
    'executing the reported undo restores the legacy index definition exactly');
});

test('conclusion index report rolls back only the installed index and has no undo when already present', t => {
  const root = temporary(t);
  populatedConclusionStore(root, 2);
  const file = databaseFile(root);
  const before = indexState(file);
  const install = runMigrationCli(['--root', root, '--install-conclusion-index', '--json']);
  assert.equal(install.status, 0, install.stderr);
  const report = JSON.parse(install.stdout);
  assert.deepEqual(report.rollback.statements, [`DROP INDEX ${CONCLUSION_INDEX_NAME}`]);
  executeStatements(file, report.rollback.statements);
  assert.deepEqual(indexState(file).indexes, before.indexes);
  executeStatements(file, [CONCLUSION_INDEX_SQL]);
  const noChangeBytes = fs.readFileSync(file);
  const again = runMigrationCli(['--root', root, '--install-conclusion-index', '--json']);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).rollback.statements, []);
  const humanAgain = runMigrationCli(['--root', root, '--install-conclusion-index']);
  assert.equal(humanAgain.status, 0, humanAgain.stderr);
  assert.match(humanAgain.stdout, /already present/);
  assert.doesNotMatch(humanAgain.stdout, /undo:|DROP INDEX/);
  assert.deepEqual(fs.readFileSync(file), noChangeBytes);
});
