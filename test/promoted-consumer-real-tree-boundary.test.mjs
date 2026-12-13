/**
 * Regression proof for the two supersession blockers on PR #101.
 *
 * Both tests boot the real Cordis 4.0.4 context, the real Include 1.0.9 child
 * and real promoted plugin modules. Plugins register real tools through
 * `ctx.tools`, so the live tool surface is produced by the official packages —
 * not by an in-memory adapter. The only injected condition is a stale
 * composition file, written at the adapter's public `refresh` seam to model an
 * external writer on a shared data root.
 *
 * Review-time code (0858881) failed both scenarios; the rebuild-based design
 * on this branch passes them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context, Service } from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import { createConsumerSession } from '../lib/promoted-consumer.js';
import { mountIncludeTree } from '../lib/promotion-include.js';
import { sharingPaths } from '../lib/promoted-sharing.js';

const HOST = Object.freeze({ dsh: '0.2.2-rc.1', cordis: '4.0.4', include: '1.0.9', node: process.version });
const HOST_VERSIONS = Object.freeze({
  '@deepseek-ai/dsh': HOST.dsh,
  '@deepseek-ai/cordis': HOST.cordis,
  '@deepseek-ai/cordis-plugin-include': HOST.include,
});
const BASE_URL = pathToFileURL(`${os.tmpdir()}${path.sep}`).href;

class FakeTools extends Service {
  constructor(ctx) {
    super(ctx, 'tools');
    this.entries = new Map();
  }
  register(definition) {
    this.entries.set(definition.name, definition);
    return () => { this.entries.delete(definition.name); };
  }
  schemas() {
    return [...this.entries.values()];
  }
}

/**
 * The 0.3.0-rc.1 catalogue shape: `getAll(scope?)` and no `schemas()`. The
 * entries are the full definitions, exactly as the shipped service returns them.
 */
class FakeToolsAll extends Service {
  constructor(ctx) {
    super(ctx, 'tools');
    this.entries = new Map();
  }
  register(definition) {
    this.entries.set(definition.name, definition);
    return () => { this.entries.delete(definition.name); };
  }
  getAll() {
    return [...this.entries.values()];
  }
}

class FakePluginPackages extends Service {
  constructor(ctx, config = {}) {
    super(ctx, 'pluginPackages');
    this.versions = config.versions ?? {};
  }
  packageOf(name) {
    const version = this.versions[name];
    return typeof version === 'string' ? { version } : null;
  }
}

/**
 * The same `getAll()` shape, except that the registry can stop answering. Used
 * to take the catalogue away exactly while a subtree is being torn down: the
 * method is still published, so only a readability check can tell that nothing
 * about the tool surface is provable any more.
 */
class FakeToolsToggleAll extends Service {
  constructor(ctx) {
    super(ctx, 'tools');
    this.entries = new Map();
    this.broken = false;
    // Consume this many reads with a failure, then answer again: a bounded way
    // to make exactly one attribution window unreadable.
    this.failNextReads = 0;
  }
  register(definition) {
    this.entries.set(definition.name, definition);
    return () => { this.entries.delete(definition.name); };
  }
  getAll() {
    if (this.broken) throw Object.assign(new Error('the host registry is closed'), { code: 'E_HOST_REGISTRY' });
    if (this.failNextReads > 0) {
      this.failNextReads -= 1;
      throw Object.assign(new Error('the host registry is closed'), { code: 'E_HOST_REGISTRY' });
    }
    return [...this.entries.values()];
  }
}

async function boot({ tools = FakeTools } = {}) {
  const ctx = new Context();
  await ctx.plugin(Loader, { baseUrl: BASE_URL });
  await ctx.plugin(tools);
  await ctx.plugin(FakePluginPackages, { versions: HOST_VERSIONS });
  return ctx;
}

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'consumer-real-tree-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dataRoot = path.join(home, 'storages', 'evolution');
  const paths = sharingPaths({ dataRoot });
  const pluginRoot = path.join(dataRoot, 'promoted');
  await fs.mkdir(pluginRoot, { recursive: true, mode: 0o700 });
  const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

  const createRecord = async ({ toolName = `real_tree_${crypto.randomBytes(3).toString('hex')}`, source } = {}) => {
    const experimentId = `exp-${crypto.randomBytes(6).toString('hex')}`;
    const id = `evolution-promoted-${sha256(experimentId).slice(0, 12)}`;
    const pluginName = `dsh-${id}`;
    const dir = path.join(pluginRoot, pluginName);
    await fs.mkdir(path.join(dir, 'lib'), { recursive: true, mode: 0o700 });
    const moduleSource = source ?? [
      `export const name = ${JSON.stringify(pluginName)};`,
      "export const inject = ['tools'];",
      'export function apply(ctx) {',
      '  ctx.effect(() => {',
      `    const dispose = ctx.tools.register({ name: ${JSON.stringify(toolName)}, description: 'real tree probe' });`,
      "    return () => { if (typeof dispose === 'function') dispose(); };",
      '  });',
      '}',
      '',
    ].join('\n');
    const modulePath = path.join(dir, 'lib', 'index.js');
    const manifestPath = path.join(dir, 'package.json');
    await fs.writeFile(modulePath, moduleSource);
    await fs.writeFile(manifestPath, `${JSON.stringify({ name: pluginName, version: '1.0.0', type: 'module', main: 'lib/index.js' }, null, 2)}\n`);
    const record = {
      id,
      schemaVersion: 1,
      experimentId,
      pluginName,
      moduleUrl: pathToFileURL(modulePath).href,
      entry: 'lib/index.js',
      sourceSha256: sha256(await fs.readFile(modulePath)),
      manifestSha256: sha256(await fs.readFile(manifestPath)),
      publisherProfile: 'desktop',
      approvedProfiles: ['acp', 'web'],
      stable: {
        committedAt: '2026-01-01T00:00:00.000Z',
        promotionTimestamp: '2026-01-01T00:00:00.000Z',
        decision: 'benefit',
        canary: { healthObservationWindow: 2, observations: 2, startupVerified: true },
      },
      requiredServices: ['tools'],
      serviceMembers: {},
      requiredCapabilities: ['fiberLifecycle', 'fiberAwait', 'include', 'toolsRegistry'],
      hostOnly: true,
      host: { ...HOST },
      revalidation: [],
      publishedAt: '2026-01-01T00:00:00.000Z',
    };
    return { id, record, toolName };
  };

  const writeIndex = async (plugins) => {
    await fs.mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(paths.indexPath, `${JSON.stringify({
      schemaVersion: 1,
      kind: 'dsh-evolution-shared-plugins',
      updatedAt: new Date().toISOString(),
      publisher: { profile: 'desktop' },
      plugins,
    }, null, 2)}\n`, { mode: 0o600 });
  };

  return { dataRoot, paths, createRecord, writeIndex };
}

const supersedeMarker = (record) => ({
  recordId: record.id,
  sourceSha256: record.sourceSha256,
  approvalSha256: 'c'.repeat(64),
  evidenceSha256: 'd'.repeat(64),
  at: '2026-11-24T15:00:00.000Z',
});

async function mountSession(ctx, dataRoot, mountInclude) {
  const created = createConsumerSession({ ctx, config: { dataRoot }, profile: 'acp', mountInclude });
  await created.mount();
  return { ...created.session, mount: created.mount, dispose: created.dispose };
}

/**
 * Real Include adapter whose fallback refresh sees a composition left behind
 * by another writer. The first refresh is the consumer's own intended tree;
 * the second is the fallback refresh, where a stale data root can resurrect
 * an older chain version.
 */
async function mountWithStaleFallbackRefresh(ctx, config, staleRows, { persistent = false } = {}) {
  const adapter = await mountIncludeTree(ctx, config);
  const plainRefresh = adapter.refresh.bind(adapter);
  let calls = 0;
  adapter.refresh = async () => {
    calls += 1;
    if (calls === 2 || (persistent && calls > 2)) {
      await fs.writeFile(config.path, `${JSON.stringify(staleRows(), null, 2)}\n`);
    }
    await plainRefresh();
  };
  return adapter;
}

const liveToolNames = (ctx) => (typeof ctx.tools.getAll === 'function'
  ? ctx.tools.getAll()
  : ctx.tools.schemas()).map((definition) => definition.name).sort();

test('B1: a stale mixed tree cannot activate a predecessor beside a still-live replacement', async (t) => {
  const { dataRoot, createRecord, writeIndex } = await fixture(t);
  const predecessor = await createRecord({ toolName: 'b1_predecessor_tool' });
  // A1 registers a real tool on every attempt and its effect disposer throws,
  // so the official child's dispose resolves while A1's tool stays registered.
  const replacement = await createRecord({
    toolName: 'b1_replacement_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-b1-replacement')};`,
      "export const inject = ['tools'];",
      'let attempts = 0;',
      'export function apply(ctx) {',
      '  attempts += 1;',
      "  ctx.tools.register({ name: 'b1_replacement_tool', description: 'B1 probe' });",
      "  ctx.effect(() => () => { throw new Error('A1 effect disposer exploded'); });",
      "  if (attempts === 1) throw new Error('A1 exploded once');",
      '}',
      '',
    ].join('\n'),
  });
  // A second, healthy record under a different row id supplies the stale copy
  // of the replacement. Its module registers the same tool through real Cordis.
  const staleCopy = await createRecord({ toolName: 'b1_replacement_tool' });
  const sibling = await createRecord({ toolName: 'b1_sibling_tool' });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
    sibling.record,
  ]);

  const ctx = await boot();
  const session = await mountSession(ctx, dataRoot, (mountCtx, config) => mountWithStaleFallbackRefresh(mountCtx, config, () => [
    { id: `shared-${predecessor.record.id}`, name: predecessor.record.moduleUrl },
    { id: `shared-${replacement.record.id}`, name: replacement.record.moduleUrl },
    { id: `shared-stale-${staleCopy.record.id}`, name: staleCopy.record.moduleUrl },
    { id: `shared-${sibling.record.id}`, name: sibling.record.moduleUrl },
  ]));
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.equal(rows.get(replacement.record.id).reason, 'plugin-apply-failed');
  // The old tree could not be proven released: its replacement effect disposer
  // threw, leaving that tool registered. No second tree may be mounted over it,
  // and the predecessor must never be reported active beside the replacement.
  assert.equal(rows.get(predecessor.record.id).status, 'failed');
  assert.equal(rows.get(predecessor.record.id).reason, 'include-unavailable');
  assert.equal(session.unreleasedOldTree, true);
  assert.equal(session.mounted.has(predecessor.record.id), false);
  assert.deepEqual(liveToolNames(ctx), [replacement.toolName],
    'only the unreleased replacement tool remains; no second chain version is mounted');
  await session.dispose();
});

test('B2: a failed fiber behind a non-disabled entry cannot demote a healthy predecessor', async (t) => {
  const { dataRoot, createRecord, writeIndex } = await fixture(t);
  const predecessor = await createRecord({ toolName: 'b2_predecessor_tool' });
  // A1 fails its apply but registers a real tool with a well-behaved disposer:
  // its Entry survives on the unsettled tree with an already-failed Fiber.
  const replacement = await createRecord({
    toolName: 'b2_replacement_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-b2-replacement')};`,
      "export const inject = ['tools'];",
      'export function apply(ctx) {',
      '  ctx.effect(() => {',
      "    const dispose = ctx.tools.register({ name: 'b2_replacement_tool', description: 'B2 probe' });",
      "    return () => { if (typeof dispose === 'function') dispose(); };",
      '  });',
      "  throw new Error('A1 exploded');",
      '}',
      '',
    ].join('\n'),
  });
  const sibling = await createRecord({ toolName: 'b2_sibling_tool' });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
    sibling.record,
  ]);
  // The stale tree omits the sibling, so the refresh is not settled, and keeps
  // the replacement row whose Fiber already failed but whose Entry is live.
  const ctx = await boot();
  const session = await mountSession(ctx, dataRoot, (mountCtx, config) => mountWithStaleFallbackRefresh(mountCtx, config, () => [
    { id: `shared-${predecessor.record.id}`, name: predecessor.record.moduleUrl },
    { id: `shared-${replacement.record.id}`, name: replacement.record.moduleUrl },
  ], { persistent: true }));
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.equal(rows.get(replacement.record.id).status, 'failed');
  assert.equal(rows.get(replacement.record.id).reason, 'plugin-apply-failed');
  assert.equal(rows.get(predecessor.record.id).status, 'active',
    'entry existence is not proof of a live replacement; the healthy predecessor is restored');
  assert.equal(rows.get(sibling.record.id).status, 'active',
    'the healthy sibling is carried into the rebuilt tree');
  assert.ok(session.mounted.has(predecessor.record.id));
  assert.deepEqual(liveToolNames(ctx), [predecessor.toolName, sibling.toolName].sort(),
    'only the restored predecessor and healthy sibling remain online; the failed replacement fiber is gone');
  await session.dispose();
});

test('S1: a mixed composition read by a rebuilt child cannot expose two chain versions', async (t) => {
  const { dataRoot, createRecord, writeIndex } = await fixture(t);
  const predecessor = await createRecord({ toolName: 's1_predecessor_tool' });
  const replacement = await createRecord({
    toolName: 's1_replacement_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-s1-replacement')};`,
      "export const inject = ['tools'];",
      'let attempts = 0;',
      'export function apply(ctx) {',
      '  attempts += 1;',
      '  ctx.effect(() => {',
      "    const dispose = ctx.tools.register({ name: 's1_replacement_tool', description: 'S1 probe' });",
      "    return () => { if (typeof dispose === 'function') dispose(); };",
      '  });',
      "  if (attempts === 1) throw new Error('replacement exploded once');",
      '}',
      '',
    ].join('\n'),
  });
  const staleCopy = await createRecord({ toolName: 's1_replacement_tool' });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
  ]);

  const ctx = await boot();
  let mounts = 0;
  const session = await mountSession(ctx, dataRoot, (mountCtx, config) => {
    mounts += 1;
    if (mounts === 2) {
      // The consumer wrote the intended composition, then an external writer
      // left a mixed list before the NEW child read the file. Per-row checks
      // alone only see the intended predecessor on this tree.
      return (async () => {
        await fs.writeFile(config.path, `${JSON.stringify([
          { id: `shared-${predecessor.record.id}`, name: predecessor.record.moduleUrl },
          { id: `shared-stale-${staleCopy.record.id}`, name: staleCopy.record.moduleUrl },
        ], null, 2)}\n`);
        return mountIncludeTree(mountCtx, config);
      })();
    }
    return mountIncludeTree(mountCtx, config);
  });
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.equal(mounts, 2);
  assert.equal(rows.get(predecessor.record.id).status, 'failed',
    'a rebuilt tree that read a mixed list is not a clean tree');
  assert.equal(session.mounted.has(predecessor.record.id), false);
  assert.equal(liveToolNames(ctx).includes(predecessor.toolName), false,
    'the predecessor must not be online beside a stale replacement copy');
  await session.dispose();
});

test('S7: the 0.3.0-rc.1 catalogue shape proves the same mount and release facts', async (t) => {
  const { dataRoot, createRecord, writeIndex } = await fixture(t);
  const toolName = 's7_modern_tool';
  const record = await createRecord({
    toolName,
    source: [
      `export const name = ${JSON.stringify(`dsh-${toolName}`)};`,
      "export const inject = ['tools'];",
      'export function apply(ctx) {',
      '  ctx.effect(() => {',
      `    const dispose = ctx.tools.register({ name: ${JSON.stringify(toolName)}, description: 'S7 probe', parameters: { type: 'object', properties: {} } });`,
      "    return () => { if (typeof dispose === 'function') dispose(); };",
      '  });',
      '}',
      '',
    ].join('\n'),
  });
  await writeIndex([record.record]);

  const ctx = await boot({ tools: FakeToolsAll });
  let hostRegistered = false;
  const session = await mountSession(ctx, dataRoot, (mountCtx, config) => {
    if (!hostRegistered) {
      hostRegistered = true;
      // Registered by an independent host plugin after the baseline was read,
      // so it must not be attributed to this subtree by the `getAll()` reader
      // either. `parameters` is what makes a definition readable at all: the
      // host's own projection refuses one without it.
      ctx.tools.register({ name: 's7_independent_host_tool', description: 'independent host plugin', parameters: { type: 'object', properties: {} } });
    }
    return mountIncludeTree(mountCtx, config);
  });

  assert.deepEqual(session.rows.map((row) => [row.status, row.reason]), [['active', null]]);
  assert.equal(session.hostBaselineTools instanceof Set, true);
  assert.equal(session.hostBaselineTools.has(toolName), false);
  assert.deepEqual(liveToolNames(ctx), ['s7_independent_host_tool', 's7_modern_tool']);

  const disposal = await session.dispose();
  assert.equal(disposal.released, true, 'the independent host tool is not a leftover of our subtree');
  assert.equal(disposal.entries, 1);
  assert.equal(session.unreleasedOldTree, false);
  assert.deepEqual(liveToolNames(ctx), ['s7_independent_host_tool'], 'only our own tool was released');
});

test('S2: an independent host tool registered after the baseline is not our leftover', async (t) => {
  const { dataRoot, createRecord, writeIndex } = await fixture(t);
  const predecessor = await createRecord({ toolName: 's2_predecessor_tool' });
  const replacement = await createRecord({
    toolName: 's2_replacement_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-s2-replacement')};`,
      "export const inject = ['tools'];",
      'export function apply(ctx) {',
      '  ctx.effect(() => {',
      "    const dispose = ctx.tools.register({ name: 's2_replacement_tool', description: 'S2 probe' });",
      "    return () => { if (typeof dispose === 'function') dispose(); };",
      '  });',
      "  throw new Error('replacement exploded');",
      '}',
      '',
    ].join('\n'),
  });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
  ]);

  const ctx = await boot();
  let hostRegistered = false;
  const session = await mountSession(ctx, dataRoot, (mountCtx, config) => {
    if (!hostRegistered) {
      hostRegistered = true;
      // A separate host plugin registers after the consumer captured its
      // baseline. Its tool survives our Include disposal but is not ours.
      ctx.tools.register({ name: 's2_independent_host_tool', description: 'independent host plugin' });
    }
    return mountIncludeTree(mountCtx, config);
  });
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.equal(rows.get(replacement.record.id).reason, 'plugin-apply-failed');
  assert.equal(rows.get(predecessor.record.id).status, 'active',
    'an independent host tool must not block the predecessor restore');
  assert.ok(session.mounted.has(predecessor.record.id));
  assert.ok(liveToolNames(ctx).includes('s2_independent_host_tool'));
  assert.deepEqual(liveToolNames(ctx).filter((name) => name === 's2_replacement_tool'), []);
  await session.dispose();
});

test('S3: a host-level failure on a middle version walks back to the healthy predecessor', async (t) => {
  const { dataRoot, createRecord, writeIndex, paths } = await fixture(t);
  const a0 = await createRecord({ toolName: 's3_a0_tool' });
  const a1 = await createRecord({
    toolName: 's3_a1_tool',
    // A module that cannot even be imported leaves no Fiber behind.
    source: "throw new Error('module import failed');\n",
  });
  const a2 = await createRecord({
    toolName: 's3_a2_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-s3-a2')};`,
      "export const inject = ['tools'];",
      'export function apply(ctx) {',
      '  ctx.effect(() => {',
      "    const dispose = ctx.tools.register({ name: 's3_a2_tool', description: 'S3 probe' });",
      "    return () => { if (typeof dispose === 'function') dispose(); };",
      '  });',
      "  throw new Error('tail exploded');",
      '}',
      '',
    ].join('\n'),
  });
  await writeIndex([
    { ...a0.record, supersededBy: { acp: supersedeMarker(a1.record) } },
    { ...a1.record, supersededBy: { acp: supersedeMarker(a2.record) } },
    a2.record,
  ]);

  const ctx = await boot();
  const session = await mountSession(ctx, dataRoot, (mountCtx, config) => mountIncludeTree(mountCtx, config));
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.equal(rows.get(a2.record.id).reason, 'plugin-apply-failed');
  assert.equal(rows.get(a0.record.id).status, 'active',
    'the chain must continue past a middle version with no Fiber');
  assert.ok(session.mounted.has(a0.record.id));
  assert.deepEqual(liveToolNames(ctx), [a0.toolName]);
  await session.dispose();
  const state = await fs.readFile(paths.statePath('acp'), 'utf8');
  assert.ok(state.length > 0);
});

test('S1b: a mixed tree rejected at the first refresh is actually released', async (t) => {
  const { dataRoot, createRecord, writeIndex } = await fixture(t);
  const predecessor = await createRecord({ toolName: 's1b_predecessor_tool' });
  const replacement = await createRecord({
    toolName: 's1b_replacement_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-s1b-replacement')};`,
      "export const inject = ['tools'];",
      'let attempts = 0;',
      'export function apply(ctx) {',
      '  attempts += 1;',
      '  ctx.effect(() => {',
      "    const dispose = ctx.tools.register({ name: 's1b_replacement_tool', description: 'S1b probe' });",
      "    return () => { if (typeof dispose === 'function') dispose(); };",
      '  });',
      "  if (attempts === 1) throw new Error('replacement exploded once');",
      '}',
      '',
    ].join('\n'),
  });
  const staleCopy = await createRecord({ toolName: 's1b_replacement_tool' });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
  ]);

  const ctx = await boot();
  const session = await mountSession(ctx, dataRoot, async (mountCtx, config) => {
    const adapter = await mountIncludeTree(mountCtx, config);
    const plainRefresh = adapter.refresh.bind(adapter);
    let calls = 0;
    adapter.refresh = async () => {
      calls += 1;
      if (calls === 1) {
        await fs.writeFile(config.path, `${JSON.stringify([
          { id: `shared-${predecessor.record.id}`, name: predecessor.record.moduleUrl },
          { id: `shared-${replacement.record.id}`, name: replacement.record.moduleUrl },
          { id: `shared-stale-${staleCopy.record.id}`, name: staleCopy.record.moduleUrl },
        ], null, 2)}\n`);
      }
      await plainRefresh();
    };
    return adapter;
  });
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.notEqual(rows.get(predecessor.record.id).status, 'active', 'a rejected tree is not reported active');
  assert.equal(session.adapter, null, 'a released mixed tree is not kept mounted');
  assert.deepEqual(liveToolNames(ctx), [], 'no chain tool remains callable after a rejected tree is released');
  const disposal = await session.dispose();
  assert.equal(disposal.released, true);
});

test('S4: a rejected rebuild with a live tool surface is kept and reported unreleased', async (t) => {
  const { dataRoot, createRecord, writeIndex, paths } = await fixture(t);
  const predecessor = await createRecord({ toolName: 's4_predecessor_tool' });
  const replacement = await createRecord({
    toolName: 's4_replacement_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-s4-replacement')};`,
      "export const inject = ['tools'];",
      'let attempts = 0;',
      'export function apply(ctx) {',
      '  attempts += 1;',
      '  ctx.effect(() => {',
      "    const dispose = ctx.tools.register({ name: 's4_replacement_tool', description: 'S4 probe' });",
      "    return () => { if (typeof dispose === 'function') dispose(); };",
      '  });',
      "  if (attempts === 1) throw new Error('replacement exploded once');",
      '}',
      '',
    ].join('\n'),
  });
  // The stale copy's effect disposer throws, so the mixed tree still has a
  // registered tool after the official child's dispose() resolves.
  const stuckCopy = await createRecord({
    toolName: 's4_stale_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-s4-stale')};`,
      "export const inject = ['tools'];",
      'export function apply(ctx) {',
      "  ctx.tools.register({ name: 's4_stale_tool', description: 'stuck stale probe' });",
      "  ctx.effect(() => () => { throw new Error('stale disposer exploded'); });",
      '}',
      '',
    ].join('\n'),
  });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
  ]);

  const ctx = await boot();
  let mounts = 0;
  let rejectedAdapter;
  const session = await mountSession(ctx, dataRoot, (mountCtx, config) => {
    mounts += 1;
    if (mounts === 2) {
      return (async () => {
        await fs.writeFile(config.path, `${JSON.stringify([
          { id: `shared-${predecessor.record.id}`, name: predecessor.record.moduleUrl },
          { id: `shared-stale-${stuckCopy.record.id}`, name: stuckCopy.record.moduleUrl },
        ], null, 2)}\n`);
        rejectedAdapter = await mountIncludeTree(mountCtx, config);
        return rejectedAdapter;
      })();
    }
    return mountIncludeTree(mountCtx, config);
  });
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.equal(mounts, 2);
  assert.equal(rows.get(predecessor.record.id).status, 'failed');
  assert.equal(session.unreleasedOldTree, true, 'the rejected tree was not proven released');
  assert.equal(session.adapter, rejectedAdapter, 'the unproven tree is kept for a disposal retry');
  assert.ok(liveToolNames(ctx).includes('s4_stale_tool'));

  const disposal = await session.dispose();
  assert.equal(disposal.released, false, 'the still-registered stale tool is not reported as released');
  const state = JSON.parse(await fs.readFile(paths.statePath('acp'), 'utf8'));
  assert.deepEqual(state.disposal, { released: false, entries: 0 });
});

test('S8: an unreadable catalogue during the rebuild proves no release and mounts no second tree', async (t) => {
  const { dataRoot, createRecord, writeIndex, paths } = await fixture(t);
  const predecessor = await createRecord({ toolName: 's8_predecessor_tool' });
  // Fails its first apply, so the fallback wants the predecessor back and has to
  // dispose the first subtree before mounting anything else.
  const replacement = await createRecord({
    toolName: 's8_replacement_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-s8-replacement')};`,
      "export const inject = ['tools'];",
      'let attempts = 0;',
      'export function apply(ctx) {',
      '  attempts += 1;',
      '  ctx.effect(() => {',
      "    const dispose = ctx.tools.register({ name: 's8_replacement_tool', description: 'S8 probe' });",
      "    return () => { if (typeof dispose === 'function') dispose(); };",
      '  });',
      "  if (attempts === 1) throw new Error('replacement exploded once');",
      '}',
      '',
    ].join('\n'),
  });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
  ]);

  const ctx = await boot({ tools: FakeToolsToggleAll });
  let mounts = 0;
  // The session object itself: the disposal fields below live on it, and the
  // `mountSession` helper returns a spread copy of the pre-disposal values.
  const created = createConsumerSession({
    ctx,
    config: { dataRoot },
    profile: 'acp',
    mountInclude: async (mountCtx, config) => {
      const adapter = await mountIncludeTree(mountCtx, config);
      mounts += 1;
      const plainDispose = adapter.dispose.bind(adapter);
      adapter.dispose = async () => {
        // The registry closes while our own tree is being torn down. Every row's
        // disposal runs as usual; what is gone is the ability to prove anything
        // about the tool surface afterwards.
        ctx.tools.broken = true;
        return plainDispose();
      };
      return adapter;
    },
  });
  await created.mount();
  const session = created.session;
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.equal(mounts, 1, 'an unproven release must not be followed by a second subtree');
  assert.equal(session.unreleasedOldTree, true, 'an unreadable catalogue is not a release proof');
  assert.equal(rows.get(replacement.record.id).reason, 'plugin-apply-failed');
  assert.equal(rows.get(predecessor.record.id).status, 'failed');
  assert.equal(rows.get(predecessor.record.id).reason, 'include-unavailable', 'the restored row is not claimed active');
  assert.equal(session.disposed, false);

  const disposal = await created.dispose();
  assert.equal(disposal.released, false);
  assert.ok(
    session.disposeFailures.some((failure) => failure.code === 'E_CONSUMER_TOOL_SURFACE_UNVERIFIABLE'),
    `the disposal names the unprovable tool surface: ${JSON.stringify(session.disposeFailures)}`,
  );
  const state = JSON.parse(await fs.readFile(paths.statePath('acp'), 'utf8'));
  assert.deepEqual(state.disposal, { released: false, entries: 0 }, 'the persisted proof keeps its closed shape');
});

test('S9: an attribution window that could not be read is not read at rebuild time', async (t) => {
  const { dataRoot, createRecord, writeIndex, paths } = await fixture(t);
  const predecessor = await createRecord({ toolName: 's9_predecessor_tool' });
  const replacement = await createRecord({
    toolName: 's9_replacement_tool',
    source: [
      `export const name = ${JSON.stringify('dsh-s9-replacement')};`,
      "export const inject = ['tools'];",
      'let attempts = 0;',
      'export function apply(ctx) {',
      '  attempts += 1;',
      "  ctx.tools.register({ name: 's9_replacement_tool', description: 'S9 probe', parameters: { type: 'object', properties: {} } });",
      "  if (attempts === 1) throw new Error('replacement exploded once');",
      '}',
      '',
    ].join('\n'),
  });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
  ]);

  const ctx = await boot({ tools: FakeToolsToggleAll });
  let mounts = 0;
  const created = createConsumerSession({
    ctx,
    config: { dataRoot },
    profile: 'acp',
    mountInclude: async (mountCtx, config) => {
      const adapter = await mountIncludeTree(mountCtx, config);
      mounts += 1;
      if (mounts === 1) {
        const plainRefresh = adapter.refresh.bind(adapter);
        adapter.refresh = async () => {
          await plainRefresh();
          // The replacement's tool is registered now and the reads that would
          // attribute it fail. The catalogue answers again afterwards.
          ctx.tools.broken = true;
        };
      }
      return adapter;
    },
  });
  await created.mount();
  const session = created.session;
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  // The first subtree appeared during a window nobody observed, so its tool can
  // never be attributed. Reading the catalogue again at rebuild time does not
  // repair that: the proof stays unavailable and no second tree is mounted.
  assert.equal(session.toolSurfaceUnobservable, true, 'the unreadable window is recorded');
  assert.equal(session.ownedTools.size, 0, 'nothing could be attributed to that window');
  assert.equal(mounts, 1, 'an unobserved attribution window must not be followed by a second subtree');
  assert.equal(session.unreleasedOldTree, true);
  assert.equal(rows.get(replacement.record.id).reason, 'plugin-apply-failed');
  assert.equal(rows.get(predecessor.record.id).status, 'failed');
  assert.equal(rows.get(predecessor.record.id).reason, 'include-unavailable');

  ctx.tools.broken = false;
  const disposal = await created.dispose();
  assert.equal(disposal.released, false);
  assert.ok(
    session.disposeFailures.some((failure) => failure.code === 'E_CONSUMER_TOOL_SURFACE_UNVERIFIABLE'),
    `the disposal names the unprovable window: ${JSON.stringify(session.disposeFailures)}`,
  );
  const state = JSON.parse(await fs.readFile(paths.statePath('acp'), 'utf8'));
  assert.deepEqual(state.disposal, { released: false, entries: 0 }, 'the persisted proof keeps its closed shape');
});

test('S1c: a refresh that reports failure with a mixed live tree still releases it', async (t) => {
  const { dataRoot, createRecord, writeIndex } = await fixture(t);
  const predecessor = await createRecord({ toolName: 's1c_predecessor_tool' });
  const replacement = await createRecord({ toolName: 's1c_replacement_tool' });
  const staleCopy = await createRecord({ toolName: 's1c_replacement_tool' });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
  ]);

  const ctx = await boot();
  const session = await mountSession(ctx, dataRoot, async (mountCtx, config) => {
    const adapter = await mountIncludeTree(mountCtx, config);
    const plainRefresh = adapter.refresh.bind(adapter);
    let calls = 0;
    adapter.refresh = async () => {
      calls += 1;
      if (calls === 1) {
        await fs.writeFile(config.path, `${JSON.stringify([
          { id: `shared-${predecessor.record.id}`, name: predecessor.record.moduleUrl },
          { id: `shared-stale-${staleCopy.record.id}`, name: staleCopy.record.moduleUrl },
        ], null, 2)}\n`);
        await plainRefresh();
        // The official refresh reports failure after the mixed tree is live.
        throw new Error('Include refresh reported failure');
      }
      return plainRefresh();
    };
    return adapter;
  });
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.equal(rows.get(replacement.record.id).reason, 'include-unavailable',
    'the rejected row is a retryable host fact, not not-evaluated');
  assert.notEqual(rows.get(predecessor.record.id).status, 'active');
  assert.equal(session.adapter, null, 'the mixed tree is not kept after a failed refresh');
  assert.deepEqual(liveToolNames(ctx), [], 'no stale chain tool stays callable');
  await session.dispose();
});

test('S5: a rejected first refresh does not sticky-skip the next healthy start', async (t) => {
  const { dataRoot, createRecord, writeIndex } = await fixture(t);
  const predecessor = await createRecord({ toolName: 's5_predecessor_tool' });
  const replacement = await createRecord({ toolName: 's5_replacement_tool' });
  const staleCopy = await createRecord({ toolName: 's5_replacement_tool' });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
  ]);

  const firstCtx = await boot();
  const first = await mountSession(firstCtx, dataRoot, async (mountCtx, config) => {
    const adapter = await mountIncludeTree(mountCtx, config);
    const plainRefresh = adapter.refresh.bind(adapter);
    let calls = 0;
    adapter.refresh = async () => {
      calls += 1;
      if (calls === 1) {
        await fs.writeFile(config.path, `${JSON.stringify([
          { id: `shared-${predecessor.record.id}`, name: predecessor.record.moduleUrl },
          { id: `shared-stale-${staleCopy.record.id}`, name: staleCopy.record.moduleUrl },
        ], null, 2)}\n`);
      }
      return plainRefresh();
    };
    return adapter;
  });
  const firstRows = new Map(first.rows.map((row) => [row.id, row]));
  assert.equal(firstRows.get(replacement.record.id).reason, 'include-unavailable');
  await first.dispose();

  // A clean next start over the same shared data root must retry the healthy
  // replacement instead of treating the host-level report as a plugin failure.
  const secondCtx = await boot();
  const second = await mountSession(secondCtx, dataRoot, (mountCtx, config) => mountIncludeTree(mountCtx, config));
  const secondRows = new Map(second.rows.map((row) => [row.id, row]));
  assert.equal(secondRows.get(replacement.record.id).status, 'active',
    'include-unavailable is non-sticky and the healthy replacement is retried');
  assert.equal(secondRows.get(replacement.record.id).reason, null);
  assert.deepEqual(liveToolNames(secondCtx), [replacement.toolName]);
  await second.dispose();
});

test('S6: a recursive alias in the live list cannot skip release of a mixed tree', async (t) => {
  const { dataRoot, createRecord, writeIndex } = await fixture(t);
  const predecessor = await createRecord({ toolName: 's6_predecessor_tool' });
  const replacement = await createRecord({ toolName: 's6_replacement_tool' });
  const staleCopy = await createRecord({ toolName: 's6_replacement_tool' });
  await writeIndex([
    { ...predecessor.record, supersededBy: { acp: supersedeMarker(replacement.record) } },
    replacement.record,
  ]);

  const ctx = await boot();
  const session = await mountSession(ctx, dataRoot, async (mountCtx, config) => {
    const adapter = await mountIncludeTree(mountCtx, config);
    const plainRefresh = adapter.refresh.bind(adapter);
    const plainLive = adapter.liveEntries.bind(adapter);
    let calls = 0;
    adapter.refresh = async () => {
      calls += 1;
      if (calls === 1) {
        await fs.writeFile(config.path, `${JSON.stringify([
          { id: `shared-${predecessor.record.id}`, name: predecessor.record.moduleUrl },
          { id: `shared-stale-${staleCopy.record.id}`, name: staleCopy.record.moduleUrl },
        ], null, 2)}\n`);
        await plainRefresh();
        throw new Error('stale tree reported by Include');
      }
      return plainRefresh();
    };
    adapter.liveEntries = () => {
      const rows = plainLive();
      // A recursive YAML alias makes the live list cyclic. Comparing it must
      // report a mismatch, never throw and abandon the release proof.
      const loop = {};
      loop.self = loop;
      rows.push({ id: 'shared-recursive', name: 'recursive', options: { loop } });
      return rows;
    };
    return adapter;
  });
  const rows = new Map(session.rows.map((row) => [row.id, row]));

  assert.equal(rows.get(replacement.record.id).reason, 'include-unavailable');
  assert.equal(session.adapter, null, 'a mixed tree with a recursive alias is still released');
  assert.deepEqual(liveToolNames(ctx), [], 'no chain tool stays callable after a cyclic tree is rejected');
  const disposal = await session.dispose();
  assert.equal(disposal.released, true);
});
