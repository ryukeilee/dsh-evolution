/**
 * Reproducible A/B benchmark for the F1-F4 size/speed fixes (SPEC
 * docs/spec/perf-size-speed-20261230.md §4.5).
 *
 * Commands:
 *   node scripts/benchmarks/perf-size-speed-20261230.mjs build --fixture <absent-or-empty-dir>
 *   NODE_OPTIONS=--max-old-space-size=4096 node --expose-gc \
 *     scripts/benchmarks/perf-size-speed-20261230.mjs run \
 *     --baseline <tree> --candidate <tree> --fixture <dir> \
 *     --rounds 3 --samples 5 --warmup 2 \
 *     --workloads desktopRescan,sharingDiagnostics,consumerStartup,guardInterpreter \
 *     --out <json>
 *
 * `run` spawns one independent child process per (round x side) with
 * `--max-old-space-size=4096 --expose-gc`, alternates A/B order per round,
 * records CPU/wall/heap/RSS raw samples and medians, and compares a SHA-256
 * fingerprint of the deterministic workload output. Any fingerprint mismatch
 * is written to the output JSON before the process exits non-zero.
 *
 * The script never reads the formal DSH_HOME, event-bridge.key or user data:
 * every fixture is synthetic and lives under the caller-provided temp directory.
 * It is not part of package.json#files and is not shipped.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..', '..');

const DESKTOP_STATE_TASKS = 1200;
const DESKTOP_PENDING_TASKS = 24;
const SHARING_RECORDS = 800;
const CONSUMER_RECORDS = 1200;
const GUARD_REPETITIONS = 1500;
const FIXED_TIME = '2026-01-01T00:00:00.000Z';
const INDEX_TIME = '2026-01-02T00:00:00.000Z';
const BENCH_KEY = 'b'.repeat(64);

const WORKLOADS = Object.freeze([
  'desktopRescan',
  'sharingDiagnostics',
  'consumerStartup',
  'guardInterpreter',
]);

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`unexpected argument: ${token}`);
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

function requireFlag(flags, name) {
  const value = flags[name];
  if (typeof value !== 'string' || value === '') throw new Error(`missing --${name}`);
  return value;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function normalizeMedian(samples, key) {
  return median(samples.map((sample) => sample[key]));
}

function consumerHostFacts() {
  return Object.freeze({
    dsh: '0.2.2-rc.1',
    cordis: '4.0.4',
    include: '1.0.9',
    node: process.version,
  });
}

function consumerRecordHost() {
  return { ...consumerHostFacts(), verifiedAt: FIXED_TIME };
}

function sharingRecordHost() {
  return { dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '1.1.0', node: process.version, verifiedAt: FIXED_TIME };
}

function sharingConsumerHost(profile) {
  return { ...sharingRecordHost(), profile, dsh: '0.2.2-rc.1' };
}

function desktopTaskRequest(taskId, createdAt) {
  return {
    schemaVersion: 1,
    protocol: 1,
    taskId,
    createdAt,
    requester: { profile: 'acp', sessionId: 'bench-session' },
    plan: {
      proposal: {
        why: 'Synthetic benchmark request; never executed by the scan workload.',
        target: `plugin:bench_${taskId.slice(-8)}`,
        impactScope: ['benchmark'],
        successMetrics: ['deterministic'],
      },
      composition: { name: `bench_${taskId.slice(-8)}`, purpose: 'benchmark', code: { host: 'return {};' } },
      verification: {
        targetTool: `bench_${taskId.slice(-8)}`,
        observations: 2,
        samples: [
          { label: 'one', tool: `bench_${taskId.slice(-8)}`, arguments: { text: 'a' }, expected: { characters: 1 } },
          { label: 'two', tool: `bench_${taskId.slice(-8)}`, arguments: { text: 'bb' }, expected: { characters: 2 } },
        ],
      },
      requestedTargetProfiles: ['acp'],
    },
    cwd: os.tmpdir(),
  };
}

async function assertWritableFixtureDirectory(fixture) {
  const resolved = path.resolve(fixture);
  let stat = null;
  try {
    stat = await fsp.stat(resolved);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (stat === null) {
    await fsp.mkdir(resolved, { recursive: true });
    return resolved;
  }
  if (!stat.isDirectory()) throw new Error(`fixture path exists and is not a directory: ${resolved}`);
  const entries = await fsp.readdir(resolved);
  if (entries.length > 0) {
    throw new Error(`fixture directory must be absent or empty; refusing to modify non-empty directory: ${resolved}`);
  }
  return resolved;
}

async function buildDesktopFixture(fixture) {
  const protocol = await import(pathToFileURL(path.join(SCRIPT_ROOT, 'lib', 'desktop-task-protocol.js')).href);
  const dshHome = path.join(fixture, 'desktop');
  const channel = protocol.taskChannelPaths(dshHome);
  for (const directory of [channel.inbox, channel.state]) {
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
  }
  const base = Date.UTC(2026, 0, 1, 0, 0, 0);
  const taskIds = [];
  for (let index = 0; index < DESKTOP_STATE_TASKS + DESKTOP_PENDING_TASKS; index += 1) {
    const taskId = `bench-task-${String(index + 1).padStart(5, '0')}`;
    taskIds.push(taskId);
    const createdAt = new Date(base + index * 1000).toISOString();
    const request = desktopTaskRequest(taskId, createdAt);
    await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600 });
    if (index < DESKTOP_STATE_TASKS) {
      const state = {
        ...protocol.createTaskState({ taskId, now: createdAt, host: { instanceId: 'bench-host', pid: 1 } }),
        phase: 'stable',
        updatedAt: createdAt,
        experimentId: `exp-bench-${String(index + 1).padStart(5, '0')}`,
        result: { summary: 'Synthetic completed benchmark task state.', observations: 2 },
      };
      await fsp.writeFile(path.join(channel.state, `${taskId}.json`), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    }
  }
  return {
    kind: 'desktop',
    dshHome,
    stateTasks: DESKTOP_STATE_TASKS,
    pendingTasks: DESKTOP_PENDING_TASKS,
    totalRequests: taskIds.length,
  };
}

async function writePromotedPlugin(pluginRoot, pluginName, source, manifest) {
  const dir = path.join(pluginRoot, pluginName);
  const modulePath = path.join(dir, 'lib', 'index.js');
  const manifestPath = path.join(dir, 'package.json');
  await fsp.mkdir(path.join(dir, 'lib'), { recursive: true, mode: 0o700 });
  await fsp.writeFile(modulePath, source, { mode: 0o600 });
  await fsp.writeFile(manifestPath, manifest, { mode: 0o600 });
  return { modulePath, manifestPath };
}

function recordIdFor(index) {
  return `evolution-promoted-${index.toString(16).padStart(12, '0')}`;
}

async function buildSharingFixture(fixture) {
  const dshHome = path.join(fixture, 'sharing');
  const dataRoot = path.join(dshHome, 'storages', 'evolution');
  const pluginRoot = path.join(dataRoot, 'promoted');
  const sharedDir = path.join(dataRoot, 'shared-plugins');
  const consumersDir = path.join(sharedDir, 'consumers');
  await fsp.mkdir(pluginRoot, { recursive: true, mode: 0o700 });
  await fsp.mkdir(consumersDir, { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(dataRoot, 'event-bridge.key'), BENCH_KEY, { mode: 0o600 });

  const recordHost = sharingRecordHost();
  const source = 'export const name = "shared-bench";\nexport function apply() {}\n';
  const sourceSha256 = sha256(source);
  const records = [];
  const pluginIds = [];
  for (let index = 0; index < SHARING_RECORDS; index += 1) {
    const id = recordIdFor(index + 1);
    const pluginName = `dsh-${id}`;
    const manifest = `${JSON.stringify({ name: pluginName, version: '0.1.0', type: 'module', main: 'lib/index.js' })}\n`;
    const { modulePath } = await writePromotedPlugin(pluginRoot, pluginName, source, manifest);
    pluginIds.push(id);
    records.push({
      id,
      schemaVersion: 1,
      experimentId: `exp-sharing-${String(index + 1).padStart(5, '0')}`,
      pluginName,
      moduleUrl: pathToFileURL(modulePath).href,
      entry: 'lib/index.js',
      sourceSha256,
      manifestSha256: sha256(manifest),
      publisherProfile: 'desktop',
      approvedProfiles: ['acp', 'web'],
      stable: {
        committedAt: '2026-01-02T00:00:00.000Z',
        promotionTimestamp: '2026-01-01T00:00:00.000Z',
        decision: 'benefit',
        canary: { healthObservationWindow: 2, observations: 2, startupVerified: true },
      },
      requiredServices: ['tools'],
      serviceMembers: {},
      requiredCapabilities: ['fiberLifecycle', 'fiberAwait', 'include', 'toolsRegistry'],
      hostOnly: true,
      host: recordHost,
      revalidation: [],
      publishedAt: '2026-01-02T00:00:00.000Z',
    });
  }
  const index = {
    schemaVersion: 1,
    kind: 'dsh-evolution-shared-plugins',
    updatedAt: INDEX_TIME,
    publisher: { profile: 'desktop' },
    plugins: records,
  };
  await fsp.writeFile(path.join(sharedDir, 'published.json'), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
  for (const profile of ['acp', 'web']) {
    const plugins = pluginIds.map((id) => ({ id, status: 'skipped-incompatible', reason: 'host-version-mismatch' }));
    // Duplicate the first row so the first-wins lookup is exercised too.
    plugins.push({ id: pluginIds[0], status: 'active', reason: null });
    const state = {
      schemaVersion: 1,
      kind: 'dsh-evolution-promoted-consumer',
      profile,
      updatedAt: FIXED_TIME,
      host: sharingConsumerHost(profile),
      observedIndexUpdatedAt: INDEX_TIME,
      compositionPath: null,
      plugins,
    };
    await fsp.writeFile(path.join(consumersDir, `${profile}.json`), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  }
  return { kind: 'sharing', dshHome, records: SHARING_RECORDS, profiles: ['acp', 'web'], duplicateRows: 2 };
}

async function buildConsumerFixture(fixture) {
  const dshHome = path.join(fixture, 'consumer');
  const dataRoot = path.join(dshHome, 'storages', 'evolution');
  const pluginRoot = path.join(dataRoot, 'promoted');
  const sharedDir = path.join(dataRoot, 'shared-plugins');
  await fsp.mkdir(pluginRoot, { recursive: true, mode: 0o700 });
  await fsp.mkdir(sharedDir, { recursive: true, mode: 0o700 });

  const host = consumerRecordHost();
  const source = 'export const name = "consumer-bench";\nexport function apply() {}\n';
  const sourceSha256 = sha256(source);
  const records = [];
  for (let index = 0; index < CONSUMER_RECORDS; index += 1) {
    const id = recordIdFor(index + 1);
    const pluginName = `dsh-${id}`;
    const manifest = `${JSON.stringify({ name: pluginName, version: '0.1.0', type: 'module', main: 'lib/index.js' })}\n`;
    const { modulePath } = await writePromotedPlugin(pluginRoot, pluginName, source, manifest);
    records.push({
      id,
      schemaVersion: 1,
      experimentId: `exp-consumer-${String(index + 1).padStart(5, '0')}`,
      pluginName,
      moduleUrl: pathToFileURL(modulePath).href,
      entry: 'lib/index.js',
      sourceSha256,
      manifestSha256: sha256(manifest),
      publisherProfile: 'desktop',
      approvedProfiles: ['acp'],
      stable: {
        committedAt: '2026-01-02T00:00:00.000Z',
        promotionTimestamp: '2026-01-01T00:00:00.000Z',
        decision: 'benefit',
        canary: { healthObservationWindow: 2, observations: 2, startupVerified: true },
      },
      requiredServices: ['tools'],
      serviceMembers: {},
      requiredCapabilities: ['fiberLifecycle', 'fiberAwait', 'include', 'toolsRegistry'],
      hostOnly: true,
      host,
      revalidation: [],
      publishedAt: '2026-01-02T00:00:00.000Z',
    });
  }
  const index = {
    schemaVersion: 1,
    kind: 'dsh-evolution-shared-plugins',
    updatedAt: INDEX_TIME,
    publisher: { profile: 'desktop' },
    plugins: records,
  };
  await fsp.writeFile(path.join(sharedDir, 'published.json'), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
  return { kind: 'consumer', dshHome, dataRoot, records: CONSUMER_RECORDS };
}

async function buildCommand(flags) {
  const fixture = await assertWritableFixtureDirectory(requireFlag(flags, 'fixture'));
  const desktop = await buildDesktopFixture(fixture);
  const sharing = await buildSharingFixture(fixture);
  const consumer = await buildConsumerFixture(fixture);
  const manifest = {
    schema: 1,
    description: 'Synthetic fixture for perf-size-speed-20261230.mjs; no formal DSH_HOME or user data is read.',
    createdAt: FIXED_TIME,
    counts: {
      desktopStateTasks: desktop.stateTasks,
      desktopPendingTasks: desktop.pendingTasks,
      sharingRecords: sharing.records,
      sharingProfiles: sharing.profiles.length,
      sharingDuplicateRows: sharing.duplicateRows,
      consumerRecords: consumer.records,
      guardRepetitions: GUARD_REPETITIONS,
    },
  };
  await fsp.writeFile(path.join(fixture, 'fixture-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ fixture, ...manifest }, null, 2));
}

function createConsumerFakeCtx(host) {
  const versions = {
    '@deepseek-ai/dsh': host.dsh,
    '@deepseek-ai/cordis': host.cordis,
    '@deepseek-ai/cordis-plugin-include': host.include,
  };
  const tools = {
    entries: new Map(),
    register(definition) {
      this.entries.set(definition.name, definition);
      return () => { this.entries.delete(definition.name); };
    },
    schemas() { return [...this.entries.values()]; },
  };
  const loader = { entries() { return []; } };
  const packages = { packageOf(name) { return versions[name] ? { version: versions[name] } : null; } };
  const services = new Map([
    ['tools', tools],
    ['loader', loader],
    ['pluginPackages', packages],
    ['profileContext', { name: 'acp' }],
  ]);
  const ctx = {
    fiber: { state: 2, uid: 1, inject: {}, inertia: 0, store: {}, async await() {} },
    tools,
    logger: { warn() {} },
    get(name) { return services.get(name) ?? null; },
  };
  return ctx;
}

function createFakeFiber() {
  return {
    uid: 1,
    store: {},
    inject: { tools: {} },
    ctx: { get: (service) => (service === 'tools' ? {} : null) },
    async await() {},
  };
}

function createFakeIncludeAdapter(config) {
  const entries = new Map();
  const load = () => {
    const rows = JSON.parse(fs.readFileSync(config.path, 'utf8'));
    entries.clear();
    for (const row of rows) {
      entries.set(row.id, { options: { name: row.name }, disabled: false, fiber: createFakeFiber() });
    }
  };
  load();
  return {
    capabilities: { entryResolver: true, treeAwait: true, refresh: true, liveRootEntries: true },
    async refresh() { load(); },
    resolveEntry(rowId) { return entries.get(rowId) ?? null; },
    async dispose() {
      for (const entry of entries.values()) {
        if (entry.fiber && typeof entry.fiber === 'object') entry.fiber.uid = null;
      }
      entries.clear();
    },
  };
}

async function loadTreeModules(tree) {
  const load = (name) => import(pathToFileURL(path.join(tree, 'lib', name)).href);
  return {
    desktopTaskHost: await load('desktop-task-host.js'),
    diagnostics: await load('diagnostics.js'),
    promotedConsumer: await load('promoted-consumer.js'),
    guard: await load('guard.js'),
  };
}

function createDesktopRescanWorkload(modules, fixture) {
  const dshHome = path.join(fixture, 'desktop');
  const host = modules.desktopTaskHost.createDesktopTaskHost({ logger: { warn() {} } }, { dshHome });
  return {
    async run() {
      const pending = await host.internals.pendingRequests();
      const value = pending.map(({ file, taskId, createdAt }) => ({
        file: path.relative(fixture, file),
        taskId,
        createdAt,
      }));
      return { value };
    },
  };
}

function createSharingDiagnosticsWorkload(modules, fixture) {
  const dshHome = path.join(fixture, 'sharing');
  const options = { dshHome, home: true, probe: { skipComposition: true } };
  return {
    async run() {
      const report = await modules.diagnostics.collectDiagnostics(options);
      const check = report.checks.find((entry) => entry.id === 'promotion.sharing');
      if (!check) throw new Error('collectDiagnostics did not produce promotion.sharing');
      return { value: check };
    },
  };
}

function createConsumerStartupWorkload(modules, fixture) {
  const dataRoot = path.join(fixture, 'consumer', 'storages', 'evolution');
  const host = consumerHostFacts();
  return {
    async run() {
      const ctx = createConsumerFakeCtx(host);
      const created = modules.promotedConsumer.createConsumerSession({
        ctx,
        config: { dataRoot },
        profile: 'acp',
        mountInclude: async (_ctx, config) => createFakeIncludeAdapter(config),
      });
      await created.mount();
      const session = created.session;
      const composition = JSON.parse(await fsp.readFile(session.compositionPath, 'utf8'));
      const normalizeRow = (row) => ({
        id: row.id,
        status: row.status,
        reason: row.reason ?? null,
        sourceSha256: row.sourceSha256 ?? null,
        hostDigest: row.hostDigest ?? null,
        errorCode: row.errorCode ?? null,
        errorName: row.errorName ?? null,
        errorDigest: row.errorDigest ?? null,
      });
      const value = {
        rows: session.rows.map(normalizeRow),
        mounted: [...session.mounted.keys()].sort(),
        composition,
        lastStatePlugins: Array.isArray(session.lastState?.plugins)
          ? session.lastState.plugins.map((row) => ({ id: row.id, status: row.status, reason: row.reason ?? null }))
          : null,
      };
      return {
        value,
        async cleanup() {
          await created.dispose();
          await fsp.rm(path.join(dataRoot, 'shared-plugins', 'consumers'), { recursive: true, force: true });
        },
      };
    },
  };
}

function createGuardInterpreterWorkload(modules) {
  const benignCode = `print(1);${'open("a.txt","r");'.repeat(GUARD_REPETITIONS)}`;
  const writeCode = `print(1);${'open("a.txt","r");'.repeat(GUARD_REPETITIONS - 1)}open("/srv/app/node_modules/@deepseek-ai/cordis/lib/a.js","w")`;
  const benignCommand = `python3 -c ${JSON.stringify(benignCode)}`;
  const writeCommand = `python3 -c ${JSON.stringify(writeCode)}`;
  return {
    async run() {
      const value = {
        benign: modules.guard.commandMutatesComposition(benignCommand),
        write: modules.guard.commandMutatesComposition(writeCommand),
      };
      return { value };
    },
  };
}

function createWorkload(name, modules, fixture) {
  if (name === 'desktopRescan') return createDesktopRescanWorkload(modules, fixture);
  if (name === 'sharingDiagnostics') return createSharingDiagnosticsWorkload(modules, fixture);
  if (name === 'consumerStartup') return createConsumerStartupWorkload(modules, fixture);
  if (name === 'guardInterpreter') return createGuardInterpreterWorkload(modules);
  throw new Error(`unknown workload: ${name}`);
}

async function workerCommand(flags) {
  if (!global.gc) throw new Error('worker must be started with --expose-gc');
  const tree = path.resolve(requireFlag(flags, 'tree'));
  const fixture = path.resolve(requireFlag(flags, 'fixture'));
  const samples = Number(flags.samples ?? 5);
  const warmup = Number(flags.warmup ?? 2);
  const names = requireFlag(flags, 'workloads').split(',').map((name) => name.trim()).filter(Boolean);
  if (!Number.isInteger(samples) || samples < 1) throw new Error(`invalid --samples: ${flags.samples}`);
  if (!Number.isInteger(warmup) || warmup < 0) throw new Error(`invalid --warmup: ${flags.warmup}`);
  const modules = await loadTreeModules(tree);
  const result = {
    tree,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    workloads: {},
  };
  for (const name of names) {
    const workload = createWorkload(name, modules, fixture);
    for (let index = 0; index < warmup; index += 1) {
      const outcome = await workload.run();
      await outcome.cleanup?.();
    }
    const measured = [];
    for (let index = 0; index < samples; index += 1) {
      global.gc();
      const heapBefore = process.memoryUsage().heapUsed;
      const cpuStart = process.cpuUsage();
      const wallStart = performance.now();
      const outcome = await workload.run();
      const wallMs = performance.now() - wallStart;
      const cpu = process.cpuUsage(cpuStart);
      const memory = process.memoryUsage();
      const fingerprint = sha256(JSON.stringify(outcome.value));
      measured.push({
        cpuMs: (cpu.user + cpu.system) / 1000,
        wallMs,
        heapDeltaBytes: memory.heapUsed - heapBefore,
        heapUsedBytes: memory.heapUsed,
        rssBytes: memory.rss,
        fingerprint,
      });
      await outcome.cleanup?.();
    }
    result.workloads[name] = {
      samples: measured,
      median: {
        cpuMs: normalizeMedian(measured, 'cpuMs'),
        wallMs: normalizeMedian(measured, 'wallMs'),
        heapDeltaBytes: normalizeMedian(measured, 'heapDeltaBytes'),
        heapUsedBytes: normalizeMedian(measured, 'heapUsedBytes'),
        rssBytes: normalizeMedian(measured, 'rssBytes'),
      },
      fingerprints: [...new Set(measured.map((sample) => sample.fingerprint))],
    };
  }
  console.log(JSON.stringify(result));
}

function writeOutput(outPath, payload) {
  if (!outPath) return;
  const resolved = path.resolve(outPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`);
}

function spawnWorker(tree, fixture, workloads, samples, warmup) {
  const child = spawnSync(process.execPath, [
    '--max-old-space-size=4096',
    '--expose-gc',
    SCRIPT_PATH,
    'worker',
    '--tree', tree,
    '--fixture', fixture,
    '--workloads', workloads.join(','),
    '--samples', String(samples),
    '--warmup', String(warmup),
  ], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env },
  });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    throw new Error(`worker failed for ${tree} (exit ${child.status}): ${(child.stderr || child.stdout || '').slice(0, 4000)}`);
  }
  const lines = child.stdout.trim().split('\n');
  const last = lines[lines.length - 1];
  return JSON.parse(last);
}

async function runCommand(flags) {
  const baseline = path.resolve(requireFlag(flags, 'baseline'));
  const candidate = path.resolve(requireFlag(flags, 'candidate'));
  const fixture = path.resolve(requireFlag(flags, 'fixture'));
  const rounds = Number(flags.rounds ?? 3);
  const samples = Number(flags.samples ?? 5);
  const warmup = Number(flags.warmup ?? 2);
  const outPath = typeof flags.out === 'string' ? flags.out : null;
  const workloadNames = (typeof flags.workloads === 'string' ? flags.workloads : WORKLOADS.join(','))
    .split(',').map((name) => name.trim()).filter(Boolean);
  for (const name of workloadNames) {
    if (!WORKLOADS.includes(name)) throw new Error(`unknown workload: ${name}`);
  }
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error(`invalid --rounds: ${flags.rounds}`);
  if (!Number.isInteger(samples) || samples < 1) throw new Error(`invalid --samples: ${flags.samples}`);
  if (!Number.isInteger(warmup) || warmup < 0) throw new Error(`invalid --warmup: ${flags.warmup}`);
  const fixtureManifestPath = path.join(fixture, 'fixture-manifest.json');
  let fixtureManifest = null;
  try { fixtureManifest = JSON.parse(fs.readFileSync(fixtureManifestPath, 'utf8')); } catch { fixtureManifest = null; }
  const output = {
    schema: 1,
    spec: 'docs/spec/perf-size-speed-20261230.md',
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      cpuModel: os.cpus()?.[0]?.model ?? null,
      cpuCount: os.cpus()?.length ?? null,
      totalMemoryBytes: os.totalmem(),
    },
    fixture: {
      counts: fixtureManifest?.counts ?? null,
    },
    parameters: { rounds, samples, warmup, workloads: workloadNames },
    rounds: [],
    summary: {},
    fingerprintsEqual: null,
    error: null,
  };
  const baselinePath = baseline;
  const candidatePath = candidate;
  try {
    for (let round = 0; round < rounds; round += 1) {
      const order = round % 2 === 0
        ? [['baseline', baselinePath], ['candidate', candidatePath]]
        : [['candidate', candidatePath], ['baseline', baselinePath]];
      const roundResult = { round, order: order.map(([side]) => side), baseline: null, candidate: null };
      for (const [side, tree] of order) {
        const result = spawnWorker(tree, fixture, workloadNames, samples, warmup);
        roundResult[side] = result;
      }
      const pairedDelta = {};
      for (const name of workloadNames) {
        const baseMedian = roundResult.baseline.workloads[name].median;
        const candMedian = roundResult.candidate.workloads[name].median;
        pairedDelta[name] = {
          cpuMs: candMedian.cpuMs - baseMedian.cpuMs,
          wallMs: candMedian.wallMs - baseMedian.wallMs,
          heapDeltaBytes: candMedian.heapDeltaBytes - baseMedian.heapDeltaBytes,
          heapUsedBytes: candMedian.heapUsedBytes - baseMedian.heapUsedBytes,
          rssBytes: candMedian.rssBytes - baseMedian.rssBytes,
        };
      }
      roundResult.pairedDelta = pairedDelta;
      output.rounds.push(roundResult);
    }
    let allEqual = true;
    for (const name of workloadNames) {
      const baselineSamples = [];
      const candidateSamples = [];
      const fingerprints = new Set();
      for (const round of output.rounds) {
        for (const side of ['baseline', 'candidate']) {
          const workload = round[side].workloads[name];
          for (const sample of workload.samples) fingerprints.add(sample.fingerprint);
          (side === 'baseline' ? baselineSamples : candidateSamples).push(...workload.samples);
        }
      }
      const equal = fingerprints.size === 1;
      if (!equal) allEqual = false;
      const baselineMedian = {
        cpuMs: normalizeMedian(baselineSamples, 'cpuMs'),
        wallMs: normalizeMedian(baselineSamples, 'wallMs'),
        heapDeltaBytes: normalizeMedian(baselineSamples, 'heapDeltaBytes'),
        heapUsedBytes: normalizeMedian(baselineSamples, 'heapUsedBytes'),
        rssBytes: normalizeMedian(baselineSamples, 'rssBytes'),
      };
      const candidateMedian = {
        cpuMs: normalizeMedian(candidateSamples, 'cpuMs'),
        wallMs: normalizeMedian(candidateSamples, 'wallMs'),
        heapDeltaBytes: normalizeMedian(candidateSamples, 'heapDeltaBytes'),
        heapUsedBytes: normalizeMedian(candidateSamples, 'heapUsedBytes'),
        rssBytes: normalizeMedian(candidateSamples, 'rssBytes'),
      };
      const pairedDelta = {
        cpuMs: candidateMedian.cpuMs - baselineMedian.cpuMs,
        wallMs: candidateMedian.wallMs - baselineMedian.wallMs,
        heapDeltaBytes: candidateMedian.heapDeltaBytes - baselineMedian.heapDeltaBytes,
        heapUsedBytes: candidateMedian.heapUsedBytes - baselineMedian.heapUsedBytes,
        rssBytes: candidateMedian.rssBytes - baselineMedian.rssBytes,
      };
      output.summary[name] = {
        fingerprintsEqual: equal,
        fingerprints: [...fingerprints],
        baselineMedian,
        candidateMedian,
        pairedDelta,
        pairedDeltaRounds: output.rounds.map((round) => round.pairedDelta[name]),
      };
    }
    output.fingerprintsEqual = allEqual;
    writeOutput(outPath, output);
    if (!allEqual) {
      console.error('fingerprint mismatch between baseline/candidate or across samples/rounds; raw JSON written before exit');
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({
      out: outPath ? path.resolve(outPath) : null,
      fingerprintsEqual: allEqual,
      workloads: Object.fromEntries(workloadNames.map((name) => [name, {
        baselineMedian: output.summary[name].baselineMedian,
        candidateMedian: output.summary[name].candidateMedian,
        pairedDelta: output.summary[name].pairedDelta,
      }])),
    }, null, 2));
  } catch (error) {
    output.error = {
      name: error?.name ?? 'Error',
      message: String(error?.message ?? error).slice(0, 2000),
    };
    output.fingerprintsEqual = false;
    writeOutput(outPath, output);
    throw error;
  }
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'build') {
    await buildCommand(parseFlags(rest));
  } else if (command === 'run') {
    await runCommand(parseFlags(rest));
  } else if (command === 'worker') {
    await workerCommand(parseFlags(rest));
  } else {
    console.error('usage: perf-size-speed-20261230.mjs <build|run> [options]');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error?.stack || String(error));
  process.exitCode = 1;
}
