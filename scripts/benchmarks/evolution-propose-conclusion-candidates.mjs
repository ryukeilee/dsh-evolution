#!/usr/bin/env node
// Candidate analysis / refutation for the `findConclusions()` full-body scan.
//
// This script is an evidence artifact, not production code. It measures:
//   1. equivalent-looking SQL predicate rewrites (GLOB / LIKE / single instr)
//      against the current `instr` query on the same 100k fixture;
//   2. semantic counterexamples that make GLOB/LIKE not equivalent to `instr`
//      on malformed canonical bodies (embedded NUL, LIKE case folding);
//   3. the accepted partial-index candidate (`knowledge_conclusions_recent`):
//      installation cost, query benefit through the real candidate
//      `findConclusions()` path, storage cost (empty / 600 conclusions / 100k),
//      interleaved multi-round write cost for recordFailure and
//      recordConclusion, startup cost and historical-database compatibility.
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
const { DatabaseSync } = require('node:sqlite');
const REPO = path.resolve(import.meta.dirname, '../..');
const BASE_COMMIT = 'e021cc4180f8c64997e9d6e3229b425550ec3bdc';
const SCALES = [10000, 100000];
const QUERY_TARGET = 'tool:read';
const QUERY_FINGERPRINT = 'aaaaaaaaaaaaaaaa';
const APPLICABILITY = Object.freeze({ dsh: '0.3.0-rc.1', cordis: '1.0.0', evolution: '1.0.0' });
const SEED = 1;
const WINDOW = 500;
const SAMPLE_ROUNDS = 7;
const SAMPLE_COUNT = 3;
const CONCLUSION_MARKER = '"issueType":"experiment-conclusion"';
const CONCLUSION_INDEX_SQL = `CREATE INDEX knowledge_conclusions_recent ON knowledge(revision) WHERE instr(body, '${CONCLUSION_MARKER}') > 0`;
const HUNDRED_K_CONCLUSIONS = 500;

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
const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  return lower === upper ? sorted[lower] : sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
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
const round4 = (value) => +Number(value).toFixed(4);
const percent = (before, after) => +((after - before) / before * 100).toFixed(2);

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

function copyDatabase(sourceFile, prefix, owned) {
  const root = privateRoot(freshTemp(prefix));
  owned.push(root);
  const file = path.join(root, 'experience.sqlite');
  fs.copyFileSync(sourceFile, file);
  fs.chmodSync(file, 0o600);
  return { root, file };
}

const SCOPE_MARKER = '"scope":"tool read"';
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
  return { value, wallMs: round4(performance.now() - wallBefore), cpuMs: round4(cpuMsSince(beforeCpu)) };
}

function productionFind(store) {
  return store.findConclusions({
    target: QUERY_TARGET, strategyFingerprint: QUERY_FINGERPRINT, applicability: APPLICABILITY,
  });
}

function conclusionStore(lib, store) {
  return {
    experimentId: `exp-${store}`,
    target: QUERY_TARGET,
    strategy: 'prewarm cache',
    strategyFingerprint: QUERY_FINGERPRINT,
    rootCause: `cause ${store}`,
    failureMode: 'timeout',
    decision: 'no-benefit',
    applicability: APPLICABILITY,
    occurredAt: '2026-03-01T00:00:00.000Z',
    metrics: { latencyMs: -1 },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const owned = [];
  try {
    const baseLibPath = prepareBaseline(opts, owned);
    const baseLib = {
      shared: await import(pathToFileURL(path.join(baseLibPath, 'shared-experience.js')).href),
    };
    const candidateLibPath = path.join(REPO, 'lib');
    const candidate = {
      shared: await import(pathToFileURL(path.join(candidateLibPath, 'shared-experience.js')).href),
      migration: await import(pathToFileURL(path.join(candidateLibPath, 'shared-experience-migration.js')).href),
    };
    const scales = {};
    let noiseFixture = null;
    for (const scale of SCALES) {
      const fixture = buildNoiseStore(baseLib, scale);
      owned.push(fixture.root);
      if (scale === 100000) noiseFixture = fixture;
      const db = new DatabaseSync(fixture.file);
      db.exec('PRAGMA busy_timeout=2000');
      const variants = ['instr3', 'instr3-literal', 'glob3', 'like3-cs', 'instr1', 'glob1'];
      const plans = Object.fromEntries(variants.map((variant) => [variant, explain(db, variant)]));
      // Default LIKE is case-insensitive; record the explicit case-sensitive
      // connection setting the candidate would need, and keep baseline reads
      // on the same connection (baseline uses instr, unaffected by the pragma).
      db.exec('PRAGMA case_sensitive_like=ON');
      const referenceOutcome = readVariant(db, 'instr3');
      const reference = {
        scanned: referenceOutcome.scanned, considered: referenceOutcome.considered,
        scoped: referenceOutcome.scoped, truncated: referenceOutcome.truncated, rows: referenceOutcome.rows,
      };
      const samples = Object.fromEntries(variants.map((variant) => [variant, []]));
      for (let round = 0; round < opts.rounds; round += 1) {
        const order = round % 2 === 0 ? variants : [...variants].reverse();
        for (const variant of order) {
          for (let sample = 0; sample < opts.samples; sample += 1) {
            const result = timeCall(() => readVariant(db, variant));
            if (variant !== 'instr1' && variant !== 'glob1') {
              const shaped = {
                scanned: result.value.scanned, considered: result.value.considered,
                scoped: result.value.scoped, truncated: result.value.truncated, rows: result.value.rows,
              };
              if (stableJson(shaped) !== stableJson(reference)) throw new Error('variant output differs: ' + variant);
            }
            samples[variant].push({ wallMs: result.wallMs, cpuMs: result.cpuMs });
          }
        }
      }
      const summary = {};
      for (const variant of variants) {
        const rows = samples[variant];
        summary[variant] = {
          medianWallMs: round4(median(rows.map((r) => r.wallMs))),
          medianCpuMs: round4(median(rows.map((r) => r.cpuMs))),
          p50WallMs: round4(quantile(rows.map((r) => r.wallMs), 0.5)),
          p95WallMs: round4(quantile(rows.map((r) => r.wallMs), 0.95)),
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
        queryOutputRows: reference.rows.length,
        queryReference: {
          scanned: reference.scanned, considered: reference.considered,
          scoped: reference.scoped, truncated: reference.truncated,
        },
        summary,
        plans,
      };
      db.close();
    }

    // --- partial index on the historical baseline-built 100k fixture --------
    const noiseFile = noiseFixture.file;
    const noiseRoot = noiseFixture.root;
    const indexedNoise = copyDatabase(noiseFile, 'evo-candidate-indexed-noise-', owned);
    const installCall = timeCall(() => candidate.migration.installConclusionIndex(indexedNoise.root));
    const installReport = installCall.value;
    if (!installReport.installed) throw new Error('candidate index install failed');
    const indexedDb = new DatabaseSync(indexedNoise.file);
    indexedDb.exec('PRAGMA busy_timeout=2000');
    const planAfter = {
      instr3Bound: explain(indexedDb, 'instr3'),
      instr3Literal: explain(indexedDb, 'instr3-literal'),
    };
    const afterMissSamples = [];
    const baseDb = new DatabaseSync(noiseFile, { readOnly: true });
    let baselineMiss = null;
    try { baselineMiss = readVariant(baseDb, 'instr3-literal'); } finally { baseDb.close(); }
    for (let i = 0; i < opts.rounds * opts.samples; i += 1) {
      const result = timeCall(() => readVariant(indexedDb, 'instr3-literal'));
      const shaped = {
        scanned: result.value.scanned, considered: result.value.considered,
        scoped: result.value.scoped, truncated: result.value.truncated, rows: result.value.rows,
      };
      if (stableJson(shaped) !== stableJson(baselineMiss)) {
        throw new Error(`indexed read output differs from baseline at sample ${i}`);
      }
      afterMissSamples.push({ wallMs: result.wallMs, cpuMs: result.cpuMs });
    }
    const indexedStat = dbStatObjects(indexedDb);
    const beforeStat = (() => {
      const db = new DatabaseSync(noiseFile, { readOnly: true });
      try { return dbStatObjects(db); } finally { db.close(); }
    })();
    const indexedNoiseInfo = {
      candidateSql: CONCLUSION_INDEX_SQL,
      createIndexMs: round4(installCall.wallMs),
      createIndexCpuMs: round4(installCall.cpuMs),
      fileBytesBefore: dbBytes(noiseFile),
      fileBytesAfter: dbBytes(indexedNoise.file),
      dbstatBefore: beforeStat,
      dbstatAfter: indexedStat,
      indexBytes: indexedStat?.knowledge_conclusions_recent ?? null,
      planAfter,
      missQueryAfter: {
        medianWallMs: round4(median(afterMissSamples.map((s) => s.wallMs))),
        medianCpuMs: round4(median(afterMissSamples.map((s) => s.cpuMs))),
        p50WallMs: round4(quantile(afterMissSamples.map((s) => s.wallMs), 0.5)),
        p95WallMs: round4(quantile(afterMissSamples.map((s) => s.wallMs), 0.95)),
        samples: afterMissSamples,
      },
      firstSampleEqualsBaseline: true,
      allSamplesEqualBaseline: true,
      schemaChanged: {
        userVersionBefore: installReport.userVersionBefore,
        userVersionAfter: installReport.userVersionAfter,
        indexName: installReport.index,
      },
      historicalCompatibility: (() => {
        const compatRoot = copyDatabase(indexedNoise.file, 'evo-candidate-index-compat-', owned);
        try {
          const store = baseLib.shared.openSharedExperience(compatRoot.root);
          try {
            const read = productionFind(store);
            const write = store.recordFailure({ id: sha256('compat-write'), type: 'tool/error', code: 'ENOENT', target: 'tool:compat' });
            return {
              baselineOpenOk: true, schemaVersion: store.schemaVersion, readConsidered: read.considered,
              readScanned: read.scanned, baselineWriteOk: write.committed === true, stats: store.stats(),
            };
          } finally { store.close(); }
        } catch (error) {
          return { baselineOpenOk: false, error: String(error?.message ?? error) };
        }
      })(),
      existingStoreWithoutIndexBenefit: {
        reason: 'The indexed plan requires the index object to exist; baseline-built historical stores do not have it and the literal query falls back to the full table scan.',
        instr3BoundPlan: scales['100000'].plans.instr3,
        instr3LiteralPlanBeforeIndex: scales['100000'].plans['instr3-literal'],
        instr3LiteralMedianMsBeforeIndex: scales['100000'].summary['instr3-literal'].medianWallMs,
      },
    };
    indexedDb.close();

    // --- storage: empty new candidate store ---------------------------------
    const emptyRoot = privateRoot(freshTemp('evo-candidate-empty-'));
    owned.push(emptyRoot);
    {
      const store = candidate.shared.openSharedExperience(emptyRoot);
      const stats = store.stats();
      store.close();
      const file = path.join(emptyRoot, 'experience.sqlite');
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const stat = dbStatObjects(db);
        const indexRow = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND name='knowledge_conclusions_recent'").get();
        scales.emptyNewStore = {
          stats,
          userVersion: db.prepare('PRAGMA user_version').get().user_version,
          mainBytes: dbBytes(file),
          dbstat: stat,
          indexBytes: stat?.knowledge_conclusions_recent ?? null,
          indexSql: indexRow?.sql ?? null,
        };
      } finally { db.close(); }
    }

    // --- 100k-scale store with 500 matching conclusions ---------------------
    const hundredRoot = copyDatabase(noiseFile, 'evo-candidate-100k-conclusions-', owned);
    {
      const store = candidate.shared.openSharedExperience(hundredRoot.root);
      try {
        for (let index = 0; index < HUNDRED_K_CONCLUSIONS; index += 1) {
          store.recordConclusion({
            experimentId: `exp-100k-${index}`, target: QUERY_TARGET, strategy: 'prewarm cache',
            strategyFingerprint: QUERY_FINGERPRINT, rootCause: `100k cause ${alphaToken(index)}`,
            failureMode: 'timeout', decision: 'no-benefit', applicability: APPLICABILITY,
            occurredAt: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
            metrics: { latencyMs: -1 },
          }, 'candidate-origin');
        }
        scales.hundredKWithConclusions = { stats: store.stats() };
      } finally { store.close(); }
      const install = timeCall(() => candidate.migration.installConclusionIndex(hundredRoot.root));
      const db = new DatabaseSync(hundredRoot.file);
      try {
        const stat = dbStatObjects(db);
        const fileBytes = dbBytes(hundredRoot.file);
        const beforeBytes = dbBytes(noiseFile);
        scales.hundredKWithConclusions = {
          ...scales.hundredKWithConclusions,
          matchingConclusions: HUNDRED_K_CONCLUSIONS,
          indexInstallMs: round4(install.wallMs),
          indexInstallCpuMs: round4(install.cpuMs),
          mainBytes: fileBytes,
          unindexedReferenceBytes: beforeBytes,
          dbstat: stat,
          indexBytes: stat?.knowledge_conclusions_recent ?? null,
          userVersion: db.prepare('PRAGMA user_version').get().user_version,
        };
      } finally { db.close(); }
    }

    // --- 10k store with 600 matching conclusions: production hit path ------
    const hitFixture = buildConclusionStore(baseLib, 10000, 600);
    owned.push(hitFixture.root);
    const hitUnindexed = copyDatabase(hitFixture.file, 'evo-candidate-hit-plain-', owned);
    const hitIndexed = copyDatabase(hitFixture.file, 'evo-candidate-hit-indexed-', owned);
    const hitInstall = timeCall(() => candidate.migration.installConclusionIndex(hitIndexed.root));
    const hitPlanBefore = (() => {
      const db = new DatabaseSync(hitUnindexed.file, { readOnly: true });
      try { return explain(db, 'instr3-literal'); } finally { db.close(); }
    })();
    const hitPlanAfter = (() => {
      const db = new DatabaseSync(hitIndexed.file, { readOnly: true });
      try { return explain(db, 'instr3-literal'); } finally { db.close(); }
    })();
    const hitBaselineStore = candidate.shared.openSharedExperience(hitUnindexed.root);
    const hitIndexedStore = candidate.shared.openSharedExperience(hitIndexed.root);
    let hitReference = null;
    const hitSamplesBefore = [];
    const hitSamplesAfter = [];
    const hitPerRound = [];
    try {
      hitReference = productionFind(hitBaselineStore);
      for (let round = 0; round < opts.rounds; round += 1) {
        const order = round % 2 === 0 ? ['before', 'after'] : ['after', 'before'];
        const roundRecord = { round, order: order.join(',') };
        for (const side of order) {
          for (let sample = 0; sample < opts.samples; sample += 1) {
            const result = side === 'before'
              ? timeCall(() => productionFind(hitBaselineStore))
              : timeCall(() => productionFind(hitIndexedStore));
            // The very first indexed sample is compared as strictly as every
            // later one; no warm-up exception skips it.
            if (stableJson(result.value) !== stableJson(hitReference)) {
              throw new Error(`indexed production hit read differs from baseline (${side}, first-or-later sample)`);
            }
            (side === 'before' ? hitSamplesBefore : hitSamplesAfter).push({ wallMs: result.wallMs, cpuMs: result.cpuMs });
          }
          roundRecord[side === 'before' ? 'beforeMedianWallMs' : 'afterMedianWallMs'] = round4(median(
            (side === 'before' ? hitSamplesBefore : hitSamplesAfter).slice(-opts.samples).map((s) => s.wallMs),
          ));
        }
        hitPerRound.push(roundRecord);
      }
    } finally {
      hitBaselineStore.close();
      hitIndexedStore.close();
    }
    const hitIndex = {
      rows: 10000,
      matchingConclusions: 600,
      resultEqualFirstAndAllSamples: true,
      considered: hitReference.considered,
      scoped: hitReference.scoped,
      truncated: hitReference.truncated,
      scopedExpected: '600 matching conclusions exceed the 500-row window',
      indexCreateMs: round4(hitInstall.wallMs),
      indexCreateCpuMs: round4(hitInstall.cpuMs),
      indexBytes: (() => {
        const db = new DatabaseSync(hitIndexed.file, { readOnly: true });
        try { return dbStatObjects(db)?.knowledge_conclusions_recent ?? null; } finally { db.close(); }
      })(),
      planBefore: hitPlanBefore,
      planAfter: hitPlanAfter,
      unindexedFileBytes: dbBytes(hitUnindexed.file),
      indexedFileBytes: dbBytes(hitIndexed.file),
      queryBefore: {
        medianWallMs: round4(median(hitSamplesBefore.map((s) => s.wallMs))),
        medianCpuMs: round4(median(hitSamplesBefore.map((s) => s.cpuMs))),
        p50WallMs: round4(quantile(hitSamplesBefore.map((s) => s.wallMs), 0.5)),
        p95WallMs: round4(quantile(hitSamplesBefore.map((s) => s.wallMs), 0.95)),
        samples: hitSamplesBefore,
      },
      queryAfter: {
        medianWallMs: round4(median(hitSamplesAfter.map((s) => s.wallMs))),
        medianCpuMs: round4(median(hitSamplesAfter.map((s) => s.cpuMs))),
        p50WallMs: round4(quantile(hitSamplesAfter.map((s) => s.wallMs), 0.5)),
        p95WallMs: round4(quantile(hitSamplesAfter.map((s) => s.wallMs), 0.95)),
        samples: hitSamplesAfter,
      },
      perRound: hitPerRound,
      medianChangePercent: percent(
        median(hitSamplesBefore.map((s) => s.wallMs)),
        median(hitSamplesAfter.map((s) => s.wallMs)),
      ),
    };

    // --- write cost: interleaved A/B rounds, one worker process per side ---
    // Each (round, side, write workload) runs in an independent child process
    // (`--max-old-space-size=4096`, 3 warm batches + 9 timed batches of 100
    // facts), so JIT/module state cannot bias one side. A is a baseline-built
    // new store (no conclusion index); B is a candidate new store (schema 2
    // ships the partial index). Order alternates every round and both sides
    // write identical logical facts.
    const latencyScript = path.join(REPO, 'scripts/benchmarks/evolution-propose-conclusion-latency.mjs');
    const runWriteWorker = (libPath, workload) => {
      const result = spawnSync(process.execPath, [
        '--max-old-space-size=4096', latencyScript, 'worker',
        '--lib', libPath, '--workload', workload,
        '--warmup', '3', '--samples', '9',
      ], { encoding: 'utf8', timeout: 900000, env: { ...process.env } });
      if (result.status !== 0) throw new Error(`write worker failed (${workload}): ${result.stderr}\n${result.stdout}`);
      return JSON.parse(result.stdout.trim().split('\n').pop());
    };
    const writeWorkloads = { failure: 'write', conclusion: 'write-conclusion' };
    const writeSamples = {
      failure: { withoutIndex: [], withIndex: [] },
      conclusion: { withoutIndex: [], withIndex: [] },
    };
    const writeRounds = [];
    for (let round = 0; round < opts.rounds; round += 1) {
      const order = round % 2 === 0 ? ['withoutIndex', 'withIndex'] : ['withIndex', 'withoutIndex'];
      const roundRecord = { round, order: order.join(',') };
      const raw = { withoutIndex: {}, withIndex: {} };
      for (const label of order) {
        const libPath = label === 'withoutIndex' ? baseLibPath : candidateLibPath;
        for (const kind of ['failure', 'conclusion']) {
          const result = runWriteWorker(libPath, writeWorkloads[kind]);
          raw[label][kind] = result;
          for (const sample of result.samples) writeSamples[kind][label].push(sample);
        }
        roundRecord[label] = {
          failure: {
            medianWallMs: round4(median(raw[label].failure.samples.map((s) => s.wallMs))),
            medianCpuMs: round4(median(raw[label].failure.samples.map((s) => s.cpuMs))),
          },
          conclusion: {
            medianWallMs: round4(median(raw[label].conclusion.samples.map((s) => s.wallMs))),
            medianCpuMs: round4(median(raw[label].conclusion.samples.map((s) => s.cpuMs))),
          },
          fingerprints: {
            failure: raw[label].failure.fingerprint,
            conclusion: raw[label].conclusion.fingerprint,
          },
          stats: {
            failure: raw[label].failure.statsAfter,
            conclusion: raw[label].conclusion.statsAfter,
          },
        };
      }
      for (const kind of ['failure', 'conclusion']) {
        if (raw.withoutIndex[kind].fingerprint !== raw.withIndex[kind].fingerprint
          || stableJson(raw.withoutIndex[kind].statsAfter) !== stableJson(raw.withIndex[kind].statsAfter)) {
          throw new Error(`write round ${round} ${kind}: logical state differs between index states`);
        }
        roundRecord[`${kind}WallChangePercent`] = percent(
          roundRecord.withoutIndex[kind].medianWallMs,
          roundRecord.withIndex[kind].medianWallMs,
        );
        roundRecord[`${kind}CpuChangePercent`] = percent(
          roundRecord.withoutIndex[kind].medianCpuMs,
          roundRecord.withIndex[kind].medianCpuMs,
        );
      }
      writeRounds.push({
        round: roundRecord.round,
        order: roundRecord.order,
        failureWallChangePercent: roundRecord.failureWallChangePercent,
        conclusionWallChangePercent: roundRecord.conclusionWallChangePercent,
        failureCpuChangePercent: roundRecord.failureCpuChangePercent,
        conclusionCpuChangePercent: roundRecord.conclusionCpuChangePercent,
        withoutIndex: roundRecord.withoutIndex,
        withIndex: roundRecord.withIndex,
      });
    }
    const opSummary = (kind) => {
      const ops = writeSamples[kind];
      const summarize = (samples) => ({
        medianWallMs: round4(median(samples.map((s) => s.wallMs))),
        p50WallMs: round4(quantile(samples.map((s) => s.wallMs), 0.5)),
        p95WallMs: round4(quantile(samples.map((s) => s.wallMs), 0.95)),
        medianCpuMs: round4(median(samples.map((s) => s.cpuMs))),
        samples: samples.length,
      });
      const without = summarize(ops.withoutIndex);
      const withIndex = summarize(ops.withIndex);
      return {
        withoutIndex: without,
        withIndex,
        medianWallChangePercent: percent(without.medianWallMs, withIndex.medianWallMs),
        p50WallChangePercent: percent(without.p50WallMs, withIndex.p50WallMs),
        p95WallChangePercent: percent(without.p95WallMs, withIndex.p95WallMs),
        medianCpuChangePercent: percent(without.medianCpuMs, withIndex.medianCpuMs),
        perRound: writeRounds.map((round) => ({
          round: round.round, order: round.order,
          withoutIndexWallMs: round.withoutIndex[kind].medianWallMs, withIndexWallMs: round.withIndex[kind].medianWallMs,
          withoutIndexCpuMs: round.withoutIndex[kind].medianCpuMs, withIndexCpuMs: round.withIndex[kind].medianCpuMs,
          wallChangePercent: round[`${kind}WallChangePercent`],
          cpuChangePercent: round[`${kind}CpuChangePercent`],
        })),
      };
    };
    const writeCost = {
      rounds: opts.rounds,
      warmupBatches: 3,
      samplesPerRound: 9,
      operationsPerSample: 100,
      perRound: writeRounds,
      failure: opSummary('failure'),
      conclusion: opSummary('conclusion'),
      pairedMedianFailureWallPercent: round4(median(writeRounds.map((r) => r.failureWallChangePercent))),
      pairedMedianConclusionWallPercent: round4(median(writeRounds.map((r) => r.conclusionWallChangePercent))),
      pairedMedianFailureCpuPercent: round4(median(writeRounds.map((r) => r.failureCpuChangePercent))),
      pairedMedianConclusionCpuPercent: round4(median(writeRounds.map((r) => r.conclusionCpuChangePercent))),
      logicalStateEqualEveryRound: true,
    };

    // --- startup: unindexed vs indexed open+stats+close --------------------
    const startupUnindexed = [];
    const startupIndexed = [];
    for (let round = 0; round < opts.rounds; round += 1) {
      const order = round % 2 === 0 ? ['plain', 'indexed'] : ['indexed', 'plain'];
      for (const side of order) {
        const root = side === 'plain' ? noiseRoot : indexedNoise.root;
        for (let sample = 0; sample < opts.samples; sample += 1) {
          const result = timeCall(() => {
            const store = candidate.shared.openSharedExperience(root);
            store.stats();
            store.close();
          });
          (side === 'plain' ? startupUnindexed : startupIndexed).push({ wallMs: result.wallMs, cpuMs: result.cpuMs });
        }
      }
    }
    const startup = {
      rows: 100000,
      openUnindexedMedianMs: round4(median(startupUnindexed.map((s) => s.wallMs))),
      openIndexedMedianMs: round4(median(startupIndexed.map((s) => s.wallMs))),
      openChangePercent: percent(
        median(startupUnindexed.map((s) => s.wallMs)),
        median(startupIndexed.map((s) => s.wallMs)),
      ),
      openUnindexedP95Ms: round4(quantile(startupUnindexed.map((s) => s.wallMs), 0.95)),
      openIndexedP95Ms: round4(quantile(startupIndexed.map((s) => s.wallMs), 0.95)),
      firstIndexBuildMs: indexedNoiseInfo.createIndexMs,
      openSamples: { unindexed: startupUnindexed, indexed: startupIndexed },
    };

    // --- semantic counterexamples for non-instr predicates ------------------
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
    // Validate the actual production findConclusions on the NUL malformed row
    // through both the unindexed and indexed store paths.
    for (const [label, sourceRoot] of [['unindexed', noiseRoot], ['indexed', indexedNoise.root]]) {
      const malRoot = copyDatabase(path.join(sourceRoot, 'experience.sqlite'), `evo-candidate-nul-${label}-`, owned);
      const db = new DatabaseSync(malRoot.file);
      db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:nul-malformed', nulBody, 999999);
      db.close();
      const store = candidate.shared.openSharedExperience(malRoot.root);
      try {
        const outcome = (() => {
          try { return { ok: true, value: productionFind(store) }; }
          catch (error) { return { ok: false, code: error?.code ?? null, message: String(error?.message ?? error) }; }
        })();
        counterexamples.embeddedNul[`productionFindOutcome_${label}`] = outcome;
        if (outcome.ok || !/E_EXPERIENCE_CORRUPT_RECORD/.test(outcome.message)) {
          throw new Error(`production findConclusions did not refuse the NUL row (${label}): ${JSON.stringify(outcome)}`);
        }
      } finally { store.close(); }
    }
    mem.close();

    const result = {
      title: 'findConclusions() candidate analysis: SQL rewrites and partial index',
      method: 'Baseline commit ' + opts.baseCommit + ' builds the fixtures; query variants alternate order for '
        + opts.rounds + ' rounds x ' + opts.samples + ' samples. Partial index install uses the candidate offline '
        + 'installer; production hit reads compare baseline and indexed stores on every sample from the first; '
        + 'write cost alternates A (baseline, unindexed) and B (candidate, indexed) for ' + opts.rounds
        + ' rounds on fresh copies; startup alternates unindexed/indexed opens. '
        + 'All roots live under os.tmpdir(); no DSH_HOME or real data is touched.',
      node: process.version, platform: process.platform + '-' + process.arch,
      baseCommit: opts.baseCommit,
      scales,
      indexedNoise: indexedNoiseInfo,
      hitIndex,
      writeCost,
      startup,
      counterexamples,
    };
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, JSON.stringify(result, null, 2) + '\n');
    }
    console.log(JSON.stringify({
      scales: Object.fromEntries(Object.entries(scales).filter(([, info]) => info.summary).map(([scale, info]) => [scale, {
        fixtureBytes: info.fixtureBytes,
        summary: Object.fromEntries(Object.entries(info.summary).map(([v, s]) => [v, { ms: s.medianWallMs, change: s.changeVsInstr3Percent }])),
      }])),
      emptyNewStore: scales.emptyNewStore,
      hundredKWithConclusions: scales.hundredKWithConclusions,
      indexedNoise: {
        createIndexMs: indexedNoiseInfo.createIndexMs,
        indexBytes: indexedNoiseInfo.indexBytes,
        missAfterMs: indexedNoiseInfo.missQueryAfter.medianWallMs,
        planAfter: indexedNoiseInfo.planAfter,
        compatibility: indexedNoiseInfo.historicalCompatibility,
      },
      hitIndex: {
        beforeMs: hitIndex.queryBefore.medianWallMs, afterMs: hitIndex.queryAfter.medianWallMs,
        changePercent: hitIndex.medianChangePercent, indexBytes: hitIndex.indexBytes,
      },
      writeCost: {
        pairedMedianFailureWallPercent: writeCost.pairedMedianFailureWallPercent,
        pairedMedianConclusionWallPercent: writeCost.pairedMedianConclusionWallPercent,
        pairedMedianFailureCpuPercent: writeCost.pairedMedianFailureCpuPercent,
        pairedMedianConclusionCpuPercent: writeCost.pairedMedianConclusionCpuPercent,
        failure: writeCost.failure,
        conclusion: writeCost.conclusion,
      },
      startup,
      counterexamples,
    }, null, 2));
  } finally {
    for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
