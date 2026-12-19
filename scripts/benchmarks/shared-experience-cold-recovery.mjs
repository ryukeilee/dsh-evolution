#!/usr/bin/env node
// SPEC: cold-target recovery lookup in the shared experience store.
//
// Measures the complete five-success tools/result collector path on synthetic
// shared-experience stores of 100 / 10k / 100k canonical knowledge rows, plus
// the explicit recovery-write path, failure writes, ordinary open and the
// already-open subsequent success. A = baseline commit #170 (default
// 7b6225295f1d281af830ebccc413936980971a84) on its unindexed fixture; B = the
// current worktree `lib/` on a byte copy with the two additive tool-scope
// indexes installed through the documented explicit offline entry. Each
// (round, side, workload) runs in an independent child process with
// --max-old-space-size=4096; A/B order alternates every round. No warmup is
// discarded: fresh-process first access, the first sample in an open process
// and the first round are reported separately from the full sample set.
//
// All fixtures are temporary synthetic stores under os.tmpdir(); DSH_HOME,
// event-bridge.key and real user data are never touched. Temporary roots this
// script creates are removed in finally; a caller-supplied --base-tree is
// never removed.
//
// Modes:
//   run           build fixtures, run paired A/B workloads, write JSON/JSONL
//   differential  deep-compare baseline vs candidate across edge cases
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
const { DatabaseSync } = nodeRequire('node:sqlite');
const REPO = path.resolve(import.meta.dirname, '../..');
const SELF = new URL(import.meta.url).pathname;
const BASE_COMMIT = '7b6225295f1d281af830ebccc413936980971a84';
const DEFAULT_SCALES = [100, 10000, 100000];
const DEFAULT_ROUNDS = 5;
const DEFAULT_SAMPLES = 6;
const FIXED_TIME = '2026-01-01T00:00:00.000Z';
const FIXED_EPOCH_MS = Date.parse(FIXED_TIME);
const FIXTURE_KINDS = ['all-failure', 'mixed', 'hotspot', 'sparse-hit'];
const SEED = 1;

const WORKLOADS = [
  { name: 'collector-five-open-all-failure', family: 'collector', mode: 'five', kind: 'all-failure' },
  { name: 'collector-five-open-mixed', family: 'collector', mode: 'five', kind: 'mixed' },
  { name: 'collector-five-open-hotspot', family: 'collector', mode: 'five', kind: 'hotspot' },
  { name: 'collector-five-open-sparse-hit', family: 'collector', mode: 'five', kind: 'sparse-hit' },
  { name: 'collector-five-cold-all-failure', family: 'collector', mode: 'five', coldProcess: true, kind: 'all-failure' },
  { name: 'collector-five-cold-mixed', family: 'collector', mode: 'five', coldProcess: true, kind: 'mixed' },
  { name: 'collector-five-cold-hotspot', family: 'collector', mode: 'five', coldProcess: true, kind: 'hotspot' },
  { name: 'collector-five-cold-sparse-hit', family: 'collector', mode: 'five', coldProcess: true, kind: 'sparse-hit' },
  { name: 'collector-sixth-open-all-failure', family: 'collector', mode: 'sixth', kind: 'all-failure' },
  { name: 'collector-sixth-open-sparse-hit', family: 'collector', mode: 'sixth', kind: 'sparse-hit' },
  { name: 'open-all-failure', family: 'open', kind: 'all-failure' },
  { name: 'write-failure-all-failure', family: 'write-failure', kind: 'all-failure' },
  { name: 'write-recovery-sparse-hit', family: 'write-recovery', kind: 'sparse-hit' },
];

function parseArgs(argv) {
  const out = {
    mode: 'run', baseCommit: BASE_COMMIT, baseTree: null, scales: DEFAULT_SCALES.join(','),
    rounds: DEFAULT_ROUNDS, samples: DEFAULT_SAMPLES,
    out: null, samplesOut: null, workloads: null, workload: null, lib: null,
    fixtureRoot: null, kind: null, rows: null, targetCount: null, sampleIndex: null, round: null,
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
    else if (name === 'samples') out.samples = Number(value);
    else if (name === 'out') out.out = value;
    else if (name === 'samples-out') out.samplesOut = value;
    else if (name === 'workloads') out.workloads = value.split(',').filter(Boolean);
    else if (name === 'lib') out.lib = value;
    else if (name === 'workload') out.workload = value;
    else if (name === 'fixture-root') out.fixtureRoot = value;
    else if (name === 'kind') out.kind = value;
    else if (name === 'rows') out.rows = Number(value);
    else if (name === 'target-count') out.targetCount = Number(value);
    else if (name === 'sample-index') out.sampleIndex = Number(value);
    else if (name === 'round') out.round = Number(value);
    else throw new Error('unknown option: ' + arg);
  }
  return out;
}

const freshTemp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const privateRoot = (root) => {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o700);
  return root;
};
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
const stableJson = (value) => JSON.stringify(value);
// A digit-free unique token: knowledge identity normalizes digit runs to <n>.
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
const fixtureEventId = (kind, revision) => sha256(`fixture-event:${kind}:${SEED}:${revision}`);
const round4 = (value) => +value.toFixed(4);
const round2 = (value) => +value.toFixed(2);

function prepareBaseline(opts, owned) {
  if (opts.baseTree) {
    if (!fs.existsSync(opts.baseTree)) throw new Error('base tree does not exist: ' + opts.baseTree);
    return path.join(opts.baseTree, 'lib');
  }
  const dir = freshTemp('evo-recovery-base-');
  owned.push(dir);
  const archive = spawnSync('git', ['archive', opts.baseCommit], { cwd: REPO, maxBuffer: 1 << 28 });
  if (archive.status !== 0) throw new Error('git archive failed: ' + String(archive.stderr));
  const tar = spawnSync('tar', ['-x', '-C', dir], { input: archive.stdout, maxBuffer: 1 << 28 });
  if (tar.status !== 0) throw new Error('tar failed: ' + String(tar.stderr));
  try { fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(dir, 'node_modules')); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return path.join(dir, 'lib');
}

function targetToolName(kind, sampleIndex) {
  if (kind === 'hotspot') return `hot_${alphaToken(sampleIndex)}`;
  if (kind === 'sparse-hit') return `sparse_${alphaToken(sampleIndex)}`;
  return `missing_${alphaToken(sampleIndex)}`;
}
function targetRecord(kind, sampleIndex) {
  return `tool:${targetToolName(kind, sampleIndex)}`;
}
function copyFixtureRoot(sourceRoot, prefix, owned) {
  const root = privateRoot(freshTemp(prefix));
  owned.push(root);
  fs.copyFileSync(path.join(sourceRoot, 'experience.sqlite'), path.join(root, 'experience.sqlite'));
  fs.chmodSync(path.join(root, 'experience.sqlite'), 0o600);
  return root;
}

// --- fixture writer ---------------------------------------------------------
async function fixtureProcess(opts) {
  const lib = opts.lib;
  const rows = opts.rows;
  const kind = opts.kind;
  const targetCount = opts.targetCount;
  const shared = await import(pathToFileURL(path.join(lib, 'shared-experience.js')).href);
  const knowledge = await import(pathToFileURL(path.join(lib, 'dockyard-domain', 'knowledge.js')).href);
  const root = privateRoot(opts.fixtureRoot);
  const store = shared.openSharedExperience(root);
  const tid = (name) => sha256(`template:${name}`);
  store.recordFailure({ id: tid('fail-action'), type: 'tool/error', code: 'CODE_RUN_FAILED', target: 'tool:template_fail_a' });
  store.recordFailure({ id: tid('fail-generic'), type: 'tool/error', code: null, target: 'tool:template_fail_g' });
  store.recordFailure({ id: tid('fail-caller'), type: 'tool/error', code: 'INVALID_ARGS', target: 'tool:template_fail_c' });
  store.recordFailure({ id: tid('fail-agent'), type: 'agent/error', code: 'CODE_RUN_FAILED', target: 'agent' });
  store.recordToolRecovery({ id: tid('recovery'), target: 'tool:template_recovery' });
  store.recordDegradation({ id: tid('degradation'), target: 'tool:template_read', kind: 'line-truncated', recoveryTool: 'bash', recoveryCalls: 1 });
  store.recordConclusion({
    experimentId: 'template-exp', target: 'plugin:template_cache', strategy: 'template strategy',
    strategyFingerprint: '0123456789abcdef', rootCause: 'template cause', failureMode: 'timeout',
    decision: 'no-benefit', applicability: { dsh: '0.3.0-rc.1', cordis: '1.0.0', evolution: '1.0.0' },
    occurredAt: FIXED_TIME,
  }, 'benchmark-origin');
  store.close();
  const file = path.join(root, 'experience.sqlite');
  const db = new DatabaseSync(file);
  const templateRows = db.prepare('SELECT body FROM knowledge ORDER BY revision').all().map(row => JSON.parse(row.body));
  const templates = {
    actionable: templateRows.find(body => body.issueType === 'tool failure' && /code run failure/.test(String(body.semanticFact))),
    generic: templateRows.find(body => body.issueType === 'tool failure' && String(body.semanticFact) === 'official operation failure host operation failure'),
    caller: templateRows.find(body => body.issueType === 'tool failure' && /invalid args/.test(String(body.semanticFact))),
    recovery: templateRows.find(body => body.issueType === 'tool recovery'),
    degradation: templateRows.find(body => body.issueType === 'tool degradation'),
    conclusion: templateRows.find(body => body.issueType === 'experiment-conclusion'),
    agent: templateRows.find(body => body.scope === 'agent'),
  };
  for (const [name, template] of Object.entries(templates)) {
    if (!template) throw new Error(`fixture template missing: ${name}`);
  }
  const scopeCache = new Map();
  const scopeOf = (target) => {
    if (!scopeCache.has(target)) {
      scopeCache.set(target,
        knowledge.normalizeKnowledgeEvent({ type: 'tool/error', componentId: target }, { sourceCollection: 'observations' })?.dimensions?.scope ?? target);
    }
    return scopeCache.get(target);
  };
  const specs = [];
  if (kind === 'all-failure') {
    for (let i = 0; i < rows; i += 1) specs.push({ template: templates.actionable, scope: scopeOf(`tool:noise_${alphaToken(i)}`) });
  } else if (kind === 'mixed') {
    for (let i = 0; i < rows; i += 1) {
      const bucket = i % 10;
      const token = alphaToken(i);
      if (bucket <= 3) specs.push({ template: templates.actionable, scope: scopeOf(`tool:mix_${token}`) });
      else if (bucket === 4) specs.push({ template: templates.generic, scope: scopeOf(`tool:mix_${token}`) });
      else if (bucket === 5) specs.push({ template: templates.caller, scope: scopeOf(`tool:mix_${token}`) });
      else if (bucket <= 7) specs.push({ template: templates.conclusion, scope: scopeOf(`plugin:mix_${token}`) });
      else if (bucket === 8) specs.push({ template: templates.recovery, scope: scopeOf(`tool:mix_recovery_${token}`) });
      else specs.push({ template: templates.degradation, scope: scopeOf(`tool:mix_degradation_${token}`) });
    }
  } else if (kind === 'hotspot' || kind === 'sparse-hit') {
    const targetNames = Array.from({ length: targetCount }, (_, i) => targetToolName(kind, i));
    if (kind === 'hotspot') {
      const perScope = Math.max(3, Math.floor(rows * 0.2 / targetCount));
      const hotspotRows = perScope * targetCount;
      if (hotspotRows > rows) throw new Error(`hotspot fixture needs ${hotspotRows} rows but only ${rows} requested`);
      for (const name of targetNames) {
        const scope = scopeOf(`tool:${name}`);
        for (let j = 0; j < perScope - 2; j += 1) specs.push({ template: templates.actionable, scope });
        specs.push({ template: templates.generic, scope });
        specs.push({ template: templates.caller, scope });
      }
      for (let i = 0; i < rows - hotspotRows; i += 1) {
        specs.push({ template: templates.actionable, scope: scopeOf(`tool:hotspot_noise_${alphaToken(i)}`) });
      }
    } else {
      if (targetCount > rows) throw new Error(`sparse fixture needs ${targetCount} rows but only ${rows} requested`);
      for (const name of targetNames) specs.push({ template: templates.actionable, scope: scopeOf(`tool:${name}`) });
      for (let i = 0; i < rows - targetCount; i += 1) {
        specs.push({ template: templates.actionable, scope: scopeOf(`tool:sparse_noise_${alphaToken(i)}`) });
      }
    }
  } else {
    throw new Error('unknown fixture kind: ' + kind);
  }
  if (specs.length !== rows) throw new Error(`fixture ${kind}: generated ${specs.length} specs for ${rows} rows`);
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM events; DELETE FROM knowledge; UPDATE clock SET value=0;');
    const insertEvent = db.prepare('INSERT INTO events VALUES (?,?)');
    const insertKnowledge = db.prepare('INSERT INTO knowledge VALUES (?,?,?)');
    for (let i = 0; i < specs.length; i += 1) {
      const revision = i + 1;
      const spec = specs[i];
      const eventId = fixtureEventId(kind, revision);
      const key = `knowledge:${sha256(`fixture-knowledge:${kind}:${SEED}:${revision}`).slice(0, 32)}`;
      const body = {
        ...spec.template,
        id: key,
        knowledgeKey: key,
        scope: spec.scope,
        firstSeen: FIXED_TIME,
        lastSeen: FIXED_TIME,
        updatedAt: FIXED_TIME,
        eventIds: [eventId],
      };
      insertEvent.run(Buffer.from(eventId, 'hex'), Buffer.from(sha256(`fixture-digest:${kind}:${SEED}:${revision}`), 'hex'));
      insertKnowledge.run(key, JSON.stringify(body), revision);
    }
    db.exec(`UPDATE clock SET value=${rows};`);
    db.exec('COMMIT');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may be gone */ }
    throw error;
  } finally { db.close(); }
  const stats = (() => {
    const verify = openSharedExperienceRoot(shared, root);
    try { return verify.stats(); } finally { verify.close(); }
  })();
  process.stdout.write(JSON.stringify({
    kind, rows, root, targetCount, stats, fixtureBytes: dbBytes(root),
  }) + '\n');
}

function openSharedExperienceRoot(shared, root) {
  return shared.openSharedExperience(root);
}

// --- worker process ---------------------------------------------------------
async function openCollectorContexts(lib, fixtureRoot) {
  const { Context } = await import('@deepseek-ai/cordis');
  const collector = await import(pathToFileURL(path.join(lib, 'experience-collector.js')).href);
  const homeRoot = freshTemp('evo-recovery-home-');
  const contexts = [];
  for (let index = 0; index < 2; index += 1) {
    const app = new Context();
    app.provide('tools', { register() {} });
    const home = path.join(homeRoot, `home-${index}`);
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const fiber = app.plugin(collector.apply, { dshHome: home, experienceRoot: fixtureRoot });
    await fiber.await();
    contexts.push({ app, fiber, store: app.get('evolutionExperience').store });
  }
  return {
    contexts,
    async cleanup() {
      for (const item of contexts) { try { await item.fiber.dispose(); } catch { /* best effort */ } }
      fs.rmSync(homeRoot, { recursive: true, force: true });
    },
  };
}

function emitSuccess(app, agent, toolName, callId) {
  app.emit('tools/result', { agent, name: toolName, callId }, { isError: false });
}

async function workerProcess(opts) {
  const workload = WORKLOADS.find(entry => entry.name === opts.workload);
  if (!workload) throw new Error('unknown workload: ' + opts.workload);
  const lib = opts.lib;
  const shared = await import(pathToFileURL(path.join(lib, 'shared-experience.js')).href);
  const round = opts.round ?? 0;
  const coldProcess = workload.coldProcess === true;
  const sampleBase = coldProcess ? opts.sampleIndex : (opts.round ?? 0) * opts.samples;
  const sampleCount = coldProcess ? 1 : opts.samples;
  const samples = [];
  let statsBefore = null;
  let statsAfter = null;
  let fixtureBytes = dbBytes(opts.fixtureRoot);

  const recordSample = (beforeCpu, wallBefore, extra = {}) => {
    const cpuMs = cpuMsSince(beforeCpu);
    const wallMs = performance.now() - wallBefore;
    return {
      wallMs: round4(wallMs), cpuMs: round4(cpuMs),
      maxRssKiB: process.resourceUsage().maxRSS, ...extra,
    };
  };

  if (workload.family === 'open') {
    for (let i = 0; i < sampleCount; i += 1) {
      const beforeCpu = process.cpuUsage();
      const wallBefore = performance.now();
      const store = shared.openSharedExperience(opts.fixtureRoot);
      const stats = store.stats();
      store.close();
      samples.push(recordSample(beforeCpu, wallBefore, {
        sample: i, globalSample: sampleBase + i, processFresh: false, coldProcess: false,
        firstInProcess: i === 0, stats,
      }));
    }
    const verify = shared.openSharedExperience(opts.fixtureRoot);
    try { statsBefore = verify.stats(); statsAfter = statsBefore; } finally { verify.close(); }
    fixtureBytes = dbBytes(opts.fixtureRoot);
    process.stdout.write(JSON.stringify({
      workload: workload.name, round, coldProcess, sampleBase, samples, statsBefore, statsAfter, fixtureBytes,
    }) + '\n');
    return;
  }

  if (workload.family === 'write-failure' || workload.family === 'write-recovery') {
    const store = shared.openSharedExperience(opts.fixtureRoot);
    try {
      statsBefore = store.stats();
      for (let i = 0; i < sampleCount; i += 1) {
        const globalSample = sampleBase + i;
        const beforeCpu = process.cpuUsage();
        const wallBefore = performance.now();
        let extra = {};
        if (workload.family === 'write-failure') {
          const target = `tool:bench_write_${alphaToken(globalSample)}`;
          const result = store.recordFailure({
            id: sha256(`bench-write:${round}:${globalSample}`), type: 'tool/error', code: 'CODE_RUN_FAILED', target,
          });
          extra = { recoveryWritten: false, committed: result?.committed === true };
        } else {
          // Each sparse target is recovered once across the whole paired run;
          // its fixture failure is the target-indexed oldest sparse row.
          const target = targetRecord('sparse-hit', globalSample);
          const expectedFailureId = fixtureEventId('sparse-hit', globalSample + 1);
          const result = store.recordToolRecovery({
            id: sha256(`bench-recovery:${round}:${globalSample}`), target, expectedFailureId,
          });
          extra = { committed: result?.committed === true, stale: result?.stale === true, recoveryWritten: result?.committed === true };
        }
        samples.push(recordSample(beforeCpu, wallBefore, {
          sample: i, globalSample, processFresh: false, coldProcess: false, firstInProcess: i === 0, ...extra,
        }));
      }
      statsAfter = store.stats();
    } finally { store.close(); }
    fixtureBytes = dbBytes(opts.fixtureRoot);
    process.stdout.write(JSON.stringify({
      workload: workload.name, round, coldProcess, sampleBase, samples, statsBefore, statsAfter, fixtureBytes,
    }) + '\n');
    return;
  }

  if (workload.family !== 'collector') throw new Error('unhandled workload family: ' + workload.family);
  const mounted = await openCollectorContexts(lib, opts.fixtureRoot);
  try {
    const { contexts } = mounted;
    statsBefore = contexts[0].store.stats();
    const expectedRecoveryWrite = workload.mode === 'five'
      && (workload.kind === 'hotspot' || workload.kind === 'sparse-hit');
    for (let i = 0; i < sampleCount; i += 1) {
      const globalSample = sampleBase + i;
      const toolName = targetToolName(workload.kind, globalSample);
      const context = contexts[globalSample % 2];
      const agent = { id: `bench-agent-${globalSample}` };
      if (workload.mode === 'five') {
        const beforeCpu = process.cpuUsage();
        const wallBefore = performance.now();
        const eventMs = [];
        for (let event = 0; event < 5; event += 1) {
          const eventStart = performance.now();
          emitSuccess(context.app, agent, toolName, `bench-${globalSample}-${event}`);
          eventMs.push(round4(performance.now() - eventStart));
        }
        samples.push(recordSample(beforeCpu, wallBefore, {
          sample: i, globalSample, processFresh: coldProcess, coldProcess,
          firstInProcess: coldProcess || i === 0, eventMs,
          fifthEventMs: eventMs[4], recoveryWritten: expectedRecoveryWrite,
          context: globalSample % 2,
        }));
      } else {
        // Setup five clean successes on this target, then time the sixth
        // success of the same target (no lookup/write should repeat).
        for (let event = 0; event < 5; event += 1) {
          emitSuccess(context.app, agent, toolName, `bench-${globalSample}-setup-${event}`);
        }
        const beforeCpu = process.cpuUsage();
        const wallBefore = performance.now();
        emitSuccess(context.app, agent, toolName, `bench-${globalSample}-sixth`);
        samples.push(recordSample(beforeCpu, wallBefore, {
          sample: i, globalSample, processFresh: false, coldProcess: false,
          firstInProcess: i === 0, recoveryWritten: false, context: globalSample % 2,
        }));
      }
    }
    statsAfter = contexts[0].store.stats();
  } finally { await mounted.cleanup(); }
  fixtureBytes = dbBytes(opts.fixtureRoot);
  process.stdout.write(JSON.stringify({
    workload: workload.name, round, coldProcess, sampleBase, samples, statsBefore, statsAfter, fixtureBytes,
  }) + '\n');
}

function spawnWorker({ lib, workload, fixtureRoot, opts, round, sampleBase, sampleIndex, samples }) {
  const args = ['--max-old-space-size=4096', SELF, 'worker', '--lib', lib,
    '--workload', workload.name, '--round', String(round), '--samples', String(samples)];
  if (fixtureRoot) args.push('--fixture-root', fixtureRoot);
  if (sampleIndex !== undefined && sampleIndex !== null) args.push('--sample-index', String(sampleIndex));
  void sampleBase;
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 900000, env: { ...process.env } });
  if (result.status !== 0) throw new Error(`worker failed (${workload.name}): ${result.stderr}\n${result.stdout}`);
  const line = result.stdout.trim().split('\n').pop();
  return JSON.parse(line);
}

function buildFixture(baseLib, kind, rows, targetCount, owned) {
  const root = privateRoot(freshTemp('evo-recovery-fixture-'));
  owned.push(root);
  const result = spawnSync(process.execPath, ['--max-old-space-size=4096', SELF, 'fixture',
    '--lib', baseLib, '--kind', kind, '--rows', String(rows), '--target-count', String(targetCount),
    '--fixture-root', root],
  { encoding: 'utf8', timeout: 900000, env: { ...process.env } });
  if (result.status !== 0) throw new Error(`fixture build failed (${kind}): ${result.stderr}\n${result.stdout}`);
  return JSON.parse(result.stdout.trim().split('\n').pop());
}

// --- summary ----------------------------------------------------------------
function summarizeSamples(samples) {
  if (!samples.length) return null;
  const wall = samples.map(sample => sample.wallMs);
  const cpu = samples.map(sample => sample.cpuMs);
  const fifth = samples.map(sample => sample.fifthEventMs).filter(Number.isFinite);
  return {
    samples: samples.length,
    p50WallMs: round4(quantile(wall, 0.5)),
    p95WallMs: round4(quantile(wall, 0.95)),
    medianCpuMs: round4(median(cpu)),
    minWallMs: round4(Math.min(...wall)),
    maxWallMs: round4(Math.max(...wall)),
    maxRssKiB: Math.max(...samples.map(sample => sample.maxRssKiB)),
    ...(fifth.length ? {
      p50FifthEventMs: round4(quantile(fifth, 0.5)),
      p95FifthEventMs: round4(quantile(fifth, 0.95)),
    } : {}),
    recoveryWrites: samples.filter(sample => sample.recoveryWritten === true).length,
  };
}

function compareStats(a, b) {
  if (!a || !b) return null;
  const a50 = a.p50WallMs; const b50 = b.p50WallMs;
  const a95 = a.p95WallMs; const b95 = b.p95WallMs;
  return {
    aP50WindowMs: a50, bP50WindowMs: b50,
    p50Speedup: b50 > 0 ? +(a50 / b50).toFixed(2) : null,
    p50ChangePercent: a50 > 0 ? round2((b50 - a50) / a50 * 100) : null,
    aP95WindowMs: a95, bP95WindowMs: b95,
    p95Speedup: b95 > 0 ? +(a95 / b95).toFixed(2) : null,
    p95ChangePercent: a95 > 0 ? round2((b95 - a95) / a95 * 100) : null,
    aMedianCpuMs: a.medianCpuMs, bMedianCpuMs: b.medianCpuMs,
    aRecoveryWrites: a.recoveryWrites, bRecoveryWrites: b.recoveryWrites,
    ...(a.p50FifthEventMs !== undefined && b.p50FifthEventMs !== undefined ? {
      aP50FifthEventMs: a.p50FifthEventMs, bP50FifthEventMs: b.p50FifthEventMs,
      fifthP50Speedup: b.p50FifthEventMs > 0 ? +(a.p50FifthEventMs / b.p50FifthEventMs).toFixed(2) : null,
      aP95FifthEventMs: a.p95FifthEventMs, bP95FifthEventMs: b.p95FifthEventMs,
      fifthP95Speedup: b.p95FifthEventMs > 0 ? +(a.p95FifthEventMs / b.p95FifthEventMs).toFixed(2) : null,
    } : {}),
  };
}

function summarizeWorkload(sideRounds) {
  const sideSamples = { A: [], B: [] };
  const firstRoundSamples = { A: [], B: [] };
  const firstInProcessSamples = { A: [], B: [] };
  const perRound = [];
  for (const round of sideRounds) {
    for (const side of ['A', 'B']) {
      for (const sample of round.sides[side]?.samples ?? []) {
        const enriched = { ...sample, round: round.round };
        sideSamples[side].push(enriched);
        if (round.round === 0) firstRoundSamples[side].push(enriched);
        if (sample.firstInProcess === true) firstInProcessSamples[side].push(enriched);
      }
    }
    const a = summarizeSamples(round.sides.A?.samples ?? []);
    const b = summarizeSamples(round.sides.B?.samples ?? []);
    perRound.push({
      round: round.round, order: round.order,
      A: a, B: b,
      p50Speedup: a && b && b.p50WallMs > 0 ? +(a.p50WallMs / b.p50WallMs).toFixed(2) : null,
      p95Speedup: a && b && b.p95WallMs > 0 ? +(a.p95WallMs / b.p95WallMs).toFixed(2) : null,
    });
  }
  const a = summarizeSamples(sideSamples.A);
  const b = summarizeSamples(sideSamples.B);
  const pairedP50 = perRound.map(round => round.p50Speedup).filter(value => Number.isFinite(value));
  const pairedP95 = perRound.map(round => round.p95Speedup).filter(value => Number.isFinite(value));
  return {
    A: a, B: b,
    comparison: compareStats(a, b),
    pairedMedianP50Speedup: pairedP50.length ? +median(pairedP50).toFixed(2) : null,
    pairedMedianP95Speedup: pairedP95.length ? +median(pairedP95).toFixed(2) : null,
    firstRound: {
      A: summarizeSamples(firstRoundSamples.A), B: summarizeSamples(firstRoundSamples.B),
      comparison: compareStats(summarizeSamples(firstRoundSamples.A), summarizeSamples(firstRoundSamples.B)),
    },
    firstInProcess: {
      A: summarizeSamples(firstInProcessSamples.A), B: summarizeSamples(firstInProcessSamples.B),
      comparison: compareStats(summarizeSamples(firstInProcessSamples.A), summarizeSamples(firstInProcessSamples.B)),
    },
    perRound,
  };
}

function candidateIdentity() {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' });
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' });
  return {
    head: head.status === 0 ? head.stdout.trim() : null,
    dirty: status.status === 0 ? status.stdout.trim().length > 0 : null,
  };
}

// --- run --------------------------------------------------------------------
const MUTATING_WORKLOADS = new Set([
  'collector-five-open-hotspot', 'collector-five-cold-hotspot',
  'collector-five-open-sparse-hit', 'collector-five-cold-sparse-hit',
  'collector-sixth-open-sparse-hit', 'write-failure-all-failure', 'write-recovery-sparse-hit',
]);

async function runMode(opts) {
  const owned = [];
  const scaleList = opts.scales.split(',').map(Number);
  for (const scale of scaleList) if (!Number.isSafeInteger(scale) || scale <= 0) throw new Error('invalid scale: ' + scale);
  if (!Number.isSafeInteger(opts.rounds) || opts.rounds <= 0) throw new Error('invalid rounds');
  if (!Number.isSafeInteger(opts.samples) || opts.samples <= 0) throw new Error('invalid samples');
  const targetCount = opts.rounds * opts.samples;
  if (targetCount * 3 > Math.min(...scaleList)) {
    throw new Error(`scales must be at least 3 * rounds * samples (${targetCount * 3}) for the hotspot fixture`);
  }
  try {
    const baseLib = prepareBaseline(opts, owned);
    const candLib = path.join(REPO, 'lib');
    const candMigration = await import(pathToFileURL(path.join(candLib, 'shared-experience-migration.js')).href);
    const selected = opts.workloads ? WORKLOADS.filter(entry => opts.workloads.includes(entry.name)) : WORKLOADS;
    if (!selected.length) throw new Error('no workloads selected');
    const selectedKinds = [...new Set(selected.map(entry => entry.kind))];
    const scales = [];
    const sampleRows = [];
    for (const scale of scaleList) {
      const fixtures = {};
      const fixtureStart = performance.now();
      for (const kind of selectedKinds) {
        const built = buildFixture(baseLib, kind, scale, targetCount, owned);
        const indexedRoot = copyFixtureRoot(built.root, 'evo-recovery-indexed-', owned);
        const beforeInstallBytes = dbBytes(indexedRoot);
        const beforeCpu = process.cpuUsage();
        const installStart = performance.now();
        const installReport = candMigration.installToolScopeIndexes(indexedRoot);
        const indexInstallMs = round4(performance.now() - installStart);
        const indexInstallCpuMs = round4(cpuMsSince(beforeCpu));
        if (!installReport.installed || !installReport.indexPresent) {
          throw new Error(`fixture ${kind}: candidate tool-scope indexes were not installed`);
        }
        fixtures[kind] = {
          ...built, indexedRoot,
          indexed: {
            beforeInstallBytes, afterInstallBytes: dbBytes(indexedRoot),
            indexInstallMs, indexInstallCpuMs,
            indexBytes: installReport.indexBytes,
            userVersion: installReport.userVersionAfter,
          },
        };
      }
      const fixtureBuildMs = round2(performance.now() - fixtureStart);
      const workloadResults = {};
      for (const workload of selected) {
        const sideRounds = [];
        const sideFixtures = {};
        for (const side of ['A', 'B']) {
          const fixture = fixtures[workload.kind];
          const baseRoot = side === 'B' ? fixture.indexedRoot : fixture.root;
          if (MUTATING_WORKLOADS.has(workload.name)) {
            sideFixtures[side] = { root: copyFixtureRoot(baseRoot, `evo-recovery-work-${side}-`, owned), owned: true };
          } else {
            sideFixtures[side] = { root: baseRoot, owned: false };
          }
        }
        for (let round = 0; round < opts.rounds; round += 1) {
          const orderNames = round % 2 === 0 ? ['A', 'B'] : ['B', 'A'];
          const pair = { A: null, B: null };
          for (const side of orderNames) {
            const lib = side === 'A' ? baseLib : candLib;
            const fixtureRoot = sideFixtures[side].root;
            if (workload.family === 'collector' && workload.coldProcess === true) {
              const samples = [];
              let statsBefore = null; let statsAfter = null; let fixtureBytes = null;
              for (let local = 0; local < opts.samples; local += 1) {
                const sampleIndex = round * opts.samples + local;
                const result = spawnWorker({ lib, workload, fixtureRoot, opts, round, sampleIndex, samples: 1 });
                const sample = result.samples[0];
                samples.push({ ...sample, sample: local });
                if (local === 0) statsBefore = result.statsBefore;
                statsAfter = result.statsAfter;
                fixtureBytes = result.fixtureBytes;
              }
              pair[side] = { samples, statsBefore, statsAfter, fixtureBytes };
            } else {
              pair[side] = spawnWorker({
                lib, workload, fixtureRoot, opts, round, sampleBase: round * opts.samples, samples: opts.samples,
              });
            }
          }
          for (const side of ['A', 'B']) {
            const result = pair[side];
            if (!result) continue;
            for (const sample of result.samples) {
              sampleRows.push({
                scale, rows: scale, kind: workload.kind, workload: workload.name,
                family: workload.family, round, order: orderNames.join(','), side, ...sample,
                fixtureBytes: result.fixtureBytes,
              });
            }
          }
          // The indexed copy differs only by additive indexes: logical stats
          // and write counts must match between A and B.
          if (stableJson(pair.A?.statsBefore) !== stableJson(pair.B?.statsBefore)
            || stableJson(pair.A?.statsAfter) !== stableJson(pair.B?.statsAfter)) {
            throw new Error(`${workload.name} round ${round}: A/B logical stats differ: `
              + `${stableJson(pair.A?.statsBefore)} -> ${stableJson(pair.A?.statsAfter)} vs `
              + `${stableJson(pair.B?.statsBefore)} -> ${stableJson(pair.B?.statsAfter)}`);
          }
          sideRounds.push({ round, order: orderNames.join(','), sides: pair });
        }
        workloadResults[workload.name] = {
          family: workload.family, kind: workload.kind,
          coldProcess: workload.coldProcess === true,
          ...summarizeWorkload(sideRounds),
        };
        if (sideFixtures.A.owned) { fs.rmSync(sideFixtures.A.root, { recursive: true, force: true }); owned.splice(owned.indexOf(sideFixtures.A.root), 1); }
        if (sideFixtures.B.owned) { fs.rmSync(sideFixtures.B.root, { recursive: true, force: true }); owned.splice(owned.indexOf(sideFixtures.B.root), 1); }
      }
      scales.push({
        rows: scale, fixtureBuildMs,
        fixtures: Object.fromEntries(Object.entries(fixtures).map(([kind, info]) => [kind, {
          kind, rows: info.rows, stats: info.stats, targetCount: info.targetCount,
          fixtureBytes: info.fixtureBytes,
          indexed: info.indexed,
          indexDeltaBytes: info.indexed.afterInstallBytes - info.fixtureBytes,
        }])),
        workloads: workloadResults,
      });
      for (const fixture of Object.values(fixtures)) {
        fs.rmSync(fixture.root, { recursive: true, force: true });
        fs.rmSync(fixture.indexedRoot, { recursive: true, force: true });
        for (const root of [fixture.root, fixture.indexedRoot]) {
          const at = owned.indexOf(root);
          if (at >= 0) owned.splice(at, 1);
        }
      }
    }
    const identity = candidateIdentity();
    const output = {
      title: 'shared-experience cold-target recovery lookup at scale',
      method: 'Independent child process per (round, side, workload) with --max-old-space-size=4096; '
        + 'A = baseline #170 lib on a baseline-built unindexed fixture; B = current worktree lib on a byte copy with the '
        + 'tool-scope indexes installed through the candidate explicit offline installer (install time measured separately). '
        + 'Collector workloads mount two real Cordis Contexts with separate SQLite connections on the same temporary store and '
        + 'alternate contexts per sample; each sample uses a new target. Cold workloads use one fresh child process per sample. '
        + 'No warmup samples are discarded; first round and first sample per process are reported separately. '
        + 'All fixtures are synthetic temporary stores under os.tmpdir(); DSH_HOME is never touched.',
      node: process.version, platform: process.platform + '-' + process.arch,
      baseCommit: opts.baseCommit, candidate: identity,
      rounds: opts.rounds, samples: opts.samples, samplesPerSide: opts.rounds * opts.samples, targetCount,
      scales,
    };
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, JSON.stringify(output, null, 2) + '\n');
    }
    if (opts.samplesOut) {
      fs.mkdirSync(path.dirname(path.resolve(opts.samplesOut)), { recursive: true });
      fs.writeFileSync(opts.samplesOut, sampleRows.map(row => JSON.stringify(row)).join('\n') + '\n');
    }
    const concise = scales.map(scale => ({
      rows: scale.rows,
      fixtureBuildMs: scale.fixtureBuildMs,
      fixtures: Object.fromEntries(Object.entries(scale.fixtures).map(([kind, info]) => [kind, {
        fixtureBytes: info.fixtureBytes, indexDeltaBytes: info.indexDeltaBytes,
        indexBytes: info.indexed.indexBytes, indexInstallMs: info.indexed.indexInstallMs,
      }])),
      workloads: Object.fromEntries(Object.entries(scale.workloads).map(([name, value]) => [name, {
        aP50: value.A?.p50WallMs, bP50: value.B?.p50WallMs,
        p50Speedup: value.comparison?.p50Speedup,
        aP95: value.A?.p95WallMs, bP95: value.B?.p95WallMs,
        p95Speedup: value.comparison?.p95Speedup,
        samplesPerSide: value.A?.samples,
        firstRoundP50Speedup: value.firstRound.comparison?.p50Speedup,
        firstInProcessP50Speedup: value.firstInProcess.comparison?.p50Speedup,
        ...(value.A?.p50FifthEventMs !== undefined ? {
          aP50FifthEventMs: value.A.p50FifthEventMs, bP50FifthEventMs: value.B.p50FifthEventMs,
          fifthP50Speedup: value.comparison?.fifthP50Speedup,
        } : {}),
      }])),
    }));
    console.log(JSON.stringify({
      node: output.node, platform: output.platform, baseCommit: output.baseCommit,
      candidate: output.candidate, rounds: output.rounds, samples: output.samples, scales: concise,
    }, null, 2));
  } finally {
    for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// --- differential -----------------------------------------------------------
async function loadLib(lib) {
  return {
    shared: await import(pathToFileURL(path.join(lib, 'shared-experience.js')).href),
    plan: await import(pathToFileURL(path.join(lib, 'experience-plan.js')).href),
    collector: await import(pathToFileURL(path.join(lib, 'experience-collector.js')).href),
  };
}
function outcomeOf(fn) {
  try { return { ok: true, value: fn() }; }
  catch (error) {
    return { ok: false, error: { name: error?.name ?? null, code: error?.code ?? null, message: String(error?.message ?? error) } };
  }
}
function assertEqualCase(cases, label, baseFn, candFn, normalize = value => value) {
  const a = outcomeOf(baseFn);
  const b = outcomeOf(candFn);
  const equal = stableJson(normalize(a)) === stableJson(normalize(b));
  const entry = { case: label, equal, outcome: a.ok ? 'value' : 'error', ...(a.ok ? {} : { error: a.error }) };
  if (!equal) entry.diff = { base: normalize(a), candidate: normalize(b) };
  cases.push(entry);
  if (!equal) throw new Error(`differential mismatch at ${label}: ${JSON.stringify(entry.diff).slice(0, 2000)}`);
}
function normalizeError(outcome) {
  if (outcome.ok) return outcome;
  return { ...outcome, error: { name: outcome.error.name, message: outcome.error.message } };
}
function stripVolatile(value) {
  if (Array.isArray(value)) return value.map(stripVolatile);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (['eventIds', 'lastSeen', 'firstSeen', 'updatedAt', 'latestEventId', 'resolvedFailureId', 'evidenceCount',
      'recentEvidence', 'recoveryRefs', 'sourceRefs', 'sourceCounts', 'trend', 'effectStats', 'effects',
      'createdAt', 'occurredAt', 'id', 'knowledgeKey'].includes(key)) continue;
    out[key] = stripVolatile(item);
  }
  return out;
}
function planSummary(plan) {
  return {
    selected: plan.selected ? { problemKey: plan.selected.problemKey, occurrences: plan.selected.occurrences } : null,
    candidates: (plan.candidates ?? []).map(row => ({
      problemKey: row.problemKey, occurrences: row.occurrences, failureCount: row.failureCount,
      successCount: row.successCount, score: row.score,
    })),
    rejected: (plan.rejected ?? []).map(row => ({ problemKey: row.problemKey, reason: row.reason, occurrences: row.occurrences })),
  };
}

async function differentialMode(opts) {
  const owned = [];
  const cases = [];
  try {
    const baseLib = prepareBaseline(opts, owned);
    const candLib = path.join(REPO, 'lib');
    const A = await loadLib(baseLib);
    const B = await loadLib(candLib);
    const migration = await import(pathToFileURL(path.join(candLib, 'shared-experience-migration.js')).href);
    const v1 = await import(pathToFileURL(path.join(REPO, 'scripts', 'benchmarks', 'shared-experience-v1-baseline.mjs')).href);
    const targetCount = 4;
    const fixtureRows = 160;
    const fixtureRoots = {};
    for (const kind of FIXTURE_KINDS) fixtureRoots[kind] = buildFixture(baseLib, kind, fixtureRows, targetCount, owned);
    const copyRoot = (source, prefix) => copyFixtureRoot(source, prefix, owned);
    const openStores = (root) => ({
      A: A.shared.openSharedExperience(root), B: B.shared.openSharedExperience(root),
    });
    for (const kind of FIXTURE_KINDS) {
      const source = fixtureRoots[kind].root;
      const aRoot = copyRoot(source, `evo-diff-a-${kind}-`);
      const b0Root = copyRoot(source, `evo-diff-b0-${kind}-`);
      const bRoot = copyRoot(source, `evo-diff-b-${kind}-`);
      const install = migration.installToolScopeIndexes(bRoot);
      if (!install.installed) throw new Error(`differential ${kind}: index install failed`);
      const stores = openStores(aRoot);
      const b0 = B.shared.openSharedExperience(b0Root);
      const bi = B.shared.openSharedExperience(bRoot);
      try {
        const targets = new Set([
          'tool:missing_target', targetRecord(kind, 0), targetRecord(kind, 1),
          `tool:noise_${alphaToken(0)}`, `tool:sparse_noise_${alphaToken(0)}`,
        ]);
        for (const target of targets) {
          assertEqualCase(cases, `${kind}:latest:${target}`,
            () => stores.A.latestToolFailure(target), () => stores.B.latestToolFailure(target));
          assertEqualCase(cases, `${kind}:indexed-latest:${target}`,
            () => stores.A.latestToolFailure(target), () => bi.latestToolFailure(target));
          assertEqualCase(cases, `${kind}:unindexed-control-latest:${target}`,
            () => stores.A.latestToolFailure(target), () => b0.latestToolFailure(target));
        }
        assertEqualCase(cases, `${kind}:discover`,
          () => stores.A.discover({ window: 500 }), () => bi.discover({ window: 500 }),
          value => value.ok ? { ...value, value: { ...value.value, records: value.value.records.map(stripVolatile) } } : value);
        assertEqualCase(cases, `${kind}:recall`,
          () => stores.A.recall({ problem: 'read' }), () => bi.recall({ problem: 'read' }),
          value => value.ok ? { ...value, value: { ...value.value, records: (value.value.records ?? []).map(stripVolatile) } } : value);
        const planFor = (lib, store) => {
          const mod = lib === 'A' ? A : B;
          return planSummary(mod.plan.planEvolutionCandidates({ knowledge: store.discover().records, failureMemory: [] }, { now: FIXED_EPOCH_MS }));
        };
        assertEqualCase(cases, `${kind}:plan`,
          () => planFor('A', stores.A), () => planFor('B', bi));
        const writeRoots = { A: copyRoot(aRoot, 'evo-diff-write-a-'), B: copyRoot(bRoot, 'evo-diff-write-b-') };
        const writeStores = { A: A.shared.openSharedExperience(writeRoots.A), B: B.shared.openSharedExperience(writeRoots.B) };
        try {
          const writeTarget = kind === 'hotspot' || kind === 'sparse-hit' ? targetRecord(kind, 0) : 'tool:diff_write';
          const failureId = A.shared.experienceEventId('diff-failure', kind);
          const recoveryId = A.shared.experienceEventId('diff-recovery', kind);
          const clock = v1.installFakeClock();
          try {
            const before = {};
            for (const side of ['A', 'B']) {
              const store = writeStores[side];
              before[side] = {
                failure: store.recordFailure({ id: failureId, type: 'tool/error', code: 'CODE_RUN_FAILED', target: writeTarget }),
                latest: store.latestToolFailure(writeTarget),
              };
            }
            assertEqualCase(cases, `${kind}:write-failure`,
              () => before.A.failure, () => before.B.failure);
            assertEqualCase(cases, `${kind}:write-latest`,
              () => before.A.latest, () => before.B.latest);
            const staleExpected = A.shared.experienceEventId('diff-newer-failure', kind);
            const newer = {};
            for (const side of ['A', 'B']) {
              newer[side] = writeStores[side].recordFailure({
                id: staleExpected, type: 'tool/error', code: 'CODE_RUN_FAILED', target: writeTarget,
              });
            }
            assertEqualCase(cases, `${kind}:newer-failure`,
              () => newer.A, () => newer.B);
            const recovery = {};
            for (const side of ['A', 'B']) {
              recovery[side] = writeStores[side].recordToolRecovery({
                id: recoveryId, target: writeTarget, expectedFailureId: staleExpected,
              });
            }
            assertEqualCase(cases, `${kind}:guarded-recovery`,
              () => recovery.A, () => recovery.B, outcome => outcome.ok ? { ...outcome, value: stripVolatile(outcome.value) } : outcome);
            const after = {};
            for (const side of ['A', 'B']) {
              after[side] = {
                stats: writeStores[side].stats(),
                latest: writeStores[side].latestToolFailure(writeTarget),
                records: writeStores[side].discover().records.map(stripVolatile),
                plan: planSummary((side === 'A' ? A : B).plan.planEvolutionCandidates({
                  knowledge: writeStores[side].discover().records, failureMemory: [],
                }, { now: FIXED_EPOCH_MS })),
              };
            }
            assertEqualCase(cases, `${kind}:write-stats`, () => after.A.stats, () => after.B.stats);
            assertEqualCase(cases, `${kind}:write-after-latest`, () => after.A.latest, () => after.B.latest);
            assertEqualCase(cases, `${kind}:write-records`, () => after.A.records, () => after.B.records);
            assertEqualCase(cases, `${kind}:write-plan`, () => after.A.plan, () => after.B.plan);
          } finally {
            clock.restore();
            for (const store of Object.values(writeStores)) { try { store.close(); } catch { /* closed */ } }
          }
        } finally {
          for (const root of Object.values(writeRoots)) fs.rmSync(root, { recursive: true, force: true });
        }
      } finally { stores.A.close(); stores.B.close(); b0.close(); bi.close(); }
    }
    // Irregular/malformed rows must take the original scan path identically.
    {
      const source = fixtureRoots['all-failure'].root;
      const aRoot = copyRoot(source, 'evo-diff-malformed-a-');
      const bRoot = copyRoot(source, 'evo-diff-malformed-b-');
      migration.installToolScopeIndexes(bRoot);
      const db = new DatabaseSync(path.join(aRoot, 'experience.sqlite'));
      const otherDb = new DatabaseSync(path.join(bRoot, 'experience.sqlite'));
      const insertSql = 'INSERT INTO knowledge VALUES (?,?,?)';
      const inserts = [
        ['knowledge:pretty', `{ "issueType": "tool failure", "scope": "tool pretty", "lastSeen": "${FIXED_TIME}", "eventIds": ["${'a'.repeat(64)}"] }`],
        ['knowledge:duplicate', `{"issueType":"tool failure","scope":"tool write","scope":"tool dup","lastSeen":"${FIXED_TIME}","eventIds":["${'b'.repeat(64)}"]}`],
        ['knowledge:nested', JSON.stringify({ issueType: 'other', lastSeen: FIXED_TIME, eventIds: ['c'.repeat(64)], nested: { issueType: 'tool failure', scope: 'tool nested' } })],
        ['knowledge:malformed', '{"issueType":"tool failure","scope":"tool malformed",'],
        ['knowledge:blob', Buffer.from(JSON.stringify({ issueType: 'tool failure', scope: 'tool blob', lastSeen: FIXED_TIME, eventIds: ['d'.repeat(64)] }))],
      ];
      for (const [key, body] of inserts) {
        db.prepare(insertSql).run(key, body, 9000 + inserts.findIndex(row => row[0] === key));
        otherDb.prepare(insertSql).run(key, body, 9000 + inserts.findIndex(row => row[0] === key));
      }
      db.close(); otherDb.close();
      const A2 = A.shared.openSharedExperience(aRoot);
      const B2 = B.shared.openSharedExperience(bRoot);
      try {
        for (const target of ['tool:read', 'tool pretty', 'tool write', 'tool dup', 'tool nested', 'tool malformed', 'tool blob']) {
          assertEqualCase(cases, `malformed:latest:${target}`,
            () => A2.latestToolFailure(target), () => B2.latestToolFailure(target), normalizeError);
        }
      } finally { A2.close(); B2.close(); }
    }
    // Schema 1 historical compatibility through the frozen v0.2.4 opener.
    {
      const aRoot = privateRoot(freshTemp('evo-diff-v1-a-')); owned.push(aRoot);
      const bRoot = privateRoot(freshTemp('evo-diff-v1-b-')); owned.push(bRoot);
      const v1Clock = v1.installFakeClock();
      try {
        for (const root of [aRoot, bRoot]) {
          const seed = v1.openSharedExperienceV1Baseline(root);
          for (let i = 0; i < 24; i += 1) {
            seed.recordFailure({
              id: sha256(`diff-v1:${i}`), type: 'tool/error', code: i % 5 === 0 ? null : 'CODE_RUN_FAILED',
              target: i % 3 === 0 ? 'tool:read' : 'tool:op',
            });
          }
          seed.close();
        }
      } finally { v1Clock.restore(); }
      const install = migration.installToolScopeIndexes(bRoot);
      if (!install.installed) throw new Error('differential schema1: index install failed');
      const A3 = A.shared.openSharedExperience(aRoot);
      const B3 = B.shared.openSharedExperience(bRoot);
      try {
        for (const target of ['tool:read', 'tool:op', 'tool:missing']) {
          assertEqualCase(cases, `schema1:latest:${target}`,
            () => A3.latestToolFailure(target), () => B3.latestToolFailure(target));
        }
        const expected = A3.latestToolFailure('tool:read')?.id;
        const id = A.shared.experienceEventId('diff-v1-recovery');
        assertEqualCase(cases, 'schema1:recovery',
          () => A3.recordToolRecovery({ id, target: 'tool:read', expectedFailureId: expected }),
          () => B3.recordToolRecovery({ id, target: 'tool:read', expectedFailureId: expected }),
          outcome => outcome.ok ? { ...outcome, value: stripVolatile(outcome.value) } : outcome);
        assertEqualCase(cases, 'schema1:after-recovery-latest',
          () => A3.latestToolFailure('tool:read'), () => B3.latestToolFailure('tool:read'));
      } finally { A3.close(); B3.close(); }
    }
    // Full collector event path differential (baseline vs candidate indexed).
    {
      const source = fixtureRoots['sparse-hit'].root;
      const aRoot = copyRoot(source, 'evo-diff-collector-a-');
      const bRoot = copyRoot(source, 'evo-diff-collector-b-');
      migration.installToolScopeIndexes(bRoot);
      const actions = [
        { type: 'success', name: 'sparse_a', callId: 'ok-1' },
        { type: 'success', name: 'sparse_a', callId: 'ok-2' },
        { type: 'failure', name: 'sparse_a', callId: 'fail-1', code: 'CODE_RUN_FAILED' },
        { type: 'success', name: 'sparse_a', callId: 'ok-3' },
        { type: 'success', name: 'sparse_a', callId: 'ok-4' },
        { type: 'success', name: 'sparse_a', callId: 'ok-5' },
        { type: 'success', name: 'sparse_a', callId: 'ok-6' },
        { type: 'success', name: 'sparse_a', callId: 'ok-7' },
      ];
      const normalizeCollectorOutcome = (outcome) => {
        if (!outcome.ok) return outcome;
        const value = outcome.value;
        return {
          ok: true,
          value: {
            stats: value.stats,
            records: value.records.map(record => ({
              scope: record.scope, issueType: record.issueType, failureCount: record.failureCount,
              successCount: record.successCount, occurrences: record.occurrences, lastOutcome: record.lastOutcome,
              state: record.state, problem: record.problem, failureModes: record.failureModes,
            })).sort((x, y) => String(x.issueType).localeCompare(String(y.issueType))
              || String(x.scope).localeCompare(String(y.scope))),
            plan: value.plan,
          },
        };
      };
      const clock = v1.installFakeClock();
      try {
        clock.set(v1.verificationBaseMs);
        const aOutcome = await runCollectorOnRootFixed(baseLib, aRoot, actions, clock);
        clock.set(v1.verificationBaseMs);
        const bOutcome = await runCollectorOnRootFixed(candLib, bRoot, actions, clock);
        const outcomeA = normalizeCollectorOutcome(outcomeOf(() => aOutcome));
        const outcomeB = normalizeCollectorOutcome(outcomeOf(() => bOutcome));
        const equal = stableJson(outcomeA) === stableJson(outcomeB);
        const entry = { case: 'collector:full-five-path', equal, outcome: outcomeA.ok ? 'value' : 'error' };
        if (!equal) entry.diff = { base: outcomeA, candidate: outcomeB };
        cases.push(entry);
        if (!equal) throw new Error('differential mismatch at collector:full-five-path: ' + JSON.stringify(entry.diff).slice(0, 2000));
      } finally { clock.restore(); }
    }
    const failed = cases.filter(entry => !entry.equal).length;
    const report = {
      title: 'shared-experience cold-target recovery differential',
      node: process.version, platform: process.platform + '-' + process.arch,
      baseCommit: opts.baseCommit, candidate: candidateIdentity(),
      total: cases.length, passed: cases.length - failed, failed, cases,
    };
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
      fs.writeFileSync(opts.out, JSON.stringify(report, null, 2) + '\n');
    }
    console.log(JSON.stringify({ total: report.total, passed: report.passed, failed: report.failed }, null, 2));
    if (failed > 0) process.exitCode = 1;
  } finally {
    for (const dir of owned) fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runCollectorOnRootFixed(lib, root, actions, clock) {
  const collector = await import(pathToFileURL(path.join(lib, 'experience-collector.js')).href);
  const plan = await import(pathToFileURL(path.join(lib, 'experience-plan.js')).href);
  const { Context } = await import('@deepseek-ai/cordis');
  const homeRoot = freshTemp('evo-diff-home-');
  const app = new Context();
  app.provide('tools', { register() {} });
  const home = path.join(homeRoot, 'home');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const fiber = app.plugin(collector.apply, { dshHome: home, experienceRoot: root });
  await fiber.await();
  try {
    const store = app.get('evolutionExperience').store;
    const agent = { id: 'diff-agent' };
    for (const action of actions) {
      if (clock) clock.set(clock.now() + 1000);
      if (action.type === 'failure') {
        app.emit('tools/result', { agent, name: action.name, callId: action.callId }, {
          isError: true, error: { message: 'failed', info: { code: action.code } },
        });
      } else {
        app.emit('tools/result', { agent, name: action.name, callId: action.callId }, { isError: false });
      }
    }
    const records = store.discover().records;
    return {
      stats: store.stats(),
      records,
      plan: planSummary(plan.planEvolutionCandidates({ knowledge: records, failureMemory: [] }, { now: FIXED_EPOCH_MS })),
    };
  } finally {
    try { await fiber.dispose(); } catch { /* best effort */ }
    fs.rmSync(homeRoot, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === 'fixture') return fixtureProcess(opts);
  if (opts.mode === 'worker') return workerProcess(opts);
  if (opts.mode === 'differential') return differentialMode(opts);
  return runMode(opts);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
