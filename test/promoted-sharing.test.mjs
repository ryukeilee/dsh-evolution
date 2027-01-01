// Cross-entry publication, validation, compatibility and reconciliation.
//
// Every fixture lives under a fresh os.tmpdir() directory. Nothing here reads a
// real DSH home or a real promotion; the promoted plugin is synthesized with the
// same shape the Desktop promotion transaction writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildSharedRecord,
  consumerActivationRows,
  consumerCompositionEntries,
  consumerStateDocument,
  evaluateSharedRecord,
  hostCompatible,
  hostDigest,
  probeSharedCapabilities,
  publishSharedRecord,
  readConsumerState,
  readDisableState,
  readPromotedPlugin,
  readSharedIndex,
  reconcileSharedIndex,
  scanStableShareCandidates,
  setDisabledForProfile,
  sharingPaths,
  SHARED_DOCUMENT_MAX_BYTES,
  SHARED_STATUS,
  validateSharedRecord,
  writeConsumerState,
} from '../lib/promoted-sharing.js';
import { withToolCatalogueCapability } from '../lib/cordis-compat.js';

const HEX = (value) => crypto.createHash('sha256').update(value).digest('hex');
const HOST = { profile: 'desktop', dsh: '0.2.2-rc.1', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0', capturedAt: '2026-01-01T00:00:00.000Z' };
const CAPABILITIES = { fiberLifecycle: true, fiberAwait: true, include: true, toolsRegistry: true };

function scratch(name) {
  return fs.mkdtemp(path.join(os.tmpdir(), `evo-sharing-${name}-`));
}

async function fixture(t, { id = 'exp-share-1', pluginName = 'dsh-evolution-promoted-abcdefabcdef', moduleSource = null, inject = ['tools'], manifestName = null } = {}) {
  const root = await scratch('root');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = {
    dataRoot: root,
    presetDir: root,
    pluginRoot: path.join(root, 'promoted'),
    archiveDir: path.join(root, 'archive'),
    compositionPath: path.join(root, 'promoted.cordis.yml'),
  };
  const pluginDir = path.join(paths.pluginRoot, pluginName);
  await fs.mkdir(path.join(pluginDir, 'lib'), { recursive: true });
  const modulePath = path.join(pluginDir, 'lib', 'index.js');
  const source = moduleSource || `export const name = ${JSON.stringify(pluginName)};\nexport const inject = ${JSON.stringify(inject)};\nexport function apply(ctx) { ctx.on("shared/probe", (payload) => { payload.hits += 1; }); }\n`;
  await fs.writeFile(modulePath, source);
  await fs.writeFile(path.join(pluginDir, 'package.json'), `${JSON.stringify({ name: manifestName || pluginName, version: '0.1.0', private: true, type: 'module', main: 'lib/index.js' }, null, 2)}\n`);
  await fs.mkdir(paths.archiveDir, { recursive: true });
  const durable = {
    pluginName,
    pluginPath: pluginDir,
    moduleUrl: pathToFileURL(modulePath).href,
    rowId: `evolution-promoted-${pluginName.slice('dsh-evolution-promoted-'.length)}`,
  };
  const experiment = stableExperiment(id, durable);
  return { root, paths, pluginDir, modulePath, source, durable, experiment };
}

function stableExperiment(id, durable) {
  return {
    id,
    ownerId: 'desktop-owner',
    state: 'stable',
    stableCommittedAt: '2026-01-02T00:00:00.000Z',
    shareTargets: ['acp', 'web'],
    canary: {
      promotionTimestamp: '2026-01-01T23:00:00.000Z',
      healthObservationWindow: 2,
      startupVerified: true,
      observations: [{ barrierId: 'startup:desktop' }, { barrierId: 'post:desktop' }],
    },
    decision: { version: 1, kind: 'benefit', source: 'canary-passed' },
    durable,
  };
}

async function buildRecord(env, overrides = {}) {
  return buildSharedRecord({
    paths: env.paths,
    experiment: overrides.experiment ?? env.experiment,
    durable: overrides.durable ?? env.durable,
    journal: null,
    approvedProfiles: overrides.approvedProfiles ?? env.experiment.shareTargets,
    host: overrides.host ?? HOST,
    capabilities: overrides.capabilities ?? CAPABILITIES,
    source: { stableCommittedAt: overrides.stableCommittedAt ?? env.experiment.stableCommittedAt },
    ...overrides.buildOptions,
  });
}

test('a publication record is built only from a verified stable commit', async (t) => {
  const env = await fixture(t);
  const record = await buildRecord(env);
  assert.equal(record.id, env.durable.rowId);
  assert.deepEqual(record.approvedProfiles, ['acp', 'web']);
  assert.deepEqual(record.requiredServices, ['tools']);
  assert.deepEqual(record.requiredCapabilities, ['fiberLifecycle', 'fiberAwait', 'include', 'toolsRegistry']);
  assert.equal(record.stable.decision, 'benefit');
  assert.equal(record.sourceSha256, HEX(env.source));
  assert.equal(validateSharedRecord(record, env.paths).ok, true);

  // No stable commit time: not a stable fact.
  await assert.rejects(buildSharedRecord({
    paths: env.paths,
    experiment: { ...env.experiment, stableCommittedAt: undefined },
    durable: env.durable,
    approvedProfiles: ['acp'],
    host: HOST,
    capabilities: CAPABILITIES,
  }), /stable commit time/);
  // Canary window not satisfied.
  const shortCanary = { ...env.experiment, canary: { ...env.experiment.canary, observations: [{ barrierId: 'one' }] } };
  await assert.rejects(buildRecord(env, { experiment: shortCanary }), /health window/);
  // Startup canary never verified.
  const unverified = { ...env.experiment, canary: { ...env.experiment.canary, startupVerified: false } };
  await assert.rejects(buildRecord(env, { experiment: unverified }), /startup canary/);
  // A regression decision is not a publishable stable fact.
  const regression = { ...env.experiment, decision: { kind: 'regression' } };
  await assert.rejects(buildRecord(env, { experiment: regression }), /benefit decision/);
  // Desktop-only promotions are never published.
  await assert.rejects(buildRecord(env, { approvedProfiles: [] }), /Desktop-only/);
  // Only consumer profiles may be approved.
  await assert.rejects(buildRecord(env, { approvedProfiles: ['acp', 'mobile'] }), /acp, web/);
  // A missing host identity is unverifiable, not compatible.
  await assert.rejects(buildRecord(env, { host: { profile: 'desktop' } }), /host identity/);
  // A missing official capability cannot be attested.
  await assert.rejects(buildRecord(env, { capabilities: { fiberLifecycle: true, fiberAwait: true, include: false } }), /lifecycle capability/);
});

test('publishing is atomic, idempotent and refuses a conflicting source digest', async (t) => {
  const env = await fixture(t);
  const record = await buildRecord(env);
  const first = await publishSharedRecord(env.paths, record);
  assert.equal(first.status, 'published');
  const index = await readSharedIndex(env.paths);
  assert.equal(index.status, 'ok');
  assert.equal(index.records.length, 1);
  // Atomic writer leaves no temporary file behind.
  const leftovers = (await fs.readdir(path.dirname(sharingPaths(env.paths).indexPath))).filter((name) => name.includes('.tmp'));
  assert.deepEqual(leftovers, []);

  const again = await publishSharedRecord(env.paths, { ...record, publishedAt: '2026-02-01T00:00:00.000Z' });
  assert.equal(again.status, 'unchanged');
  assert.equal((await readSharedIndex(env.paths)).records[0].publishedAt, record.publishedAt);

  // A republish with the same id but different bytes is a conflict: verified
  // bytes are never silently replaced.
  const conflicting = { ...record, sourceSha256: 'f'.repeat(64) };
  const refusal = await publishSharedRecord(env.paths, conflicting);
  assert.equal(refusal.status, 'conflict');
  assert.equal((await readSharedIndex(env.paths)).records[0].sourceSha256, record.sourceSha256);
});

test('one malformed record does not discard the valid ones', async (t) => {
  const env = await fixture(t);
  const record = await buildRecord(env);
  await publishSharedRecord(env.paths, record);
  const indexPath = sharingPaths(env.paths).indexPath;
  const document = JSON.parse(await fs.readFile(indexPath, 'utf8'));
  document.plugins.push({ id: 'evolution-promoted-000000000000', schemaVersion: 1 });
  await fs.writeFile(indexPath, JSON.stringify(document));
  const index = await readSharedIndex(env.paths);
  assert.equal(index.status, 'ok');
  assert.deepEqual(index.records.map((row) => row.id), [record.id]);
  assert.equal(index.invalid.length, 1);
  assert.equal(index.invalid[0].reason, 'record-experiment-id');
});

test('source identity is read in place and rejects symlinks, mismatches and traversal', async (t) => {
  const env = await fixture(t);
  const plugin = await readPromotedPlugin(env.paths, env.durable);
  assert.equal(plugin.sourceSha256, HEX(env.source));

  // moduleUrl must match the promoted directory.
  await assert.rejects(readPromotedPlugin(env.paths, { ...env.durable, moduleUrl: pathToFileURL(path.join(env.root, 'elsewhere.js')).href }), /module URL/);
  // A symlinked plugin directory is refused even when it points inside.
  const linkDir = path.join(env.paths.pluginRoot, 'dsh-evolution-promoted-111111111111');
  await fs.symlink(env.pluginDir, linkDir);
  await assert.rejects(readPromotedPlugin(env.paths, { ...env.durable, pluginName: 'dsh-evolution-promoted-111111111111', moduleUrl: env.durable.moduleUrl }), /symbolic link|URL/);
  // A symlinked entry file is refused.
  const linkedModule = path.join(env.pluginDir, 'lib', 'linked.js');
  await fs.symlink(path.join(env.pluginDir, 'lib', 'index.js'), linkedModule);
  await assert.rejects(readPromotedPlugin(env.paths, { ...env.durable, entry: 'lib/linked.js', moduleUrl: pathToFileURL(linkedModule).href }), /symbolic link/);
  // Path traversal cannot leave the plugin directory.
  await assert.rejects(readPromotedPlugin(env.paths, { ...env.durable, entry: '../../escape.js', moduleUrl: env.durable.moduleUrl }), /manifest|missing|symbolic/);
});

test('the published source is hashed in bounded chunks and never retained as one buffer', async (t) => {
  const env = await fixture(t);
  // A source spanning several 1 MiB chunk boundaries must still hash to its
  // exact bytes: the digest is streamed, not assembled.
  const bigSource = Buffer.concat([
    Buffer.from(`export const name = ${JSON.stringify(env.durable.pluginName)};\n`),
    Buffer.alloc((2 * 1024 * 1024) + 7, 0x61),
  ]);
  await fs.writeFile(env.modulePath, bigSource);
  const manifestPath = path.join(env.pluginDir, 'package.json');
  const manifestSource = await fs.readFile(manifestPath);

  // Reading the whole entry at once is exactly the unbounded read this covers,
  // so fail loudly if it happens instead of asserting on memory afterwards.
  const originalReadFile = fs.readFile;
  const readPaths = [];
  fs.readFile = async function patchedReadFile(file, ...rest) {
    const resolved = path.resolve(String(file));
    readPaths.push(resolved);
    if (resolved === path.resolve(env.modulePath)) throw new Error('the promoted source must not be read as one buffer');
    return originalReadFile.call(this, file, ...rest);
  };
  t.after(() => { fs.readFile = originalReadFile; });

  const plugin = await readPromotedPlugin(env.paths, env.durable);
  assert.equal(readPaths.includes(path.resolve(env.modulePath)), false, 'the entry was read as one buffer');
  assert.equal(readPaths.includes(path.resolve(manifestPath)), false, 'the manifest was read as one buffer');
  assert.equal(plugin.moduleBytes, undefined, 'the full source buffer must not be retained');
  assert.equal(plugin.manifestBytes, undefined, 'the full manifest buffer must not be retained');
  assert.equal(plugin.sourceSha256, HEX(bigSource));
  assert.equal(plugin.manifestSha256, HEX(manifestSource));

  // The manifest has to be parsed, so its read is bounded and fails closed: a
  // descriptor above the validation limit is refused instead of read into memory.
  await fs.writeFile(manifestPath, `{"name":${JSON.stringify(env.durable.pluginName)},"pad":"${'x'.repeat(1024 * 1024)}"}`);
  await assert.rejects(readPromotedPlugin(env.paths, env.durable), /exceeds the 1048576-byte validation limit/);
});

test('readPromotedPlugin can opt in to the exact source bytes from the same bounded read', async (t) => {
  const env = await fixture(t);
  const source = Buffer.concat([
    Buffer.from(`export const name = ${JSON.stringify(env.durable.pluginName)};\n// `),
    Buffer.alloc((1024 * 1024) + 17, 0x61),
    Buffer.from('é💠'),
    Buffer.from([0xff, 0xfe, 0x80]),
    Buffer.alloc((1024 * 1024) + 5, 0x62),
  ]);
  await fs.writeFile(env.modulePath, source);
  const manifestPath = path.join(env.pluginDir, 'package.json');

  const plain = await readPromotedPlugin(env.paths, env.durable);
  assert.equal(Object.hasOwn(plain, 'source'), false, 'the default call must not add a source field');
  assert.equal(plain.source, undefined);
  assert.equal(plain.sourceSha256, HEX(source));
  assert.equal(plain.moduleBytes, undefined);
  assert.equal(plain.manifestBytes, undefined);

  const explicitFalse = await readPromotedPlugin(env.paths, { ...env.durable, includeSource: false });
  assert.equal(Object.hasOwn(explicitFalse, 'source'), false);
  assert.equal(explicitFalse.sourceSha256, plain.sourceSha256);

  // The opt-in call must still stream the source and manifest through handles,
  // never materializing either as one fs.readFile buffer.
  const originalReadFile = fs.readFile;
  const readPaths = [];
  fs.readFile = async function patchedReadFile(file, ...rest) {
    readPaths.push(path.resolve(String(file)));
    return originalReadFile.call(this, file, ...rest);
  };
  let opted;
  try {
    opted = await readPromotedPlugin(env.paths, { ...env.durable, includeSource: true });
  } finally {
    fs.readFile = originalReadFile;
  }
  assert.equal(readPaths.includes(path.resolve(env.modulePath)), false, 'opt-in source read must not use fs.readFile');
  assert.equal(readPaths.includes(path.resolve(manifestPath)), false, 'manifest read must not use fs.readFile');
  assert.equal(Buffer.isBuffer(opted.source), true, 'opt-in source is returned as a Buffer');
  assert.deepEqual(opted.source, source, 'returned bytes equal the on-disk source across chunks and invalid UTF-8');
  assert.equal(opted.source.length, source.length);
  assert.equal(opted.sourceSha256, plain.sourceSha256);
  assert.equal(opted.manifestSha256, plain.manifestSha256);
  assert.equal(opted.modulePath, plain.modulePath);
  assert.equal(opted.moduleBytes, undefined);
  assert.equal(opted.manifestBytes, undefined);

  // The size bound has the same error and boundary for both modes.
  await assert.rejects(
    readPromotedPlugin(env.paths, { ...env.durable, maxSourceBytes: source.length - 1 }),
    /Shared plugin source exceeds its size bound/,
  );
  await assert.rejects(
    readPromotedPlugin(env.paths, { ...env.durable, includeSource: true, maxSourceBytes: source.length - 1 }),
    /Shared plugin source exceeds its size bound/,
  );
  const atLimit = await readPromotedPlugin(env.paths, { ...env.durable, includeSource: true, maxSourceBytes: source.length });
  assert.equal(atLimit.source.length, source.length);
  assert.deepEqual(atLimit.source, source);
});

test('the consumer decides eligibility without executing an ineligible plugin', async (t) => {
  const env = await fixture(t);
  const record = await buildRecord(env);
  const currentHost = { ...HOST, profile: 'acp' };
  const base = {
    paths: env.paths,
    record,
    host: currentHost,
    capabilities: CAPABILITIES,
    services: { has: (name) => name === 'tools', memberPresent: () => true },
    mountedModuleUrls: [],
    disableState: { entries: [] },
    previousState: null,
  };
  const eligible = await evaluateSharedRecord({ ...base, profile: 'acp' });
  assert.equal(eligible.status, 'eligible');

  const unapproved = await evaluateSharedRecord({ ...base, profile: 'web' });
  assert.equal(unapproved.status, 'eligible', 'web is approved by the fixture');

  const notApproved = { ...record, approvedProfiles: ['web'] };
  assert.equal((await evaluateSharedRecord({ ...base, profile: 'acp', record: notApproved })).status, SHARED_STATUS.UNNAPPROVED);

  const disabled = await evaluateSharedRecord({ ...base, profile: 'acp', disableState: { entries: [{ pluginId: record.id, profile: 'acp', disabledAt: '2026-01-01' }] } });
  assert.equal(disabled.status, SHARED_STATUS.DISABLED);
  assert.equal(disabled.reason, 'operator-disabled');

  const publisher = await evaluateSharedRecord({ ...base, profile: 'desktop', host: { ...HOST, profile: 'desktop' }, kernelEnabled: true, services: { has: () => true, memberPresent: () => true } });
  assert.equal(publisher.status, SHARED_STATUS.DISABLED);
  assert.equal(publisher.reason, 'publisher-profile');
  // The same profile may consume its own publication when its kernel row is
  // disabled: no other mounter exists, so the consumer is the correct one.
  const publisherWithoutKernel = await evaluateSharedRecord({ ...base, profile: 'acp', host: currentHost, kernelEnabled: false });
  assert.equal(publisherWithoutKernel.status, 'eligible');

  const alreadyMounted = await evaluateSharedRecord({ ...base, profile: 'acp', mountedModuleUrls: [record.moduleUrl] });
  assert.equal(alreadyMounted.status, SHARED_STATUS.DISABLED);
  assert.equal(alreadyMounted.reason, 'already-mounted');

  const missingService = await evaluateSharedRecord({ ...base, profile: 'acp', services: { has: () => false, memberPresent: () => true } });
  assert.equal(missingService.status, SHARED_STATUS.INCOMPATIBLE);
  assert.equal(missingService.reason, 'missing-service');
  assert.deepEqual(missingService.services, ['tools']);

  const missingCapability = await evaluateSharedRecord({ ...base, profile: 'acp', capabilities: { ...CAPABILITIES, include: false } });
  assert.equal(missingCapability.status, SHARED_STATUS.INCOMPATIBLE);
  assert.equal(missingCapability.reason, 'missing-host-capability');

  // A different DSH release needs revalidation instead of a guessed mount.
  const revalidation = await evaluateSharedRecord({ ...base, profile: 'acp', host: { ...currentHost, dsh: '0.2.3-rc.1' } });
  assert.equal(revalidation.status, SHARED_STATUS.REVALIDATION);
  assert.equal(revalidation.reason, 'host-version-mismatch');

  // Nor may a record whose own `cordis` was never a version mount on a host that
  // cannot prove its Cordis either: two unreadable facts are not an agreement.
  // That record shape is what `shared-plugins revalidate --evidence` can write
  // (it only checks `typeof === 'string'` for the evidence host), and
  // `validateSharedRecord` accepts it, so its provenance is the record, not a
  // consumer typo.
  const unreadableRecord = { ...record, host: { ...record.host, cordis: 'unknown' } };
  assert.equal(validateSharedRecord(unreadableRecord, env.paths).ok, true, 'record-level host validation is shape-only');
  const unreadable = await evaluateSharedRecord({ ...base, profile: 'acp', record: unreadableRecord, host: { ...currentHost, cordis: null } });
  assert.equal(unreadable.status, SHARED_STATUS.REVALIDATION);
  assert.equal(unreadable.reason, 'host-facts-unparseable');

  // Tampered bytes are refused with the invalid status.
  await fs.writeFile(env.modulePath, 'tampered');
  const tampered = await evaluateSharedRecord({ ...base, profile: 'acp' });
  assert.equal(tampered.status, SHARED_STATUS.INVALID);
  assert.equal(tampered.reason, 'source-digest-mismatch');

  // A sticky previous failure is not retried on every boot.
  await fs.writeFile(env.modulePath, env.source);
  const failed = await evaluateSharedRecord({
    ...base, profile: 'acp',
    previousState: { plugins: [{ id: record.id, status: SHARED_STATUS.FAILED, sourceSha256: record.sourceSha256, hostDigest: hostDigest(currentHost) }] },
  });
  assert.equal(failed.status, SHARED_STATUS.FAILED);
  assert.equal(failed.sticky, true);
});

test('host identity comparison is capability-friendly but never version-blind', () => {
  const base = { dsh: '0.2.2-rc.1', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0' };
  assert.equal(hostCompatible(base, { ...base, cordis: '4.1.3', include: '1.1.7', node: 'v24.9.0' }).ok, true);
  assert.equal(hostCompatible(base, { ...base, dsh: '0.2.2-rc.2' }).reason, 'host-version-mismatch');
  assert.equal(hostCompatible(base, { ...base, cordis: '4.2.0' }).reason, 'cordis-version-mismatch');
  assert.equal(hostCompatible(base, { ...base, include: '1.2.0' }).reason, 'include-version-mismatch');
  assert.equal(hostCompatible(null, base).reason, 'host-facts-missing');
});

test('two unreadable host facts are not evidence of agreement', () => {
  const base = { dsh: '0.2.2-rc.1', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0' };
  // `validateSharedRecord` only requires strings for `cordis` / `include`, and
  // `shared-plugins revalidate --evidence` copies the evidence file's strings
  // into the record verbatim, so a record can carry a value that is no version.
  // When the live host cannot prove the same fact either, the two parsed values
  // used to be `null` on both sides and compared equal. "Neither side readable"
  // is an unproven fact, not a match, and it must stay distinguishable from a
  // genuine version mismatch.
  for (const [recorded, current] of [
    [{ ...base, cordis: 'n/a' }, { ...base, cordis: 'n/a' }],
    [{ ...base, cordis: 'unknown' }, { ...base, cordis: null }],
    [{ ...base, include: '' }, { ...base, include: 'unknown' }],
  ]) {
    assert.deepEqual(hostCompatible(recorded, current), { ok: false, reason: 'host-facts-unparseable' });
  }
  // One readable side keeps the existing mismatch reasons: the verdict that could
  // already be diagnosed is unchanged, only the value-blind `null === null` case
  // moves. Patch drift inside a `major.minor` still passes.
  assert.equal(hostCompatible(base, { ...base, cordis: null }).reason, 'cordis-version-mismatch');
  assert.equal(hostCompatible({ ...base, include: 'unknown' }, base).reason, 'include-version-mismatch');
  assert.equal(hostCompatible(base, { ...base, cordis: '4.2.0' }).reason, 'cordis-version-mismatch');
  assert.equal(hostCompatible(base, { ...base, cordis: '4.1.9', include: '1.1.7', node: 'v22.19.0' }).ok, true);
});

test('a Desktop-published record stays compatible with CLI consumers on supported Node majors', () => {
  // Desktop publishes from Electron's Node; ACP/Web consume from the user's CLI.
  // Both 22.x and >=24 are supported by engines, so a Node major difference is
  // normal and must not make the one shared record permanently unmountable.
  const desktop = { dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '1.0.10', node: 'v24.21.0' };
  for (const node of ['v24.21.0', 'v22.19.0', 'v26.13.1']) {
    assert.equal(hostCompatible(desktop, { ...desktop, node }).ok, true, `consumer on ${node}`);
  }
  // The Node fact still participates in the digest: a different runtime is a
  // different recorded identity, just not a compatibility rejection.
  assert.notEqual(hostDigest(desktop), hostDigest({ ...desktop, node: 'v22.19.0' }));
});

test('per-profile revocation and consumer state round-trip atomically', async (t) => {
  const env = await fixture(t);
  const record = await buildRecord(env);
  await publishSharedRecord(env.paths, record);
  await setDisabledForProfile(env.paths, { pluginId: record.id, profile: 'acp', disabled: true });
  const disabled = await readDisableState(env.paths);
  assert.equal(disabled.status, 'ok');
  assert.equal(disabled.entries.length, 1);
  await setDisabledForProfile(env.paths, { pluginId: record.id, profile: 'acp', disabled: false });
  assert.equal((await readDisableState(env.paths)).entries.length, 0);

  const state = consumerStateDocument({ profile: 'acp', host: HOST, indexUpdatedAt: '2026-01-01T00:00:00.000Z', compositionPath: '/tmp/x.yml', plugins: [{ id: record.id, status: 'active' }] });
  await writeConsumerState(env.paths, 'acp', state);
  const read = await readConsumerState(env.paths, 'acp');
  assert.equal(read.status, 'ok');
  assert.equal(read.state.plugins[0].status, 'active');
  assert.equal(compareJson(read.state, state), true);
});

function compareJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

test('consumer composition entries contain each record exactly once', async (t) => {
  const env = await fixture(t);
  const record = await buildRecord(env);
  const entries = consumerCompositionEntries([record, record, null]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, `shared-${record.id}`);
  assert.equal(entries[0].name, record.moduleUrl);
});

test('startup reconciliation republishes only explicit stable approvals', async (t) => {
  const env = await fixture(t, { id: 'exp-share-reconcile' });
  // A stable sidecar with an explicit approval and a committed durable identity.
  const manifestBytes = await fs.readFile(path.join(env.pluginDir, 'package.json'), 'utf8');
  const sidecar = {
    stableCommittedAt: '2026-01-02T00:00:00.000Z',
    shareTargets: ['acp'],
    durable: env.durable,
    canary: env.experiment.canary,
    decision: { kind: 'benefit' },
    // The verified publication identity is the durable stable fact a reconciler
    // must reuse; without it a republish is refused, never re-derived.
    publication: { sourceSha256: HEX(env.source), manifestSha256: HEX(manifestBytes), verifiedAt: '2026-01-02T00:00:00.000Z', host: HOST },
  };
  await fs.writeFile(path.join(env.paths.archiveDir, 'exp-share-reconcile.evidence.json'), JSON.stringify(sidecar));
  // A historical Desktop-only stable promotion stays out of the index.
  await fs.writeFile(path.join(env.paths.archiveDir, 'exp-desktop-only.evidence.json'), JSON.stringify({ ...sidecar, shareTargets: [] }));
  const candidates = await scanStableShareCandidates(env.paths);
  assert.deepEqual(candidates.map((row) => row.experimentId), ['exp-share-reconcile']);

  const newerHost = { ...HOST, dsh: '0.2.9-rc.9', cordis: '4.9.0', include: '1.9.0', node: 'v26.0.0' };
  const result = await reconcileSharedIndex({ paths: env.paths, host: newerHost, capabilities: CAPABILITIES });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.published.map((row) => row.id), [env.durable.rowId]);
  const index = await readSharedIndex(env.paths);
  assert.deepEqual(index.records[0].approvedProfiles, ['acp']);
  assert.equal(index.records[0].stable.canary.healthObservationWindow, 2);
  // The reconciler's own host is NOT adopted: the record keeps the identity the
  // promotion was verified on, so consumers on the new host wait for
  // revalidation instead of treating an unverified host as verified.
  assert.equal(index.records[0].host.dsh, HOST.dsh);
  assert.equal(index.records[0].host.cordis, HOST.cordis);

  // Reconcile again: the same stable fact is a no-op.
  const again = await reconcileSharedIndex({ paths: env.paths, host: HOST, capabilities: CAPABILITIES });
  assert.deepEqual(again.published, []);
  assert.ok(again.unchanged >= 1);
  assert.equal((await readSharedIndex(env.paths)).records.length, 1);
});

test('concurrent publications never lose a record and never expose a half write', async (t) => {
  const env = await fixture(t, { id: 'exp-share-concurrent' });
  const first = await buildRecord(env);
  // A second promoted plugin inside the same data root, published at the same
  // time as the first: the CAS retry must merge both records.
  const secondPluginName = 'dsh-evolution-promoted-1234567890ab';
  const secondDir = path.join(env.paths.pluginRoot, secondPluginName);
  await fs.mkdir(path.join(secondDir, 'lib'), { recursive: true });
  await fs.writeFile(path.join(secondDir, 'lib', 'index.js'), env.source);
  await fs.writeFile(path.join(secondDir, 'package.json'), `${JSON.stringify({ name: secondPluginName, version: '0.1.0', type: 'module', main: 'lib/index.js' })}\n`);
  const secondRecord = await buildRecord(env, {
    durable: { pluginName: secondPluginName, pluginPath: secondDir, moduleUrl: pathToFileURL(path.join(secondDir, 'lib', 'index.js')).href, rowId: 'evolution-promoted-1234567890ab' },
    experiment: { ...env.experiment, id: 'exp-share-concurrent-2', durable: { pluginName: secondPluginName, pluginPath: secondDir, moduleUrl: pathToFileURL(path.join(secondDir, 'lib', 'index.js')).href, rowId: 'evolution-promoted-1234567890ab' } },
  });
  // A stray temporary file left by a crashed writer is ignored, because only
  // the published name is ever read.
  const sharedDir = path.dirname(sharingPaths(env.paths).indexPath);
  await fs.mkdir(sharedDir, { recursive: true });
  await fs.writeFile(path.join(sharedDir, '.shared-crashed-writer.tmp'), '{"partial":');
  const results = await Promise.all([
    publishSharedRecord(env.paths, first),
    publishSharedRecord(env.paths, secondRecord),
  ]);
  assert.deepEqual(results.map((row) => row.status).sort(), ['published', 'published']);
  const index = await readSharedIndex(env.paths);
  assert.equal(index.status, 'ok');
  assert.equal(index.records.length, 2);
  assert.deepEqual(index.records.map((row) => row.id).sort(), [first.id, secondRecord.id].sort());
});

test('a leftover lease file from the previous protocol does not block publishing', async (t) => {
  const env = await fixture(t, { id: 'exp-share-legacy-lock' });
  const record = await buildRecord(env);
  const sharedDir = path.dirname(sharingPaths(env.paths).indexPath);
  await fs.mkdir(sharedDir, { recursive: true });
  // The lock is a SQLite transaction now. A lease file left by an older version
  // is not ownership and must not wedge publishing; it is preserved as unknown
  // on-disk state instead of being guessed at.
  const legacy = path.join(sharedDir, '.publish.lock');
  const legacyBytes = JSON.stringify({ token: 'legacy-owner', pid: 999_999_999, hostname: os.hostname(), at: new Date(0).toISOString() });
  await fs.writeFile(legacy, legacyBytes);
  const published = await publishSharedRecord(env.paths, record);
  assert.equal(published.status, 'published');
  assert.equal(await fs.readFile(legacy, 'utf8'), legacyBytes, 'unknown legacy state is preserved');
});

test('a reconciler never republishes a changed source or a missing identity', async (t) => {
  const env = await fixture(t, { id: 'exp-share-reconcile-tamper' });
  const manifestBytes = await fs.readFile(path.join(env.pluginDir, 'package.json'), 'utf8');
  const sidecar = {
    stableCommittedAt: '2026-01-02T00:00:00.000Z',
    shareTargets: ['acp'],
    durable: env.durable,
    canary: env.experiment.canary,
    decision: { kind: 'benefit' },
    publication: { sourceSha256: HEX(env.source), manifestSha256: HEX(manifestBytes), verifiedAt: '2026-01-02T00:00:00.000Z', host: HOST },
  };
  const sidecarPath = path.join(env.paths.archiveDir, 'exp-share-reconcile-tamper.evidence.json');
  await fs.writeFile(sidecarPath, JSON.stringify(sidecar));
  // The plugin bytes changed after the stable commit: refuse, do not launder.
  await fs.writeFile(env.modulePath, 'tampered after stable commit');
  const tampered = await reconcileSharedIndex({ paths: env.paths, host: HOST, capabilities: CAPABILITIES });
  assert.deepEqual(tampered.published, []);
  assert.equal((await readSharedIndex(env.paths)).records.length, 0);
  assert.ok(tampered.skipped.some((row) => /verified promotion source|differs/.test(String(row.reason))), JSON.stringify(tampered.skipped));

  // A stable approval with no recorded publication identity cannot be rebuilt
  // from the reconciler's current view either.
  await fs.writeFile(env.modulePath, env.source);
  await fs.writeFile(sidecarPath, JSON.stringify({ ...sidecar, publication: undefined }));
  const anonymous = await reconcileSharedIndex({ paths: env.paths, host: HOST, capabilities: CAPABILITIES });
  assert.deepEqual(anonymous.published, []);
  assert.ok(anonymous.skipped.some((row) => row.reason === 'no-verified-publication-identity'), JSON.stringify(anonymous.skipped));
});

test('Cordis object-form inject declarations gate compatibility by required services', async (t) => {
  const env = await fixture(t, {
    id: 'exp-share-object-inject',
    // The official Cordis object form maps service name -> intercept config.
    moduleSource: 'export const name = "declared";\nexport const inject = { kernelOnlyService: {} };\nexport function apply() {}\n',
  });
  const record = await buildRecord(env);
  assert.deepEqual(record.requiredServices, ['kernelOnlyService']);
  const decision = await evaluateSharedRecord({
    paths: env.paths,
    record,
    profile: 'acp',
    host: { ...HOST, profile: 'acp' },
    capabilities: CAPABILITIES,
    services: { has: (name) => name === 'tools', memberPresent: () => true },
    mountedModuleUrls: [],
    disableState: { entries: [] },
    previousState: null,
  });
  assert.equal(decision.status, SHARED_STATUS.INCOMPATIBLE);
  assert.equal(decision.reason, 'missing-service');
  assert.deepEqual(decision.services, ['kernelOnlyService']);
  // The declared object-form service is the only requirement, so providing it
  // makes the record eligible even when unrelated services are absent.
  assert.equal((await evaluateSharedRecord({
    paths: env.paths, record, profile: 'acp', host: { ...HOST, profile: 'acp' }, capabilities: CAPABILITIES,
    services: { has: (name) => name === 'kernelOnlyService', memberPresent: () => true },
    mountedModuleUrls: [], disableState: { entries: [] }, previousState: null,
  })).status, 'eligible');
});

test('consumerActivationRows discards malformed rows and keeps shaped activation rows', () => {
  assert.deepEqual(
    consumerActivationRows({ plugins: [null, [], {}, { id: '' }, { id: 'kept', status: 'active' }] }).map((row) => row.id),
    ['kept'],
  );
  assert.deepEqual(consumerActivationRows(null), []);
  assert.deepEqual(consumerActivationRows({ plugins: 'not-an-array' }), []);
});

// 2026-12-13 审计（切片 A1）：`probeSharedCapabilities()` 曾自己实现了一份
// 「工具目录方法是否存在」的判定，钉死在 0.3.0-rc.1 之前的方法名
// （`typeof ctx.tools.schemas === 'function'`）。那是 `schemas`/`getAll` 重命名的
// 第二份实现：在可读的 0.3.0-rc.1 宿主上返回 false，在会抛错的 `schemas()`
// 宿主上返回 true。现在它复用 `lib/cordis-compat.js` 的唯一读取器。
test('toolsRegistry is the one catalogue reader, not a pinned method name', () => {
  const includeCapabilities = { entryResolver: true, treeAwait: true, refresh: true, liveRootEntries: true };
  const fiber = { state: 'active', uid: 'u', inject: {}, inertia: null, store: {} };
  const caps = (ctx) => probeSharedCapabilities({ ctx, includeCapabilities });

  // Both published method generations are the same registry fact.
  assert.equal(caps({ fiber, tools: { schemas: () => [{ name: 'read', parameters: {} }] } }).toolsRegistry, true);
  assert.equal(caps({ fiber, tools: { getAll: () => [{ name: 'read', parameters: {} }] } }).toolsRegistry, true);
  // The service can be reached through `ctx.get()` as well as `ctx.tools`.
  assert.equal(caps({ fiber, get: (name) => (name === 'tools' ? { getAll: () => [] } : null) }).toolsRegistry, true);

  // Readability, not presence: a broken read is not a usable tool surface.
  assert.equal(caps({ fiber, tools: { schemas() { throw new Error('closed registry'); } } }).toolsRegistry, false);
  assert.equal(caps({ fiber, tools: { schemas: () => null } }).toolsRegistry, false);
  assert.equal(caps({ fiber, tools: { schemas: () => [null] } }).toolsRegistry, false);
  assert.equal(caps({ fiber, tools: {} }).toolsRegistry, false);
  assert.equal(caps({ fiber }).toolsRegistry, false);
  assert.equal(caps(undefined).toolsRegistry, false);

  // The probe keeps its exact shape: only the value of toolsRegistry changed.
  assert.deepEqual(Object.keys(caps({ fiber })).sort(), ['fiberAwait', 'fiberLifecycle', 'include', 'toolsRegistry']);

  // The live mount path re-derives the flag from the same reader, so the
  // published probe can never disagree with the consumer's own decision.
  for (const ctx of [
    { fiber, tools: { schemas: () => [] } },
    { fiber, tools: { getAll: () => [] } },
    { fiber, tools: { schemas() { throw new Error('closed registry'); } } },
    { fiber },
  ]) {
    const probed = caps(ctx);
    assert.equal(withToolCatalogueCapability(probed, ctx).toolsRegistry, probed.toolsRegistry);
  }
  assert.equal(withToolCatalogueCapability(caps({ fiber, tools: { getAll: () => [] } }), { fiber }).toolsRegistry, false);
});

test('P: readPromotedPlugin rejects an intermediate directory symlink escaping the plugin directory', async (t) => {
  const env = await fixture(t);
  const outside = await scratch('outside');
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await fs.mkdir(path.join(outside, 'lib'), { recursive: true });
  await fs.writeFile(path.join(outside, 'lib', 'index.js'), 'export const name = "escaped";\n');
  await fs.symlink(outside, path.join(env.pluginDir, 'lib', 'linked'));
  await assert.rejects(readPromotedPlugin(env.paths, {
    ...env.durable,
    entry: 'lib/linked/index.js',
    moduleUrl: pathToFileURL(path.join(env.pluginDir, 'lib', 'linked', 'index.js')).href,
  }), /symbolic link|reached through/i);

  // A normal nested directory inside the plugin still passes the walk.
  await fs.mkdir(path.join(env.pluginDir, 'lib', 'nested'), { recursive: true });
  await fs.writeFile(path.join(env.pluginDir, 'lib', 'nested', 'index.js'), 'export const name = "nested";\n');
  const nested = await readPromotedPlugin(env.paths, {
    ...env.durable,
    entry: 'lib/nested/index.js',
    moduleUrl: pathToFileURL(path.join(env.pluginDir, 'lib', 'nested', 'index.js')).href,
  });
  assert.equal(nested.modulePath, path.join(env.pluginDir, 'lib', 'nested', 'index.js'));

  // Dot segments and backslashes never form a legal entry path.
  for (const entry of ['lib/./index.js', 'lib/../lib/index.js', 'lib\\index.js']) {
    await assert.rejects(readPromotedPlugin(env.paths, { ...env.durable, entry }), /entry path is invalid|missing/);
  }
});

test('N: one malformed revocation entry invalidates the whole table and is never rewritten away', async (t) => {
  const env = await fixture(t);
  const record = await buildRecord(env);
  await publishSharedRecord(env.paths, record);
  await setDisabledForProfile(env.paths, { pluginId: record.id, profile: 'acp', disabled: true });
  const { disablePath } = sharingPaths(env.paths);
  const document = JSON.parse(await fs.readFile(disablePath, 'utf8'));
  document.entries.push({ pluginId: record.id, profile: 'web' });
  const malformed = `${JSON.stringify(document, null, 2)}\n`;
  await fs.writeFile(disablePath, malformed);
  const state = await readDisableState(env.paths);
  assert.equal(state.status, 'invalid');
  assert.deepEqual(state.entries, [], 'a malformed entry must not be silently filtered from the revocation set');
  await assert.rejects(
    setDisabledForProfile(env.paths, { pluginId: record.id, profile: 'acp', disabled: false }),
    /revocation table is invalid/,
  );
  assert.equal(await fs.readFile(disablePath, 'utf8'), malformed, 'the damaged table is preserved byte for byte');
  const decision = await evaluateSharedRecord({
    paths: env.paths,
    record,
    profile: 'acp',
    host: { ...HOST, profile: 'acp' },
    capabilities: CAPABILITIES,
    services: { has: () => true, memberPresent: () => true },
    mountedModuleUrls: [],
    disableState: state,
    previousState: null,
  });
  assert.equal(decision.status, SHARED_STATUS.INVALID);
  assert.equal(decision.reason, 'disable-state-invalid');
});

test('X: shared publication documents are read through the bounded reader and fail closed when oversized', async (t) => {
  const env = await fixture(t);
  const record = await buildRecord(env);
  await publishSharedRecord(env.paths, record);
  await setDisabledForProfile(env.paths, { pluginId: record.id, profile: 'acp', disabled: true });
  const state = consumerStateDocument({ profile: 'acp', host: HOST, indexUpdatedAt: '2026-01-01T00:00:00.000Z', compositionPath: null, plugins: [] });
  await writeConsumerState(env.paths, 'acp', state);
  const oversized = Buffer.alloc(SHARED_DOCUMENT_MAX_BYTES + 1, 0x20);
  const shared = sharingPaths(env.paths);
  await fs.writeFile(shared.indexPath, oversized);
  await fs.writeFile(shared.disablePath, oversized);
  await fs.writeFile(shared.statePath('acp'), oversized);

  const index = await readSharedIndex(env.paths);
  assert.equal(index.status, 'unreadable');
  assert.deepEqual(index.records, []);
  const disable = await readDisableState(env.paths);
  assert.equal(disable.status, 'unreadable');
  assert.deepEqual(disable.entries, []);
  const consumer = await readConsumerState(env.paths, 'acp');
  assert.equal(consumer.status, 'unreadable');
  assert.equal(consumer.state, null);

  // Missing documents remain `absent`, not unreadable.
  await fs.rm(shared.indexPath);
  await fs.rm(shared.disablePath);
  await fs.rm(shared.statePath('acp'));
  assert.equal((await readSharedIndex(env.paths)).status, 'absent');
  assert.equal((await readDisableState(env.paths)).status, 'absent');
  assert.equal((await readConsumerState(env.paths, 'acp')).status, 'absent');
});

test('small promoted plugins and shared documents are not preallocated to their maximum bounds', async (t) => {
  const env = await fixture(t);
  const record = await buildRecord(env);
  await publishSharedRecord(env.paths, record);
  await setDisabledForProfile(env.paths, { pluginId: record.id, profile: 'acp', disabled: true });
  const state = consumerStateDocument({
    profile: 'acp',
    host: HOST,
    indexUpdatedAt: '2026-01-01T00:00:00.000Z',
    compositionPath: null,
    plugins: [{ id: record.id, status: 'active' }],
  });
  await writeConsumerState(env.paths, 'acp', state);

  const originalAllocUnsafe = Buffer.allocUnsafe;
  const track = async (operation) => {
    const sizes = [];
    Buffer.allocUnsafe = function trackedAllocUnsafe(size) {
      sizes.push(Number(size));
      return originalAllocUnsafe.call(Buffer, size);
    };
    try {
      const result = await operation();
      return { result, sizes };
    } finally {
      Buffer.allocUnsafe = originalAllocUnsafe;
    }
  };
  t.after(() => { Buffer.allocUnsafe = originalAllocUnsafe; });

  // A small source and manifest must not allocate the 1 MiB digest buffer or a
  // 1 MiB+1 manifest buffer just because those are the validation limits.
  const manifestBytes = await fs.readFile(path.join(env.pluginDir, 'package.json'));
  const smallBound = 256 * 1024;
  for (const includeSource of [false, true]) {
    const { result: plugin, sizes } = await track(() => readPromotedPlugin(env.paths, {
      ...env.durable,
      ...(includeSource ? { includeSource: true } : {}),
    }));
    assert.ok(sizes.every((size) => size < smallBound), `small plugin read allocated ${JSON.stringify(sizes)}`);
    assert.equal(plugin.sourceSha256, HEX(env.source));
    assert.equal(plugin.manifestSha256, HEX(manifestBytes));
    if (includeSource) {
      assert.deepEqual(plugin.source, Buffer.from(env.source));
    } else {
      assert.equal(Object.hasOwn(plugin, 'source'), false);
    }
  }

  // The same applies to small shared documents read with the 4 MiB document
  // bound, and to missing documents that cannot be read at all.
  const documentReaders = [
    ['index', () => readSharedIndex(env.paths), 'ok'],
    ['disable', () => readDisableState(env.paths), 'ok'],
    ['consumer state', () => readConsumerState(env.paths, 'acp'), 'ok'],
  ];
  for (const [label, read, expectedStatus] of documentReaders) {
    const { result, sizes } = await track(read);
    assert.equal(result.status, expectedStatus, `${label} small read status`);
    assert.ok(sizes.every((size) => size < smallBound), `${label} small read allocated ${JSON.stringify(sizes)}`);
  }

  const shared = sharingPaths(env.paths);
  await fs.rm(shared.indexPath);
  await fs.rm(shared.disablePath);
  await fs.rm(shared.statePath('acp'));
  for (const [label, read] of [
    ['index', () => readSharedIndex(env.paths)],
    ['disable', () => readDisableState(env.paths)],
    ['consumer state', () => readConsumerState(env.paths, 'acp')],
  ]) {
    const { result, sizes } = await track(read);
    assert.equal(result.status, 'absent', `${label} missing read status`);
    assert.ok(sizes.every((size) => size < smallBound), `${label} missing read allocated ${JSON.stringify(sizes)}`);
  }
});

test('promoted source and manifest boundary semantics stay unchanged', async (t) => {
  const env = await fixture(t);
  const manifestPath = path.join(env.pluginDir, 'package.json');
  const originalManifest = await fs.readFile(manifestPath);

  // A zero-byte source hashes as the empty byte string and is returned as an
  // empty Buffer only when the caller opts in.
  await fs.writeFile(env.modulePath, Buffer.alloc(0));
  const emptyDefault = await readPromotedPlugin(env.paths, env.durable);
  assert.equal(emptyDefault.sourceSha256, HEX(Buffer.alloc(0)));
  assert.equal(Object.hasOwn(emptyDefault, 'source'), false);
  const emptyWithSource = await readPromotedPlugin(env.paths, { ...env.durable, includeSource: true });
  assert.equal(emptyWithSource.sourceSha256, emptyDefault.sourceSha256);
  assert.deepEqual(emptyWithSource.source, Buffer.alloc(0));
  const emptyAtLimit = await readPromotedPlugin(env.paths, { ...env.durable, includeSource: true, maxSourceBytes: 0 });
  assert.equal(emptyAtLimit.source.length, 0);

  // Exactly at the source bound is accepted; one byte below it is refused with
  // the same error in both modes.
  const source = Buffer.from('export const name = "boundary";\n');
  await fs.writeFile(env.modulePath, source);
  const atBound = await readPromotedPlugin(env.paths, { ...env.durable, includeSource: true, maxSourceBytes: source.length });
  assert.deepEqual(atBound.source, source);
  assert.equal(atBound.sourceSha256, HEX(source));
  for (const includeSource of [false, true]) {
    await assert.rejects(
      readPromotedPlugin(env.paths, {
        ...env.durable,
        ...(includeSource ? { includeSource: true } : {}),
        maxSourceBytes: source.length - 1,
      }),
      /Shared plugin source exceeds its size bound/,
    );
  }

  // The manifest bound keeps its exact error text.
  const oversizedManifest = Buffer.from(`{"name":${JSON.stringify(env.durable.pluginName)},"pad":"${'x'.repeat(1024 * 1024)}"}`);
  await fs.writeFile(manifestPath, oversizedManifest);
  await assert.rejects(
    readPromotedPlugin(env.paths, env.durable),
    /Shared plugin manifest exceeds the 1048576-byte validation limit/,
  );
  await fs.writeFile(manifestPath, originalManifest);

  // Missing directories and wrong entry types keep their closed rejection.
  await assert.rejects(
    readPromotedPlugin(env.paths, {
      ...env.durable,
      pluginName: 'dsh-evolution-promoted-ffffffffffff',
      moduleUrl: pathToFileURL(path.join(env.paths.pluginRoot, 'dsh-evolution-promoted-ffffffffffff', 'lib', 'index.js')).href,
    }),
    /Shared plugin directory is missing or reached through a symbolic link/,
  );
  await fs.mkdir(path.join(env.pluginDir, 'lib', 'directory-entry'));
  await assert.rejects(
    readPromotedPlugin(env.paths, {
      ...env.durable,
      entry: 'lib/directory-entry',
      moduleUrl: pathToFileURL(path.join(env.pluginDir, 'lib', 'directory-entry')).href,
    }),
    /Shared plugin entry is missing or a symbolic link/,
  );

  // A symlinked manifest is not a regular manifest file.
  const realManifest = path.join(env.pluginDir, 'real-package.json');
  await fs.rename(manifestPath, realManifest);
  await fs.symlink(realManifest, manifestPath);
  await assert.rejects(
    readPromotedPlugin(env.paths, env.durable),
    /Shared plugin manifest is missing or a symbolic link/,
  );

  // A directory at a shared document path is unreadable, never thrown past the
  // reader's classification.
  const shared = sharingPaths(env.paths);
  await fs.mkdir(path.dirname(shared.indexPath), { recursive: true });
  await fs.rm(shared.indexPath, { force: true });
  await fs.mkdir(shared.indexPath);
  assert.equal((await readSharedIndex(env.paths)).status, 'unreadable');
});
