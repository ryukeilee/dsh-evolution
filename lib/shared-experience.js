import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { normalizeKnowledgeEvent, mergeKnowledgeEntry, normalizeVerifiedLossKinds, normalizeVerifiedApplicability } from './dockyard-domain/knowledge.js';
import { collectKnowledgeExperience, buildExperienceQuery, knowledgeExperienceRecord, effectiveConclusionDecision, conclusionEffectiveAt, EXPERIENCE_RECALL_LIMITS } from './experience-recall.js';
// Pure, I/O-free planner helpers. `experience-plan.js` imports only
// `node:crypto`, so sharing its conclusion-strategy parser keeps one definition
// of the stored strategy shape without adding an import cycle.
import { experienceFocusTokens, canonicalProblemKey, parseConclusionStrategy, failureModeOf, isCallerInputFailure } from './experience-plan.js';

const require = createRequire(import.meta.url);
const digest = value => createHash('sha256').update(value).digest('hex');
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value) ? value : null;
const failureCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : 'HOST_OPERATION_FAILED';
const degradationKind = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) ? value : null;

// --- On-disk schema ---------------------------------------------------------
// Schema 2 keeps the identical permanent ledger (`events` is still the full
// SHA-256 identity of every distinct fact), but stores the two 64-character
// hex columns as the equivalent 32-byte BLOBs in a STRICT WITHOUT ROWID table.
// The primary key is the table btree itself, so a ledger row no longer pays for
// a rowid plus a separate 64-character unique index entry.
export const EXPERIENCE_SCHEMA_VERSION = 2;
export const EXPERIENCE_LEGACY_SCHEMA_VERSION = 1;
const EXPERIENCE_TABLE_NAMES = 'clock,events,knowledge';
const EXPERIENCE_HEX64 = /^[a-f0-9]{64}$/;

const foreignOwner = value => value && process.getuid ? value.uid !== process.getuid() : false;

/** Resolve the private store directory (created by the runtime) and file path. */
export function sharedExperienceLocation(root, { create = true } = {}) {
  root = path.resolve(root);
  if (create) fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const directory = fs.lstatSync(root);
  if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077)
    || foreignOwner(directory)) throw new Error('E_EXPERIENCE_PRIVATE_ROOT');
  return { root, file: path.join(root, 'experience.sqlite') };
}

/** Refuse a store file that is not a private, unlinked regular file. */
export function assertPrivateExperienceFile(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)
    || foreignOwner(stat)) throw new Error('E_EXPERIENCE_PRIVATE_FILE');
}

function experienceTableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(row => row.name);
}

// The declared SQL is the authoritative shape check: `table_info` alone cannot
// tell a WITHOUT ROWID table from a rowid table, and a version-tagged database
// whose events table is not the expected BLOB shape must not be written with
// BLOB binds (SQLite would accept the bind but the identity round trip would
// silently change). Do not rely on implicit type conversion here.
function assertExperienceV2Shape(db) {
  const columns = db.prepare('PRAGMA table_info(events)').all().map(row => ({
    name: row.name, type: String(row.type || '').toUpperCase(), notnull: row.notnull, pk: row.pk,
  }));
  const shapeOk = columns.length === 2
    // A WITHOUT ROWID primary key is implicitly NOT NULL, so `table_info`
    // reports the effective constraint rather than the declared one; only the
    // digest column's declared NOT NULL is part of this check.
    && columns[0].name === 'id' && columns[0].type === 'BLOB' && columns[0].pk === 1
    && columns[1].name === 'digest' && columns[1].type === 'BLOB' && columns[1].notnull === 1 && columns[1].pk === 0;
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='events'").get()?.sql || '';
  const lengthOk = /CHECK\s*\(\s*length\(id\)\s*=\s*32\s+AND\s+length\(digest\)\s*=\s*32\s*\)/i.test(sql);
  if (!shapeOk || !lengthOk || !/\bSTRICT\b/i.test(sql) || !/WITHOUT\s+ROWID/i.test(sql)) throw new Error('E_EXPERIENCE_UNKNOWN_DATABASE');
}

/** Read a database's version after validating its table shape; no writes. */
export function readSharedExperienceSchema(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (![EXPERIENCE_LEGACY_SCHEMA_VERSION, EXPERIENCE_SCHEMA_VERSION].includes(version)) throw new Error('E_EXPERIENCE_SCHEMA');
  if (experienceTableNames(db).join(',') !== EXPERIENCE_TABLE_NAMES) throw new Error('E_EXPERIENCE_UNKNOWN_DATABASE');
  if (version === EXPERIENCE_SCHEMA_VERSION) assertExperienceV2Shape(db);
  return version;
}

// --- Structured experiment conclusions (additive; schema v1 unchanged) ------
// A conclusion is an ordinary knowledge event in the existing `events` /
// `knowledge` tables: same ledger, same merge, same BEGIN IMMEDIATE transaction.
// No table, column, index or user_version change is involved, so an existing
// database keeps opening with the exact shape check above.
const CONCLUSION_DECISIONS = Object.freeze(['adopted', 'reverted-unconfirmed', 'no-benefit', 'regression', 'insufficient-evidence']);
const CONCLUSION_DECISION_SET = new Set(CONCLUSION_DECISIONS);
const CONCLUSION_EXPERIMENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONCLUSION_FINGERPRINT = /^[a-f0-9]{8,32}$/;
const CONCLUSION_CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const CONCLUSION_STRATEGY_BOUND = 160;
const CONCLUSION_ROOT_CAUSE_BOUND = 200;
const CONCLUSION_FAILURE_MODE_BOUND = 160;
const CONCLUSION_APPLICABILITY_BOUND = 64;
// A conclusion target is a problem identity, not a host identifier: experience
// discovery hands over the normalized `scope` (`tool:probe_healthcheck` becomes
// `tool probe healthcheck`), so spaces and the other normalized forms are
// legitimate here and must survive the round trip through findConclusions().
const CONCLUSION_TARGET_BOUND = 128;
const CONCLUSION_METRICS_LIMIT = 8;
// `knowledge.js` bounds an object-valued `strategy` dimension to this many
// characters before the identity hash (boundedIdentityText(..., 360)); a longer
// object would be cut with a digest suffix and would no longer be JSON, so the
// conclusion event keeps its own serialization inside the same bound.
const CONCLUSION_STRATEGY_JSON_BOUND = 360;
const CONCLUSION_SCAN_MAX = 2000;
const CONCLUSION_SCAN_DEFAULT = 500;
const CONCLUSION_DISCOVERY_TEXT = 400;
// A focused discovery read scans at most this many newest canonical rows via
// the existing revision index. It never expands the global history scan: if
// older rows exist outside this bound, the focused result reports `truncated`
// instead of pretending the older focus facts are absent or scanning forever.
const FOCUS_SCAN_LIMIT = 2000;
// The conclusion-family marker is a fixed constant with no caller input, so it
// is embedded as a SQL string literal. The partial index below uses the exact
// same literal predicate; SQLite only considers a partial index when the query
// WHERE implies its predicate, and a bound parameter would not match it. One
// definition is exported so query, new-store creation and the explicit offline
// installer cannot drift.
export const CONCLUSION_MARKER = '"issueType":"experiment-conclusion"';
export const CONCLUSION_INDEX_NAME = 'knowledge_conclusions_recent';
export const CONCLUSION_INDEX_SQL = `CREATE INDEX ${CONCLUSION_INDEX_NAME} ON knowledge(revision) WHERE instr(body, '${CONCLUSION_MARKER}') > 0`;

// Tool failure/recovery lookups need one exact scope. Without an index every
// cold lookup scans every canonical body twice with `instr`. These expression
// indexes are additive (like the conclusion index): a new store creates them,
// an existing schema 1/2 store only gets them from the explicit offline
// installer, and the query keeps its original full-scan fallback when they are
// absent. JSON functions are wrapped in CASE so malformed persisted bodies
// never make index maintenance throw; such rows are routed through the
// irregular-rows index below and take the original scan path.
const TOOL_FAILURE_MARKER = '"issueType":"tool failure"';
const TOOL_RECOVERY_MARKER = '"issueType":"tool recovery"';
// Bounded clean-success coords persisted below the recovery threshold. They
// are a distinct issue type so they never enter the failure denominator and
// are not mistaken for a resolution; the planner reads them only as a
// denominator window, and recovery still requires its own gated fact.
const TOOL_OUTCOME_MARKER = '"issueType":"tool outcome"';
const TOOL_SCOPE_KEY = '"scope":';
const TOOL_ISSUE_TYPE_KEY = '"issueType":';
// Partial-index predicates are evaluated on every knowledge write. SQLite
// short-circuits the `json_valid` guard for malformed bodies; the irregular
// index below catches those marker-bearing rows and routes them to the
// original scan, while the fast index only contains canonical JSON objects.
const TOOL_STATE_ROW_SQL = `json_valid(body) AND json_type(body) = 'object' AND json_extract(body, '$.issueType') IN ('tool failure', 'tool recovery')`;
const TOOL_ISSUE_TYPE_EXPRESSION = "json_extract(body, '$.issueType')";
const TOOL_SCOPE_EXPRESSION = "json_extract(body, '$.scope')";
// A regular row must have its single raw scope marker be the canonical
// serialization of the top-level text scope: otherwise the original `instr`
// scan may match a nested/aliased scope while the indexed equality lookup
// misses it. Anything not provably regular goes to the irregular fallback.
const regularToolRowExpression = (issueType) => `CASE WHEN json_valid(body) THEN CASE WHEN json_type(body) = 'object' THEN (json_type(body, '$.issueType') = 'text' AND json_extract(body, '$.issueType') = '${issueType}' AND json_type(body, '$.scope') = 'text' AND instr(substr(body, instr(body, '${TOOL_SCOPE_KEY}') + 1), '${TOOL_SCOPE_KEY}') = 0 AND instr(body, '${TOOL_SCOPE_KEY}' || json_quote(json_extract(body, '$.scope'))) > 0 AND instr(substr(body, instr(body, '${TOOL_ISSUE_TYPE_KEY}') + 1), '${TOOL_ISSUE_TYPE_KEY}') = 0) ELSE 0 END ELSE 0 END`;
const regularToolRow = (issueType) => `COALESCE(${regularToolRowExpression(issueType)}, 0) = 1`;
// The previous 0.4.1 definition compared the CASE result directly, so a NULL
// from a missing top-level issueType made NOT(...) NULL and hid the row from
// the irregular index. Keep the exact old text so an existing index is
// recognized as an outdated known definition and rebuilt by the installer,
// while ordinary opens treat it as unindexed and use the original scan.
const legacyRegularToolRow = (issueType) => `${regularToolRowExpression(issueType)} = 1`;
const irregularToolRowFor = (regular, marker, issueType) =>
  `(instr(body, '${marker}') > 0 AND instr(body, '${TOOL_SCOPE_KEY}') > 0 AND NOT (${regular(issueType)}))`;
const irregularToolRow = (marker, issueType) => irregularToolRowFor(regularToolRow, marker, issueType);
const TOOL_IRREGULAR_ROW_SQL = `${irregularToolRow(TOOL_FAILURE_MARKER, 'tool failure')} OR ${irregularToolRow(TOOL_RECOVERY_MARKER, 'tool recovery')}`;
const LEGACY_TOOL_IRREGULAR_ROW_SQL = `${irregularToolRowFor(legacyRegularToolRow, TOOL_FAILURE_MARKER, 'tool failure')} OR ${irregularToolRowFor(legacyRegularToolRow, TOOL_RECOVERY_MARKER, 'tool recovery')}`;
export const TOOL_SCOPE_INDEX_NAME = 'knowledge_tool_scope_recent';
export const TOOL_SCOPE_INDEX_SQL = `CREATE INDEX ${TOOL_SCOPE_INDEX_NAME} ON knowledge(${TOOL_ISSUE_TYPE_EXPRESSION}, ${TOOL_SCOPE_EXPRESSION}, revision) WHERE ${TOOL_STATE_ROW_SQL}`;
export const TOOL_SCOPE_IRREGULAR_INDEX_NAME = 'knowledge_tool_scope_irregular';
export const TOOL_SCOPE_IRREGULAR_INDEX_SQL = `CREATE INDEX ${TOOL_SCOPE_IRREGULAR_INDEX_NAME} ON knowledge(key) WHERE ${TOOL_IRREGULAR_ROW_SQL}`;
export const LEGACY_TOOL_SCOPE_IRREGULAR_INDEX_SQL = `CREATE INDEX ${TOOL_SCOPE_IRREGULAR_INDEX_NAME} ON knowledge(key) WHERE ${LEGACY_TOOL_IRREGULAR_ROW_SQL}`;
const normalizedIndexSql = (sql) => String(sql ?? '').trim().replace(/\s+/g, ' ');

/** A bounded, control-character-free conclusion text; non-strings are ignored. */
function conclusionText(value, limit) {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return '';
  const text = String(value).normalize('NFKC').replace(CONCLUSION_CONTROL, ' ').trim();
  return text.length <= limit ? text : text.slice(0, Math.max(0, limit - 1)) + '…';
}

/** One applicability version; `unknown` is the absence of a claim, not a value. */
function conclusionVersion(value) {
  const text = conclusionText(value, CONCLUSION_APPLICABILITY_BOUND);
  if (!text || text.toLowerCase() === 'unknown') return 'unknown';
  return text;
}

function conclusionKnownVersion(value) {
  return typeof value === 'string' && value !== '' && value.toLowerCase() !== 'unknown';
}

// Each version is already bounded to 64 characters, but JSON escaping can
// double quote/backslash-heavy text. The three versions together must still
// leave room for the six-key strategy object inside the 360-character
// dimension bound, with an empty approach and the actual fingerprint. A shorter
// fingerprint leaves more per-version room, so the budget is derived from the
// real fingerprint instead of the worst-case 32-character length: versions that
// already fit are never rewritten.
function strategyVersionJsonBudget(fingerprint) {
  const emptyVersions = JSON.stringify({
    approach: '',
    cordis: '',
    dsh: '',
    evolution: '',
    fingerprint,
    kind: 'cordis-plugin',
  });
  // Each empty version contributes two quote characters; the rest is fixed.
  const fixed = emptyVersions.length - 6;
  return Math.floor((CONCLUSION_STRATEGY_JSON_BOUND - fixed) / 3);
}

/**
 * Deterministic, shared write/read normalization of one pathological version.
 * Versions that already serialize inside the per-version budget are returned
 * byte-for-byte unchanged. Longer serializations are shortened and carry a
 * digest suffix of the complete value, so distinct inputs stay distinct while
 * the stored strategy remains parseable and within the dimension bound.
 */
function boundedStrategyVersion(text, budget) {
  if (JSON.stringify(text).length <= budget) return text;
  const suffix = `#${digest(text).slice(0, 16)}`;
  let keep = Math.max(0, Math.min(text.length, CONCLUSION_APPLICABILITY_BOUND - suffix.length));
  let candidate = `${text.slice(0, keep)}${suffix}`;
  while (keep > 0 && JSON.stringify(candidate).length > budget) {
    keep -= 1;
    candidate = `${text.slice(0, keep)}${suffix}`;
  }
  return candidate;
}

/**
 * Normalize the three applicability versions for both writes and reads. Normal
 * version triples keep their exact bytes. Only when the complete triple would
 * still overflow the serialized strategy bound with an empty approach and the
 * actual fingerprint are the escaping-heavy versions bounded, so a recorded
 * conclusion stays findable with `sameApplicability: true` and its event id
 * and verification scope use the same canonical versions.
 */
function conclusionStrategyVersions(applicability, fingerprint) {
  const raw = {
    dsh: conclusionVersion(applicability?.dsh),
    cordis: conclusionVersion(applicability?.cordis),
    evolution: conclusionVersion(applicability?.evolution),
  };
  const emptyApproach = JSON.stringify({
    approach: '',
    cordis: raw.cordis,
    dsh: raw.dsh,
    evolution: raw.evolution,
    fingerprint,
    kind: 'cordis-plugin',
  });
  if (emptyApproach.length <= CONCLUSION_STRATEGY_JSON_BOUND) return raw;
  const budget = strategyVersionJsonBudget(fingerprint);
  return {
    dsh: boundedStrategyVersion(raw.dsh, budget),
    cordis: boundedStrategyVersion(raw.cordis, budget),
    evolution: boundedStrategyVersion(raw.evolution, budget),
  };
}

/**
 * The six-key strategy object a conclusion stores. Object-valued dimensions are
 * serialized with sorted keys and no digit normalization, so the versions and
 * the fingerprint survive the identity projection verbatim. The versions have
 * already been bounded together by `conclusionStrategyVersions()`, and the
 * approach is shortened only when the serialized object would cross the
 * dimension bound, which keeps the stored value parseable.
 */
function conclusionStrategyObject({ approach, fingerprint, dsh, cordis, evolution }) {
  const value = { approach, cordis, dsh, evolution, fingerprint, kind: 'cordis-plugin' };
  let serialized = JSON.stringify(value);
  let keep = approach.length;
  while (serialized.length > CONCLUSION_STRATEGY_JSON_BOUND && keep > 0) {
    keep = Math.max(0, keep - 8);
    value.approach = approach.slice(0, keep);
    serialized = JSON.stringify(value);
  }
  return value;
}

/** Finite numeric metrics only, at most `CONCLUSION_METRICS_LIMIT` own keys. */
function conclusionMetrics(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries = [];
  for (const key of Object.keys(value)) {
    if (entries.length >= CONCLUSION_METRICS_LIMIT) break;
    const name = conclusionText(key, 64).toLowerCase().replace(/\s+/g, '-');
    if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(name)) continue;
    const number = value[key];
    if (typeof number !== 'number' || !Number.isFinite(number)) continue;
    entries.push([name, number]);
  }
  return Object.fromEntries(entries);
}

/** Clamp a caller-supplied scan window; it can only narrow, never widen. */
function conclusionWindow(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return CONCLUSION_SCAN_DEFAULT;
  return Math.min(Math.floor(number), CONCLUSION_SCAN_MAX);
}

/**
 * The normalized `scope` dimension a write of `target` produces. The write path
 * normalizes the target (`plugin:edge-cache` becomes `plugin edge-cache`), so a
 * read cannot compare the stored scope with the caller's raw target string.
 */
function conclusionScopeOf(target) {
  return normalizeKnowledgeEvent({ problem: target, capabilityId: target }, { sourceCollection: 'learnings' })?.scope ?? null;
}

const CONCLUSION_DECISION_RANK = new Map([
  ['regression', 0], ['no-benefit', 1], ['reverted-unconfirmed', 2], ['adopted', 3], ['insufficient-evidence', 4],
]);
// Verdicts that decide a hypothesis: neutral/unconfirmed rows never supersede
// a substantive adopted or ineffective verdict. The canonical row keeps its
// individual evidence records (bounded recentEvidence), so the latest
// substantive verdict time can be read without a schema change. Only evidence
// of the same class as the row's effective decision counts, so a historical
// row cannot lend its timestamp to a contradicting selected verdict.
const EFFECTIVE_CONCLUSION_STATUSES = new Set(['adopted', 'no-benefit', 'regression']);
function hasSubstantiveConclusion(entry) {
  if (typeof entry?.substantiveDecision !== 'string'
    || !EFFECTIVE_CONCLUSION_STATUSES.has(entry.substantiveDecision)) return false;
  const at = Date.parse(String(entry?.substantiveAt ?? ''));
  return Number.isFinite(at) && at > 0;
}
// A legacy substantive row predates the additive decisive fields. When a later
// neutral write merges into it, recover the verdict and its event time from
// the row's own effective projection / counters / surviving evidence and
// persist them as substantive fields, so later neutral writes and eviction
// cannot move `effectiveAt` to a neutral lastSeen.
function inferLegacySubstantiveConclusion(entry) {
  if (!entry || entry.issueType !== 'experiment-conclusion' || hasSubstantiveConclusion(entry)) return null;
  const decision = effectiveConclusionDecision(entry);
  if (!EFFECTIVE_CONCLUSION_STATUSES.has(decision)) return null;
  const at = conclusionEffectiveAt(entry, decision);
  if (!at) return null;
  return { substantiveDecision: decision, substantiveAt: at };
}

/**
 * Deterministic relevance order for conclusion matches: an exact-applicability
 * row first, then the strongest negative verdict, then the most recent, then
 * the canonical key so the output never depends on the read order.
 */
function compareConclusionMatches(left, right) {
  const same = Number(Boolean(right.sameApplicability)) - Number(Boolean(left.sameApplicability));
  if (same !== 0) return same;
  const rank = (CONCLUSION_DECISION_RANK.get(left.decision) ?? 9) - (CONCLUSION_DECISION_RANK.get(right.decision) ?? 9);
  if (rank !== 0) return rank;
  const recency = Date.parse(String(right.effectiveAt ?? right.lastSeen ?? '')) - Date.parse(String(left.effectiveAt ?? left.lastSeen ?? ''));
  if (Number.isFinite(recency) && recency !== 0) return recency;
  return left.knowledgeKey < right.knowledgeKey ? -1 : left.knowledgeKey > right.knowledgeKey ? 1 : 0;
}

/**
 * A canonical body that no longer parses is damaged persisted state, not an
 * absent record. Every canonical row read (`recall`, `discover`,
 * `findConclusions`, the tool-failure/recovery lookups) and the write path's
 * previous-row read parse through parseCanonicalRow below, so all of them fail
 * closed with this code instead of an empty answer, a raw `JSON.parse`
 * SyntaxError that can carry body text, or a write built on an unreadable row.
 * Only the code crosses the boundary: the body and the raw `JSON.parse` text
 * stay out of the error, because the body is stored user/host text. This is the
 * existing fail-closed style (a bare `E_EXPERIENCE_*` message, like
 * `E_EXPERIENCE_SCHEMA`), not a second error classification.
 */
function corruptCanonicalRow() {
  return new Error('E_EXPERIENCE_CORRUPT_RECORD');
}

function parseCanonicalRow(body) {
  try { return JSON.parse(body); } catch { throw corruptCanonicalRow(); }
}

/** New experience only. Never opens or migrates a legacy Evolution data root.
 * SQLite owns cross-process isolation and crash recovery; no JS snapshot is
 * authoritative. Event identity and canonical accumulation commit together.
 * Local filesystems and processes belonging to the same OS user are supported.
 *
 * A schema 1 database stays readable and writable in its original TEXT layout:
 * normal startup never migrates storage. Converting to schema 2 is an explicit
 * one-time offline operator command (`scripts/migrate-experience-store.mjs`),
 * so opening the store cannot silently rewrite a ledger shared by Desktop, ACP
 * and Web. A schema 1 opener never writes BLOB ids, and its TEXT inserts are
 * rejected by the STRICT schema 2 table if it races a completed conversion, so
 * the two layouts cannot be mixed inside one ledger.
 */
export function openSharedExperience(root) {
  const { file } = sharedExperienceLocation(root);
  try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  assertPrivateExperienceFile(file);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  let closed = false;
  let schemaVersion;
  let mutationVersion = 0;
  try {
    db.exec('PRAGMA busy_timeout=250');
    // Refuse a foreign database before changing its journal mode.
    db.exec('BEGIN');
    const initialVersion = db.prepare('PRAGMA user_version').get().user_version;
    const initialTables = experienceTableNames(db);
    if (![0, EXPERIENCE_LEGACY_SCHEMA_VERSION, EXPERIENCE_SCHEMA_VERSION].includes(initialVersion)) {
      throw new Error('E_EXPERIENCE_SCHEMA');
    }
    if (initialVersion === 0) {
      if (initialTables.length) throw new Error('E_EXPERIENCE_UNKNOWN_DATABASE');
    } else {
      if (initialTables.join(',') !== EXPERIENCE_TABLE_NAMES) throw new Error('E_EXPERIENCE_UNKNOWN_DATABASE');
      if (initialVersion === EXPERIENCE_SCHEMA_VERSION) assertExperienceV2Shape(db);
    }
    db.exec('COMMIT');
    schemaVersion = initialVersion;
    // Two first openers can both try to enable WAL before the schema exists.
    // SQLite's journal-mode transition can return BUSY without invoking its
    // busy handler. Retry only this observed startup contention, within 1 s.
    const deadline = Date.now() + 1000;
    while (true) {
      try {
        if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') db.exec('PRAGMA journal_mode=WAL');
        break;
      } catch (error) {
        if (error.errcode !== 5 || Date.now() >= deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    db.exec('PRAGMA synchronous=FULL');
    if (initialVersion === 0) {
      // Only a first opener needs a schema write. Give startup a bounded 2 s
      // window; an already initialized reader must not queue behind writers.
      db.exec('PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
      try {
      const version = db.prepare('PRAGMA user_version').get().user_version;
      if (![0, EXPERIENCE_LEGACY_SCHEMA_VERSION, EXPERIENCE_SCHEMA_VERSION].includes(version)) throw new Error('E_EXPERIENCE_SCHEMA');
      if (version === 0) {
        if (experienceTableNames(db).length) throw new Error('E_EXPERIENCE_UNKNOWN_DATABASE');
        db.exec(`CREATE TABLE events (id BLOB PRIMARY KEY, digest BLOB NOT NULL, CHECK (length(id) = 32 AND length(digest) = 32)) STRICT, WITHOUT ROWID;
          CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL);
          CREATE INDEX knowledge_recent ON knowledge(revision);
          ${CONCLUSION_INDEX_SQL};
          ${TOOL_SCOPE_INDEX_SQL};
          ${TOOL_SCOPE_IRREGULAR_INDEX_SQL};
          CREATE TABLE clock (value INTEGER NOT NULL); INSERT INTO clock VALUES (0);
          PRAGMA user_version=${EXPERIENCE_SCHEMA_VERSION};`);
        schemaVersion = EXPERIENCE_SCHEMA_VERSION;
      } else {
        // Another opener created the store between the read and this write
        // transaction. Adopt the schema it committed (an older plugin creates
        // schema 1) instead of overwriting it.
        if (experienceTableNames(db).join(',') !== EXPERIENCE_TABLE_NAMES) throw new Error('E_EXPERIENCE_UNKNOWN_DATABASE');
        if (version === EXPERIENCE_SCHEMA_VERSION) assertExperienceV2Shape(db);
        schemaVersion = version;
      }
      db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    // The collector writes synchronously from a host event listener, so this
    // wait is the whole latency bound: a busy writer blocks, and a wait that
    // expires drops the fact with a warning. 250 ms on a slow disk let four
    // concurrent hosts starve one writer past the timeout (the four-process test
    // failed on both CI Node lines), so normal transactions use the same 2 s
    // bound as the first schema write instead of dropping a fact the next short
    // wait would have committed.
    db.exec('PRAGMA busy_timeout=2000');
  } catch (error) { db.close(); throw error; }
  const assertOpen = () => { if (closed) throw new Error('E_EXPERIENCE_CLOSED'); };
  // Schema 1 keeps the original TEXT representation byte for byte, so an older
  // plugin process still interoperates on the same database. Schema 2 binds the
  // same SHA-256 bytes as 32-byte BLOBs; no truncation, no implicit conversion.
  const legacyTextEvents = schemaVersion === EXPERIENCE_LEGACY_SCHEMA_VERSION;
  // Existing stores without the current additive tool-scope indexes keep the
  // exact historical scan below until an operator installs or upgrades them
  // offline. An old/foreign same-named definition counts as unindexed: the
  // query predicate cannot use it, and trusting it would both miss rows and
  // turn the fallback check into full scans on every lookup.
  const expectedIndexes = new Map([
    [TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_INDEX_SQL],
    [TOOL_SCOPE_IRREGULAR_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_SQL],
  ]);
  const toolScopeIndexes = db.prepare(
    "SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND name IN (?,?)",
  ).all(TOOL_SCOPE_INDEX_NAME, TOOL_SCOPE_IRREGULAR_INDEX_NAME);
  const legacyToolLookup = toolScopeIndexes.length !== 2
    || !toolScopeIndexes.every((row) => row.tbl_name === 'knowledge'
      && normalizedIndexSql(row.sql) === normalizedIndexSql(expectedIndexes.get(row.name)));
  // The write statements below have constant SQL. `DatabaseSync.prepare()`
  // recompiles its argument on every call, so keeping the handle per opened
  // store removes that work from every recorded fact after the first use. These
  // are statement handles, not a cache of derived values: the SQL, the bind
  // order and the transaction boundaries are unchanged, and a handle is reset by
  // each run.
  //
  // Preparation stays on the path that first needs the statement, exactly where
  // the baseline compiled it. Doing it in `openSharedExperience()` would make a
  // database this process can still read fail to open - a schema 1 store whose
  // trigger references a missing table compiles fine until that trigger's
  // statement is prepared - and would skip the open path's own close on failure.
  // A preparation error therefore still belongs to the write whose transaction
  // reports and rolls it back.
  const statements = new Map();
  const statement = (sql) => {
    let prepared = statements.get(sql);
    if (prepared === undefined) {
      prepared = db.prepare(sql);
      statements.set(sql, prepared);
    }
    return prepared;
  };
  const readStatements = new Map();
  const readStatement = (sql) => {
    let prepared = readStatements.get(sql);
    if (prepared === undefined) {
      prepared = db.prepare(sql);
      readStatements.set(sql, prepared);
    }
    return prepared;
  };
  const toolScopeMarker = (scope) => `"scope":${JSON.stringify(scope)}`;
  const scopeEpoch = (value) => {
    const parsed = Date.parse(String(value ?? ''));
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const scopeIdentity = (entry) => {
    const kinds = Array.isArray(entry?.kinds) ? entry.kinds : [];
    const applicability = entry?.applicability && typeof entry.applicability === 'object' && !Array.isArray(entry.applicability)
      ? Object.fromEntries(Object.keys(entry.applicability).sort().map((key) => [key, entry.applicability[key]]))
      : null;
    return JSON.stringify([kinds, applicability]);
  };
  const scopeEntries = (value) => {
    if (Array.isArray(value?.verifiedLossScopes)) {
      return value.verifiedLossScopes.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry));
    }
    if (Array.isArray(value?.verifiedLossKinds) && value.verifiedLossKinds.length > 0) {
      return [{
        kinds: [...value.verifiedLossKinds],
        applicability: value.applicability && typeof value.applicability === 'object' ? value.applicability : null,
        at: value.lastSeen ?? value.occurredAt ?? null,
      }];
    }
    return [];
  };
  const hasIrregularToolScopeRows = () =>
    readStatement(`SELECT 1 FROM knowledge WHERE ${TOOL_IRREGULAR_ROW_SQL} LIMIT 1`).get() !== undefined;
  const toolSystemRows = (marker, issueType, scope, limitOne = false) => {
    const scopeMarker = toolScopeMarker(scope);
    const legacySql = `SELECT body FROM knowledge WHERE instr(body, ?) > 0 AND instr(body, ?) > 0 ORDER BY revision DESC${limitOne ? ' LIMIT 1' : ''}`;
    if (legacyToolLookup || hasIrregularToolScopeRows()) {
      const legacy = readStatement(legacySql);
      return limitOne ? legacy.get(marker, scopeMarker) : legacy.all(marker, scopeMarker);
    }
    const indexed = readStatement(`SELECT body FROM knowledge WHERE ${TOOL_STATE_ROW_SQL} AND ${TOOL_ISSUE_TYPE_EXPRESSION} = ? AND ${TOOL_SCOPE_EXPRESSION} = ? AND instr(body, ?) > 0 AND instr(body, ?) > 0 ORDER BY revision DESC${limitOne ? ' LIMIT 1' : ''}`);
    return limitOne ? indexed.get(issueType, scope, marker, scopeMarker) : indexed.all(issueType, scope, marker, scopeMarker);
  };
  // Select the failure row the planner treats as effective for one target
  // scope: newest actionable (mode or rootCause, non caller-input) row; else
  // newest generic row (neither mode nor rootCause); else newest caller-input
  // row. Used by the guarded recovery write and by a fresh collector counter
  // that needs to recognize a failure left in the store by another instance.
  const latestEffectiveToolFailureForScope = (scope) => {
    const rows = toolSystemRows(TOOL_FAILURE_MARKER, 'tool failure', scope);
    let generic = null;
    let caller = null;
    for (const row of rows) {
      const body = parseCanonicalRow(row.body);
      const dimensions = body?.dimensions && typeof body.dimensions === 'object' ? body.dimensions : {};
      const facts = {
        failureMode: dimensions.failureMode ?? body?.failureMode,
        semanticFact: body?.semanticFact ?? dimensions.semanticFact,
        rootCause: dimensions.rootCause ?? body?.rootCause,
      };
      const callerInput = isCallerInputFailure(facts);
      const rootCause = typeof facts.rootCause === 'string' && facts.rootCause.trim() !== '';
      const actionable = !callerInput && Boolean(failureModeOf(facts) || rootCause);
      const eventIds = Array.isArray(body?.eventIds) ? body.eventIds : [];
      const candidate = eventIds.at(-1);
      const id = typeof candidate === 'string' && EXPERIENCE_HEX64.test(candidate) ? candidate : null;
      const occurredAt = typeof body?.lastSeen === 'string' ? body.lastSeen : null;
      const entry = { id, occurredAt };
      if (actionable) return entry;
      if (callerInput) {
        if (caller === null) caller = entry;
      } else if (generic === null) {
        generic = entry;
      }
    }
    return generic ?? caller;
  };
  const toolFailureResolvedByRecovery = (scope, latest) => {
    if (!latest?.id) return false;
    const row = toolSystemRows(TOOL_RECOVERY_MARKER, 'tool recovery', scope, true);
    if (!row) return false;
    const body = parseCanonicalRow(row.body);
    const recoveryEpoch = Date.parse(String(body?.lastSeen ?? ''));
    const failureEpoch = Date.parse(String(latest.occurredAt ?? ''));
    if (!Number.isFinite(recoveryEpoch) || !Number.isFinite(failureEpoch) || !(recoveryEpoch > failureEpoch)) return false;
    const recovery = body?.recovery && typeof body.recovery === 'object' ? body.recovery : null;
    const resolvedId = recovery?.status === 'resolved-failure'
      && typeof recovery.point === 'string' && EXPERIENCE_HEX64.test(recovery.point)
      ? recovery.point : null;
    return resolvedId === null || resolvedId === latest.id;
  };
  function record(id, input, sourceCollection, order, digestInput, guard = null) {
    assertOpen();
    if (typeof id !== 'string' || !EXPERIENCE_HEX64.test(id)) throw new Error('E_EXPERIENCE_EVENT_ID');
    // Only the projected semantic content participates in conflict detection;
    // a transport replay may arrive at a different wall-clock time. `digestInput`
    // lets a caller add a non-identity field (the failure denominator) to the
    // stored fact while keeping the frozen opener's digest: an older process
    // replaying the same id without that field must still see `duplicate`.
    const contentDigest = digest(JSON.stringify(digestInput ?? input));
    const idValue = legacyTextEvents ? id : Buffer.from(id, 'hex');
    const digestValue = legacyTextEvents ? contentDigest : Buffer.from(contentDigest, 'hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = statement('SELECT digest FROM events WHERE id=?').get(idValue);
      if (prior) {
        const same = legacyTextEvents ? prior.digest === contentDigest : Buffer.compare(prior.digest, digestValue) === 0;
        if (!same) throw new Error('E_EXPERIENCE_EVENT_CONFLICT');
        db.exec('COMMIT');
        return { committed: true, duplicate: true };
      }
      // A guarded fact (tool recovery) verifies its precondition inside this
      // same write transaction. Another process's newer failure cannot commit
      // between this check and the recovery insert because BEGIN IMMEDIATE
      // already holds the database write lock.
      if (guard !== null) {
        const verdict = guard();
        if (verdict) {
          db.exec('ROLLBACK');
          return {
            committed: false,
            duplicate: false,
            stale: true,
            rejected: 'stale-failure',
            latestFailure: verdict.latestFailure ?? null,
          };
        }
      }
      const event = normalizeKnowledgeEvent({ ...input, eventId: id }, { sourceCollection });
      if (!event) throw new Error('E_EXPERIENCE_NO_KNOWLEDGE');
      const previous = statement('SELECT body FROM knowledge WHERE key=?').get(event.knowledgeKey);
      const old = previous ? parseCanonicalRow(previous.body) : null;
      const next = mergeKnowledgeEntry(old, event);
      const older = old && (order && old.sharedLatest?.source === order.source
        ? order.sequence < old.sharedLatest.sequence
        : event.occurredAt < old.lastSeen);
      if (older) {
        // The ledger still absorbs the missing historical fact and its counters,
        // but a late backfill must not replace the latest production outcome.
        for (const key of ['state', 'lastStatus', 'lastOutcome']) next[key] = old[key];
        // A late-arriving older fact must not erase a decisive verdict. Keep
        // the latest valid substantive verdict between the stored row (including
        // its legacy inference) and this event by time; when neither carries
        // one the fields stay absent.
        const oldSubstantive = hasSubstantiveConclusion(old)
          ? { substantiveDecision: old.substantiveDecision, substantiveAt: old.substantiveAt }
          : inferLegacySubstantiveConclusion(old);
        const eventSubstantive = hasSubstantiveConclusion(event)
          ? { substantiveDecision: event.substantiveDecision, substantiveAt: event.substantiveAt }
          : null;
        const substantive = oldSubstantive && eventSubstantive
          ? (Date.parse(eventSubstantive.substantiveAt) >= Date.parse(oldSubstantive.substantiveAt)
            ? eventSubstantive : oldSubstantive)
          : eventSubstantive ?? oldSubstantive;
        if (substantive) {
          next.substantiveDecision = substantive.substantiveDecision;
          next.substantiveAt = substantive.substantiveAt;
        } else {
          delete next.substantiveDecision;
          delete next.substantiveAt;
        }
        if (event.issueType === 'tool outcome' || old.issueType === 'tool outcome') {
          if (Object.hasOwn(old, 'failureId')) next.failureId = old.failureId;
          else delete next.failureId;
        }
        next.trend = { ...next.trend, recent: old.trend?.recent ?? [], lastOutcome: old.lastOutcome,
          direction: old.state === 'REGRESSED' ? 'worsening' : next.failureCount > 0 ? 'mixed' : 'stable' };
        if (old.sharedLatest) next.sharedLatest = old.sharedLatest;
        // Success-verification scope is state, not a cumulative counter. An
        // older unscoped success must not clear a newer scoped verification,
        // and an older scoped success must not move a scope's timestamp back or
        // turn a newer unscoped whole-target resolution into a scoped one.
        const oldScopes = scopeEntries(old);
        const incomingScoped = event.outcome === 'success'
          && Array.isArray(event.verifiedLossKinds) && event.verifiedLossKinds.length > 0;
        if (oldScopes.length > 0) {
          if (!incomingScoped) {
            for (const key of ['verifiedLossKinds', 'verifiedLossScopes', 'applicability']) {
              if (Object.hasOwn(old, key)) next[key] = old[key];
              else delete next[key];
            }
          } else {
            const newerByIdentity = new Map();
            for (const entry of oldScopes) {
              const identity = scopeIdentity(entry);
              const previous = newerByIdentity.get(identity);
              if (!previous || scopeEpoch(entry.at) > scopeEpoch(previous.at)) newerByIdentity.set(identity, entry);
            }
            const scopes = (Array.isArray(next.verifiedLossScopes) ? next.verifiedLossScopes : [])
              .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
              .map((entry) => {
                const previous = newerByIdentity.get(scopeIdentity(entry));
                return previous && scopeEpoch(previous.at) > scopeEpoch(entry.at)
                  ? { ...entry, at: previous.at } : entry;
              });
            scopes.sort((left, right) => (scopeEpoch(left.at) - scopeEpoch(right.at))
              || (scopeIdentity(left) < scopeIdentity(right) ? -1
                : scopeIdentity(left) > scopeIdentity(right) ? 1 : 0));
            const boundedScopes = scopes.slice(-8);
            if (boundedScopes.length > 0) {
              next.verifiedLossKinds = [...new Set(boundedScopes.flatMap((entry) => Array.isArray(entry.kinds) ? entry.kinds : []))].sort();
              next.verifiedLossScopes = boundedScopes;
              const latestApplicability = [...boundedScopes].reverse().find((entry) => entry?.applicability)?.applicability;
              if (latestApplicability) next.applicability = latestApplicability;
              else delete next.applicability;
            } else {
              for (const key of ['verifiedLossKinds', 'verifiedLossScopes', 'applicability']) {
                if (Object.hasOwn(old, key)) next[key] = old[key];
                else delete next[key];
              }
            }
          }
        } else {
          const oldSuccessCount = Number(old?.effectStats?.successCount ?? old?.successCount ?? 0);
          if (oldSuccessCount > 0 || old?.lastOutcome === 'success') {
            // A newer unscoped success already resolved the whole target; an
            // older scoped success cannot re-scope that outcome.
            for (const key of ['verifiedLossKinds', 'verifiedLossScopes', 'applicability']) delete next[key];
          }
        }
      } else if (order) next.sharedLatest = order;
      if (!hasSubstantiveConclusion(next)) {
        const legacy = inferLegacySubstantiveConclusion(old);
        if (legacy) {
          next.substantiveDecision = legacy.substantiveDecision;
          next.substantiveAt = legacy.substantiveAt;
        }
      }
      statement('INSERT INTO events VALUES (?,?)').run(idValue, digestValue);
      statement('UPDATE clock SET value=value+1').run();
      statement('INSERT INTO knowledge VALUES (?,?,(SELECT value FROM clock)) ON CONFLICT(key) DO UPDATE SET body=excluded.body, revision=excluded.revision')
        .run(event.knowledgeKey, JSON.stringify(next));
      db.exec('COMMIT');
      mutationVersion += 1;
      return { committed: true, duplicate: false, knowledgeKey: event.knowledgeKey };
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return Object.freeze({
    schemaVersion,
    /**
     * Read-only additive status of the conclusion partial index. The query
     * only reads `sqlite_master`; it never creates, replaces or drops an index,
     * never writes the database and never changes `user_version`. A same-named
     * index with a foreign definition counts as not installed, matching the
     * query fallback and the explicit offline installer's refusal to trust it.
     */
    conclusionIndexStatus() {
      assertOpen();
      const row = readStatement("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND name=?").get(CONCLUSION_INDEX_NAME);
      const installed = Boolean(row
        && row.tbl_name === 'knowledge'
        && normalizedIndexSql(row.sql) === normalizedIndexSql(CONCLUSION_INDEX_SQL));
      return { schemaVersion, conclusionIndex: { installed } };
    },
    /**
     * Opaque change signal for cached failure lookups: SQLite's
     * `PRAGMA data_version` changes when another connection commits, and the
     * local mutation counter changes when this connection commits a fact
     * (`data_version` itself does not change for the writing connection).
     * Reading it is O(1) and never scans the knowledge table.
     */
    changeToken() {
      assertOpen();
      const dataVersion = readStatement('PRAGMA data_version').get()?.data_version ?? 0;
      return `${Number(dataVersion)}:${mutationVersion}`;
    },
    /**
     * Record one non-error degradation fact. It shares the ledger, identity and
     * merge with failures, but carries a neutral outcome: a read that truncated
     * a line is not a tool failure, and counting it as one would corrupt the
     * failure denominator. The optional recovery fields describe the observed
     * next tool and how many calls it took, so the planner can rank a loss by
     * frequency **and** cost instead of by error count alone.
     */
    recordDegradation({ id, target, kind, recoveryTool, recoveryCalls, metrics } = {}) {
      const safeTarget = identifier(target);
      if (!safeTarget) throw new Error('E_EXPERIENCE_DEGRADATION_TARGET');
      const safeKind = degradationKind(kind);
      if (!safeKind) throw new Error('E_EXPERIENCE_DEGRADATION_KIND');
      const safeRecovery = typeof recoveryTool === 'string' && identifier(`tool:${recoveryTool}`) ? recoveryTool : null;
      const calls = Number.isInteger(recoveryCalls) && recoveryCalls >= 0 && recoveryCalls <= 100 ? recoveryCalls : 0;
      const measured = { ...(metrics && typeof metrics === 'object' && !Array.isArray(metrics) ? metrics : {}), recoveryCalls: calls, ...(safeRecovery === null ? {} : { recoveryObserved: 1 }) };
      const event = {
        type: 'tool/degradation',
        componentId: safeTarget,
        failureMode: safeKind,
        severity: 'warning',
        status: 'degraded',
        ...(safeRecovery === null ? {} : { recovery: { status: 'observed', reason: `tool:${safeRecovery}`, restored: true } }),
        metrics: measured,
      };
      return record(id, event, 'observations', undefined, event);
    },
    /**
     * Record one durable success for a recovered tool failure episode.
     *
     * This is a genuine success fact under its own issue type, so it can resolve
     * a target in discovery without entering the failure denominator. It
     * deliberately omits `failureMode`, `rootCause` and `semanticFact`, which
     * keeps its knowledge identity separate from the `tool/error` row for the
     * same target: a recovery can never demote or inflate the failures it
     * follows. Repeated episodes under one target merge into one canonical
     * success row because their six identity dimensions are identical; each
     * episode still gets its own ledger id so a second recovery is not lost as
     * a duplicate.
     */
    recordToolRecovery({ id, target, expectedFailureId, failureId = null } = {}) {
      if (typeof id !== 'string' || !EXPERIENCE_HEX64.test(id)) throw new Error('E_EXPERIENCE_EVENT_ID');
      const safeTarget = identifier(target);
      if (!safeTarget) throw new Error('E_EXPERIENCE_RECOVERY_TARGET');
      const expected = expectedFailureId !== undefined ? expectedFailureId : failureId;
      if (expected !== null && expected !== undefined && (typeof expected !== 'string' || !EXPERIENCE_HEX64.test(expected))) {
        throw new Error('E_EXPERIENCE_RECOVERY_FAILURE');
      }
      const event = { type: 'tool/recovery', componentId: safeTarget, status: 'success', success: true };
      // A guarded recovery records which failure fact it resolves. The
      // original event shape still supplies the ledger digest, so a frozen
      // opener replaying the same id without this metadata sees `duplicate`.
      const inputEvent = expected
        ? { ...event, recovery: { status: 'resolved-failure', recordId: expected, restored: true } }
        : event;
      let guard = null;
      if (expected) {
        const scope = normalizeKnowledgeEvent({ type: 'tool/error', componentId: safeTarget }, { sourceCollection: 'observations' })
          ?.dimensions?.scope;
        guard = () => {
          const latest = latestEffectiveToolFailureForScope(scope);
          if (latest?.id === expected) return null;
          return { latestFailure: latest?.id ? { id: latest.id, occurredAt: latest.occurredAt } : null };
        };
      }
      const result = record(id, inputEvent, 'observations', undefined, event, guard);
      if (result.stale) return result;
      const knowledgeKey = result.knowledgeKey
        ?? normalizeKnowledgeEvent({ ...inputEvent, eventId: id }, { sourceCollection: 'observations' })?.knowledgeKey ?? null;
      return { committed: result.committed, duplicate: result.duplicate, knowledgeKey };
    },
    /**
     * Record one bounded clean-success checkpoint inside a failure episode.
     * The event is an ordinary success fact under its own issue type so it
     * accumulates `successCount` without touching the failure denominator,
     * merging into one canonical row per target. It carries no tool payload and
     * is only written at a few bounded counts below the recovery threshold.
     */
    recordToolOutcome({ id, target, failureId, successes } = {}) {
      if (typeof id !== 'string' || !EXPERIENCE_HEX64.test(id)) throw new Error('E_EXPERIENCE_EVENT_ID');
      const safeTarget = identifier(target);
      if (!safeTarget) throw new Error('E_EXPERIENCE_OUTCOME_TARGET');
      if (typeof failureId !== 'string' || !EXPERIENCE_HEX64.test(failureId)) {
        throw new Error('E_EXPERIENCE_OUTCOME_FAILURE');
      }
      const observed = Number.isSafeInteger(successes) && successes >= 1 && successes <= 100 ? successes : 1;
      const event = {
        type: 'tool/outcome', componentId: safeTarget, status: 'success', success: true,
        metrics: { windowSuccesses: observed },
      };
      // `failureId` is additive binding metadata excluded from the ledger
      // digest input, so a frozen opener replaying the same id still sees a
      // duplicate. The guard is evaluated inside the same BEGIN IMMEDIATE
      // transaction as the insert: a checkpoint for a superseded failure
      // episode is ignored instead of being counted toward the newer one.
      const inputEvent = { ...event, failureId };
      const scope = normalizeKnowledgeEvent({ type: 'tool/outcome', componentId: safeTarget }, { sourceCollection: 'observations' })
        ?.dimensions?.scope;
      const guard = () => {
        const latest = latestEffectiveToolFailureForScope(scope);
        if (latest?.id === failureId && !toolFailureResolvedByRecovery(scope, latest)) return null;
        return { latestFailure: latest?.id ? { id: latest.id, occurredAt: latest.occurredAt } : null };
      };
      const result = record(id, inputEvent, 'observations', undefined, event, guard);
      if (result.stale) return result;
      const knowledgeKey = result.knowledgeKey
        ?? normalizeKnowledgeEvent({ ...inputEvent, eventId: id }, { sourceCollection: 'observations' })?.knowledgeKey ?? null;
      return { committed: result.committed, duplicate: result.duplicate, knowledgeKey };
    },
    /** Latest persisted clean-success checkpoint for one target, if any.
     * When `expectedFailureId` is supplied, only a checkpoint bound to that
     * failure — and only while it is still the effective failure — qualifies. */
    latestToolSuccessCheckpoint(target, expectedFailureId) {
      assertOpen();
      const safeTarget = identifier(target);
      if (!safeTarget) return null;
      const scope = normalizeKnowledgeEvent({ type: 'tool/outcome', componentId: safeTarget }, { sourceCollection: 'observations' })
        ?.dimensions?.scope;
      if (!scope) return null;
      const expected = expectedFailureId === undefined || expectedFailureId === null
        ? null : (typeof expectedFailureId === 'string' && EXPERIENCE_HEX64.test(expectedFailureId) ? expectedFailureId : undefined);
      if (expected === undefined) return null;
      if (expected !== null) {
        const latest = latestEffectiveToolFailureForScope(scope);
        if (latest?.id !== expected || toolFailureResolvedByRecovery(scope, latest)) return null;
      }
      const row = readStatement(`SELECT body FROM knowledge WHERE instr(body, '${TOOL_OUTCOME_MARKER}') > 0 AND instr(body, ?) > 0 ORDER BY revision DESC LIMIT 1`)
        .get(toolScopeMarker(scope));
      if (!row) return null;
      const body = parseCanonicalRow(row.body);
      if (body?.issueType !== 'tool outcome' || body?.scope !== scope) return null;
      if (expected !== null && body?.failureId !== expected) return null;
      const lastMetric = Number(body?.effectStats?.metrics?.windowsuccesses?.last);
      const successes = Number.isFinite(lastMetric) && lastMetric > 0
        ? lastMetric : Number(body?.effectStats?.successCount ?? body?.successCount ?? 0);
      if (!Number.isFinite(successes) || successes <= 0) return null;
      return {
        successes: Math.floor(successes),
        occurredAt: typeof body?.lastSeen === 'string' ? body.lastSeen : null,
        ...(typeof body?.failureId === 'string' && EXPERIENCE_HEX64.test(body.failureId) ? { failureId: body.failureId } : {}),
      };
    },
    /** Latest actionable tool failure for one target, or null when none exists. */
    latestToolFailure(target) {
      assertOpen();
      const safeTarget = identifier(target);
      if (!safeTarget) return null;
      const scope = normalizeKnowledgeEvent({ type: 'tool/error', componentId: safeTarget }, { sourceCollection: 'observations' })
        ?.dimensions?.scope;
      if (!scope) return null;
      const latest = latestEffectiveToolFailureForScope(scope);
      if (!latest?.id || toolFailureResolvedByRecovery(scope, latest)) return null;
      return { id: latest.id, occurredAt: latest.occurredAt };
    },
    recordFailure({ id, type, code, target, metrics }) {
      const safeCode = failureCode(code);
      const safeTarget = identifier(target) || 'host';
      // The stored event keeps its pre-2026-11-17 shape: the failure identity
      // and the frozen schema-1 opener must agree byte for byte, so a specific
      // code reaches storage only through the message/semantic fact it already
      // produced. The planner derives the failure mode from that fact.
      const base = { type: type === 'agent/error' ? 'agent/error' : 'tool/error',
        code: safeCode, componentId: safeTarget, severity: 'error', status: 'failed',
        message: `Official operation failed (${safeCode})` };
      const measured = metrics && typeof metrics === 'object' && !Array.isArray(metrics);
      return record(id, measured ? { ...base, metrics } : base, 'observations', undefined, base);
    },
    // Called by the core after its authenticated event has been committed,
    // never by an untrusted global-event listener. A completed tool/Trial is
    // deliberately not promoted to a successful solution here.
    recordEvolution(event, origin, receipt) {
      // Only terminal promotion outcomes are durable problem facts. Entering
      // canary (`promotion-succeeded`) is a lifecycle milestone, and
      // `failure-learned` is this loop's own record that an experiment failed;
      // neither observed the target. Writing either into the same canonical row
      // as real outcomes made a still-running promotion look resolved, and let
      // three failed experiments manufacture a candidate from no evidence.
      // Both events remain on the authenticated event bridge for diagnostics;
      // they simply are not shared-experience problem facts.
      if (!['promotion-reverted', 'canary-passed', 'canary-failed'].includes(event?.eventType)) return { ignored: true };
      // `plan()` emits the canonical scope as the problem key (`tool:read` ->
      // `tool read`) and the closed-loop acceptance feeds that string back as
      // `proposal.target`. The conclusion family already accepts this bounded
      // text via `conclusionText`; promotion/canary/learning facts must use the
      // same projection. The old `identifier()` regex rejected spaces, so a
      // real promotion under a canonical identity returned `{ignored: true}`,
      // which the publisher does not warn about - the resolved-problem signal
      // vanished from shared experience without a trace.
      const target = typeof event.target === 'string'
        ? (conclusionText(event.target, CONCLUSION_TARGET_BOUND) || null) : null;
      if (!target || typeof event.eventId !== 'string' || event.eventId.length > 512) return { ignored: true };
      if (event.eventType === 'promotion-reverted' && (event.promotion?.adapter !== 'official-include'
        || typeof event.promotion.rowId !== 'string' || !event.promotion.rowId)) return { ignored: true };
      const order = Number.isSafeInteger(receipt?.sequence) && receipt.sequence > 0 && typeof receipt.writer === 'string'
        ? { source: digest(JSON.stringify([origin, receipt.writer])), sequence: receipt.sequence } : undefined;
      if (!order) return { ignored: true, reason: 'unsequenced-fact' };
      const status = event.eventType === 'canary-passed' ? 'success' : 'failed';
      // Optional success-verification scope. It is only accepted as a bounded
      // array of valid degradation kinds; an invalid provided value refuses the
      // fact instead of silently falling back to legacy whole-target resolution.
      let verifiedLossKinds = null;
      const declaredLossKinds = event.verifiedLossKinds !== undefined ? event.verifiedLossKinds : event.lossKinds;
      if (declaredLossKinds !== undefined) {
        verifiedLossKinds = normalizeVerifiedLossKinds(declaredLossKinds);
        if (!verifiedLossKinds) return { ignored: true, reason: 'invalid-verification-scope' };
      }
      const applicability = normalizeVerifiedApplicability(event.applicability);
      const base = {
        problem: target, capabilityId: target, target,
        status, regression: ['promotion-reverted', 'canary-failed'].includes(event.eventType),
        // A rollback demotes its previous successful fact under the shared
        // canonical identity instead of leaving a stale KNOWN row next to it.
        ...(typeof event.audit?.at === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(event.audit.at)
          && Number.isFinite(Date.parse(event.audit.at)) ? { recordedAt: event.audit.at } : {}),
      };
      const scoped = status === 'success' && verifiedLossKinds !== null;
      return record(digest(`${origin}\0${event.eventId}`), {
        ...base,
        ...(scoped ? { verifiedLossKinds } : {}),
        ...(scoped && applicability ? { applicability } : {}),
      }, 'promotions', order, base);
    },
    /**
     * Record one structured experiment conclusion as canonical knowledge.
     *
     * This calls the same private `record()` as every other fact, so it shares
     * the event ledger, the content digest, the BEGIN IMMEDIATE transaction and
     * the canonical merge; nothing about the on-disk schema changes. The fact is
     * built here from validated scalar values and never from the caller's
     * object, so hostile extra fields cannot reach storage.
     *
     * Identity: `issueType` is the literal `experiment-conclusion` (via `type`)
     * while promotion/canary facts are recorded under `problem`, so the two
     * fact families never share a `knowledgeKey` and cannot demote each other.
     * Within the conclusion family the six dimensions are the target scope, the
     * problem semantic fact, the strategy object and the root cause, so an
     * identical (problem, strategy, root cause, versions) conclusion merges with
     * the earlier one: a later `no-benefit`/`regression` verdict demotes a
     * previous `adopted` success (knowledge.js `mergeKnowledgeEntry` regression
     * rule), which is exactly the correction this fact is for.
     */
    recordConclusion(input = {}, origin, receipt) {
      assertOpen();
      const experimentId = typeof input?.experimentId === 'string' && CONCLUSION_EXPERIMENT_ID.test(input.experimentId)
        ? input.experimentId : null;
      if (!experimentId) throw new Error('E_EXPERIENCE_CONCLUSION_EXPERIMENT');
      const decision = CONCLUSION_DECISION_SET.has(input?.decision) ? input.decision : null;
      if (!decision) throw new Error('E_EXPERIENCE_CONCLUSION_DECISION');
      const fingerprint = typeof input?.strategyFingerprint === 'string' && CONCLUSION_FINGERPRINT.test(input.strategyFingerprint)
        ? input.strategyFingerprint : null;
      if (!fingerprint) throw new Error('E_EXPERIENCE_CONCLUSION_FINGERPRINT');
      const occurredAt = typeof input?.occurredAt === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(input.occurredAt)
        && Number.isFinite(Date.parse(input.occurredAt)) ? new Date(input.occurredAt).toISOString() : null;
      if (!occurredAt) throw new Error('E_EXPERIENCE_CONCLUSION_TIME');
      const target = typeof input?.target === 'string'
        ? (conclusionText(input.target, CONCLUSION_TARGET_BOUND) || 'host') : 'host';
      const approach = conclusionText(input?.strategy, CONCLUSION_STRATEGY_BOUND);
      if (!approach) throw new Error('E_EXPERIENCE_CONCLUSION_STRATEGY');
      const rootCause = conclusionText(input?.rootCause, CONCLUSION_ROOT_CAUSE_BOUND);
      const failureMode = conclusionText(input?.failureMode, CONCLUSION_FAILURE_MODE_BOUND);
      const applicability = input?.applicability && typeof input.applicability === 'object' ? input.applicability : {};
      const { dsh, cordis, evolution } = conclusionStrategyVersions(applicability, fingerprint);
      const strategy = conclusionStrategyObject({ approach, fingerprint, dsh, cordis, evolution });
      const metrics = conclusionMetrics(input?.metrics);
      const versionKey = `${dsh}|${cordis}|${evolution}`;
      const eventId = experienceEventId('conclusion', String(origin), experimentId, decision, versionKey);
      // A receipt is optional: when the caller has one, the same source/sequence
      // ordering the promotion facts use keeps a late backfill from replacing a
      // newer production verdict.
      const order = Number.isSafeInteger(receipt?.sequence) && receipt.sequence > 0 && typeof receipt.writer === 'string'
        ? { source: digest(JSON.stringify([origin, receipt.writer])), sequence: receipt.sequence } : undefined;
      // The outcome is explicit: `status: 'adopted'` alone is a neutral status
      // (knowledge.js `SUCCESS_STATES` has no `adopted`), and the two
      // unconfirmed/insufficient verdicts must not demote a recorded success.
      const outcome = decision === 'adopted' ? { success: true }
        : decision === 'no-benefit' ? { success: false }
          : decision === 'regression' ? { regression: true } : {};
      // Bounded verification scope for an adopted success fact. Only valid
      // degradation kinds are accepted; the scope never enters the six-dimension
      // knowledge identity and is stored only when actually provided.
      const declaredLossKinds = input.verifiedLossKinds !== undefined ? input.verifiedLossKinds : input.lossKinds;
      const verifiedLossKinds = declaredLossKinds === undefined
        ? null : normalizeVerifiedLossKinds(declaredLossKinds);
      if (declaredLossKinds !== undefined && !verifiedLossKinds) {
        throw new Error('E_EXPERIENCE_CONCLUSION_LOSS_KINDS');
      }
      const verifiedApplicability = decision === 'adopted' && verifiedLossKinds
        ? normalizeVerifiedApplicability({ dsh, cordis, evolution }) : null;
      const baseEvent = {
        type: 'experiment-conclusion',
        // The scope stays the plain target: recall matches on this text, and
        // versions live in the strategy object where digits survive.
        capabilityId: target,
        semanticFact: target,
        scope: target,
        strategy,
        status: decision,
        recordedAt: occurredAt,
        ...(rootCause ? { rootCause } : {}),
        ...(failureMode ? { failureMode } : {}),
        ...(Object.keys(metrics).length ? { metrics } : {}),
        ...outcome,
      };
      const substantive = decision === 'adopted' || decision === 'no-benefit' || decision === 'regression';
      const event = {
        ...baseEvent,
        // Additive decisive-verdict bookkeeping. It is deliberately excluded
        // from `baseEvent` (the content digest input) so replays of the same
        // event id keep their existing digest bytes.
        ...(substantive ? { substantiveDecision: decision, substantiveAt: occurredAt } : {}),
        ...(decision === 'adopted' && verifiedLossKinds ? { verifiedLossKinds } : {}),
        ...(verifiedApplicability ? { applicability: verifiedApplicability } : {}),
      };
      const result = record(eventId, event, 'learnings', order, baseEvent);
      const knowledgeKey = result.knowledgeKey
        ?? normalizeKnowledgeEvent({ ...event, eventId }, { sourceCollection: 'learnings' })?.knowledgeKey ?? null;
      return { committed: result.committed, duplicate: result.duplicate, knowledgeKey };
    },
    /**
     * Read back the recorded conclusions for one target, bounded to the newest
     * `window` canonical rows (never more than `CONCLUSION_SCAN_MAX`).
     *
     * `sameApplicability` is true only when the caller supplies all three
     * versions and they equal the recorded ones; `unknown` is an absent claim
     * and never equals anything. `best` is the first match in the deterministic
     * relevance order (exact applicability, strongest negative verdict, newest,
     * canonical key), so "is this strategy already known to be ineffective
     * under these versions" is a single comparison.
     */
    findConclusions(input = {}) {
      assertOpen();
      const target = typeof input?.target === 'string' && input.target ? input.target : null;
      if (!target) throw new Error('E_EXPERIENCE_CONCLUSION_TARGET');
      let fingerprint = null;
      if (input.strategyFingerprint !== undefined && input.strategyFingerprint !== null) {
        if (typeof input.strategyFingerprint !== 'string' || !CONCLUSION_FINGERPRINT.test(input.strategyFingerprint)) {
          throw new Error('E_EXPERIENCE_CONCLUSION_FINGERPRINT');
        }
        fingerprint = input.strategyFingerprint;
      }
      // The read side applies the same target bound as the write side, so a
      // target the write truncated still resolves to the same scope here.
      const scope = conclusionScopeOf(conclusionText(target, CONCLUSION_TARGET_BOUND) || 'host');
      // The read side normalizes the query versions per recorded row because
      // the version budget depends on that row's actual fingerprint. Only the
      // known/unknown distinction is fingerprint-independent.
      const applicabilityInput = input?.applicability && typeof input.applicability === 'object'
        ? input.applicability : null;
      const callerKnown = Boolean(applicabilityInput
        && conclusionKnownVersion(conclusionVersion(applicabilityInput.dsh))
        && conclusionKnownVersion(conclusionVersion(applicabilityInput.cordis))
        && conclusionKnownVersion(conclusionVersion(applicabilityInput.evolution)));
      const window = conclusionWindow(input?.window);
      db.exec('BEGIN');
      try {
        // A conclusion's identity is (target scope, strategy, root cause,
        // versions), and the canonical body always carries its `scope` field.
        // Filtering by that scope in SQLite is what keeps the bounded window
        // from being crowded out by unrelated knowledge: scanning the newest
        // `window` rows globally used to hide an already-proven-ineffective
        // target as soon as enough unrelated failures had been recorded, and
        // the proposal gate then treated the strategy as new. The full table is
        // still traversed by `instr` (no scope index exists), but only this
        // scope's rows are materialized and parsed.
        const scopeMarker = `"scope":${JSON.stringify(scope)}`;
        // Conclusions and ordinary facts share the target scope: a failure for
        // `tool:read` and a conclusion for `tool:read` both carry
        // `"scope":"tool read"`. Filtering only by scope let newer failure rows
        // fill the bounded window and hide an older already-proven-ineffective
        // conclusion, so the proposal gate treated the strategy as new. Only
        // conclusion rows may consume this window; the count below uses the same
        // predicate so `truncated` still describes conclusions, not all facts.
        // The fingerprint belongs in the window predicate, not only in the JS
        // filter below. A single problem scope can hold more `window`
        // conclusions than the one strategy being checked; filtering after the
        // window let newer, unrelated strategies push the matching fingerprint
        // out, so a truncated answer reached `priorIneffectiveConclusion` as
        // `matches: []` and the hard "already proven ineffective" gate allowed
        // the same strategy to be proposed again. Only rows that can satisfy
        // the fingerprint may consume this bounded window.
        // The conclusion marker is the one predicate term written as a SQL
        // literal so the partial index on conclusion rows can be matched; the
        // scope and fingerprint remain bound parameters. Without the index the
        // statement has the same known scan and identical predicates/results.
        const boundParts = [scopeMarker];
        let predicate = `instr(body, ?) > 0 AND instr(body, '${CONCLUSION_MARKER}') > 0`;
        if (fingerprint) {
          // `strategy` is itself stored as a JSON-encoded string in the canonical
          // body, so its inner quotes are escaped once more there. Matching that
          // exact byte sequence keeps foreign strategies from consuming the
          // window; the JS filter below still decides identity.
          boundParts.push(`\\"fingerprint\\":\\"${fingerprint}\\"`);
          predicate += ' AND instr(body, ?) > 0';
        }
        const scopedSql = `FROM knowledge WHERE ${predicate}`;
        const scanned = db.prepare('SELECT count(*) AS n FROM knowledge').get().n;
        const rows = db.prepare(`SELECT key,body ${scopedSql} ORDER BY revision DESC LIMIT ?`)
          .all(...boundParts, window);
        // A short window is already the total: the same predicate and ordering
        // returned every matching row, so no row was withheld and
        // `scoped === rows.length`. The exact total only needs the second
        // full-body scan when the window was filled, because only then can
        // another scoped row exist outside it. This keeps `scanned`,
        // `considered` and `truncated` byte-for-byte identical to the
        // unconditional count while removing one scan of every canonical body
        // from the common (not truncated) read. The count is unbounded work on a
        // long-lived store, so this is the growth path that matters.
        const scoped = rows.length < window
          ? rows.length
          : db.prepare(`SELECT count(*) AS n ${scopedSql}`).get(...boundParts).n;
        rows.reverse();
        const matches = [];
        for (const row of rows) {
          // `rows` is already the bounded set this target's conclusions occupy,
          // so a body that does not parse means one matched record is damaged.
          // Skipping it would answer "this strategy was never proven
          // ineffective" from a record that exists but cannot be read.
          const entry = parseCanonicalRow(row.body);
          if (!entry || entry.scope !== scope) continue;
          const conclusion = parseConclusionStrategy(entry.strategy);
          if (!conclusion) continue;
          if (fingerprint && conclusion.fingerprint !== fingerprint) continue;
          const recorded = { dsh: conclusion.dsh, cordis: conclusion.cordis, evolution: conclusion.evolution };
          const applicability = applicabilityInput
            ? conclusionStrategyVersions(applicabilityInput, conclusion.fingerprint) : null;
          const sameApplicability = Boolean(callerKnown && applicability
            && recorded.dsh === applicability.dsh
            && recorded.cordis === applicability.cordis
            && recorded.evolution === applicability.evolution);
          const decision = effectiveConclusionDecision(entry);
          matches.push({
            knowledgeKey: typeof entry.knowledgeKey === 'string' ? entry.knowledgeKey : row.key,
            decision,
            outcome: typeof entry.lastOutcome === 'string' ? entry.lastOutcome : '',
            state: typeof entry.state === 'string' ? entry.state : '',
            regressionCount: Number.isFinite(Number(entry.regressionCount)) ? Number(entry.regressionCount) : 0,
            count: Number.isFinite(Number(entry.occurrenceCount ?? entry.count)) ? Number(entry.occurrenceCount ?? entry.count) : 0,
            applicability: recorded,
            sameApplicability,
            lastSeen: typeof entry.lastSeen === 'string' ? entry.lastSeen : null,
            effectiveAt: conclusionEffectiveAt(entry, decision),
          });
        }
        matches.sort(compareConclusionMatches);
        db.exec('COMMIT');
        return {
          source: 'shared-knowledge',
          scanned,
          considered: rows.length,
          // Total conclusion rows in scope, including those withheld by the
          // window. Equal to `considered` when nothing was truncated.
          scoped,
          // Truncation now means "this target has more conclusions than the
          // window", not "the store grew": the caller is never told a scoped
          // answer is complete when it is not.
          truncated: scoped > rows.length,
          matches,
          best: matches[0] ?? null,
        };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    /**
     * Bounded discovery read: the newest canonical rows projected into bounded
     * experience records (the same projection recall uses), with the text bound
     * widened to 400 so a stored conclusion strategy stays parseable JSON.
     * Order is the store's revision order (oldest of the window first), and
     * `truncated` reports rows the window did not include instead of letting
     * them look absent.
     */
    discover(options = {}) {
      assertOpen();
      const window = conclusionWindow(options?.window);
      const focusText = typeof options?.focus === 'string' ? options.focus.trim() : '';
      const focusRequested = focusText.length > 0;
      const focusTokens = focusRequested ? experienceFocusTokens(focusText) : [];
      db.exec('BEGIN');
      try {
        let rows;
        let records = [];
        let count;
        let truncated;
        let scanned;
        const project = (row, entry) => knowledgeExperienceRecord(
          { ...entry, commitOrder: row.revision },
          { maxText: CONCLUSION_DISCOVERY_TEXT, maxEvidenceRefs: 3 },
        );
        if (focusRequested && focusTokens.length === 0) {
          // A non-empty focus made only of separators has no valid token. It is
          // still an explicit query, so returning every row would silently
          // widen it to an unfiltered recommendation.
          rows = [];
          truncated = false;
          count = 0;
          scanned = 0;
        } else if (focusTokens.length > 0) {
          // Truly bounded targeted read: the ordered scan is capped at
          // FOCUS_SCAN_LIMIT rows through the existing revision index, then the
          // in-memory token filter runs only over those bounded rows. One extra
          // row proves whether older rows were withheld. Focus narrows the set
          // of relevant targets; it does not drop the same-target failure /
          // recovery / loss state facts that share the bounded snapshot but do
          // not themselves contain the focus word.
          // Tokens are aggregated per canonical target: one target's records
          // can jointly satisfy a multi-token query even when no single row
          // contains every word. Distinct targets never share a hit.
          const scannedRows = db.prepare('SELECT key,body,revision FROM knowledge ORDER BY revision DESC LIMIT ?')
            .all(FOCUS_SCAN_LIMIT + 1);
          const scanComplete = scannedRows.length <= FOCUS_SCAN_LIMIT;
          const available = scanComplete ? scannedRows : scannedRows.slice(0, FOCUS_SCAN_LIMIT);
          const inspected = [];
          for (const row of available) {
            const entry = parseCanonicalRow(row.body);
            const dims = entry?.dimensions && typeof entry.dimensions === 'object' ? entry.dimensions : {};
            const scopeText = typeof dims.scope === 'string' && dims.scope
              ? dims.scope : (typeof entry?.scope === 'string' ? entry.scope : '');
            const problemText = typeof dims.semanticFact === 'string' && dims.semanticFact
              ? dims.semanticFact : (typeof entry?.semanticFact === 'string' ? entry.semanticFact : '');
            const record = project(row, entry);
            const targetKey = canonicalProblemKey(record?.scope || record?.problem || scopeText || problemText);
            // Match only the bounded projected facts, never JSON key names or
            // unrelated counters (`failureCount`, `errorCount`, ...). This is
            // the same fact vocabulary the planner scans: problem/scope and,
            // for non-caller-input rows, failureMode/rootCause.
            const facts = [];
            if (record) {
              facts.push(record.problem, record.scope, targetKey);
              if (!isCallerInputFailure(record)) facts.push(record.failureMode, record.rootCause);
            }
            const haystack = facts.filter((value) => typeof value === 'string' && value !== '').map((value) => value.toLowerCase());
            const matched = new Set();
            for (const token of focusTokens) {
              if (haystack.some((value) => value.includes(token))) matched.add(token);
            }
            inspected.push({ row, entry, record, targetKey, matched });
          }
          const targetTokens = new Map();
          for (const item of inspected) {
            if (!item.targetKey || item.matched.size === 0) continue;
            const union = targetTokens.get(item.targetKey) ?? new Set();
            for (const token of item.matched) union.add(token);
            targetTokens.set(item.targetKey, union);
          }
          const hitTargets = new Set();
          for (const [targetKey, tokens] of targetTokens) {
            if (focusTokens.every((token) => tokens.has(token))) hitTargets.add(targetKey);
          }
          const selected = inspected.filter((item) => focusTokens.every((token) => item.matched.has(token))
            || (item.targetKey && hitTargets.has(item.targetKey)));
          // `selected` is in newest-first order; keep the newest `window`
          // state rows for the affected targets, then reverse to the store's
          // oldest-of-window-first order.
          const matchedTruncated = selected.length > window;
          const chosen = (matchedTruncated ? selected.slice(0, window) : selected).reverse();
          rows = chosen;
          truncated = !scanComplete || matchedTruncated;
          count = scanComplete ? available.length : scannedRows.length;
          scanned = scannedRows.length;
          for (const item of rows) {
            if (item.record) records.push(item.record);
          }
        } else {
          // No focus keeps the historical SQL window, ordering, count and
          // truncation semantics byte for byte.
          count = db.prepare('SELECT count(*) AS n FROM knowledge').get().n;
          rows = db.prepare('SELECT key,body,revision FROM knowledge ORDER BY revision DESC LIMIT ?').all(window).reverse();
          truncated = count > rows.length;
          scanned = rows.length;
          for (const row of rows) {
            // Every row in this window is a matched discovery record, so a body
            // that does not parse is damage in the window, not a row to filter
            // out: skipping it reported `count: n, records: 0, truncated: false`
            // for a store that does hold facts.
            const entry = parseCanonicalRow(row.body);
            const record = project(row, entry);
            if (record) records.push(record);
          }
        }
        db.exec('COMMIT');
        return { source: 'shared-knowledge', records, considered: rows.length, count, truncated, window, scanned };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    recall(input = {}, options = {}) {
      assertOpen();
      // One read transaction keeps the bounded window and exact-key lookup on
      // the same committed snapshot while another host is appending.
      db.exec('BEGIN');
      try {
        const query = buildExperienceQuery(input);
        // Two extra rows let the exact-key lookup restore at most one while a
        // second still proves older history was omitted, without a full count.
        const window = EXPERIENCE_RECALL_LIMITS.maxConsidered;
        const scannedRows = db.prepare('SELECT key,body FROM knowledge ORDER BY revision DESC LIMIT ?')
          .all(window + 2).reverse();
        // Read two rows past the window: at most one can be restored by the
        // exact-key lookup, and a second proves that older history was omitted.
        const extra = scannedRows.length > window ? scannedRows.slice(0, scannedRows.length - window) : [];
        const rows = extra.length > 0 ? scannedRows.slice(extra.length) : scannedRows;
        if (query.knowledgeKey && !rows.some(row => row.key === query.knowledgeKey)) {
          const exact = db.prepare('SELECT key,body FROM knowledge WHERE key=?').get(query.knowledgeKey);
          if (exact) rows.unshift(exact);
        }
        // A row the exact-key lookup did not restore is genuinely omitted.
        const outerTruncated = extra.some((row) => row.key !== query.knowledgeKey);
        const result = collectKnowledgeExperience(rows.map(row => parseCanonicalRow(row.body)), input, options);
        // The collector only sees the bounded window. A caller asking for
        // history must be told when older knowledge was withheld by the outer
        // SQL LIMIT, otherwise an empty answer looks complete while `discover()`
        // on the same store honestly reports truncation. `scanned` stays the
        // number of rows actually read, so it does not grow with the archive.
        db.exec('COMMIT');
        return { ...result, source: 'shared-knowledge', scanned: rows.length,
          truncated: Boolean(result.truncated) || outerTruncated };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    stats() {
      assertOpen();
      return { events: db.prepare('SELECT count(*) AS n FROM events').get().n,
        knowledge: db.prepare('SELECT count(*) AS n FROM knowledge').get().n };
    },
    close() { if (!closed) { db.close(); closed = true; } },
  });
}

export function experienceEventId(...parts) { return digest(JSON.stringify(parts)); }
