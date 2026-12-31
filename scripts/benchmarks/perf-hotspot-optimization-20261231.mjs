/**
 * Reproducible A/B benchmark for the F1-F4 hotspot fixes (SPEC
 * docs/spec/perf-hotspot-optimization-20261231.md §4.5).
 *
 * Commands:
 *   node scripts/benchmarks/perf-hotspot-optimization-20261231.mjs build --fixture <absent-or-empty-dir>
 *   NODE_OPTIONS=--max-old-space-size=4096 node --expose-gc \
 *     scripts/benchmarks/perf-hotspot-optimization-20261231.mjs run \
 *     --baseline <tree> --candidate <tree> --fixture <dir> \
 *     --rounds 3 --samples 5 --warmup 2 \
 *     --workloads pendingRestart,archiveRetention,archiveRetentionBelowCap,diagnoseArchiveHeaders,capabilityUsageSources \
 *     --out <json> [--samples-out <jsonl>]
 *
 * `run` spawns one independent child process per (round x side) with
 * `--max-old-space-size=4096 --expose-gc`, alternates A/B order per round,
 * records process.cpuUsage()/wall/heap/RSS raw samples and medians, and
 * compares a SHA-256 fingerprint of the deterministic workload output. After
 * all rounds complete the fingerprints are summarized; any mismatch is still
 * written with the complete rounds to the output JSON before the process exits
 * non-zero. Workload preparation (copying/resetting a per-sample temp archive
 * directory) happens outside the timed region.
 *
 * The script never reads the formal DSH_HOME, event-bridge.key or user data:
 * every fixture is synthetic and lives under the caller-provided temp directory
 * (per-sample archive resets use mkdtemp under os.tmpdir and are removed). It is
 * not part of package.json#files and is not shipped.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);

const FIXED_TIME = '2026-01-01T00:00:00.000Z';
const INDEX_TIME = '2026-01-02T00:00:00.000Z';
const BENCH_KEY = 'b'.repeat(64);

const PENDING_RECORDS = 4000;
const ARCHIVE_RETENTION_FILES = 1000;
const ARCHIVE_RETENTION_MAX_ENTRIES = 1000;
const ARCHIVE_BELOW_CAP_FILES = 200;
const ARCHIVE_BELOW_CAP_MAX_ENTRIES = 1000;
const DIAGNOSTIC_HEADER_FILES = 400;
const DIAGNOSTIC_MALFORMED_FILES = 4;
const DIAGNOSTIC_EMPTY_FILES = 2;
const DIAGNOSTIC_FILE_BYTES = 256 * 1024;
const CAPABILITY_RECORDS = 200;
const CAPABILITY_SOURCE_BYTES = 70 * 1024;

const WORKLOADS = Object.freeze([
  'pendingRestart',
  'archiveRetention',
  'archiveRetentionBelowCap',
  'diagnoseArchiveHeaders',
  'capabilityUsageSources',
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

function recordIdFor(index) {
  return `evolution-promoted-${index.toString(16).padStart(12, '0')}`;
}

 // ---------------------------------------------------------------------------
 // fixture builders
 // ---------------------------------------------------------------------------

async function buildPendingFixture(fixture) {
  const indexAt = INDEX_TIME;
  const records = [];
  for (let index = 0; index < PENDING_RECORDS; index += 1) {
    records.push({ id: `record-${String(index).padStart(4, '0')}`, approvedProfiles: ['acp', 'web'] });
  }
  const makeRows = () => {
    const rows = [];
    for (let index = 0; index < PENDING_RECORDS; index += 1) {
      rows.push({ id: `record-${String(index).padStart(4, '0')}`, status: 'active', reason: null });
    }
    // Duplicate activation rows for a few ids.
    for (let index = 0; index < 10; index += 1) {
      rows.push({ id: `record-${String(index).padStart(4, '0')}`, status: 'active', reason: null });
    }
    // Operator-disabled rows exist for an id revoked in both profiles and for
    // ids with no published record. Neither can prove restored eligibility, so
    // the old per-record search still scans the full activation list for every
    // eligible record (the steady-state worst case).
    rows.push({ id: 'record-0002', status: 'disabled', reason: 'operator-disabled' });
    rows.push({ id: 'orphan-disabled-0001', status: 'disabled', reason: 'operator-disabled' });
    rows.push({ id: 'orphan-disabled-0002', status: 'disabled', reason: 'operator-disabled' });
    rows.push(null, 'text', 42, {}, { id: '' }, { id: 123 }, { id: 'record-0006', status: 'disabled', reason: 'OPERATOR-DISABLED' });
    return rows;
  };
  const consumerStates = {
    acp: { observedIndexUpdatedAt: indexAt, plugins: makeRows() },
    web: { observedIndexUpdatedAt: FIXED_TIME, plugins: makeRows() },
  };
  const disableEntries = [
    { profile: 'acp', pluginId: 'record-0002' },
    { profile: 'web', pluginId: 'record-0002' },
  ];
  const data = { indexAt, records, consumerStates, disableEntries, disableStatus: 'ok' };
  await fsp.writeFile(path.join(fixture, 'pending-restart.json'), `${JSON.stringify(data)}\n`, { mode: 0o600 });
  return {
    records: records.length,
    profiles: Object.keys(consumerStates).length,
    activationRowsPerProfile: consumerStates.acp.plugins.length,
    duplicateRows: 10,
    operatorDisabledRows: 3,
  };
}

async function writeArchiveBase(baseRoot, names, { protectedSamples = false } = {}) {
  const archiveDir = path.join(baseRoot, 'archive');
  const promotionDir = path.join(baseRoot, 'promotion');
  await fsp.mkdir(archiveDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(promotionDir, { recursive: true, mode: 0o700 });
  const baseMs = Date.UTC(2020, 0, 1);
  for (const [index, id] of names.entries()) {
    const file = path.join(archiveDir, `${id}.md`);
    await fsp.writeFile(file, `# Evolution experiment ${id}\n\n- state: trial-failed\n`, { mode: 0o600 });
    const stamp = new Date(baseMs + index * 1000);
    await fsp.utimes(file, stamp, stamp);
  }
  if (protectedSamples) {
    await fsp.writeFile(path.join(archiveDir, `${names[2]}.failure.json`), '{}\n', { mode: 0o600 });
    const promotionFile = path.join(promotionDir, 'journal.json');
    await fsp.writeFile(promotionFile, `${JSON.stringify({ experimentId: names[1], phase: 'canary-observing' })}\n`, { mode: 0o600 });
  }
}

async function buildArchiveFixtures(fixture) {
  const retentionBase = path.join(fixture, 'archive-retention', 'base');
  const retentionNames = Array.from({ length: ARCHIVE_RETENTION_FILES }, (_, index) => `exp-retention-${String(index).padStart(4, '0')}`);
  await writeArchiveBase(retentionBase, retentionNames, { protectedSamples: true });
  const belowBase = path.join(fixture, 'archive-retention-below', 'base');
  const belowNames = Array.from({ length: ARCHIVE_BELOW_CAP_FILES }, (_, index) => `exp-below-${String(index).padStart(4, '0')}`);
  await writeArchiveBase(belowBase, belowNames);
  return {
    archiveRetention: {
      files: retentionNames.length,
      maxEntries: ARCHIVE_RETENTION_MAX_ENTRIES,
      protectedSamples: 4,
      sidecarSamples: 1,
      journalSamples: 1,
      retryableSamples: 1,
      liveRecordSamples: 1,
    },
    archiveRetentionBelowCap: {
      files: belowNames.length,
      maxEntries: ARCHIVE_BELOW_CAP_MAX_ENTRIES,
    },
  };
}

async function buildDiagnosticsFixture(fixture) {
  const home = path.join(fixture, 'diagnostics');
  const archiveDir = path.join(home, 'storages', 'evolution', 'archive', 'experiments');
  await fsp.mkdir(archiveDir, { recursive: true, mode: 0o700 });
  const headerBytes = Buffer.from('# Evolution experiment bench\n');
  const padding = Buffer.alloc(DIAGNOSTIC_FILE_BYTES - headerBytes.length, 0x61);
  for (let index = 0; index < DIAGNOSTIC_HEADER_FILES; index += 1) {
    const file = path.join(archiveDir, `exp-header-${String(index).padStart(4, '0')}.md`);
    await fsp.writeFile(file, Buffer.concat([headerBytes, padding]), { mode: 0o600 });
  }
  const malformed = Buffer.alloc(DIAGNOSTIC_FILE_BYTES, 0x78);
  for (let index = 0; index < DIAGNOSTIC_MALFORMED_FILES; index += 1) {
    await fsp.writeFile(path.join(archiveDir, `exp-malformed-${String(index).padStart(3, '0')}.md`), malformed, { mode: 0o600 });
  }
  for (let index = 0; index < DIAGNOSTIC_EMPTY_FILES; index += 1) {
    await fsp.writeFile(path.join(archiveDir, `exp-empty-${String(index).padStart(3, '0')}.md`), '', { mode: 0o600 });
  }
  return {
    dshHome: home,
    archiveFiles: DIAGNOSTIC_HEADER_FILES + DIAGNOSTIC_MALFORMED_FILES + DIAGNOSTIC_EMPTY_FILES,
    headerFiles: DIAGNOSTIC_HEADER_FILES,
    malformedFiles: DIAGNOSTIC_MALFORMED_FILES,
    emptyFiles: DIAGNOSTIC_EMPTY_FILES,
    bytesPerFullFile: DIAGNOSTIC_FILE_BYTES,
    totalArchiveBytes: DIAGNOSTIC_FILE_BYTES * (DIAGNOSTIC_HEADER_FILES + DIAGNOSTIC_MALFORMED_FILES),
  };
}

async function buildCapabilityFixture(fixture) {
  const home = path.join(fixture, 'usage');
  const dataRoot = path.join(home, 'storages', 'evolution');
  const pluginRoot = path.join(dataRoot, 'promoted');
  const sharedDir = path.join(dataRoot, 'shared-plugins');
  const sessionsRoot = path.join(home, 'sessions');
  await fsp.mkdir(pluginRoot, { recursive: true, mode: 0o700 });
  await fsp.mkdir(sharedDir, { recursive: true, mode: 0o700 });
  await fsp.mkdir(sessionsRoot, { recursive: true, mode: 0o700 });
  const host = { dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '2.0.3', node: process.version };
  const records = [];
  let totalSourceBytes = 0;
  for (let index = 0; index < CAPABILITY_RECORDS; index += 1) {
    const id = recordIdFor(index + 1);
    const pluginName = `dsh-${id}`;
    const pluginDir = path.join(pluginRoot, pluginName);
    const modulePath = path.join(pluginDir, 'lib', 'index.js');
    const manifestPath = path.join(pluginDir, 'package.json');
    await fsp.mkdir(path.join(pluginDir, 'lib'), { recursive: true, mode: 0o700 });
    const manifest = `${JSON.stringify({ name: pluginName, version: '1.0.0', type: 'module', main: 'lib/index.js' })}\n`;
    let source;
    if (index === CAPABILITY_RECORDS - 1) {
      // The last record's module file is absent: one unreadable boundary sample.
      source = `// missing module for ${id}\n`;
    } else if (index === CAPABILITY_RECORDS - 2) {
      const prefix = 'return { name: "context-policy", apply() {} };\n// ';
      source = `${prefix}${'p'.repeat(Math.max(0, CAPABILITY_SOURCE_BYTES - prefix.length - 1))}\n`;
    } else {
      const prefix = `ctx.tools.register({ name: "bench_tool_${index}" });\n// `;
      source = `${prefix}${'s'.repeat(Math.max(0, CAPABILITY_SOURCE_BYTES - prefix.length - 1))}\n`;
    }
    if (index !== CAPABILITY_RECORDS - 1) {
      await fsp.writeFile(modulePath, source, { mode: 0o600 });
      totalSourceBytes += Buffer.byteLength(source);
    }
    await fsp.writeFile(manifestPath, manifest, { mode: 0o600 });
    records.push({
      id,
      schemaVersion: 1,
      experimentId: `exp-bench-${String(index + 1).padStart(5, '0')}`,
      pluginName,
      moduleUrl: pathToFileURL(modulePath).href,
      entry: 'lib/index.js',
      sourceSha256: index === CAPABILITY_RECORDS - 3 ? 'f'.repeat(64) : sha256(source),
      manifestSha256: sha256(manifest),
      publisherProfile: 'desktop',
      approvedProfiles: ['acp'],
      stable: {
        committedAt: '2026-01-01T00:00:00.000Z',
        promotionTimestamp: '2026-01-01T00:00:00.000Z',
        decision: 'benefit',
        canary: { healthObservationWindow: 1, observations: 1, startupVerified: true },
      },
      requiredServices: [],
      serviceMembers: {},
      requiredCapabilities: ['fiberLifecycle', 'fiberAwait', 'include'],
      hostOnly: true,
      host: { ...host, verifiedAt: FIXED_TIME },
      revalidation: [],
      publishedAt: '2026-01-01T00:00:00.000Z',
    });
  }
  const index = {
    schemaVersion: 1,
    kind: 'dsh-evolution-shared-plugins',
    updatedAt: INDEX_TIME,
    publisher: { profile: 'desktop' },
    plugins: records,
  };
  await fsp.writeFile(path.join(sharedDir, 'published.json'), `${JSON.stringify(index)}\n`, { mode: 0o600 });
  return {
    dataRoot,
    sessionsRoot,
    records: records.length,
    sourceBytesTarget: CAPABILITY_SOURCE_BYTES,
    totalSourceBytes,
    mismatchSamples: 1,
    noToolSamples: 1,
    missingSamples: 1,
  };
}

async function buildCommand(flags) {
  const fixture = await assertWritableFixtureDirectory(requireFlag(flags, 'fixture'));
  const pending = await buildPendingFixture(fixture);
  const archives = await buildArchiveFixtures(fixture);
  const diagnostics = await buildDiagnosticsFixture(fixture);
  const capability = await buildCapabilityFixture(fixture);
  const manifest = {
    schema: 1,
    description: 'Synthetic fixture for perf-hotspot-optimization-20261231.mjs; no formal DSH_HOME or user data is read.',
    createdAt: FIXED_TIME,
    counts: {
      pendingRestart: pending,
      archiveRetention: archives.archiveRetention,
      archiveRetentionBelowCap: archives.archiveRetentionBelowCap,
      diagnoseArchiveHeaders: diagnostics,
      capabilityUsageSources: capability,
    },
  };
  await fsp.writeFile(path.join(fixture, 'fixture-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  console.log(JSON.stringify({ fixture, ...manifest }, null, 2));
}

 // ---------------------------------------------------------------------------
 // workloads (loaded from the tree under test)
 // ---------------------------------------------------------------------------

async function loadTreeModules(tree) {
  const load = (name) => import(pathToFileURL(path.join(tree, 'lib', name)).href);
  return {
    promotedSharing: await load('promoted-sharing.js'),
    orchestrator: await load('orchestrator.js'),
    diagnostics: await load('diagnostics.js'),
    capabilityUsage: await load('capability-usage.js'),
  };
}

function createPendingRestartWorkload(modules, fixture) {
  const data = JSON.parse(fs.readFileSync(path.join(fixture, 'pending-restart.json'), 'utf8'));
  return {
    async run() {
      const details = modules.promotedSharing.pendingRestartDetails(
        data.indexAt, data.records, data.consumerStates, data.disableEntries, data.disableStatus,
      );
      const profiles = modules.promotedSharing.pendingRestartProfiles(
        data.indexAt, data.records, data.consumerStates, data.disableEntries, data.disableStatus,
      );
      return { value: { details, profiles } };
    },
  };
}

function benchPromotionPaths(root) {
  return {
    presetId: 'benchmark',
    presetDir: root,
    pluginRoot: path.join(root, 'promoted'),
    compositionPath: path.join(root, 'promoted.cordis.yml'),
    evolutionPath: path.join(root, 'EVOLUTION.md'),
    archiveDir: path.join(root, 'archive'),
    promotionStateDir: path.join(root, 'promotion'),
    promotionLockPath: path.join(root, 'promotion.lock'),
    eventBridgePath: path.join(root, 'execution-events.jsonl'),
    eventBridgeKey: 'd'.repeat(64),
  };
}

function benchOrchestratorContext() {
  return {
    registry: { values: () => [] },
    reflect: { props: {}, _getImpl: () => undefined },
    events: { _hooks: {} },
    tools: { schemas: () => [], register() {} },
    dynamicCordisRunner: { snapshot: () => [] },
    get: () => ({ list: () => [] }),
    logger: { debug() {}, error() {}, warn() {} },
  };
}

function benchArchiveRecord(id) {
  return {
    id,
    state: 'trial-failed',
    ownerId: 'bench-owner',
    proposal: {
      owner: 'bench-owner',
      why: 'retention benchmark fixture',
      target: 'plugin:retention-bench',
      impactScope: ['benchmark'],
      successMetrics: ['retention'],
      createdAt: FIXED_TIME,
    },
    observations: [],
    latestObservation: {},
    targets: [],
  };
}

function createArchiveWorkload(modules, fixture, config) {
  const baseRoot = path.join(fixture, config.fixtureDir, 'base');
  let sampleCounter = 0;
  let current = null;
  const cleanupCurrent = async () => {
    if (!current) return;
    const { tempRoot } = current;
    current = null;
    await fsp.rm(tempRoot, { recursive: true, force: true });
  };
  return {
    async prepare() {
      await cleanupCurrent();
      sampleCounter += 1;
      const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), `evo-bench-${config.label}-`));
      const paths = benchPromotionPaths(tempRoot);
      await fsp.mkdir(paths.archiveDir, { recursive: true, mode: 0o700 });
      await fsp.mkdir(paths.promotionStateDir, { recursive: true, mode: 0o700 });
      for (const name of await fsp.readdir(path.join(baseRoot, 'archive'))) {
        await fsp.link(path.join(baseRoot, 'archive', name), path.join(paths.archiveDir, name));
      }
      let promotionEntries = [];
      try { promotionEntries = await fsp.readdir(path.join(baseRoot, 'promotion')); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
      for (const name of promotionEntries) {
        await fsp.link(path.join(baseRoot, 'promotion', name), path.join(paths.promotionStateDir, name));
      }
      const core = new modules.orchestrator.EvolutionOrchestrator(benchOrchestratorContext(), {
        ...paths,
        startupDrift: false,
        memoryMaxEntries: config.maxEntries,
        eventBridge: { emit: () => ({}) },
      });
      if (config.protected) {
        const retryableId = config.protected.retryableId;
        core.experiments.set(retryableId, {
          id: retryableId,
          state: 'revert-failed',
          ownerId: 'bench-owner',
          proposal: benchArchiveRecord(retryableId).proposal,
          observations: [],
          latestObservation: {},
        });
        const liveId = config.protected.liveId;
        core.experiments.set(liveId, {
          id: liveId,
          state: 'stable',
          ownerId: 'bench-owner',
          archivePath: path.join(paths.archiveDir, `${liveId}.md`),
          proposal: benchArchiveRecord(liveId).proposal,
          observations: [],
          latestObservation: {},
        });
      }
      const freshId = `exp-bench-fresh-${config.label}-${process.pid}-${sampleCounter}`;
      current = { tempRoot, paths, core, freshId };
    },
    async run() {
      if (!current) throw new Error('archive workload run without prepare');
      const { tempRoot, paths, core, freshId } = current;
      const written = await core.archive(benchArchiveRecord(freshId), 'trial-failed');
      const remaining = (await fsp.readdir(paths.archiveDir))
        .filter((name) => name.endsWith('.md') || name.endsWith('.failure.json'))
        .sort()
        .map((name) => name.replaceAll(freshId, 'exp-bench-fresh'));
      const normalizedWritten = path.relative(tempRoot, written).split(path.sep).join('/').replaceAll(freshId, 'exp-bench-fresh');
      return {
        value: { remaining, written: normalizedWritten },
        async cleanup() { await cleanupCurrent(); },
      };
    },
    async cleanup() { await cleanupCurrent(); },
  };
}

function createDiagnoseArchiveHeadersWorkload(modules, fixture) {
  const dshHome = path.join(fixture, 'diagnostics');
  const fixtureRoot = path.resolve(fixture);
  const options = { dshHome, home: true, probe: { skipComposition: true } };
  return {
    async run() {
      const report = await modules.diagnostics.collectDiagnostics(options);
      const check = report.checks.find((entry) => entry.id === 'state.archives');
      if (!check) throw new Error('collectDiagnostics did not produce state.archives');
      const value = JSON.parse(JSON.stringify(check).replaceAll(fixtureRoot, '<FIXTURE>'));
      return { value };
    },
  };
}

function createCapabilityUsageWorkload(modules, fixture) {
  const dataRoot = path.join(fixture, 'usage', 'storages', 'evolution');
  const sessionsRoot = path.join(fixture, 'usage', 'sessions');
  const fixtureRoot = path.resolve(fixture);
  const fixedNow = Date.parse('2026-03-01T00:00:00.000Z');
  return {
    async run() {
      const metadata = {};
      const projection = await modules.capabilityUsage.summarizeCapabilityUsage({
        dataRoot,
        sessionsRoot,
        assessments: {},
        now: fixedNow,
        metadata,
      });
      const value = JSON.parse(JSON.stringify({ projection, metadataRecords: metadata.records })
        .replaceAll(fixtureRoot, '<FIXTURE>'));
      return { value };
    },
  };
}

function createWorkload(name, modules, fixture) {
  if (name === 'pendingRestart') return createPendingRestartWorkload(modules, fixture);
  if (name === 'archiveRetention') {
    return createArchiveWorkload(modules, fixture, {
      fixtureDir: 'archive-retention',
      label: 'retention',
      maxEntries: ARCHIVE_RETENTION_MAX_ENTRIES,
      protected: {
        retryableId: 'exp-retention-0000',
        journalId: 'exp-retention-0001',
        sidecarId: 'exp-retention-0002',
        liveId: 'exp-retention-0003',
      },
    });
  }
  if (name === 'archiveRetentionBelowCap') {
    return createArchiveWorkload(modules, fixture, {
      fixtureDir: 'archive-retention-below',
      label: 'below',
      maxEntries: ARCHIVE_BELOW_CAP_MAX_ENTRIES,
      protected: null,
    });
  }
  if (name === 'diagnoseArchiveHeaders') return createDiagnoseArchiveHeadersWorkload(modules, fixture);
  if (name === 'capabilityUsageSources') return createCapabilityUsageWorkload(modules, fixture);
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
      await workload.prepare?.();
      let outcome = null;
      try {
        outcome = await workload.run();
      } finally {
        await outcome?.cleanup?.();
        await workload.cleanup?.();
      }
    }
    const measured = [];
    for (let index = 0; index < samples; index += 1) {
      await workload.prepare?.();
      global.gc();
      const heapBefore = process.memoryUsage().heapUsed;
      const cpuStart = process.cpuUsage();
      const wallStart = performance.now();
      let outcome;
      try {
        outcome = await workload.run();
      } catch (error) {
        await workload.cleanup?.();
        throw error;
      }
      const wallMs = performance.now() - wallStart;
      const cpu = process.cpuUsage(cpuStart);
      const memory = process.memoryUsage();
      const fingerprint = sha256(JSON.stringify(outcome.value));
      measured.push({
        cpuUserMs: cpu.user / 1000,
        cpuSystemMs: cpu.system / 1000,
        cpuMs: (cpu.user + cpu.system) / 1000,
        wallMs,
        heapDeltaBytes: memory.heapUsed - heapBefore,
        heapUsedBytes: memory.heapUsed,
        rssBytes: memory.rss,
        fingerprint,
      });
      await outcome.cleanup?.();
      await workload.cleanup?.();
    }
    result.workloads[name] = {
      samples: measured,
      median: {
        cpuUserMs: normalizeMedian(measured, 'cpuUserMs'),
        cpuSystemMs: normalizeMedian(measured, 'cpuSystemMs'),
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

function writeSamples(samplesPath, rows) {
  if (!samplesPath) return;
  const resolved = path.resolve(samplesPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : ''));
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

const MEDIAN_KEYS = ['cpuUserMs', 'cpuSystemMs', 'cpuMs', 'wallMs', 'heapDeltaBytes', 'heapUsedBytes', 'rssBytes'];

function medianFields(samples) {
  const out = {};
  for (const key of MEDIAN_KEYS) out[key] = normalizeMedian(samples, key);
  return out;
}

function subtractMedians(candidate, baseline) {
  const out = {};
  for (const key of MEDIAN_KEYS) out[key] = candidate[key] - baseline[key];
  return out;
}

async function runCommand(flags) {
  const baseline = path.resolve(requireFlag(flags, 'baseline'));
  const candidate = path.resolve(requireFlag(flags, 'candidate'));
  const fixture = path.resolve(requireFlag(flags, 'fixture'));
  const rounds = Number(flags.rounds ?? 3);
  const samples = Number(flags.samples ?? 5);
  const warmup = Number(flags.warmup ?? 2);
  const outPath = typeof flags.out === 'string' ? flags.out : null;
  const samplesOut = typeof flags['samples-out'] === 'string' ? flags['samples-out'] : null;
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
    spec: 'docs/spec/perf-hotspot-optimization-20261231.md',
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
  const sampleRows = [];
  try {
    for (let round = 0; round < rounds; round += 1) {
      const order = round % 2 === 0
        ? [['baseline', baseline], ['candidate', candidate]]
        : [['candidate', candidate], ['baseline', baseline]];
      const roundResult = { round, order: order.map(([side]) => side), baseline: null, candidate: null };
      for (const [side, tree] of order) {
        const result = spawnWorker(tree, fixture, workloadNames, samples, warmup);
        roundResult[side] = result;
        for (const name of workloadNames) {
          result.workloads[name].samples.forEach((sample, sampleIndex) => {
            sampleRows.push({
              round,
              side,
              workload: name,
              sample: sampleIndex,
              ...sample,
            });
          });
        }
      }
      const pairedDelta = {};
      for (const name of workloadNames) {
        const baseMedian = roundResult.baseline.workloads[name].median;
        const candMedian = roundResult.candidate.workloads[name].median;
        pairedDelta[name] = subtractMedians(candMedian, baseMedian);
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
      const baselineMedian = medianFields(baselineSamples);
      const candidateMedian = medianFields(candidateSamples);
      output.summary[name] = {
        fingerprintsEqual: equal,
        fingerprints: [...fingerprints],
        baselineMedian,
        candidateMedian,
        pairedDelta: subtractMedians(candidateMedian, baselineMedian),
        pairedDeltaRounds: output.rounds.map((round) => round.pairedDelta[name]),
      };
    }
    output.fingerprintsEqual = allEqual;
    writeOutput(outPath, output);
    writeSamples(samplesOut, sampleRows);
    if (!allEqual) {
      console.error('fingerprint mismatch between baseline/candidate or across samples/rounds; raw JSON written before exit');
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify({
      out: outPath ? path.resolve(outPath) : null,
      samplesOut: samplesOut ? path.resolve(samplesOut) : null,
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
    writeSamples(samplesOut, sampleRows);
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
    console.error('usage: perf-hotspot-optimization-20261231.mjs <build|run|worker> [options]');
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error?.stack || String(error));
  process.exitCode = 1;
}
