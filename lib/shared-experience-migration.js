/**
 * One-time offline schema conversion for the unified shared experience store.
 *
 * Schema 1 (v0.2.4 and earlier) keeps the permanent event ledger as two
 * 64-character TEXT columns plus a rowid and a separate unique index. Schema 2
 * stores the same full SHA-256 identities as 32-byte BLOBs in a STRICT WITHOUT
 * ROWID table: same identity, same permanent dedup, same conflict rejection,
 * fewer bytes per event. This module is the *only* code that rewrites an
 * existing ledger; `openSharedExperience()` deliberately keeps schema 1
 * readable/writable and never converts on startup.
 *
 * Safety contract:
 * - The conversion is a single `BEGIN EXCLUSIVE` transaction. The old `events`
 *   table is copied and verified before it is dropped, so a failure rolls back
 *   to the untouched schema 1 database.
 * - Before the transaction the WAL is fully checkpointed and a private backup of
 *   the main database file is written with fsync + rename. A backup that does
 *   not match the current ledger, or that relies on its own uncheckpointed WAL
 *   frames (not self-contained), is refused instead of replaced or repaired.
 * - Another committed writer between the checkpoint and the exclusive lock makes
 *   the WAL non-empty; the migration refuses with `E_EXPERIENCE_MIGRATION_BUSY`
 *   instead of dropping committed facts from the backup snapshot.
 * - `VACUUM` and checkpointing happen only after the committed conversion and
 *   only from this explicit command. The daily write path never vacuums.
 * - A schema 1 process that is already running cannot write into schema 2:
 *   its TEXT insert is rejected by the STRICT table, so no mixed ledger can be
 *   created. A schema 1 process that opens after conversion refuses the
 *   unknown `user_version` at startup. Neither path silently corrupts data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import {
  assertPrivateExperienceFile,
  CONCLUSION_INDEX_NAME,
  CONCLUSION_INDEX_SQL,
  EXPERIENCE_LEGACY_SCHEMA_VERSION,
  EXPERIENCE_SCHEMA_VERSION,
  readSharedExperienceSchema,
  sharedExperienceLocation,
  TOOL_SCOPE_INDEX_NAME,
  TOOL_SCOPE_INDEX_SQL,
  TOOL_SCOPE_IRREGULAR_INDEX_NAME,
  TOOL_SCOPE_IRREGULAR_INDEX_SQL,
  LEGACY_TOOL_SCOPE_IRREGULAR_INDEX_SQL,
} from './shared-experience.js';

const require = createRequire(import.meta.url);
const HEX64 = /^[a-f0-9]{64}$/;
const PAGE = 512;
const DEFAULT_BUSY_TIMEOUT_MS = 3000;
const DEFAULT_BACKUP_SUFFIX = '.v1-backup';

function migrationError(code, message) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  return error;
}

function fileBytes(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function directoryBytes(root) {
  let total = 0;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    try { total += fs.statSync(path.join(root, entry.name)).size; } catch { /* raced deletion */ }
  }
  return total;
}

/** Per-object SQLite page usage. `dbstat` is part of SQLite's default build. */
function dbStat(db) {
  try {
    const rows = db.prepare('SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name').all();
    const objects = Object.fromEntries(rows.map(row => [row.name, Number(row.bytes)]));
    const total = rows.reduce((sum, row) => sum + Number(row.bytes), 0);
    return { objects, total };
  } catch { return null; }
}

function eventsBytes(stat) {
  if (!stat) return null;
  return (stat.objects.events ?? 0) + (stat.objects.sqlite_autoindex_events_1 ?? 0) + (stat.objects.events_next ?? 0);
}

function knowledgeBytes(stat) {
  if (!stat) return null;
  return (stat.objects.knowledge ?? 0) + (stat.objects.knowledge_recent ?? 0)
    + (stat.objects[CONCLUSION_INDEX_NAME] ?? 0)
    + (stat.objects[TOOL_SCOPE_INDEX_NAME] ?? 0)
    + (stat.objects[TOOL_SCOPE_IRREGULAR_INDEX_NAME] ?? 0)
    + (stat.objects.sqlite_autoindex_knowledge_1 ?? 0);
}

/** Normalized SQL text used only to prove an existing index is our exact one. */
function normalizedIndexSql(sql) {
  return String(sql ?? '').trim().replace(/\s+/g, ' ');
}

function tableColumns(db, table) {
  // `table_xinfo` lists generated and hidden columns too; `table_info` omits
  // them, which would let a generated column hide behind the documented shape.
  return db.prepare(`PRAGMA table_xinfo(${table})`).all().map(row => ({
    name: row.name, type: String(row.type || '').toUpperCase(), notnull: Number(row.notnull),
    pk: Number(row.pk), hidden: Number(row.hidden),
  }));
}

function sameColumns(actual, expected) {
  return actual.length === expected.length && actual.every((column, index) => (
    column.hidden === 0
    && column.name === expected[index].name && column.type === expected[index].type
    && column.notnull === expected[index].notnull && column.pk === expected[index].pk
  ));
}

const KNOWLEDGE_COLUMNS = Object.freeze([
  { name: 'key', type: 'TEXT', notnull: 0, pk: 1 },
  { name: 'body', type: 'TEXT', notnull: 1, pk: 0 },
  { name: 'revision', type: 'INTEGER', notnull: 1, pk: 0 },
]);
const CLOCK_COLUMNS = Object.freeze([{ name: 'value', type: 'INTEGER', notnull: 1, pk: 0 }]);
const LEGACY_EVENT_COLUMNS = Object.freeze([
  { name: 'id', type: 'TEXT', notnull: 0, pk: 1 },
  { name: 'digest', type: 'TEXT', notnull: 1, pk: 0 },
]);
const BLOB_EVENT_COLUMNS = Object.freeze([
  { name: 'id', type: 'BLOB', notnull: 1, pk: 1 },
  { name: 'digest', type: 'BLOB', notnull: 1, pk: 0 },
]);

/**
 * Every offline store action (inspection/dry-run, conversion, backup check and
 * index installation) must prove the exact documented shape before touching
 * the database. `readSharedExperienceSchema()` checks the version, table names
 * and the schema 2 events declaration; this strict reader additionally proves
 * every table has the documented visible columns, declared types, primary key,
 * NOT NULL constraints and rowid/STRICT layout, and rejects any generated or
 * hidden column on `events`, `knowledge` or `clock`. There is only one such
 * shape judgement in this module and it is re-run inside the exclusive
 * migration transaction before any DDL or backup decision.
 */
function assertInstallableShape(db) {
  const version = readSharedExperienceSchema(db);
  const tables = Object.fromEntries(db.prepare('PRAGMA table_list').all()
    .filter(row => ['events', 'knowledge', 'clock'].includes(row.name))
    .map(row => [row.name, row]));
  const ordinary = (row) => row && row.type === 'table' && Number(row.wr) === 0 && Number(row.strict) === 0;
  const strictWithoutRowid = (row) => row && row.type === 'table' && Number(row.wr) === 1 && Number(row.strict) === 1;
  const shapeOk = sameColumns(tableColumns(db, 'knowledge'), KNOWLEDGE_COLUMNS)
    && sameColumns(tableColumns(db, 'clock'), CLOCK_COLUMNS)
    && ordinary(tables.knowledge) && ordinary(tables.clock)
    && (version === EXPERIENCE_SCHEMA_VERSION
      ? sameColumns(tableColumns(db, 'events'), BLOB_EVENT_COLUMNS) && strictWithoutRowid(tables.events)
      : sameColumns(tableColumns(db, 'events'), LEGACY_EVENT_COLUMNS) && ordinary(tables.events));
  if (!shapeOk) {
    throw migrationError('E_EXPERIENCE_UNKNOWN_DATABASE',
      'the shared experience tables do not have the documented schema shape');
  }
  return version;
}

function readStrictSchema(db) {
  try { return assertInstallableShape(db); } catch (error) {
    const message = String(error?.message || '');
    if (!error.code && /^E_EXPERIENCE_[A-Z_]+$/.test(message)) error.code = message;
    throw error;
  }
}

const CONCLUSION_INDEX_SPECS = Object.freeze([
  Object.freeze({ name: CONCLUSION_INDEX_NAME, sql: CONCLUSION_INDEX_SQL }),
]);
const TOOL_SCOPE_INDEX_SPECS = Object.freeze([
  Object.freeze({ name: TOOL_SCOPE_INDEX_NAME, sql: TOOL_SCOPE_INDEX_SQL }),
  Object.freeze({
    name: TOOL_SCOPE_IRREGULAR_INDEX_NAME,
    sql: TOOL_SCOPE_IRREGULAR_INDEX_SQL,
    legacySql: LEGACY_TOOL_SCOPE_IRREGULAR_INDEX_SQL,
  }),
]);

function indexRow(db, name) {
  return db.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND name=?")
    .get(name);
}

/** Current definition, recognized previous definition, or unknown foreign one. */
function indexDefinition(row, spec) {
  if (row.tbl_name !== 'knowledge') return null;
  const actual = normalizedIndexSql(row.sql);
  if (actual === normalizedIndexSql(spec.sql)) return 'current';
  if (typeof spec.legacySql === 'string' && actual === normalizedIndexSql(spec.legacySql)) return 'legacy';
  return null;
}

/** Missing, current, or recognized legacy definition; refuse anything else. */
function knownIndexState(row, spec) {
  if (!row) return 'absent';
  const definition = indexDefinition(row, spec);
  if (definition === null) {
    throw migrationError('E_EXPERIENCE_UNKNOWN_DATABASE',
      `index ${spec.name} exists with an unexpected definition; refusing to replace or drop it`);
  }
  return definition;
}

function emptyIndexRollback() {
  return { dropIndexes: [], restoreIndexes: [], statements: [] };
}

/** Ordered executable rollback for exactly the indexes this run changed. */
function indexRollbackForChanges(changes) {
  const dropIndexes = [];
  const restoreIndexes = [];
  const statements = [];
  for (const change of changes) {
    dropIndexes.push(change.name);
    statements.push(`DROP INDEX ${change.name}`);
    if (change.operation === 'replaced' && change.previousSql) {
      restoreIndexes.push({ name: change.name, sql: change.previousSql });
      statements.push(change.previousSql);
    }
  }
  return { dropIndexes, restoreIndexes, statements };
}

function absentIndexState(specs) {
  return Object.fromEntries(specs.map(spec => [spec.name, {
    name: spec.name, present: false, installed: false, alreadyPresent: false,
    indexSql: spec.sql, indexBytes: null,
  }]));
}

function storageSnapshot(db, file, root) {
  const stat = dbStat(db);
  return {
    mainBytes: fileBytes(file),
    walBytes: fileBytes(`${file}-wal`),
    shmBytes: fileBytes(`${file}-shm`),
    directoryBytes: directoryBytes(root),
    pageCount: db.prepare('PRAGMA page_count').get()?.page_count ?? null,
    freelistCount: db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? null,
    dbstat: stat,
    eventsBytes: eventsBytes(stat),
    knowledgeBytes: knowledgeBytes(stat),
  };
}

/** A streaming fingerprint of the canonical knowledge rows, ordered by key. */
function knowledgeFingerprint(db) {
  const hash = createHash('sha256');
  let last = '';
  let count = 0;
  for (;;) {
    const rows = db.prepare('SELECT key, body, revision FROM knowledge WHERE key > ? ORDER BY key LIMIT ?')
      .all(last, PAGE);
    for (const row of rows) {
      hash.update(String(row.key)); hash.update('\0');
      hash.update(String(row.body)); hash.update('\0');
      hash.update(String(row.revision)); hash.update('\n');
      count += 1;
      last = row.key;
    }
    if (rows.length < PAGE) break;
  }
  return { digest: hash.digest('hex'), count };
}

/** Schema 1 event rows in id order: the same order the BLOB keys sort in. */
function* iterateEventsV1(db) {
  let last = '';
  for (;;) {
    const rows = db.prepare('SELECT id, digest FROM events WHERE id > ? ORDER BY id LIMIT ?').all(last, PAGE);
    for (const row of rows) {
      if (typeof row.id !== 'string' || !HEX64.test(row.id)) {
        throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'events contains an id that is not a 64-character lowercase SHA-256 hex string');
      }
      if (typeof row.digest !== 'string' || !HEX64.test(row.digest)) {
        throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'events contains a digest that is not a 64-character lowercase SHA-256 hex string');
      }
      yield { id: row.id, digest: row.digest };
      last = row.id;
    }
    if (rows.length < PAGE) break;
  }
}

/** Schema 2 event rows as lowercase hex, in the same key order as schema 1. */
function* iterateEventsV2(db, table = 'events') {
  if (table !== 'events' && table !== 'events_next') throw new Error('internal table name');
  let last = Buffer.alloc(0);
  for (;;) {
    const rows = db.prepare(`SELECT id, digest, hex(id) AS idHex, hex(digest) AS digestHex FROM ${table} WHERE id > ? ORDER BY id LIMIT ?`)
      .all(last, PAGE);
    for (const row of rows) {
      const id = row.id instanceof Uint8Array ? row.id : null;
      const digest = row.digest instanceof Uint8Array ? row.digest : null;
      if (!id || !digest || id.length !== 32 || digest.length !== 32) {
        throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'schema 2 events row does not hold two 32-byte BLOBs');
      }
      yield { id: String(row.idHex).toLowerCase(), digest: String(row.digestHex).toLowerCase() };
      last = Buffer.from(id);
    }
    if (rows.length < PAGE) break;
  }
}

function addFingerprint(hash, id, digest) {
  hash.update(id); hash.update('\0'); hash.update(digest); hash.update('\n');
}

function eventFingerprint(rows) {
  const hash = createHash('sha256');
  let count = 0;
  for (const row of rows) { addFingerprint(hash, row.id, row.digest); count += 1; }
  return { digest: hash.digest('hex'), count };
}

function removeStaleBackupTemps(backupPath) {
  const directory = path.dirname(backupPath);
  const base = path.basename(backupPath);
  let entries;
  try { entries = fs.readdirSync(directory); } catch { return; }
  for (const entry of entries) {
    if (!entry.startsWith(`${base}.tmp-`)) continue;
    try { fs.rmSync(path.join(directory, entry), { force: true }); } catch { /* best effort */ }
  }
}

/** Copy the checkpointed main database file to a durable private backup. */
function copyFileDurable(source, target) {
  removeStaleBackupTemps(target);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.copyFileSync(source, temp);
    fs.chmodSync(temp, 0o600);
    const handle = fs.openSync(temp, 'r+');
    try { fs.fsyncSync(handle); } finally { fs.closeSync(handle); }
    fs.renameSync(temp, target);
    try {
      const directory = fs.openSync(path.dirname(target), 'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    } catch { /* directory fsync is best effort on platforms that allow it */ }
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

/**
 * Open a backup copy read-only for verification. The backup is a private,
 * quiescent artifact, not the live store: the WAL/SHM sidecars this open creates
 * (absent immediately before it) are removed again so the backup stays a single
 * self-contained file. Sidecars that already existed are never removed, and a
 * backup whose main file cannot stand on its own is rejected before opening.
 */
function openBackupReadOnly(backupPath) {
  const created = ['-wal', '-shm'].map(suffix => ({ file: `${backupPath}${suffix}`, existed: fs.existsSync(`${backupPath}${suffix}`) }));
  const db = new (require('node:sqlite').DatabaseSync)(backupPath, { readOnly: true });
  return {
    db,
    close() {
      db.close();
      for (const entry of created) {
        if (entry.existed) continue;
        try { fs.rmSync(entry.file, { force: true }); } catch { /* best effort */ }
      }
    },
  };
}

/** Verify that a backup file is a complete schema 1 snapshot of `expected`. */
function verifyBackup(backupPath, expected) {
  let stat;
  try { stat = fs.lstatSync(backupPath); } catch { throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP', 'the backup file is missing'); }
  if (!stat.isFile() || stat.isSymbolicLink()) throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP', 'the backup path is not a regular file');
  // A backup is only a backup if its main file alone carries every committed
  // row. An existing backup with WAL frames would be read as complete here and
  // then be unrestorable; refuse it and leave every file of it untouched.
  if (fileBytes(`${backupPath}-wal`) > 0) {
    throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP',
      'the existing backup has uncheckpointed WAL frames and is not self-contained; checkpoint/repair it or move it away and rerun');
  }
  const connection = openBackupReadOnly(backupPath);
  const db = connection.db;
  try {
    if (readStrictSchema(db) !== EXPERIENCE_LEGACY_SCHEMA_VERSION) {
      throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP', 'the backup is not a schema 1 database');
    }
    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check;
    if (integrity !== 'ok') throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP', `the backup does not pass integrity_check (${String(integrity).slice(0, 80)})`);
    const events = eventFingerprint(iterateEventsV1(db));
    const knowledge = knowledgeFingerprint(db);
    if (events.count !== expected.eventsCount || events.digest !== expected.eventsDigest) {
      throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP', 'the existing backup does not match the current event ledger; move it away and rerun');
    }
    if (knowledge.count !== expected.knowledgeCount || knowledge.digest !== expected.knowledgeDigest) {
      throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP', 'the existing backup does not match the current knowledge rows; move it away and rerun');
    }
    return { path: backupPath, bytes: stat.size, verified: true, reused: true };
  } finally {
    connection.close();
  }
}

/** Reclaim freed pages / WAL bytes after the conversion; never part of writes. */
function reclaim(db, file, options) {
  const warnings = [];
  let checkpointBusy = false;
  const checkpoint = () => {
    try {
      const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      if (Number(result?.busy) !== 0) checkpointBusy = true;
    } catch (error) { warnings.push(`wal checkpoint failed: ${String(error?.message || error).slice(0, 120)}`); }
  };
  const freelistPages = () => Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  checkpoint();
  const reclaimablePages = freelistPages();
  let vacuumed = false;
  let freedPages = 0;
  if (options.vacuum !== false) {
    try {
      db.exec('VACUUM');
      vacuumed = true;
      const remaining = freelistPages();
      if (remaining < reclaimablePages) freedPages = reclaimablePages - remaining;
    } catch (error) { warnings.push(`VACUUM skipped: ${String(error?.message || error).slice(0, 120)}`); }
    checkpoint();
  }
  return { vacuumed, checkpointBusy, reclaimablePages, freedPages, warnings };
}

function assertBackupPathUsable(backupPath, file) {
  if (backupPath === file) throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP', 'the backup path must not be the live database file');
  const directory = path.dirname(backupPath);
  const stat = fs.statSync(directory);
  if (!stat.isDirectory()) throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP', 'the backup directory is not a directory');
  // A different path can still name the same inode: a hard link to the live
  // store passes `lstat().isFile()`, and reusing it as the backup would report
  // a verified schema 1 copy and then rewrite that same inode during the
  // conversion, destroying the only restore point. Identity is dev+ino, not
  // the path string; symlinks and non-regular entries are left to
  // `verifyBackup`, which reports them with their own reason.
  let existing;
  try { existing = fs.lstatSync(backupPath); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!existing.isFile() || existing.isSymbolicLink()) return;
  const live = fs.statSync(file);
  if (existing.dev === live.dev && existing.ino === live.ino) {
    throw migrationError('E_EXPERIENCE_MIGRATION_BACKUP', 'the backup path is the live database file (same file); choose a different backup path');
  }
}

/**
 * Read-only view of a shared experience store: schema version, row counts,
 * bytes and whether the one-time conversion is pending.
 */
export function inspectSharedExperience(root) {
  const { root: resolvedRoot, file } = sharedExperienceLocation(root, { create: false });
  if (!fs.existsSync(file)) return { present: false, root: resolvedRoot, file, migrated: false, pending: false };
  assertPrivateExperienceFile(file);
  // A read-only SQLite connection may create zero-length WAL/SHM sidecars next
  // to the live store. They are left in place: another process can own (and
  // commit through) them, and unlinking a WAL would discard committed frames.
  const db = new (require('node:sqlite').DatabaseSync)(file, { readOnly: true });
  try {
    const stat = fs.statSync(file);
    if (stat.size === 0) {
      return { present: true, root: resolvedRoot, file, empty: true, schemaVersion: 0, migrated: false, pending: false,
        bytes: storageSnapshot(db, file, resolvedRoot) };
    }
    let schemaVersion;
    try { schemaVersion = readStrictSchema(db); }
    catch (error) {
      if (error.code !== 'E_EXPERIENCE_SCHEMA') throw error;
      // Only a real uninitialized store is schema 0: `user_version` must be 0
      // as well as having no tables. A non-zero unknown version stays refused
      // here exactly as it is on the migration apply path.
      const userVersion = db.prepare('PRAGMA user_version').get().user_version;
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().length;
      if (userVersion !== 0 || tables !== 0) throw error;
      schemaVersion = 0;
    }
    const events = schemaVersion === 0 ? 0 : db.prepare('SELECT count(*) AS n FROM events').get().n;
    const knowledge = schemaVersion === 0 ? 0 : db.prepare('SELECT count(*) AS n FROM knowledge').get().n;
    return {
      present: true,
      root: resolvedRoot,
      file,
      schemaVersion,
      migrated: schemaVersion === EXPERIENCE_SCHEMA_VERSION,
      pending: schemaVersion === EXPERIENCE_LEGACY_SCHEMA_VERSION,
      events,
      knowledge,
      bytes: storageSnapshot(db, file, resolvedRoot),
    };
  } finally { db.close(); }
}

/**
 * Verify the committed conversion without assuming the ledger stopped growing.
 *
 * The proof that every pre-conversion fact was copied runs inside the exclusive
 * write transaction, before COMMIT. After COMMIT a new schema 2 opener may
 * append facts (and merge knowledge) immediately, so comparing the committed
 * ledger to the pre-conversion fingerprint here would report a successful
 * conversion as a failure. The contract after COMMIT is therefore structural:
 * the store opens as schema 2, still contains at least every converted row, and
 * passes integrity_check. Committed rows never disappear during conversion, so
 * a smaller count means the conversion is corrupt, not that another host wrote.
 */
export function verifyCommittedExperienceStore(db, expected) {
  if (readStrictSchema(db) !== EXPERIENCE_SCHEMA_VERSION) {
    throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'the committed database is not a valid schema 2 store');
  }
  const events = db.prepare('SELECT count(*) AS n FROM events').get().n;
  if (events < expected.eventsCount) {
    throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'the committed schema 2 ledger is missing events');
  }
  const knowledge = db.prepare('SELECT count(*) AS n FROM knowledge').get().n;
  if (knowledge < expected.knowledgeCount) {
    throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'the committed knowledge rows are missing');
  }
  const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check;
  if (integrity !== 'ok') {
    throw migrationError('E_EXPERIENCE_MIGRATION_DATA', `integrity_check failed after conversion (${String(integrity).slice(0, 80)})`);
  }
  return { events, knowledge, integrity };
}

function experienceTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
}

/**
 * Shared explicit offline installation for additive read-path indexes.
 *
 * Pure, idempotent and additive on either schema 1 or schema 2: never converts
 * schema 1, never changes `user_version` or tables, writes no backup and
 * deletes no data. Normal open/read/write paths never call this.
 */
function installIndexSet(root, specs, options = {}) {
  const started = Date.now();
  const dryRun = options.dryRun === true;
  const busyTimeoutMs = Number.isFinite(options.busyTimeoutMs)
    ? Math.max(1, Math.floor(options.busyTimeoutMs)) : DEFAULT_BUSY_TIMEOUT_MS;
  const names = specs.map(spec => spec.name);
  let location;
  try { location = sharedExperienceLocation(root, { create: false }); }
  catch (error) {
    if (error.code === 'ENOENT') {
      return { status: 'missing', root: path.resolve(root), file: null, dryRun,
        presentMap: Object.fromEntries(names.map(name => [name, false])),
        beforeMap: Object.fromEntries(names.map(name => [name, 'absent'])),
        entries: absentIndexState(specs), installedNames: [], replacedNames: [],
        rollback: emptyIndexRollback(), durationMs: Date.now() - started };
    }
    throw error;
  }
  const { root: resolvedRoot, file } = location;
  if (!fs.existsSync(file)) {
    return { status: 'missing', root: resolvedRoot, file, dryRun,
      presentMap: Object.fromEntries(names.map(name => [name, false])),
      beforeMap: Object.fromEntries(names.map(name => [name, 'absent'])),
      entries: absentIndexState(specs), installedNames: [], replacedNames: [],
      rollback: emptyIndexRollback(), durationMs: Date.now() - started };
  }
  assertPrivateExperienceFile(file);
  const { DatabaseSync } = require('node:sqlite');
  if (dryRun) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const stat = fs.statSync(file);
      if (stat.size === 0) {
        return { status: 'empty', root: resolvedRoot, file, dryRun: true,
          presentMap: Object.fromEntries(names.map(name => [name, false])),
          beforeMap: Object.fromEntries(names.map(name => [name, 'absent'])),
          entries: absentIndexState(specs), installedNames: [], replacedNames: [],
          rollback: emptyIndexRollback(), durationMs: Date.now() - started };
      }
      const version = db.prepare('PRAGMA user_version').get().user_version;
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().length;
      if (version === 0 && tables === 0) {
        return { status: 'empty', root: resolvedRoot, file, dryRun: true,
          presentMap: Object.fromEntries(names.map(name => [name, false])),
          beforeMap: Object.fromEntries(names.map(name => [name, 'absent'])),
          entries: absentIndexState(specs), installedNames: [], replacedNames: [],
          rollback: emptyIndexRollback(), durationMs: Date.now() - started };
      }
      const schemaVersion = readStrictSchema(db);
      const presentMap = {};
      const beforeMap = {};
      for (const spec of specs) {
        const state = knownIndexState(indexRow(db, spec.name), spec);
        beforeMap[spec.name] = state;
        presentMap[spec.name] = state === 'current';
      }
      const bytes = storageSnapshot(db, file, resolvedRoot);
      return {
        status: 'dryRun', dryRun: true, root: resolvedRoot, file,
        schemaVersion, userVersion: version, presentMap, beforeMap, bytes,
        entries: absentIndexState(specs), installedNames: [], replacedNames: [],
        rollback: emptyIndexRollback(), durationMs: Date.now() - started,
      };
    } finally { db.close(); }
  }

  const db = new DatabaseSync(file);
  let phase = 'inspect';
  let committed = false;
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}`);
    const stat = fs.statSync(file);
    if (stat.size === 0) {
      return { status: 'empty', root: resolvedRoot, file, dryRun: false,
        presentMap: Object.fromEntries(names.map(name => [name, false])),
        beforeMap: Object.fromEntries(names.map(name => [name, 'absent'])),
        entries: absentIndexState(specs), installedNames: [], replacedNames: [],
        rollback: emptyIndexRollback(), durationMs: Date.now() - started };
    }
    const version = db.prepare('PRAGMA user_version').get().user_version;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().length;
    if (version === 0 && tables === 0) {
      return { status: 'empty', root: resolvedRoot, file, dryRun: false,
        presentMap: Object.fromEntries(names.map(name => [name, false])),
        beforeMap: Object.fromEntries(names.map(name => [name, 'absent'])),
        entries: absentIndexState(specs), installedNames: [], replacedNames: [],
        rollback: emptyIndexRollback(), durationMs: Date.now() - started };
    }
    const schemaVersionBefore = readStrictSchema(db);
    const tablesBefore = experienceTables(db);
    const bytesBefore = storageSnapshot(db, file, resolvedRoot);

    phase = 'lock';
    db.exec('BEGIN IMMEDIATE');
    try {
      const schemaVersion = readStrictSchema(db);
      if (schemaVersion !== schemaVersionBefore) {
        throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'the store schema changed while installing indexes');
      }
      const presentMap = {};
      const beforeMap = {};
      for (const spec of specs) {
        const state = knownIndexState(indexRow(db, spec.name), spec);
        beforeMap[spec.name] = state;
        presentMap[spec.name] = state === 'current';
      }
      const missing = specs.filter(spec => beforeMap[spec.name] !== 'current');
      if (missing.length === 0) {
        db.exec('ROLLBACK');
        const bytes = storageSnapshot(db, file, resolvedRoot);
        return {
          status: 'ready', root: resolvedRoot, file, dryRun: false,
          schemaVersion, userVersionBefore: version, userVersionAfter: version,
          presentMap, beforeMap, bytes: { before: bytesBefore, after: bytes },
          entries: absentIndexState(specs), installedNames: [], replacedNames: [],
          rollback: emptyIndexRollback(), durationMs: Date.now() - started,
        };
      }
      phase = 'install';
      const changes = [];
      for (const spec of missing) {
        const previous = beforeMap[spec.name];
        if (previous === 'legacy') db.exec(`DROP INDEX ${spec.name}`);
        db.exec(spec.sql);
        changes.push({
          name: spec.name,
          operation: previous === 'legacy' ? 'replaced' : 'installed',
          previousSql: previous === 'legacy' ? spec.legacySql : null,
        });
      }
      const versionAfter = db.prepare('PRAGMA user_version').get().user_version;
      if (versionAfter !== version || experienceTables(db).join(',') !== tablesBefore.join(',')) {
        throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'installing indexes changed the schema version or tables');
      }
      const afterMap = {};
      for (const spec of specs) {
        const installed = knownIndexState(indexRow(db, spec.name), spec);
        if (installed !== 'current') {
          throw migrationError('E_EXPERIENCE_MIGRATION_DATA', `index ${spec.name} was not created`);
        }
        afterMap[spec.name] = true;
      }
      phase = 'commit';
      db.exec('COMMIT');
      committed = true;
      const bytesAfter = storageSnapshot(db, file, resolvedRoot);
      return {
        status: 'ready', root: resolvedRoot, file, dryRun: false,
        schemaVersion, userVersionBefore: version, userVersionAfter: versionAfter,
        presentMap: afterMap, beforeMap, bytes: { before: bytesBefore, after: bytesAfter },
        entries: absentIndexState(specs), installedNames: missing.map(spec => spec.name),
        replacedNames: changes.filter(change => change.operation === 'replaced').map(change => change.name),
        rollback: indexRollbackForChanges(changes), durationMs: Date.now() - started,
      };
    } catch (error) {
      if (!committed) { try { db.exec('ROLLBACK'); } catch { /* transaction may already be gone */ } }
      throw error;
    }
  } catch (error) {
    if (!String(error?.code || '').startsWith('E_EXPERIENCE_')) {
      if (error?.errcode === 5 || /database is locked/i.test(String(error?.message || ''))) {
        const busy = migrationError('E_EXPERIENCE_MIGRATION_BUSY', 'another process is using the store; stop Desktop/ACP/Web and rerun');
        busy.migrationPhase = phase;
        throw busy;
      }
    }
    error.migrationPhase = error.migrationPhase || phase;
    throw error;
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}

function entryBytes(result, name, phase = 'after') {
  const bytes = phase === 'after' ? result.bytes?.after ?? result.bytes : result.bytes;
  return bytes?.dbstat?.objects?.[name] ?? null;
}

/**
 * Explicit offline installation of the conclusion partial index.
 *
 * This is a pure, idempotent additive operation on either schema 1 or schema 2:
 * it never converts schema 1, never changes `user_version` or tables, writes no
 * backup and deletes no data. The report's rollback SQL removes only the index
 * this run actually installed. Normal open/read/write paths never call this;
 * an existing store without the index keeps working with the previous full
 * scan.
 *
 * @param {string} root shared experience store directory
 * @param {{ dryRun?: boolean, busyTimeoutMs?: number }} [options]
 */
export function installConclusionIndex(root, options = {}) {
  const result = installIndexSet(root, CONCLUSION_INDEX_SPECS, options);
  if (result.status === 'missing') {
    return { index: CONCLUSION_INDEX_NAME, installed: false, alreadyPresent: false, missing: true,
      replaced: false, rollback: emptyIndexRollback(),
      ...(result.file ? { file: result.file } : {}), root: result.root, dryRun: result.dryRun, durationMs: result.durationMs };
  }
  if (result.status === 'empty') {
    return { index: CONCLUSION_INDEX_NAME, present: true, empty: true, installed: false,
      alreadyPresent: false, replaced: false, indexPresent: false, rollback: emptyIndexRollback(),
      root: result.root, file: result.file, dryRun: result.dryRun, durationMs: result.durationMs };
  }
  const indexPresent = Boolean(result.presentMap[CONCLUSION_INDEX_NAME]);
  if (result.status === 'dryRun') {
    return {
      index: CONCLUSION_INDEX_NAME, dryRun: true, present: true, root: result.root, file: result.file,
      schemaVersion: result.schemaVersion, userVersion: result.userVersion,
      installed: false, alreadyPresent: indexPresent, replaced: false, indexPresent,
      wouldInstall: !indexPresent, rollback: emptyIndexRollback(),
      indexBytes: entryBytes(result, CONCLUSION_INDEX_NAME), bytes: result.bytes, durationMs: result.durationMs,
    };
  }
  const installed = result.installedNames.includes(CONCLUSION_INDEX_NAME);
  return {
    index: CONCLUSION_INDEX_NAME, present: true, root: result.root, file: result.file, dryRun: false,
    schemaVersion: result.schemaVersion, userVersionBefore: result.userVersionBefore,
    userVersionAfter: result.userVersionAfter, installed, alreadyPresent: !installed, replaced: false,
    indexPresent: Boolean(result.presentMap[CONCLUSION_INDEX_NAME]),
    indexSql: CONCLUSION_INDEX_SQL,
    indexBytes: entryBytes(result, CONCLUSION_INDEX_NAME),
    rollback: result.rollback ?? emptyIndexRollback(),
    bytes: result.bytes, durationMs: result.durationMs,
  };
}

/**
 * Explicit offline installation of the tool failure/recovery lookup indexes.
 * Same additive contract as the conclusion index installer. The report's
 * rollback SQL is derived from the indexes this run actually installed or
 * replaced; a replaced recognized legacy definition is restored verbatim from
 * its single exported SQL constant, and indexes that were already current are
 * never included. Normal store open never installs them.
 *
 * @param {string} root shared experience store directory
 * @param {{ dryRun?: boolean, busyTimeoutMs?: number }} [options]
 */
export function installToolScopeIndexes(root, options = {}) {
  const result = installIndexSet(root, TOOL_SCOPE_INDEX_SPECS, options);
  const names = TOOL_SCOPE_INDEX_SPECS.map(spec => spec.name);
  if (result.status === 'missing' || result.status === 'empty') {
    return {
      indexes: names, root: result.root, ...(result.file ? { file: result.file } : {}),
      dryRun: result.dryRun, missing: result.status === 'missing', empty: result.status === 'empty',
      installed: false, alreadyPresent: false, installedIndexes: [], replacedIndexes: [], alreadyPresentIndexes: [],
      wouldInstall: false, wouldReplace: false, wouldInstallIndexes: [], wouldReplaceIndexes: [],
      indexPresent: false, rollback: emptyIndexRollback(),
      indexStates: absentIndexState(TOOL_SCOPE_INDEX_SPECS), indexBytes: Object.fromEntries(names.map(name => [name, null])),
      durationMs: result.durationMs,
    };
  }
  const bytes = result.status === 'dryRun' ? result.bytes : result.bytes.after;
  const indexByteMap = Object.fromEntries(names.map(name => [name, bytes?.dbstat?.objects?.[name] ?? null]));
  const installedNames = result.installedNames;
  const replacedNames = result.replacedNames ?? [];
  const beforeMap = result.beforeMap ?? {};
  const indexStates = {};
  for (const spec of TOOL_SCOPE_INDEX_SPECS) {
    const present = Boolean(result.presentMap[spec.name]);
    const before = beforeMap[spec.name] ?? (present ? 'current' : 'absent');
    const replaced = replacedNames.includes(spec.name);
    indexStates[spec.name] = {
      name: spec.name, present,
      installed: installedNames.includes(spec.name),
      replaced,
      alreadyPresent: present && !installedNames.includes(spec.name),
      beforeDefinition: before,
      ...(result.status === 'dryRun' ? {
        wouldInstall: before !== 'current', wouldReplace: before === 'legacy',
      } : {}),
      indexSql: spec.sql, indexBytes: indexByteMap[spec.name],
    };
  }
  const allPresent = names.every(name => Boolean(result.presentMap[name]));
  const wouldInstallIndexes = result.status === 'dryRun' ? names.filter(name => beforeMap[name] !== 'current') : [];
  const wouldReplaceIndexes = result.status === 'dryRun' ? names.filter(name => beforeMap[name] === 'legacy') : [];
  const base = {
    indexes: names, root: result.root, file: result.file, dryRun: result.dryRun,
    schemaVersion: result.schemaVersion,
    userVersionBefore: result.status === 'dryRun' ? result.userVersion : result.userVersionBefore,
    userVersionAfter: result.status === 'dryRun' ? result.userVersion : result.userVersionAfter,
    installed: installedNames.length > 0,
    alreadyPresent: result.status === 'dryRun' ? allPresent : installedNames.length === 0,
    installedIndexes: installedNames,
    replacedIndexes: replacedNames,
    alreadyPresentIndexes: names.filter(name => Boolean(result.presentMap[name]) && !installedNames.includes(name)),
    wouldInstall: result.status === 'dryRun' && !allPresent,
    wouldReplace: result.status === 'dryRun' && wouldReplaceIndexes.length > 0,
    wouldInstallIndexes, wouldReplaceIndexes,
    indexPresent: allPresent,
    indexStates, indexBytes: indexByteMap,
    rollback: result.rollback ?? emptyIndexRollback(),
    bytes: result.bytes, durationMs: result.durationMs,
  };
  return base;
}

/**
 * Convert one schema 1 database to schema 2. Returns a report; a no-op report is
 * returned when the store is already schema 2, empty or missing. Throws with a
 * coded error when the conversion is unsafe or fails; the database is left in
 * its previous committed state on every failure path.
 *
 * @param {string} root shared experience store directory
 * @param {{ backup?: boolean|string, vacuum?: boolean, busyTimeoutMs?: number, dryRun?: boolean }} [options]
 */
export function migrateSharedExperience(root, options = {}) {
  const started = Date.now();
  const migrationOptions = {
    backup: options.backup ?? true,
    vacuum: options.vacuum ?? true,
    busyTimeoutMs: Number.isFinite(options.busyTimeoutMs) ? Math.max(1, Math.floor(options.busyTimeoutMs)) : DEFAULT_BUSY_TIMEOUT_MS,
  };
  let location;
  try { location = sharedExperienceLocation(root, { create: false }); }
  catch (error) {
    if (error.code === 'ENOENT') {
      return { migrated: false, missing: true, root: path.resolve(root), pending: false, dryRun: options.dryRun === true,
        durationMs: Date.now() - started };
    }
    throw error;
  }
  const { root: resolvedRoot, file } = location;
  if (!fs.existsSync(file)) {
    return { migrated: false, missing: true, root: resolvedRoot, file, pending: false, dryRun: options.dryRun === true,
      durationMs: Date.now() - started };
  }
  if (options.dryRun) {
    const view = inspectSharedExperience(resolvedRoot);
    return { ...view, dryRun: true, durationMs: Date.now() - started };
  }
  assertPrivateExperienceFile(file);

  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  let phase = 'inspect';
  const warnings = [];
  try {
    db.exec(`PRAGMA busy_timeout=${migrationOptions.busyTimeoutMs}`);
    const version = db.prepare('PRAGMA user_version').get().user_version;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
    if (version === 0 && tables.length === 0) {
      return { migrated: false, empty: true, root: resolvedRoot, file, pending: false, durationMs: Date.now() - started };
    }
    const schemaVersion = readStrictSchema(db);
    if (schemaVersion === EXPERIENCE_SCHEMA_VERSION) {
      // A previous explicit conversion may have committed and then been
      // interrupted before reclamation; finish that (and only that) here.
      const events = db.prepare('SELECT count(*) AS n FROM events').get().n;
      const knowledge = db.prepare('SELECT count(*) AS n FROM knowledge').get().n;
      const before = storageSnapshot(db, file, resolvedRoot);
      // A rerun only finishes what a previous explicit conversion left: pending
      // WAL frames and free pages. With neither, the database file is untouched
      // (no needless full rewrite of a large ledger).
      const needsVacuum = Number(before.freelistCount ?? 0) > 0;
      const reclaimed = reclaim(db, file, { ...migrationOptions, vacuum: migrationOptions.vacuum && needsVacuum });
      const after = storageSnapshot(db, file, resolvedRoot);
      return {
        migrated: false, alreadyMigrated: true, root: resolvedRoot, file, schemaVersion,
        events, knowledge,
        bytes: { before, after },
        reclaimed: {
          vacuumed: reclaimed.vacuumed, checkpointBusy: reclaimed.checkpointBusy,
          reclaimablePages: reclaimed.reclaimablePages, freedPages: reclaimed.freedPages,
          warnings: reclaimed.warnings,
        },
        warnings: reclaimed.warnings,
        durationMs: Date.now() - started,
      };
    }

    phase = 'checkpoint';
    // A complete checkpoint is required twice over: the backup is a plain copy
    // of the main file, and a conversion must see every committed fact. A
    // busy result means another process is using the store right now.
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (Number(checkpoint?.busy) !== 0) {
      throw migrationError('E_EXPERIENCE_MIGRATION_BUSY', 'another process is using the store; stop Desktop/ACP/Web and rerun');
    }
    if (fileBytes(`${file}-wal`) !== 0) {
      throw migrationError('E_EXPERIENCE_MIGRATION_BUSY', 'the WAL could not be fully checkpointed; stop Desktop/ACP/Web and rerun');
    }

    phase = 'lock';
    const before = storageSnapshot(db, file, resolvedRoot);
    db.exec('BEGIN EXCLUSIVE');
    let committed = false;
    let backup = null;
    let source;
    let knowledgeBefore;
    let expected;
    try {
      // The checkpoint happened outside this transaction; if another writer
      // committed in between, its frames are in the WAL and would be missing
      // from the backup. Refuse instead of converting a different snapshot.
      const lockedVersion = readStrictSchema(db);
      if (lockedVersion !== EXPERIENCE_LEGACY_SCHEMA_VERSION) {
        // Another explicit conversion won the race between the checkpoint and
        // our lock. It already did the work; report the completed state.
        const events = db.prepare('SELECT count(*) AS n FROM events').get().n;
        const knowledge = db.prepare('SELECT count(*) AS n FROM knowledge').get().n;
        db.exec('ROLLBACK');
        return { migrated: false, alreadyMigrated: true, root: resolvedRoot, file, schemaVersion: lockedVersion,
          events, knowledge, durationMs: Date.now() - started };
      }
      if (fileBytes(`${file}-wal`) !== 0) {
        throw migrationError('E_EXPERIENCE_MIGRATION_BUSY', 'another process committed during the migration; rerun');
      }
      source = eventFingerprint(iterateEventsV1(db));
      knowledgeBefore = knowledgeFingerprint(db);
      const eventsCount = db.prepare('SELECT count(*) AS n FROM events').get().n;
      if (eventsCount !== source.count) throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'the event ledger changed during the conversion');
      expected = { eventsCount, eventsDigest: source.digest, knowledgeCount: knowledgeBefore.count, knowledgeDigest: knowledgeBefore.digest };

      if (migrationOptions.backup !== false) {
        const backupPath = path.resolve(typeof migrationOptions.backup === 'string'
          ? migrationOptions.backup : `${file}${DEFAULT_BACKUP_SUFFIX}`);
        assertBackupPathUsable(backupPath, file);
        if (fs.existsSync(backupPath)) {
          backup = verifyBackup(backupPath, expected);
        } else {
          copyFileDurable(file, backupPath);
          // A fresh backup is verified with the same comparator before the old
          // table is touched, so a broken copy aborts the transaction. It is
          // not a reused backup even though the verifier is shared.
          backup = { ...verifyBackup(backupPath, expected), reused: false };
        }
      }

      db.exec('CREATE TABLE events_next (id BLOB PRIMARY KEY, digest BLOB NOT NULL, CHECK (length(id) = 32 AND length(digest) = 32)) STRICT, WITHOUT ROWID');
      const insert = db.prepare('INSERT INTO events_next VALUES (?,?)');
      const hash = createHash('sha256');
      let copied = 0;
      for (const row of iterateEventsV1(db)) {
        const id = Buffer.from(row.id, 'hex');
        const digestValue = Buffer.from(row.digest, 'hex');
        if (id.length !== 32 || digestValue.length !== 32 || id.toString('hex') !== row.id || digestValue.toString('hex') !== row.digest) {
          throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'an event identity does not round-trip as 32 bytes');
        }
        insert.run(id, digestValue);
        addFingerprint(hash, row.id, row.digest);
        copied += 1;
      }
      if (copied !== expected.eventsCount) throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'the copied event count does not match the ledger');
      const copiedDigest = hash.digest('hex');
      if (copiedDigest !== expected.eventsDigest) throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'the copied event identities do not match the ledger');

      phase = 'verify';
      const written = eventFingerprint(iterateEventsV2(db, 'events_next'));
      if (written.count !== expected.eventsCount || written.digest !== expected.eventsDigest) {
        throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'schema 2 event identities do not round-trip to the ledger identity');
      }
      const knowledgeAfter = knowledgeFingerprint(db);
      if (knowledgeAfter.count !== knowledgeBefore.count || knowledgeAfter.digest !== knowledgeBefore.digest) {
        throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'knowledge rows changed during the conversion');
      }

      phase = 'swap';
      db.exec('DROP TABLE events; ALTER TABLE events_next RENAME TO events;');
      db.exec(`PRAGMA user_version=${EXPERIENCE_SCHEMA_VERSION}`);
      const afterSwap = db.prepare('SELECT count(*) AS n FROM events').get().n;
      if (afterSwap !== expected.eventsCount) throw migrationError('E_EXPERIENCE_MIGRATION_DATA', 'the converted table row count does not match the ledger');
      db.exec('COMMIT');
      committed = true;
    } catch (error) {
      if (!committed) {
        try { db.exec('ROLLBACK'); } catch { /* the transaction may already be gone */ }
      }
      throw error;
    }

    phase = 'verify-committed';
    const committedStore = verifyCommittedExperienceStore(db, expected);

    phase = 'reclaim';
    const reclaimed = reclaim(db, file, migrationOptions);
    warnings.push(...reclaimed.warnings);
    const after = storageSnapshot(db, file, resolvedRoot);
    return {
      migrated: true,
      root: resolvedRoot,
      file,
      fromVersion: EXPERIENCE_LEGACY_SCHEMA_VERSION,
      toVersion: EXPERIENCE_SCHEMA_VERSION,
      events: { before: expected.eventsCount, after: committedStore.events, digest: expected.eventsDigest },
      knowledge: { before: expected.knowledgeCount, after: committedStore.knowledge, digest: expected.knowledgeDigest },
      backup,
      bytes: { before, after },
      reclaimed: {
        vacuumed: reclaimed.vacuumed, checkpointBusy: reclaimed.checkpointBusy,
        reclaimablePages: reclaimed.reclaimablePages, freedPages: reclaimed.freedPages,
        warnings: reclaimed.warnings,
      },
      durationMs: Date.now() - started,
      warnings,
    };
  } catch (error) {
    if (!String(error?.code || '').startsWith('E_EXPERIENCE_')) {
      // SQLite reports lock contention as a plain BUSY error; name it so the
      // command can tell the operator to stop the entries and retry.
      if (error?.errcode === 5 || /database is locked/i.test(String(error?.message || ''))) {
        const busy = migrationError('E_EXPERIENCE_MIGRATION_BUSY', 'another process is using the store; stop Desktop/ACP/Web and rerun');
        busy.migrationPhase = phase;
        throw busy;
      }
    }
    error.migrationPhase = error.migrationPhase || phase;
    throw error;
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
}
