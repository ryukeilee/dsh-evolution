#!/usr/bin/env node
// Candidate analysis / refutation for the `findConclusions()` full-body scan.
//
// This script is an evidence artifact, not production code. It measures:
//   1. equivalent-looking SQL predicate rewrites (GLOB / LIKE / single instr)
//      against the current `instr` query on the same 100k fixture;
//   2. semantic counterexamples that make GLOB/LIKE not equivalent to `instr`
//      on malformed canonical bodies (embedded NUL, LIKE case folding);
//   3. a partial-index candidate: creation cost, query benefit, write cost,
//      storage cost, historical-database compatibility and the fact that an
//      existing database without the index gets no benefit from the rewrite.
//
// All temporary fixtures are created under os.tmpdir() with the baseline
// commit's store implementation; the script removes only roots it created.
// It never touches DSH_HOME or real user data.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const REPO = path.resolve(import.meta.dirname, '../..');
const BASE_COMMIT = 'e021cc4180f8c64997e9d6e3229b425550ec3bdc';
const SCALES = [10000, 100000];
const QUERY_TARGET = 'tool:read';
const QUERY_FINGERPRINT = 'aaaaaaaaaaaaaaaa';
const APPLICABILITY = Object.freeze({ dsh: '0.3.0-rc.1', cordis: '1.0.0', evolution: '1.0.0' });
const SEED = 1;
const WINDOW = 500;
const SAMPLE_ROUNDS = 5;
const SAMPLE_COUNT = 3;

function parseArgs(argv) {
  const out = { baseCommit: BASE_COMMIT, baseTree: null, out: null, rounds: SAMPLE_ROUNDS, samples: SAMPLE_COUNT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error('unexpected argument: ' + arg);
    const name = arg.slice(2);
    const value = argv[++i];
    if (value === undefined) throw new Error('missing value for ' + arg);
    if (name === 'base-commit') out.baseCommit = value;
    else if (name === 'base-tree') out.baseTree = value;
    else if (name === 'out') out.out = value;
    else if (name === 'rounds') out.rounds = Number(value);
    else if (name === 'samples') out.samples = Number(value);
    else throw new Error('unknown option: ' + arg);
  }
  return out;
}
const freshTemp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const privateRoot = (root) => { fs.mkdirSync(root, { recursive: true, mode: 0o700 }); fs.chmodSync(root, 0o700); return root; };
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
};
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const alphaToken = (index) => {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const remainder = (n - 1) % 26;
    out = String.fromCharCode(97 + remainder) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
};
const cpuMsSince = (start) => { const c = process.cpuUsage(start); return (c.user + c.system) / 1000; };
const dbBytes = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
const stableJson = (value) => JSON.stringify(value);

function prepareBaseline(opts, owned) {
  if (opts.baseTree) return path.join(opts.baseTree, 'lib');
  const dir = freshTemp('evo-candidate-base-');
  owned.push(dir);
  const archive = spawnSync('git', ['archive', opts.baseCommit], { cwd: REPO, maxBuffer: 1 << 28 });
  if (archive.status !== 0) throw new Error('git archive failed: ' + String(archive.stderr));
  const tar = spawnSync('tar', ['-x', '-C', dir], { input: archive.stdout, maxBuffer: 1 << 28 });
  if (tar.status !== 0) throw new Error('tar failed: ' + tar.stderr);
  try { fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules')); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  return path.join(dir, 'lib');
}

function buildNoiseStore(lib, rows) {
  const root = privateRoot(freshTemp('evo-candidate-fixture-'));
  const store = lib.shared.openSharedExperience(root);
  for (let index = 0; index < rows; index += 1) {
    store.recordFailure({
      id: lib.shared.experienceEventId('seed', SEED, index),
      type: 'tool/error', code: 'ENOENT', target: 'tool:noise_' + index,
    });
  }
  const stats = store.stats();
  store.close();
  return { root, stats, file: path.join(root, 'experience.sqlite') };
}

function buildConclusionStore(lib, rows, conclusions) {
  const root = privateRoot(freshTemp('evo-candidate-conclusions-'));
  const store = lib.shared.openSharedExperience(root);
  for (let index = 0; index < rows - conclusions; index += 1) {
    store.recordFailure({
      id: lib.shared.experienceEventId('seed', SEED, index),
      type: 'tool/error', code: 'ENOENT', target: 'tool:noise_' + index,
    });
  }
  for (let index = 0; index < conclusions; index += 1) {
    store.recordConclusion({
      experimentId: `exp-cand-${index}`, target: QUERY_TARGET, strategy: 'prewarm cache',
      strategyFingerprint: QUERY_FINGERPRINT, rootCause: `cause ${alphaToken(index)}`, failureMode: 'timeout',
      decision: 'no-benefit', applicability: APPLICABILITY,
      occurredAt: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`, metrics: { latencyMs: -1 },
    }, 'candidate-origin');
  }
  const stats = store.stats();
  store.close();
  return { root, stats, file: path.join(root, 'experience.sqlite') };
}

function copyDatabase(sourceFile, prefix) {
  const root = privateRoot(freshTemp(prefix));
  fs.copyFileSync(sourceFile, path.join(root, 'experience.sqlite'));
  fs.chmodSync(path.join(root, 'experience.sqlite'), 0o600);
  return { root, file: path.join(root, 'experience.sqlite') };
}

const SCOPE_MARKER = '"scope":"tool read"';
const CONCLUSION_MARKER = '"issueType":"experiment-conclusion"';
const FINGERPRINT_MARKER = '\\"fingerprint\\":\\"aaaaaaaaaaaaaaaa\\"';
const MARKERS = [SCOPE_MARKER, CONCLUSION_MARKER, FINGERPRINT_MARKER];
const escapeLike = (text) => text.replace(/[\\%_]/g, '\\$&');

function variantQuery(variant) {
  switch (variant) {
    case 'instr3':
      return {
        predicate: 'instr(body, ?) > 0 AND instr(body, ?) > 0 AND instr(body, ?) > 0',
        params: [...MARKERS],
      };
    case 'instr3-literal':
      return {
        predicate: `instr(body, '${CONCLUSION_MARKER}') > 0 AND instr(body, ?) > 0 AND instr(body, ?) > 0`,
        params: [SCOPE_MARKER, FINGERPRINT_MARKER],
      };
    case 'glob3':
      return {
        predicate: 'body GLOB ? AND body GLOB ? AND body GLOB ?',
        params: MARKERS.map((marker) => '*' + marker + '*'),
      };
    case 'like3-cs':
      return {
        predicate: "body LIKE ? ESCAPE '\\' AND body LIKE ? ESCAPE '\\' AND body LIKE ? ESCAPE '\\'",
        params: MARKERS.map((marker) => '%' + escapeLike(marker) + '%'),
      };
    case 'instr1':
      return {
        predicate: 'instr(body, ?) > 0',
        params: [SCOPE_MARKER],
      };
    case 'glob1':
      return {
        predicate: 'body GLOB ?',
        params: ['*' + CONCLUSION_MARKER + '*'],
      };
    default: throw new Error('unknown variant: ' + variant);
  }
}

function variantQueryParts(variant) {
  const query = variantQuery(variant);
  return {
    sql: `SELECT key,body FROM knowledge WHERE ${query.predicate} ORDER BY revision DESC LIMIT ?`,
    params: [...query.params, WINDOW],
    countSql: `SELECT count(*) AS n FROM knowledge WHERE ${query.predicate}`,
    countParams: query.params,
  };
}

function readVariant(db, variant) {
  const query = variantQueryParts(variant);
  db.exec('BEGIN');
  try {
    const scanned = db.prepare('SELECT count(*) AS n FROM knowledge').get().n;
    const rows = db.prepare(query.sql).all(...query.params).reverse();
    const scoped = rows.length < WINDOW
      ? rows.length
      : db.prepare(query.countSql).get(...query.countParams).n;
    db.exec('COMMIT');
    return {
      scanned, considered: rows.length, scoped, truncated: scoped > rows.length,
      rows: rows.map((row) => ({ key: row.key, body: row.body })),
    };
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

function explain(db, variant) {
  const query = variantQueryParts(variant);
  return db.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params).map((row) => row.detail);
}

function dbStatObjects(db) {
  try {
    return Object.fromEntries(db.prepare('SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY name').all()
      .map((row) => [row.name, Number(row.bytes)]));
  } catch { return null; }
}

function timeCall(fn) {
  const beforeCpu = process.cpuUsage();
  const wallBefore = performance.now();
  const value = fn();
  return { value, wallMs: +(performance.now() - wallBefore).toFixed(4), cpuMs: +cpuMsSince(beforeCpu).toFixed(4) };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const owned = [];
  try {
    const baseLibPath = prepareBaseline(opts, owned);
    const lib = {
      shared: await import(pathToFileURL(path.join(baseLibPath, 'shared-experience.js')).href),
    };
    const { DatabaseSync } = require('node:sqlite');
    const scales = {};
    for (const scale of SCALES) {
      const fixture = buildNoiseStore(lib, scale);
      owned.push(fixture.root);
      const db = new DatabaseSync(fixture.file);
      db.exec('PRAGMA busy_timeout=2000');
      const variants = ['instr3', 'instr3-literal', 'glob3', 'like3-cs', 'instr1', 'glob1'];
      const plans = Object.fromEntries(variants.map((variant) => [variant, explain(db, variant)]));
      // Default LIKE is case-insensitive; record the explicit case-sensitive
      // connection setting the candidate would need, and keep baseline reads
      // on the same connection (baseline uses instr, unaffected by the pragma).
      db.exec('PRAGMA case_sensitive_like=ON');
      const samples = Object.fromEntries(variants.map((variant) => [variant, []]));
      let reference = null;
      for (let round = 0; round < opts.rounds; round += 1) {
        const order = round % 2 === 0 ? variants : [...variants].reverse();
        for (const variant of order) {
          for (let sample = 0; sample < opts.samples; sample += 1) {
            const result = timeCall(() => readVariant(db, variant));
            if (variant !== 'instr1' && variant !== 'glob1') {
              const shaped = { scanned: result.value.scanned, considered: result.value.considered, scoped: result.value.scoped, truncated: result.value.truncated, rows: result.value.rows };
              if (reference === null) reference = shaped;
              else if (stableJson(shaped) !== stableJson(reference)) throw new Error('variant output differs: ' + variant);
            }
            samples[variant].push({ wallMs: result.wallMs, cpuMs: result.cpuMs });
          }
        }
      }
      const summary = {};
      for (const variant of variants) {
        const rows = samples[variant];
        summary[variant] = {
          medianWallMs: +median(rows.map((r) => r.wallMs)).toFixed(4),
          medianCpuMs: +median(rows.map((r) => r.cpuMs)).toFixed(4),
          p50WallMs: +rows.map((r) => r.wallMs).sort((a, b) => a - b)[Math.floor(rows.length / 2)].toFixed(4),
          changeVsInstr3Percent: 0,
          plan: plans[variant],
        };
      }
      const baseMs = summary.instr3.medianWallMs;
      for (const variant of variants) {
        summary[variant].changeVsInstr3Percent = +((summary[variant].medianWallMs - baseMs) / baseMs * 100).toFixed(2);
      }
      scales[String(scale)] = {
        rows: scale,
        fixtureBytes: dbBytes(fixture.file),
        queryOutputRows: reference?.rows.length ?? 0,
        queryReference: { scanned: reference?.scanned, considered: reference?.considered, scoped: reference?.scoped, truncated: reference?.truncated },
        summary,
        samples,
        plans,
      };

      if (scale === 100000) {
        // Partial index candidate on the *historical* baseline-built store.
        const indexSql = `CREATE INDEX knowledge_conclusions_recent ON knowledge(revision) WHERE instr(body, '${CONCLUSION_MARKER}') > 0`;
        const beforeBytes = dbBytes(fixture.file);
        const beforeStat = dbStatObjects(db);
        const create = timeCall(() => db.exec(indexSql));
        const afterBytes = dbBytes(fixture.file);
        const afterStat = dbStatObjects(db);
        const planAfter = {
          instr3Bound: explain(db, 'instr3'),
          instr3Literal: explain(db, 'instr3-literal'),
        };
        const afterMissSamples = [];
        let afterReference = null;
        for (let i = 0; i < opts.rounds * opts.samples; i += 1) {
          const result = timeCall(() => readVariant(db, 'instr3-literal'));
          const shaped = { scanned: result.value.scanned, considered: result.value.considered, scoped: result.value.scoped, truncated: result.value.truncated, rows: result.value.rows };
          if (afterReference === null) afterReference = shaped;
          else if (stableJson(shaped) !== stableJson(reference)) throw new Error('indexed read output differs');
          afterMissSamples.push({ wallMs: result.wallMs, cpuMs: result.cpuMs });
        }
        // Baseline store with the extra index still opens/reads/writes under the
        // baseline implementation; record that fact honestly.
        const compatRoot = copyDatabase(fixture.file, 'evo-candidate-index-compat-');
        owned.push(compatRoot.root);
        let compat;
        try {
          const store = lib.shared.openSharedExperience(compatRoot.root);
          try {
            const read = store.findConclusions({ target: QUERY_TARGET, strategyFingerprint: QUERY_FINGERPRINT, applicability: APPLICABILITY });
            const write = store.recordFailure({ id: sha256('compat-write'), type: 'tool/error', code: 'ENOENT', target: 'tool:compat' });
            compat = {
              baselineOpenOk: true, schemaVersion: store.schemaVersion, readConsidered: read.considered,
              readScanned: read.scanned, baselineWriteOk: write.committed === true, stats: store.stats(),
            };
          } finally { store.close(); }
        } catch (error) {
          compat = { baselineOpenOk: false, error: String(error?.message ?? error) };
        }
        const schemaBefore = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='index' AND tbl_name='knowledge'").get().n;
        const userVersion = db.prepare('PRAGMA user_version').get().user_version;
        scales[String(scale)].index = {
          candidateSql: indexSql,
          createIndexMs: create.wallMs,
          createIndexCpuMs: create.cpuMs,
          fileBytesBefore: beforeBytes,
          fileBytesAfter: afterBytes,
          dbstatBefore: beforeStat,
          dbstatAfter: afterStat,
          indexBytes: afterStat?.knowledge_conclusions_recent ?? null,
          planAfter,
          missQueryAfter: {
            medianWallMs: +median(afterMissSamples.map((s) => s.wallMs)).toFixed(4),
            medianCpuMs: +median(afterMissSamples.map((s) => s.cpuMs)).toFixed(4),
            p50WallMs: +afterMissSamples.map((s) => s.wallMs).sort((a, b) => a - b)[Math.floor(afterMissSamples.length / 2)].toFixed(4),
            samples: afterMissSamples,
          },
          historicalCompatibility: compat,
          schemaChanged: { indexCount: schemaBefore, userVersion },
          existingStoreWithoutIndexBenefit: {
            reason: 'The indexed plan requires the index object to exist; baseline-built historical stores do not have it and the literal query falls back to a full table scan.',
            instr3BoundPlan: plans.instr3,
            instr3LiteralPlanBeforeIndex: plans['instr3-literal'],
            instr3LiteralMedianMsBeforeIndex: summary['instr3-literal'].medianWallMs,
          },
        };
      }
      db.close();
    }

    // 10k store with 600 matching conclusions: index effect on hit/window path
    // and index storage with real entries.
    const hitFixture = buildConclusionStore(lib, 10000, 600);
    owned.push(hitFixture.root);
    const hitDb = new DatabaseSync(hitFixture.file);
    hitDb.exec('PRAGMA busy_timeout=2000');
    const hitRead = (variant) => timeCall(() => readVariant(hitDb, variant)).value;
    const hitBefore = hitRead('instr3');
    const hitCreate = timeCall(() => hitDb.exec(
      `CREATE INDEX knowledge_conclusions_recent ON knowledge(revision) WHERE instr(body, '${CONCLUSION_MARKER}') > 0`));
    const hitAfter = hitRead('instr3-literal');
    if (stableJson(hitBefore) !== stableJson(hitAfter)) {
      throw new Error('indexed conclusion hit read differs');
    }
    const hitStat = dbStatObjects(hitDb);
    const hitQuerySamplesBefore = [];
    const hitQuerySamplesAfter = [];
    for (let i = 0; i < opts.rounds * opts.samples; i += 1) {
      hitQuerySamplesBefore.push(timeCall(() => readVariant(hitDb, 'instr3')).wallMs);
      hitQuerySamplesAfter.push(timeCall(() => readVariant(hitDb, 'instr3-literal')).wallMs);
    }
    const hitIndex = {
      rows: 10000, matchingConclusions: 600,
      resultEqual: true,
      considered: hitBefore.considered,
      scoped: hitBefore.scoped,
      truncated: hitBefore.truncated,
      scopedExpected: '600 matching conclusions exceed the 500-row window',
      indexCreateMs: hitCreate.wallMs,
      indexBytes: hitStat?.knowledge_conclusions_recent ?? null,
      dbstat: hitStat,
      queryBefore: { medianWallMs: +median(hitQuerySamplesBefore).toFixed(4), samples: hitQuerySamplesBefore },
      queryAfter: { medianWallMs: +median(hitQuerySamplesAfter).toFixed(4), samples: hitQuerySamplesAfter },
    };
    hitDb.close();

    // Write cost with and without the partial index on a fresh schema-2 store.
    const writeCost = {};
    for (const [label, withIndex] of [['withoutIndex', false], ['withIndex', true]]) {
      const root = privateRoot(freshTemp(`evo-candidate-write-${label}-`));
      owned.push(root);
      let store = lib.shared.openSharedExperience(root);
      store.close();
      const file = path.join(root, 'experience.sqlite');
      if (withIndex) {
        const setup = new DatabaseSync(file);
        setup.exec('PRAGMA busy_timeout=2000');
        setup.exec(`CREATE INDEX knowledge_conclusions_recent ON knowledge(revision) WHERE instr(body, '${CONCLUSION_MARKER}') > 0`);
        setup.close();
      }
      store = lib.shared.openSharedExperience(root);
      const failureSamples = [];
      const conclusionSamples = [];
      try {
        for (let i = 0; i < 1000; i += 1) {
          failureSamples.push(timeCall(() => store.recordFailure({
            id: sha256('write-cost-failure:' + i), type: 'tool/error', code: 'ENOENT', target: 'tool:write_' + i,
          })));
        }
        for (let i = 0; i < 300; i += 1) {
          conclusionSamples.push(timeCall(() => store.recordConclusion({
            experimentId: 'write-cost-exp-' + i, target: QUERY_TARGET, strategy: 'prewarm cache',
            strategyFingerprint: QUERY_FINGERPRINT, rootCause: 'cause ' + alphaToken(i), failureMode: 'timeout',
            decision: 'no-benefit', applicability: APPLICABILITY, occurredAt: '2026-03-01T00:00:00.000Z',
            metrics: { latencyMs: -1 },
          }, 'candidate-origin')));
        }
        const stats = store.stats();
        const totalWall = [...failureSamples, ...conclusionSamples].reduce((sum, s) => sum + s.wallMs, 0);
        const totalCpu = [...failureSamples, ...conclusionSamples].reduce((sum, s) => sum + s.cpuMs, 0);
        writeCost[label] = {
          stats,
          fileBytes: dbBytes(file),
          failure: {
            medianWallMs: +median(failureSamples.map((s) => s.wallMs)).toFixed(4),
            medianCpuMs: +median(failureSamples.map((s) => s.cpuMs)).toFixed(4),
            totalWallMs: +failureSamples.reduce((sum, s) => sum + s.wallMs, 0).toFixed(2),
          },
          conclusion: {
            medianWallMs: +median(conclusionSamples.map((s) => s.wallMs)).toFixed(4),
            medianCpuMs: +median(conclusionSamples.map((s) => s.cpuMs)).toFixed(4),
            totalWallMs: +conclusionSamples.reduce((sum, s) => sum + s.wallMs, 0).toFixed(2),
          },
          totalWallMs: +totalWall.toFixed(2),
          totalCpuMs: +totalCpu.toFixed(2),
        };
      } finally { store.close(); }
    }
    const writeOverhead = {
      totalWallPercent: +((writeCost.withIndex.totalWallMs - writeCost.withoutIndex.totalWallMs) / writeCost.withoutIndex.totalWallMs * 100).toFixed(2),
      totalCpuPercent: +((writeCost.withIndex.totalCpuMs - writeCost.withoutIndex.totalCpuMs) / writeCost.withoutIndex.totalCpuMs * 100).toFixed(2),
      failureMedianWallPercent: +((writeCost.withIndex.failure.medianWallMs - writeCost.withoutIndex.failure.medianWallMs) / writeCost.withoutIndex.failure.medianWallMs * 100).toFixed(2),
      conclusionMedianWallPercent: +((writeCost.withIndex.conclusion.medianWallMs - writeCost.withoutIndex.conclusion.medianWallMs) / writeCost.withoutIndex.conclusion.medianWallMs * 100).toFixed(2),
    };

    // Startup cost of building the index on an existing 100k store.
    const startupFixture = buildNoiseStore(lib, 100000);
    owned.push(startupFixture.root);
    const openSamples = [];
    for (let i = 0; i < 5; i += 1) {
      const store = lib.shared.openSharedExperience(startupFixture.root);
      store.stats();
      store.close();
    }
    for (let i = 0; i < 5; i += 1) {
      openSamples.push(timeCall(() => {
        const store = lib.shared.openSharedExperience(startupFixture.root);
        store.stats();
        store.close();
      }).wallMs);
    }
    const openDb = new DatabaseSync(startupFixture.file);
    openDb.exec('PRAGMA busy_timeout=2000');
    const indexBuild = timeCall(() => openDb.exec(
      `CREATE INDEX knowledge_conclusions_recent ON knowledge(revision) WHERE instr(body, '${CONCLUSION_MARKER}') > 0`));
    openDb.close();
    const startup = {
      rows: 100000,
      openMedianMs: +median(openSamples).toFixed(4),
      openSamples,
      firstIndexBuildMs: indexBuild.wallMs,
      lazyFirstOpenIncreasePercent: +((indexBuild.wallMs / median(openSamples)) * 100).toFixed(2),
    };

    // Semantic counterexamples for non-instr predicates. Run the real SQL
    // predicates over one in-memory table holding malformed canonical bodies.
    const mem = new DatabaseSync(':memory:');
    mem.exec('CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL)');
    const validBody = JSON.stringify({
      scope: 'tool read', issueType: 'experiment-conclusion',
      strategy: JSON.stringify({ kind: 'cordis-plugin', fingerprint: QUERY_FINGERPRINT, dsh: '0.3.0-rc.1', cordis: '1.0.0', evolution: '1.0.0' }),
      lastStatus: 'no-benefit',
    });
    const nulBody = '\u0000' + validBody;
    const upperBody = validBody.replace('"issueType":"experiment-conclusion"', '"ISSUETYPE":"EXPERIMENT-CONCLUSION"')
      .replace('"scope":"tool read"', '"SCOPE":"tool read"')
      .replace('\\"fingerprint\\":\\"aaaaaaaaaaaaaaaa\\"', '\\"FINGERPRINT\\":\\"AAAAAAAAAAAAAAAA\\"');
    mem.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('nul-row', nulBody, 1);
    mem.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('upper-row', upperBody, 2);
    const selectCount = (sql, params) => mem.prepare(sql).get(...params).n;
    const basePred = 'instr(body, ?) > 0 AND instr(body, ?) > 0 AND instr(body, ?) > 0';
    const globPred = 'body GLOB ? AND body GLOB ? AND body GLOB ?';
    const likePred = "body LIKE ? ESCAPE '\\' AND body LIKE ? ESCAPE '\\' AND body LIKE ? ESCAPE '\\'";
    const baseParams = [...MARKERS];
    const globParams = MARKERS.map((m) => '*' + m + '*');
    const likeParams = MARKERS.map((m) => '%' + escapeLike(m) + '%');
    const counterexamples = {
      embeddedNul: {
        bodyPrefix: '\\u0000 before a valid conclusion body',
        baselineInstrMatches: selectCount(`SELECT count(*) AS n FROM knowledge WHERE key='nul-row' AND ${basePred}`, baseParams),
        globMatches: selectCount(`SELECT count(*) AS n FROM knowledge WHERE key='nul-row' AND ${globPred}`, globParams),
        likeCaseSensitiveMatches: (() => { mem.exec('PRAGMA case_sensitive_like=ON'); return selectCount(`SELECT count(*) AS n FROM knowledge WHERE key='nul-row' AND ${likePred}`, likeParams); })(),
        baselineOutcome: 'row is selected; findConclusions/JSON.parse refuses it as E_EXPERIENCE_CORRUPT_RECORD',
        globOutcome: 'row is not selected; a candidate would return a complete empty answer (matches: [], truncated: false)',
      },
      likeCaseFolding: {
        bodyShape: 'uppercase SCOPE/ISSUETYPE/FINGERPRINT markers',
        baselineInstrMatches: selectCount(`SELECT count(*) AS n FROM knowledge WHERE key='upper-row' AND ${basePred}`, baseParams),
        globMatches: selectCount(`SELECT count(*) AS n FROM knowledge WHERE key='upper-row' AND ${globPred}`, globParams),
        likeDefaultMatches: (() => {
          const probe = new DatabaseSync(':memory:');
          probe.exec('CREATE TABLE knowledge (key TEXT PRIMARY KEY, body TEXT NOT NULL, revision INTEGER NOT NULL)');
          probe.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('upper-row', upperBody, 1);
          const value = probe.prepare(`SELECT count(*) AS n FROM knowledge WHERE key='upper-row' AND ${likePred}`).get(...likeParams).n;
          probe.close();
          return value;
        })(),
        likeCaseSensitiveMatches: selectCount(`SELECT count(*) AS n FROM knowledge WHERE key='upper-row' AND ${likePred}`, likeParams),
        note: 'SQLite LIKE folds ASCII case unless case_sensitive_like or an explicit collation is used; baseline instr is case-sensitive.',
      },
    };
    // Validate the actual production findConclusions on the NUL malformed row.
    const nulRoot = copyDatabase(startupFixture.file, 'evo-candidate-nul-');
    owned.push(nulRoot.root);
    {
      const db = new DatabaseSync(nulRoot.file);
      db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:nul-malformed', nulBody, 999999);
      db.close();
      const store = lib.shared.openSharedExperience(nulRoot.root);
      try {
        const outcome = (() => { try { return { ok: true, value: store.findConclusions({ target: QUERY_TARGET, strategyFingerprint: QUERY_FINGERPRINT, applicability: APPLICABILITY }) }; } catch (error) { return { ok: false, code: error?.code ?? null, message: String(error?.message ?? error) }; } })();
        counterexamples.embeddedNul.productionFindOutcome = outcome;
      } finally { store.close(); }
    }
    mem.close();

    const result = {
      title: 'findConclusions() candidate analysis: SQL rewrites and partial index',
      method: 'Baseline commit ' + opts.baseCommit + ' builds the fixtures; all query variants run against one DatabaseSync connection on each fixture, alternating order, ' + opts.rounds + ' rounds x ' + opts.samples + ' samples. '
        + 'Partial index creation is measured on the same baseline-built store; write cost uses fresh schema-2 stores with/without the index. '
        + 'All roots live under os.tmpdir(); no DSH_HOME or real data is touched.',
      node: process.version, platform: process.platform + '-' + process.arch,
      baseCommit: opts.baseCommit,
      scales,
      hitIndex,
      writeCost,
      writeOverhead,
      startup,
      counterexamples,
    };
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, JSON.stringify(result, null, 2) + '\n');
    }
    console.log(JSON.stringify({
      scales: Object.fromEntries(Object.entries(scales).map(([scale, info]) => [scale, {
        fixtureBytes: info.fixtureBytes,
        summary: Object.fromEntries(Object.entries(info.summary).map(([v, s]) => [v, { ms: s.medianWallMs, change: s.changeVsInstr3Percent }])),
        index: info.index ? {
          createIndexMs: info.index.createIndexMs,
          indexBytes: info.index.indexBytes,
          missAfterMs: info.index.missQueryAfter.medianWallMs,
          compatibility: info.index.historicalCompatibility,
        } : undefined,
      }])),
      hitIndex: { beforeMs: hitIndex.queryBefore.medianWallMs, afterMs: hitIndex.queryAfter.medianWallMs, indexBytes: hitIndex.indexBytes },
      writeCost,
      writeOverhead,
      startup,
      counterexamples,
    }, null, 2));
  } finally {
    for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
