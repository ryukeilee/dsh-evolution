#!/usr/bin/env node
// SPEC: `evolution_propose` prior-ineffective conclusion lookup at scale.
//
// Measures the production `findConclusions()` gate and the complete
// `EvolutionOrchestrator.propose()` call on synthetic shared-experience stores
// of 1k / 10k / 100k canonical knowledge rows, plus the two read controls
// (`discover({window:500})`, `recall({problem:'read'})`), store startup and
// experience writes. A = the baseline commit (default HEAD e021cc4), B = `lib/`
// in this worktree. Each (round, side, workload) runs in an independent child
// process (`--max-old-space-size=4096`), with 3 warm calls and 9 timed samples;
// the side order alternates A,B / B,A per round.
//
// All fixtures are freshly built under os.tmpdir() with the *baseline* store
// implementation (so the measured code opens a pre-existing database it did not
// create) and are shared unchanged by both sides. Nothing here touches
// DSH_HOME, event-bridge.key or real user data. The script only removes the
// temporary roots it created itself; a caller-supplied --base-tree is never
// removed.
//
// Modes:
//   run           prepare baseline, build fixtures, run A/B, write JSON
//   differential  deep-compare baseline vs candidate over schema 1/2, edge cases
//   worker        internal: one side/workload process
//   fixture       internal: build one synthetic fixture
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const nodeRequire = createRequire(import.meta.url);
const REPO = path.resolve(import.meta.dirname, '../..');
const SELF = new URL(import.meta.url).pathname;
const BASE_COMMIT = 'e021cc4180f8c64997e9d6e3229b425550ec3bdc';
const DEFAULT_SCALES = [1000, 10000, 100000];
const DEFAULT_ROUNDS = 7;
const DEFAULT_WARMUP = 3;
const DEFAULT_SAMPLES = 9;
const QUERY_TARGET = 'tool:read';
const QUERY_FINGERPRINT = 'aaaaaaaaaaaaaaaa';
const APPLICABILITY = Object.freeze({ dsh: '0.3.0-rc.1', cordis: '1.0.0', evolution: '1.0.0' });
const RUNTIME_VERSIONS = Object.freeze({ host: '0.3.0-rc.1', cordis: '1.0.0', evolution: '1.0.0' });
const PROPOSE_STRATEGY = 'prewarm cache';
const FULL_WINDOW = 500;
const OVER_WINDOW = 600;
const SEED = 1;

// Workload table. `fixture` names the synthetic store a workload reads;
// `kind` selects how the fixture is built; `expected` asserts the propose gate.
const WORKLOADS = [
  { name: 'query-miss', family: 'query', fixture: 'noise', kind: 'noise' },
  { name: 'query-recent-hit', family: 'query', fixture: 'hit-recent', kind: 'hit-recent' },
  { name: 'query-deep-hit', family: 'query', fixture: 'hit-deep', kind: 'hit-deep' },
  { name: 'query-different-strategy', family: 'query', fixture: 'different-strategy', kind: 'different-strategy' },
  { name: 'query-full-window', family: 'query', fixture: 'full-window', kind: 'full-window' },
  { name: 'query-over-window', family: 'query', fixture: 'over-window', kind: 'over-window' },
  { name: 'discover', family: 'control', fixture: 'noise', kind: 'noise' },
  { name: 'recall', family: 'control', fixture: 'noise', kind: 'noise' },
  { name: 'startup', family: 'startup', fixture: 'noise', kind: 'noise' },
  { name: 'propose-miss', family: 'propose', fixture: 'noise', kind: 'noise', expected: { ok: true, phase: 'proposed' } },
  { name: 'propose-recent-hit', family: 'propose', fixture: 'propose-hit-recent', kind: 'propose-hit-recent', expected: { ok: false, reason: 'strategy-already-proven-ineffective' } },
  { name: 'propose-deep-hit', family: 'propose', fixture: 'propose-hit-deep', kind: 'propose-hit-deep', expected: { ok: false, reason: 'strategy-already-proven-ineffective' } },
  { name: 'propose-different-strategy', family: 'propose', fixture: 'propose-different-strategy', kind: 'propose-different-strategy', expected: { ok: true, phase: 'proposed' } },
  { name: 'propose-full-window', family: 'propose', fixture: 'propose-full-window', kind: 'propose-full-window', expected: { ok: false, reason: 'strategy-already-proven-ineffective' } },
  { name: 'propose-over-window', family: 'propose', fixture: 'propose-over-window', kind: 'propose-over-window', expected: { ok: false, reason: 'strategy-already-proven-ineffective' } },
  { name: 'write', family: 'write', fixture: null, kind: 'write' },
];
const FIXTURE_KINDS = [
  'noise', 'hit-recent', 'hit-deep', 'different-strategy', 'full-window', 'over-window',
  'propose-hit-recent', 'propose-hit-deep', 'propose-different-strategy',
  'propose-full-window', 'propose-over-window',
];

function parseArgs(argv) {
  const out = {
    mode: 'run', baseCommit: BASE_COMMIT, baseTree: null, scales: DEFAULT_SCALES.join(','),
    rounds: DEFAULT_ROUNDS, warmup: DEFAULT_WARMUP, samples: DEFAULT_SAMPLES,
    out: null, workloads: null, lib: null, workload: null, fixtureRoot: null, kind: null,
    rows: null, seed: SEED, modeArg: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (['run', 'differential', 'worker', 'fixture'].includes(arg)) { out.mode = arg; continue; }
    if (!arg.startsWith('--')) throw new Error('unexpected argument: ' + arg);
    const name = arg.slice(2);
    const value = argv[++i];
    if (value === undefined) throw new Error('missing value for ' + arg);
    if (name === 'base-commit') out.baseCommit = value;
    else if (name === 'base-tree') out.baseTree = value;
    else if (name === 'scales') out.scales = value;
    else if (name === 'rounds') out.rounds = Number(value);
    else if (name === 'warmup') out.warmup = Number(value);
    else if (name === 'samples') out.samples = Number(value);
    else if (name === 'out') out.out = value;
    else if (name === 'workloads') out.workloads = value.split(',').filter(Boolean);
    else if (name === 'lib') out.lib = value;
    else if (name === 'workload') out.workload = value;
    else if (name === 'fixture-root') out.fixtureRoot = value;
    else if (name === 'kind') out.kind = value;
    else if (name === 'rows') out.rows = Number(value);
    else if (name === 'seed') out.seed = Number(value);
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
const cpuMsSince = (start) => { const value = process.cpuUsage(start); return (value.user + value.system) / 1000; };
const dbBytes = (root) => { try { return fs.statSync(path.join(root, 'experience.sqlite')).size; } catch { return 0; } };
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
// A digit-free unique token: knowledge identity normalizes digit runs to <n>,
// so `cause-0` and `cause-1` would merge into one canonical row.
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
const stableJson = (value) => JSON.stringify(value);
const MAX_RSS_MIB = 4096;

function prepareBaseline(opts, owned) {
  if (opts.baseTree) {
    if (!fs.existsSync(opts.baseTree)) throw new Error('base tree does not exist: ' + opts.baseTree);
    return path.join(opts.baseTree, 'lib');
  }
  const dir = freshTemp('evo-conclusion-base-');
  owned.push(dir);
  const archive = spawnSync('git', ['archive', opts.baseCommit], { cwd: REPO, maxBuffer: 1 << 28 });
  if (archive.status !== 0) throw new Error('git archive failed: ' + String(archive.stderr));
  const tar = spawnSync('tar', ['-x', '-C', dir], { input: archive.stdout, maxBuffer: 1 << 28 });
  if (tar.status !== 0) throw new Error('tar failed: ' + String(tar.stderr));
  try { fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules')); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  return path.join(dir, 'lib');
}

// --- fixture writer / reader ------------------------------------------------
function fixtureConclusion(overrides = {}) {
  return {
    experimentId: overrides.experimentId,
    target: overrides.target ?? QUERY_TARGET,
    strategy: overrides.strategy ?? 'prewarm cache',
    strategyFingerprint: overrides.strategyFingerprint ?? QUERY_FINGERPRINT,
    rootCause: overrides.rootCause ?? 'seed root cause',
    failureMode: overrides.failureMode ?? 'timeout',
    decision: overrides.decision ?? 'no-benefit',
    applicability: overrides.applicability ?? APPLICABILITY,
    occurredAt: overrides.occurredAt ?? '2026-01-01T00:00:00.000Z',
    metrics: { latencyMs: -1 },
  };
}

async function buildFixtureProcess(opts) {
  const lib = opts.lib;
  const rows = opts.rows;
  const kind = opts.kind;
  const shared = await import(pathToFileURL(path.join(lib, 'shared-experience.js')).href);
  const plan = await import(pathToFileURL(path.join(lib, 'experience-plan.js')).href);
  const { openSharedExperience, experienceEventId } = shared;
  const proposeFp = kind === 'noise' ? null : plan.strategyFingerprint(QUERY_TARGET, PROPOSE_STRATEGY);
  const root = privateRoot(opts.fixtureRoot);
  const store = openSharedExperience(root);
  let conclusionCount = 0;
  const recordNoise = (count, offset = 0) => {
    for (let index = 0; index < count; index += 1) {
      store.recordFailure({
        id: experienceEventId('seed', SEED, offset + index),
        type: 'tool/error', code: 'ENOENT', target: 'tool:noise_' + (offset + index),
      });
    }
  };
  const recordConclusions = (count, fingerprint, strategy) => {
    for (let index = 0; index < count; index += 1) {
      store.recordConclusion(fixtureConclusion({
        experimentId: `exp-${kind}-${index}`,
        strategy,
        strategyFingerprint: fingerprint,
        rootCause: `${kind} cause ${alphaToken(index)}`,
        occurredAt: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
      }), 'benchmark-origin');
      conclusionCount += 1;
    }
  };
  if (kind === 'noise') {
    recordNoise(rows);
  } else if (kind === 'hit-recent') {
    recordNoise(rows - 1); recordConclusions(1, QUERY_FINGERPRINT, 'prewarm cache');
  } else if (kind === 'hit-deep') {
    recordConclusions(1, QUERY_FINGERPRINT, 'prewarm cache'); recordNoise(rows - 1);
  } else if (kind === 'different-strategy') {
    recordNoise(rows - 1); recordConclusions(1, 'bbbbbbbbbbbbbbbb', 'other strategy');
  } else if (kind === 'full-window') {
    recordNoise(rows - FULL_WINDOW); recordConclusions(FULL_WINDOW, QUERY_FINGERPRINT, 'prewarm cache');
  } else if (kind === 'over-window') {
    recordNoise(rows - OVER_WINDOW); recordConclusions(OVER_WINDOW, QUERY_FINGERPRINT, 'prewarm cache');
  } else if (kind === 'propose-hit-recent') {
    recordNoise(rows - 1); recordConclusions(1, proposeFp, PROPOSE_STRATEGY);
  } else if (kind === 'propose-hit-deep') {
    recordConclusions(1, proposeFp, PROPOSE_STRATEGY); recordNoise(rows - 1);
  } else if (kind === 'propose-different-strategy') {
    recordNoise(rows - 1);
    const other = plan.strategyFingerprint(QUERY_TARGET, 'other strategy');
    recordConclusions(1, other, 'other strategy');
  } else if (kind === 'propose-full-window') {
    recordNoise(rows - FULL_WINDOW); recordConclusions(FULL_WINDOW, proposeFp, PROPOSE_STRATEGY);
  } else if (kind === 'propose-over-window') {
    recordNoise(rows - OVER_WINDOW); recordConclusions(OVER_WINDOW, proposeFp, PROPOSE_STRATEGY);
  } else {
    throw new Error('unknown fixture kind: ' + kind);
  }
  const stats = store.stats();
  store.close();
  process.stdout.write(JSON.stringify({
    kind, rows, root, stats, conclusionCount, dbBytes: dbBytes(root), proposeFingerprint: proposeFp,
  }) + '\n');
}

// --- worker process ---------------------------------------------------------
function orchestratorContext(warnings) {
  return {
    registry: { values: () => [] },
    reflect: { props: {}, _getImpl: () => undefined },
    events: { _hooks: {} },
    tools: { schemas: () => [], register() {} },
    dynamicCordisRunner: { snapshot: () => [] },
    get: () => ({ list: () => [] }),
    logger: { debug() {}, error() {}, warn: (...args) => warnings.push(args.map(String).join(' ')) },
  };
}
function orchestratorPaths(root) {
  return {
    presetId: 'benchmark', presetDir: path.join(root, 'promotion-root'),
    pluginRoot: path.join(root, 'promotion-root', 'promoted'),
    compositionPath: path.join(root, 'promotion-root', 'promoted.cordis.yml'),
    evolutionPath: path.join(root, 'promotion-root', 'EVOLUTION.md'),
    archiveDir: path.join(root, 'promotion-root', 'archive'),
    promotionStateDir: path.join(root, 'promotion-root', 'promotion'),
    promotionLockPath: path.join(root, 'promotion-root', 'promotion.lock'),
    eventBridgePath: path.join(root, 'promotion-root', 'events.jsonl'),
    eventBridgeKey: 'd'.repeat(64),
  };
}
function stablePropose(value) {
  // experimentId and proposal.createdAt are the only wall-clock/random fields;
  // the stored fixture timestamps stay untouched and are compared byte for byte.
  const clone = structuredClone(value);
  delete clone.experimentId;
  if (clone.proposal) delete clone.proposal.createdAt;
  return clone;
}
async function proposeCall(orchestrator, exec, args) {
  const result = orchestrator.propose(args, exec);
  if (!result || typeof result !== 'object') throw new Error('propose returned no object');
  return result;
}
async function workerProcess(opts) {
  const workload = WORKLOADS.find((entry) => entry.name === opts.workload);
  if (!workload) throw new Error('unknown workload: ' + opts.workload);
  const lib = opts.lib;
  const shared = await import(pathToFileURL(path.join(lib, 'shared-experience.js')).href);
  const { openSharedExperience, experienceEventId } = shared;
  const samples = [];
  let fingerprint = null;
  let summary = null;
  let statsBefore = null;
  let statsAfter = null;
  let fixtureBytes = null;
  let openSamples = null;
  const record = (beforeCpu, wallBefore) => {
    const cpuMs = cpuMsSince(beforeCpu);
    const wallMs = performance.now() - wallBefore;
    const sample = { cpuMs: +cpuMs.toFixed(4), wallMs: +wallMs.toFixed(4), maxRssKiB: process.resourceUsage().maxRSS };
    samples.push(sample);
    return sample;
  };
  const warmCount = opts.warmup;
  const sampleCount = opts.samples;
  if (workload.family === 'startup') {
    const root = opts.fixtureRoot;
    for (let i = 0; i < warmCount; i += 1) {
      const store = openSharedExperience(root);
      store.stats();
      store.close();
    }
    openSamples = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const beforeCpu = process.cpuUsage();
      const wallBefore = performance.now();
      const store = openSharedExperience(root);
      store.stats();
      store.close();
      const sample = record(beforeCpu, wallBefore);
      openSamples.push(sample);
    }
    fixtureBytes = dbBytes(root);
    fingerprint = sha256(stableJson({ workload: workload.name }));
    process.stdout.write(JSON.stringify({
      workload: workload.name, samples, fingerprint, summary, statsBefore, statsAfter, fixtureBytes,
      openSamples,
    }) + '\n');
    return;
  }
  if (workload.family === 'write') {
    const root = privateRoot(freshTemp('evo-conclusion-write-'));
    try {
      const store = openSharedExperience(root);
      // Populate a small existing store so updates and inserts use the real
      // write transaction; the measured operations create 100 unique facts.
      for (let i = 0; i < 200; i += 1) {
        store.recordFailure({ id: experienceEventId('write-pre', SEED, i), type: 'tool/error', code: 'ENOENT', target: 'tool:pre_' + i });
      }
      // recordFailure requires 64-char hex ids; use deterministic sha256 ids.
      const doBatch = (sampleIndex) => {
        for (let i = 0; i < 100; i += 1) {
          store.recordFailure({
            id: sha256(`write:${SEED}:${sampleIndex}:${i}`),
            type: 'tool/error', code: 'ENOENT', target: 'tool:write_' + sampleIndex + '_' + i,
          });
        }
      };
      for (let i = 0; i < warmCount; i += 1) doBatch(-1 - i);
      for (let i = 0; i < sampleCount; i += 1) {
        const beforeCpu = process.cpuUsage();
        const wallBefore = performance.now();
        doBatch(i);
        record(beforeCpu, wallBefore);
      }
      statsAfter = store.stats();
      fixtureBytes = dbBytes(root);
      fingerprint = sha256(stableJson({ workload: workload.name, stats: statsAfter }));
      summary = { writesPerSample: 100, stats: statsAfter };
      store.close();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    process.stdout.write(JSON.stringify({
      workload: workload.name, samples, fingerprint, summary, statsBefore: null, statsAfter, fixtureBytes,
    }) + '\n');
    return;
  }
  if (workload.family === 'query' || workload.family === 'control') {
    const store = openSharedExperience(opts.fixtureRoot);
    try {
      statsBefore = store.stats();
      const run = () => {
        if (workload.family === 'control') {
          return workload.name === 'discover' ? store.discover({ window: 500 }) : store.recall({ problem: 'read' });
        }
        return store.findConclusions({
          target: QUERY_TARGET, strategyFingerprint: QUERY_FINGERPRINT, applicability: APPLICABILITY,
        });
      };
      for (let i = 0; i < warmCount; i += 1) run();
      let last = null;
      for (let i = 0; i < sampleCount; i += 1) {
        const beforeCpu = process.cpuUsage();
        const wallBefore = performance.now();
        const value = run();
        record(beforeCpu, wallBefore);
        if (last !== null && stableJson(last) !== stableJson(value)) throw new Error('panic: non-deterministic read result');
        last = value;
      }
      statsAfter = store.stats();
      fixtureBytes = dbBytes(opts.fixtureRoot);
      fingerprint = sha256(stableJson(last));
      summary = {
        workload: workload.name,
        scanned: last?.scanned ?? last?.count ?? null,
        considered: last?.considered ?? null,
        scoped: last?.scoped ?? null,
        truncated: last?.truncated ?? null,
        matches: Array.isArray(last?.matches) ? last.matches.length : undefined,
        records: Array.isArray(last?.records) ? last.records.length : undefined,
        bestDecision: last?.best?.decision ?? null,
      };
    } finally { store.close(); }
    process.stdout.write(JSON.stringify({
      workload: workload.name, samples, fingerprint, summary, statsBefore, statsAfter, fixtureBytes,
    }) + '\n');
    return;
  }
  if (workload.family === 'propose') {
    const orchestratorModule = await import(pathToFileURL(path.join(lib, 'orchestrator.js')).href);
    const plan = await import(pathToFileURL(path.join(lib, 'experience-plan.js')).href);
    const root = privateRoot(freshTemp('evo-conclusion-propose-'));
    const store = openSharedExperience(opts.fixtureRoot);
    try {
      statsBefore = store.stats();
      const warnings = [];
      const ctx = orchestratorContext(warnings);
      const orch = new orchestratorModule.EvolutionOrchestrator(ctx, {
        ...orchestratorPaths(root),
        sharedExperience: store,
        runtimeVersions: RUNTIME_VERSIONS,
        eventBridge: { emit: () => ({ audit: { at: '2026-01-01T00:00:00.000Z' } }) },
        promotionRuntime: {
          parse: JSON.parse,
          stringify: (rows) => JSON.stringify(rows),
          refresh: async () => {},
          verify: async () => ({ officialInclude: true, active: true }),
          health: async () => ({ componentHealth: 'active', dependenciesPresent: true }),
        },
      });
      const exec = { agent: { id: 'bench-owner' }, signal: new AbortController().signal };
      const args = {
        target: QUERY_TARGET,
        strategy: PROPOSE_STRATEGY,
        rootCause: 'cache is cold',
        why: 'repeated failure',
        impactScope: ['test'],
        successMetrics: ['successRate'],
      };
      const call = async () => {
        const result = await proposeCall(orch, exec, args);
        const expected = workload.expected;
        if (expected) {
          for (const [key, value] of Object.entries(expected)) {
            if (result[key] !== value) {
              throw new Error(`propose ${workload.name}: expected ${key}=${value}, got ${key}=${result[key]} reason=${result.reason}`);
            }
          }
        }
        return result;
      };
      for (let i = 0; i < warmCount; i += 1) await call();
      let last = null;
      for (let i = 0; i < sampleCount; i += 1) {
        const beforeCpu = process.cpuUsage();
        const wallBefore = performance.now();
        const result = await call();
        record(beforeCpu, wallBefore);
        const stable = stablePropose(result);
        if (last !== null && stableJson(last) !== stableJson(stable)) throw new Error('panic: non-deterministic propose result');
        last = stable;
      }
      statsAfter = store.stats();
      fixtureBytes = dbBytes(opts.fixtureRoot);
      fingerprint = sha256(stableJson(last));
      summary = {
        workload: workload.name,
        ok: last.ok,
        phase: last.phase,
        reason: last.reason ?? null,
        strategyFingerprint: last.strategyFingerprint ?? last.proposal?.strategyFingerprint ?? null,
        priorDecision: last.prior?.decision ?? null,
        recallCounts: last.experienceRecall?.counts ?? null,
        proposedFingerprint: plan.strategyFingerprint(QUERY_TARGET, PROPOSE_STRATEGY),
      };
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
    process.stdout.write(JSON.stringify({
      workload: workload.name, samples, fingerprint, summary, statsBefore, statsAfter, fixtureBytes,
    }) + '\n');
    return;
  }
  throw new Error('unhandled workload family: ' + workload.family);
}

function spawnWorker(lib, workload, fixtureRoot, opts) {
  const args = ['--max-old-space-size=4096', SELF, 'worker', '--lib', lib,
    '--workload', workload.name, '--warmup', String(opts.warmup), '--samples', String(opts.samples)];
  if (fixtureRoot) args.push('--fixture-root', fixtureRoot);
  const started = performance.now();
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 900000, env: { ...process.env } });
  if (result.status !== 0) throw new Error(`worker failed (${workload.name}): ${result.stderr}\n${result.stdout}`);
  const line = result.stdout.trim().split('\n').pop();
  const parsed = JSON.parse(line);
  parsed.processWallMs = +(performance.now() - started).toFixed(1);
  return parsed;
}
function buildFixture(baseLib, kind, rows) {
  const root = privateRoot(freshTemp('evo-conclusion-fixture-'));
  const result = spawnSync(process.execPath, ['--max-old-space-size=4096', SELF, 'fixture',
    '--lib', baseLib, '--kind', kind, '--rows', String(rows), '--fixture-root', root],
  { encoding: 'utf8', timeout: 900000, env: { ...process.env } });
  if (result.status !== 0) {
    fs.rmSync(root, { recursive: true, force: true });
    throw new Error(`fixture build failed (${kind}): ${result.stderr}\n${result.stdout}`);
  }
  return JSON.parse(result.stdout.trim().split('\n').pop());
}

// --- run --------------------------------------------------------------------
function summarizeWorkload(roundSamples, rounds) {
  const perWorkload = {};
  for (const workload of WORKLOADS) {
    const aSamples = [];
    const bSamples = [];
    const perRound = [];
    for (const round of roundSamples) {
      const a = round.A[workload.name];
      const b = round.B[workload.name];
      for (const sample of a.samples) aSamples.push(sample);
      for (const sample of b.samples) bSamples.push(sample);
      perRound.push({
        round: round.round, order: round.order,
        aMedianWallMs: +median(a.samples.map((s) => s.wallMs)).toFixed(4),
        bMedianWallMs: +median(b.samples.map((s) => s.wallMs)).toFixed(4),
        aMedianCpuMs: +median(a.samples.map((s) => s.cpuMs)).toFixed(4),
        bMedianCpuMs: +median(b.samples.map((s) => s.cpuMs)).toFixed(4),
        aP50WallMs: +quantile(a.samples.map((s) => s.wallMs), 0.5).toFixed(4),
        bP50WallMs: +quantile(b.samples.map((s) => s.wallMs), 0.5).toFixed(4),
        aP95WallMs: +quantile(a.samples.map((s) => s.wallMs), 0.95).toFixed(4),
        bP95WallMs: +quantile(b.samples.map((s) => s.wallMs), 0.95).toFixed(4),
      });
    }
    const aWall = aSamples.map((s) => s.wallMs);
    const bWall = bSamples.map((s) => s.wallMs);
    const aCpu = aSamples.map((s) => s.cpuMs);
    const bCpu = bSamples.map((s) => s.cpuMs);
    const aP50 = quantile(aWall, 0.5);
    const bP50 = quantile(bWall, 0.5);
    const aP95 = quantile(aWall, 0.95);
    const bP95 = quantile(bWall, 0.95);
    perWorkload[workload.name] = {
      family: workload.family,
      aP50WallMs: +aP50.toFixed(4), bP50WallMs: +bP50.toFixed(4),
      p50ChangePercent: +((bP50 - aP50) / aP50 * 100).toFixed(2),
      aP95WallMs: +aP95.toFixed(4), bP95WallMs: +bP95.toFixed(4),
      p95ChangePercent: +((bP95 - aP95) / aP95 * 100).toFixed(2),
      aMedianCpuMs: +median(aCpu).toFixed(4), bMedianCpuMs: +median(bCpu).toFixed(4),
      aMaxRssKiB: Math.max(...aSamples.map((s) => s.maxRssKiB)),
      bMaxRssKiB: Math.max(...bSamples.map((s) => s.maxRssKiB)),
      aWarmupSamples: aSamples.length, samplesPerSide: aSamples.length,
      perRound,
    };
  }
  return perWorkload;
}

async function runMode(opts) {
  const owned = [];
  const scaleList = opts.scales.split(',').map(Number);
  for (const scale of scaleList) if (!Number.isSafeInteger(scale) || scale <= 0) throw new Error('invalid scale: ' + scale);
  try {
    const baseLib = prepareBaseline(opts, owned);
    const candLib = path.join(REPO, 'lib');
    const selected = opts.workloads ? WORKLOADS.filter((w) => opts.workloads.includes(w.name)) : WORKLOADS;
    if (!selected.length) throw new Error('no workloads selected');
    const selectedKinds = [...new Set(selected.map((w) => w.kind).filter((kind) => kind !== 'write'))];
    const scales = [];
    for (const scale of scaleList) {
      const fixtures = {};
      const fixtureStart = performance.now();
      for (const kind of selectedKinds) {
        const built = buildFixture(baseLib, kind, scale);
        fixtures[kind] = built;
      }
      const fixtureMs = +(performance.now() - fixtureStart).toFixed(1);
      const roundSamples = [];
      for (let round = 0; round < opts.rounds; round += 1) {
        const order = round % 2 === 0 ? [['A', baseLib], ['B', candLib]] : [['B', candLib], ['A', baseLib]];
        const pair = { A: {}, B: {} };
        for (const [side, lib] of order) {
          for (const workload of selected) {
            const fixtureRoot = workload.fixture ? fixtures[workload.kind].root : null;
            const result = spawnWorker(lib, workload, fixtureRoot, opts);
            pair[side][workload.name] = result;
          }
        }
        // Output and store state must match byte for byte between A and B.
        for (const workload of selected) {
          const a = pair.A[workload.name];
          const b = pair.B[workload.name];
          if (a.fingerprint !== b.fingerprint) throw new Error(`round ${round} ${workload.name}: result fingerprints differ`);
          if (stableJson(a.statsBefore) !== stableJson(b.statsBefore)) throw new Error(`round ${round} ${workload.name}: statsBefore differ`);
          if (stableJson(a.statsAfter) !== stableJson(b.statsAfter)) throw new Error(`round ${round} ${workload.name}: statsAfter differ`);
          if (a.fixtureBytes !== b.fixtureBytes) throw new Error(`round ${round} ${workload.name}: fixture bytes differ`);
          if (workload.kind !== 'write' && workload.family !== 'startup') {
            const before = fixtures[workload.kind].stats;
            const after = a.statsAfter;
            if (stableJson(before) !== stableJson(after)) throw new Error(`round ${round} ${workload.name}: shared fixture mutated`);
          }
        }
        roundSamples.push({ round, order: order.map(([side]) => side).join(','), A: pair.A, B: pair.B });
      }
      scales.push({
        rows: scale,
        fixtureBuildMs: fixtureMs,
        fixtures: Object.fromEntries(Object.entries(fixtures).map(([kind, info]) => [kind, {
          kind, rows: info.rows, rootBytes: info.dbBytes, stats: info.stats, conclusionCount: info.conclusionCount,
        }])),
        rounds: roundSamples,
        summary: summarizeWorkload(roundSamples, opts.rounds),
      });
      // Keep only this scale's temp fixtures until the whole scale is measured.
      for (const built of Object.values(fixtures)) fs.rmSync(built.root, { recursive: true, force: true });
    }
    const output = {
      title: 'evolution_propose prior-ineffective conclusion lookup at scale',
      method: 'Independent child process per (round, side, workload) with --max-old-space-size=4096; '
        + opts.warmup + ' warm calls then ' + opts.samples + ' timed samples; side order alternates A,B/B,A per round. '
        + 'A = baseline commit (fixtures are built by A, so the measured code reads an existing store); B = current worktree lib. '
        + 'Shared read-only fixtures are copied nowhere: both sides read the same bytes and outputs/statistics are asserted equal per round. '
        + 'All fixtures are temporary synthetic stores under os.tmpdir(); DSH_HOME is never touched.',
      node: process.version, platform: process.platform + '-' + process.arch,
      baseCommit: opts.baseCommit, rounds: opts.rounds, warmup: opts.warmup, samples: opts.samples,
      scales,
    };
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, JSON.stringify(output, null, 2) + '\n');
    }
    const concise = scales.map((scale) => ({
      rows: scale.rows,
      fixtureBuildMs: scale.fixtureBuildMs,
      summary: Object.fromEntries(Object.entries(scale.summary).map(([name, s]) => [name, {
        aP50: s.aP50WallMs, bP50: s.bP50WallMs, p50ChangePercent: s.p50ChangePercent,
        aP95: s.aP95WallMs, bP95: s.bP95WallMs, p95ChangePercent: s.p95ChangePercent,
        aCpu: s.aMedianCpuMs, bCpu: s.bMedianCpuMs,
      }])),
    }));
    console.log(JSON.stringify({ node: output.node, platform: output.platform, baseCommit: output.baseCommit, scales: concise }, null, 2));
  } finally {
    for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// --- differential -----------------------------------------------------------
async function loadLib(lib) {
  return {
    shared: await import(pathToFileURL(path.join(lib, 'shared-experience.js')).href),
    orchestrator: await import(pathToFileURL(path.join(lib, 'orchestrator.js')).href),
    plan: await import(pathToFileURL(path.join(lib, 'experience-plan.js')).href),
  };
}
function outcomeOfCall(fn) {
  try { return { ok: true, value: fn() }; }
  catch (error) { return { ok: false, error: { name: error?.name ?? null, code: error?.code ?? null, message: String(error?.message ?? error) } }; }
}
function compareStable(label, base, cand, cases, detail = null) {
  const a = outcomeOfCall(base);
  const b = outcomeOfCall(cand);
  const equal = stableJson(a) === stableJson(b);
  const entry = {
    case: label, equal,
    outcome: a.ok ? 'value' : 'error',
    ...(a.ok ? {} : { error: a.error }),
    ...(detail ? { detail } : {}),
  };
  if (!equal) entry.diff = { base: a, candidate: b };
  cases.push(entry);
  if (!equal) throw new Error(`differential mismatch at ${label}`);
}

function sqliteSchemaState(db) {
  return {
    userVersion: db.prepare('PRAGMA user_version').get().user_version,
    master: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all()
      .map((row) => ({ type: row.type, name: row.name, tbl_name: row.tbl_name, sql: row.sql })),
    knowledgeCount: db.prepare('SELECT count(*) AS n FROM knowledge').get().n,
    eventCount: db.prepare('SELECT count(*) AS n FROM events').get().n,
  };
}
function populateDifferential(store, proposeFingerprint) {
  // Deterministic fixture used for both schema 1 and schema 2.
  const one = (overrides) => store.recordConclusion({
    experimentId: overrides.experimentId,
    target: overrides.target ?? QUERY_TARGET,
    strategy: overrides.strategy ?? 'prewarm cache',
    strategyFingerprint: overrides.strategyFingerprint ?? QUERY_FINGERPRINT,
    rootCause: overrides.rootCause ?? 'cause',
    failureMode: overrides.failureMode ?? 'timeout',
    decision: overrides.decision ?? 'no-benefit',
    applicability: overrides.applicability ?? APPLICABILITY,
    occurredAt: overrides.occurredAt ?? '2026-01-01T00:00:00.000Z',
    metrics: overrides.metrics ?? { latencyMs: -1 },
  }, 'differential-origin');
  // Same identity adopted then corrected, plus a historical no-benefit deep in
  // history, a different strategy, an unknown-version record and a normalized
  // target form.
  one({ experimentId: 'exp-adopt', decision: 'adopted', occurredAt: '2026-01-01T00:00:01.000Z' });
  one({ experimentId: 'exp-correct', decision: 'no-benefit', occurredAt: '2026-01-01T00:00:02.000Z' });
  one({ experimentId: 'exp-old-version', decision: 'regression', applicability: { dsh: '0.2.0-rc.1', cordis: '0.9.0', evolution: '0.2.0' }, occurredAt: '2026-01-01T00:00:03.000Z' });
  one({ experimentId: 'exp-unknown', decision: 'no-benefit', applicability: { dsh: '1.0.0', cordis: 'unknown', evolution: '1.0.0' }, rootCause: 'unknown-cause', occurredAt: '2026-01-01T00:00:04.000Z' });
  one({ experimentId: 'exp-other-strategy', decision: 'regression', strategy: 'other strategy', strategyFingerprint: 'bbbbbbbbbbbbbbbb', rootCause: 'other-cause', occurredAt: '2026-01-01T00:00:05.000Z' });
  one({ experimentId: 'exp-normalized', target: 'tool:probe_healthcheck', strategy: 'probe', strategyFingerprint: 'cccccccccccccccc', rootCause: 'probe-cause', decision: 'regression', occurredAt: '2026-01-01T00:00:06.000Z' });
  one({ experimentId: 'exp-neutral-wrap', decision: 'insufficient-evidence', occurredAt: '2026-01-01T00:00:07.000Z' });
  one({
    experimentId: 'exp-propose-match', strategy: PROPOSE_STRATEGY, strategyFingerprint: proposeFingerprint,
    rootCause: 'propose-match-cause', decision: 'no-benefit', occurredAt: '2026-01-01T00:00:08.000Z',
  });
  // Additional scoped conclusions (distinct root causes) so a small window is
  // genuinely filled and truncated.
  for (let i = 0; i < 12; i += 1) {
    one({ experimentId: 'exp-fill-' + i, rootCause: 'fill-cause-' + alphaToken(i), decision: 'no-benefit', occurredAt: '2026-01-01T00:00:08.000Z' });
  }
  // Same-scope failures newer than the historical negative conclusion.
  for (let i = 0; i < 20; i += 1) {
    store.recordFailure({ id: sha256('diff-same-scope:' + i), type: 'tool/error', code: 'ENOENT', target: QUERY_TARGET });
  }
  // Unrelated newer rows so the window can be filled and a deep conclusion must
  // stay visible beyond a global window.
  for (let i = 0; i < 40; i += 1) {
    store.recordFailure({ id: sha256('diff-noise:' + i), type: 'tool/error', code: 'ENOENT', target: 'tool:noise_' + i });
  }
}
function requireS(name) { return nodeRequire(name); }

async function differentialMode(opts) {
  const owned = [];
  try {
    const baseLib = prepareBaseline(opts, owned);
    const candLib = path.join(REPO, 'lib');
    const A = await loadLib(baseLib);
    const B = await loadLib(candLib);
    const frozen = await import(pathToFileURL(path.join(REPO, 'scripts/benchmarks/shared-experience-v1-baseline.mjs')).href);
    const cases = [];
    const schemaChecks = [];
    const roots = { A2: null, B2: null, A1: null, B1: null };
    const createRoot = (prefix) => { const root = privateRoot(freshTemp(prefix)); owned.push(root); return root; };

    // Schema 2: build with baseline, then each side opens a fresh copy of the
    // same bytes so neither side's open can influence the other's snapshot.
    const proposeFp = A.plan.strategyFingerprint(QUERY_TARGET, PROPOSE_STRATEGY);
    const seed2 = createRoot('evo-diff-seed2-');
    { const store = A.shared.openSharedExperience(seed2); populateDifferential(store, proposeFp); store.close(); }
    const seed1 = createRoot('evo-diff-seed1-');
    { const store = frozen.openSharedExperienceV1Baseline(seed1); store.close(); }
    { const store = A.shared.openSharedExperience(seed1); populateDifferential(store, proposeFp); store.close(); }

    const copyRoot = (source, prefix) => {
      const root = createRoot(prefix);
      const src = path.join(source, 'experience.sqlite');
      // checkpoint/close already happened; copy the main database file only.
      fs.copyFileSync(src, path.join(root, 'experience.sqlite'));
      fs.chmodSync(path.join(root, 'experience.sqlite'), 0o600);
      return root;
    };

    const queryMatrix = [
      ['all-target', (store) => store.findConclusions({ target: QUERY_TARGET })],
      ['fingerprint', (store) => store.findConclusions({ target: QUERY_TARGET, strategyFingerprint: QUERY_FINGERPRINT })],
      ['versions', (store) => store.findConclusions({ target: QUERY_TARGET, strategyFingerprint: QUERY_FINGERPRINT, applicability: APPLICABILITY })],
      ['unknown-version-read', (store) => store.findConclusions({ target: QUERY_TARGET, strategyFingerprint: QUERY_FINGERPRINT, applicability: { dsh: '1.0.0', cordis: 'unknown', evolution: '1.0.0' } })],
      ['different-version-read', (store) => store.findConclusions({ target: QUERY_TARGET, strategyFingerprint: QUERY_FINGERPRINT, applicability: { dsh: '0.2.0-rc.1', cordis: '0.9.0', evolution: '0.2.0' } })],
      ['different-strategy', (store) => store.findConclusions({ target: QUERY_TARGET, strategyFingerprint: 'bbbbbbbbbbbbbbbb', applicability: APPLICABILITY })],
      ['normalized-target', (store) => store.findConclusions({ target: 'tool probe healthcheck' })],
      ['window-1', (store) => store.findConclusions({ target: QUERY_TARGET, window: 1 })],
      ['window-2', (store) => store.findConclusions({ target: QUERY_TARGET, window: 2 })],
      ['window-500', (store) => store.findConclusions({ target: QUERY_TARGET, window: 500 })],
      ['window-0-default', (store) => store.findConclusions({ target: QUERY_TARGET, window: 0 })],
      ['window-negative-default', (store) => store.findConclusions({ target: QUERY_TARGET, window: -1 })],
      ['window-string-default', (store) => store.findConclusions({ target: QUERY_TARGET, window: 'abc' })],
      ['window-clamped', (store) => store.findConclusions({ target: QUERY_TARGET, window: 5000 })],
      ['discover', (store) => store.discover({ window: 500 })],
      ['discover-window-1', (store) => store.discover({ window: 1 })],
      ['recall', (store) => store.recall({ problem: 'read' })],
      ['invalid-target', (store) => store.findConclusions({ target: '' })],
      ['invalid-fingerprint', (store) => store.findConclusions({ target: QUERY_TARGET, strategyFingerprint: 'zz' })],
    ];

    for (const schema of [2, 1]) {
      const seed = schema === 2 ? seed2 : seed1;
      const aRoot = copyRoot(seed, `evo-diff-a${schema}-`);
      const bRoot = copyRoot(seed, `evo-diff-b${schema}-`);
      const aStoreForState = A.shared.openSharedExperience(aRoot);
      const bStoreForState = B.shared.openSharedExperience(bRoot);
      try {
        const beforeA = (() => { const db = new (requireS('node:sqlite').DatabaseSync)(path.join(aRoot, 'experience.sqlite'), { readOnly: true }); try { return sqliteSchemaState(db); } finally { db.close(); } })();
        for (const [label, query] of queryMatrix) {
          compareStable(`schema${schema}:${label}`, () => query(aStoreForState), () => query(bStoreForState), cases);
        }
        // Closed-store refusal.
        compareStable(`schema${schema}:invalid-input`, () => aStoreForState.findConclusions(), () => bStoreForState.findConclusions(), cases);
        // Schema and row set must not change from any read call.
        const afterA = (() => { const db = new (requireS('node:sqlite').DatabaseSync)(path.join(aRoot, 'experience.sqlite'), { readOnly: true }); try { return sqliteSchemaState(db); } finally { db.close(); } })();
        const afterB = (() => { const db = new (requireS('node:sqlite').DatabaseSync)(path.join(bRoot, 'experience.sqlite'), { readOnly: true }); try { return sqliteSchemaState(db); } finally { db.close(); } })();
        schemaChecks.push({
          schema, equal: stableJson(beforeA) === stableJson(afterA) && stableJson(beforeA) === stableJson(afterB),
          userVersion: beforeA.userVersion, masterCount: beforeA.master.length,
          knowledgeCount: beforeA.knowledgeCount, eventCount: beforeA.eventCount,
          changedByReads: stableJson(beforeA) !== stableJson(afterA),
        });
        if (!schemaChecks[schemaChecks.length - 1].equal) throw new Error(`schema${schema}: read changed the database schema/rows`);
      } finally { aStoreForState.close(); bStoreForState.close(); }
    }

    // Malformed records: mutate copies directly and compare the full answer or
    // error from both implementations.
    const malformedCases = [
      ['malformed:invalid-json-marker', (db) => {
        const row = db.prepare('SELECT key, body FROM knowledge WHERE body LIKE ? LIMIT 1').get('%experiment-conclusion%');
        db.prepare('UPDATE knowledge SET body=? WHERE key=?').run(row.body.slice(0, -1), row.key);
      }],
      ['malformed:valid-json-bad-strategy', (db) => {
        db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:malformed-bad-strategy',
          JSON.stringify({ scope: 'tool read', issueType: 'experiment-conclusion', strategy: 'not-json "fingerprint":"aaaaaaaaaaaaaaaa"', lastStatus: 'no-benefit' }), 9001);
      }],
      ['malformed:escaped-marker-in-value', (db) => {
        db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:malformed-escaped',
          JSON.stringify({ scope: 'tool read', issueType: 'ordinary', semanticFact: 'x"scope":"tool read"', strategy: null }), 9002);
      }],
      ['malformed:out-of-order-markers', (db) => {
        db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:malformed-order',
          `{"issueType":"ordinary","note":"x","strategy":"{\\"kind\\":\\"cordis-plugin\\",\\"fingerprint\\":\\"${QUERY_FINGERPRINT}\\"}","scope":"tool read"}`.replace('"issueType":"ordinary"', '"issueType":"experiment-conclusion"'), 9003);
      }],
      ['malformed:embedded-nul', (db) => {
        db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:malformed-nul',
          `{"scope":"tool read","issueType":"experiment-conclusion","strategy":"{}"}\u0000tail`, 9004);
      }],
      ['malformed:blob-body', (db) => {
        db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:malformed-blob',
          Buffer.from(JSON.stringify({ scope: 'tool read', issueType: 'experiment-conclusion', strategy: '{}' })), 9005);
      }],
    ];
    for (const [label, mutate] of malformedCases) {
      const seed = schemaSeedMalformed(seed2, A, label, mutate, createRoot);
      const aRoot = copyRoot(seed, 'evo-diff-mal-a-');
      const bRoot = copyRoot(seed, 'evo-diff-mal-b-');
      const aStore = A.shared.openSharedExperience(aRoot);
      const bStore = B.shared.openSharedExperience(bRoot);
      try {
        const queries = [
          ['find', (store) => store.findConclusions({ target: QUERY_TARGET, strategyFingerprint: QUERY_FINGERPRINT, applicability: APPLICABILITY })],
          ['discover', (store) => store.discover({ window: 500 })],
        ];
        for (const [qname, query] of queries) {
          compareStable(`${label}:${qname}`, () => query(aStore), () => query(bStore), cases);
        }
      } finally { aStore.close(); bStore.close(); }
    }

    // Full propose gate on both schemas: blocked same-strategy and allowed
    // different-strategy / different-version cases.
    for (const schema of [2, 1]) {
      const seed = schema === 2 ? seed2 : seed1;
      const results = {};
      for (const [side, lib] of [['A', A], ['B', B]]) {
        const root = copyRoot(seed, `evo-diff-propose-${side}${schema}-`);
        const store = lib.shared.openSharedExperience(root);
        const orchRoot = createRoot(`evo-diff-propose-orch-${side}${schema}-`);
        try {
          const ctx = orchestratorContext([]);
          const orch = new lib.orchestrator.EvolutionOrchestrator(ctx, {
            ...orchestratorPaths(orchRoot),
            sharedExperience: store,
            runtimeVersions: RUNTIME_VERSIONS,
            eventBridge: { emit: () => ({ audit: { at: '2026-01-01T00:00:00.000Z' } }) },
            promotionRuntime: {
              parse: JSON.parse, stringify: (rows) => JSON.stringify(rows), refresh: async () => {},
              verify: async () => ({ officialInclude: true, active: true }),
              health: async () => ({ componentHealth: 'active', dependenciesPresent: true }),
            },
          });
          const exec = { agent: { id: 'diff-owner' }, signal: new AbortController().signal };
          const baseArgs = { target: QUERY_TARGET, strategy: PROPOSE_STRATEGY, rootCause: 'cache is cold', why: 'repeat', impactScope: ['test'], successMetrics: ['successRate'] };
          const blocked = stablePropose(orch.propose(baseArgs, exec));
          const other = stablePropose(orch.propose({ ...baseArgs, strategy: 'other strategy' }, exec));
          results[side] = {
            blocked,
            other,
            blockedReason: blocked.reason,
            otherOk: other.ok,
          };
        } finally { store.close(); }
      }
      const blockedEqual = stableJson(results.A) === stableJson(results.B);
      cases.push({
        case: `schema${schema}:propose-gate`, equal: blockedEqual, outcome: 'value',
        detail: {
          blockedReason: results.A.blockedReason,
          otherOk: results.A.otherOk,
          blockedPriorDecision: results.A.blocked?.prior?.decision ?? null,
        },
      });
      if (!blockedEqual) throw new Error(`schema${schema}: propose gate differs`);
      if (results.A.blockedReason !== 'strategy-already-proven-ineffective') {
        throw new Error(`schema${schema}: expected strategy-already-proven-ineffective, got ${results.A.blockedReason}`);
      }
      if (results.A.otherOk !== true) throw new Error(`schema${schema}: unrelated strategy must still be allowed`);
    }

    // Deterministic write equivalence (fake clock) on fresh schema-2 stores.
    const writeRoots = { A: createRoot('evo-diff-write-a-'), B: createRoot('evo-diff-write-b-') };
    const fakeClock = frozen.installFakeClock();
    const writeResults = {};
    try {
      for (const [side, lib] of [['A', A], ['B', B]]) {
        const store = lib.shared.openSharedExperience(writeRoots[side]);
        const out = [];
        try {
          for (let i = 0; i < 20; i += 1) {
            fakeClock.set(frozen.verificationBaseMs + i * 1000);
            out.push(store.recordFailure({ id: sha256('write-eq:' + i), type: 'tool/error', code: 'ENOENT', target: 'tool:write_' + (i % 4) }));
            out.push(store.recordConclusion(fixtureConclusion({ experimentId: 'write-exp-' + i, decision: i % 2 ? 'no-benefit' : 'adopted', occurredAt: '2026-02-01T00:00:00.000Z' }), 'diff-origin'));
          }
          out.push(store.stats());
        } finally { store.close(); }
        const db = new (requireS('node:sqlite').DatabaseSync)(path.join(writeRoots[side], 'experience.sqlite'), { readOnly: true });
        try {
          writeResults[side] = {
            out,
            events: db.prepare('SELECT id, digest FROM events ORDER BY id').all()
              .map((row) => ({ id: typeof row.id === 'string' ? row.id : Buffer.from(row.id).toString('hex'), digest: typeof row.digest === 'string' ? row.digest : Buffer.from(row.digest).toString('hex') })),
            knowledge: db.prepare('SELECT key, body FROM knowledge ORDER BY key').all().map((row) => ({ key: row.key, body: row.body })),
          };
        } finally { db.close(); }
      }
    } finally { fakeClock.restore(); }
    const writeEqual = stableJson(writeResults.A) === stableJson(writeResults.B);
    cases.push({ case: 'write-equivalence', equal: writeEqual, outcome: 'value', detail: { writes: writeResults.A.out.length - 1 } });
    if (!writeEqual) throw new Error('write equivalence differs');

    const failed = cases.filter((entry) => !entry.equal);
    const output = {
      title: 'Differential equivalence: baseline vs candidate conclusion query/propose path',
      method: 'Deep-compare complete return values and errors for findConclusions/discover/recall, propose gate results, schema state and deterministic writes on isolated schema 1 and schema 2 temporary stores. '
        + 'Malformed rows are injected into copies of the baseline-built fixture; no real data or DSH_HOME is touched.',
      node: process.version, platform: process.platform + '-' + process.arch,
      baseCommit: opts.baseCommit,
      cases,
      schemaChecks,
      summary: { total: cases.length, equal: cases.filter((entry) => entry.equal).length, failed: failed.length },
    };
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, JSON.stringify(output, null, 2) + '\n');
    }
    console.log(JSON.stringify({ summary: output.summary, schemaChecks }, null, 2));
    if (failed.length) process.exitCode = 1;
  } finally {
    for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true });
  }
}

function schemaSeedMalformed(seed2, A, label, mutate, createRoot) {
  const root = createRoot('evo-diff-mal-seed-');
  fs.copyFileSync(path.join(seed2, 'experience.sqlite'), path.join(root, 'experience.sqlite'));
  fs.chmodSync(path.join(root, 'experience.sqlite'), 0o600);
  const store = A.shared.openSharedExperience(root);
  store.close();
  // Direct SQL on the copied database; close the connection before returning.
  const { DatabaseSync } = requireS('node:sqlite');
  const db = new DatabaseSync(path.join(root, 'experience.sqlite'));
  try { mutate(db); } finally { db.close(); }
  return root;
}

// --- entry ------------------------------------------------------------------
const opts = parseArgs(process.argv.slice(2));
if (opts.mode === 'worker') {
  await workerProcess(opts);
} else if (opts.mode === 'fixture') {
  await buildFixtureProcess(opts);
} else if (opts.mode === 'differential') {
  await differentialMode(opts);
} else {
  await runMode(opts);
}
