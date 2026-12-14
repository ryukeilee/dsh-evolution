// Operator CLI for the cross-entry publication index.
//
// Every fixture is a synthetic os.tmpdir() data root. The CLI is spawned as a
// real child process so argv handling, exit codes and JSON output are tested,
// not an in-process function.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  consumerStateDocument,
  evaluateSharedRecord,
  publishSharedRecord,
  readSharedIndex,
  recordedHostForProfile,
  sharingPaths,
  writeConsumerState,
} from '../lib/promoted-sharing.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'shared-plugins.mjs');
const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCTOR = path.join(REPO_ROOT, 'scripts', 'doctor.mjs');
const IMPORT_DATA = path.join(REPO_ROOT, 'scripts', 'import-evolution-data.mjs');
const HEX = (value) => crypto.createHash('sha256').update(value).digest('hex');
const pluginName = 'dsh-evolution-promoted-abcdefabcdef';
const pluginId = 'evolution-promoted-abcdefabcdef';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-shared-cli-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const pluginRoot = path.join(root, 'promoted');
  const pluginDir = path.join(pluginRoot, pluginName);
  await fs.mkdir(path.join(pluginDir, 'lib'), { recursive: true });
  const modulePath = path.join(pluginDir, 'lib', 'index.js');
  const source = 'export const name = "shared";\nexport const inject = ["tools"];\nexport function apply() {}\n';
  await fs.writeFile(modulePath, source);
  await fs.writeFile(path.join(pluginDir, 'package.json'), `${JSON.stringify({ name: pluginName, version: '0.1.0', type: 'module', main: 'lib/index.js' })}\n`);
  const record = {
    id: pluginId, schemaVersion: 1, experimentId: 'exp-cli', pluginName, moduleUrl: pathToFileURL(modulePath).href, entry: 'lib/index.js',
    sourceSha256: HEX(source), manifestSha256: HEX(await fs.readFile(path.join(pluginDir, 'package.json'))),
    publisherProfile: 'desktop', approvedProfiles: ['acp', 'web'],
    stable: { committedAt: '2026-01-02T00:00:00.000Z', promotionTimestamp: '2026-01-01T00:00:00.000Z', decision: 'benefit', canary: { healthObservationWindow: 2, observations: 2, startupVerified: true } },
    requiredServices: ['tools'], serviceMembers: {}, requiredCapabilities: ['fiberLifecycle', 'fiberAwait', 'include', 'toolsRegistry'],
    hostOnly: true, host: { dsh: '0.2.2-rc.1', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0', verifiedAt: '2026-01-02T00:00:00.000Z' },
    revalidation: [], publishedAt: '2026-01-02T00:00:00.000Z',
  };
  return { root, pluginRoot, modulePath, source, record };
}

function run(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(result.stdout); } catch { /* reported by callers */ }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

async function exists(file) {
  try { await fs.stat(file); return true; } catch { return false; }
}

test('list reports an absent index as Desktop-only', async (t) => {
  const env = await fixture(t);
  const result = run(['list', '--data-root', env.root, '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.indexStatus, 'absent');
  assert.deepEqual(result.json.records, []);
  assert.equal(result.json.consumers.acp.status, 'absent');
});

test('disable and enable revoke only that profile and only for a published record', async (t) => {
  const env = await fixture(t);
  assert.equal((await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, env.record)).status, 'published');

  const disabled = run(['disable', '--data-root', env.root, '--plugin', pluginId, '--profile', 'acp', '--json']);
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.equal(disabled.json.disabled, true);
  const listed = run(['list', '--data-root', env.root, '--json']);
  assert.deepEqual(listed.json.records[0].disabledProfiles, ['acp']);
  assert.deepEqual(listed.json.records[0].approvedProfiles, ['acp', 'web'], 'approval itself is untouched');

  const enabled = run(['enable', '--data-root', env.root, '--plugin', pluginId, '--profile', 'acp', '--json']);
  assert.equal(enabled.code, 0, enabled.stderr);
  assert.deepEqual(run(['list', '--data-root', env.root, '--json']).json.records[0].disabledProfiles, []);

  // Unknown records and non-consumer profiles are refused.
  assert.equal(run(['disable', '--data-root', env.root, '--plugin', 'evolution-promoted-000000000000', '--profile', 'acp']).code, 1);
  assert.equal(run(['disable', '--data-root', env.root, '--plugin', pluginId, '--profile', 'desktop']).code, 1);
  assert.equal(run(['disable', '--data-root', env.root]).code, 1);
});

test('reset clears a sticky consumer failure for exactly one plugin', async (t) => {
  const env = await fixture(t);
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, env.record);
  await fs.mkdir(path.join(env.root, 'shared-plugins', 'consumers'), { recursive: true });
  const state = consumerStateDocument({
    profile: 'acp', host: env.record.host, indexUpdatedAt: '2026-01-02T00:00:00.000Z', compositionPath: null,
    plugins: [{ id: pluginId, status: 'failed', reason: 'plugin-apply-failed' }, { id: 'evolution-promoted-000000000000', status: 'active' }],
  });
  await writeConsumerState({ dataRoot: env.root }, 'acp', state);
  const result = run(['reset', '--data-root', env.root, '--plugin', pluginId, '--profile', 'acp', '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.cleared, true);
  const listed = run(['list', '--data-root', env.root, '--json']);
  assert.equal(listed.json.consumers.acp.plugins[0].status, 'pending-restart');
  assert.equal(listed.json.consumers.acp.plugins[1].status, 'active');
});

test('list reports an unreadable revocation table or consumer state as unreadable, never as "none"', async (t) => {
  const env = await fixture(t);
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, env.record);
  const shared = path.join(env.root, 'shared-plugins');

  // A revocation table that cannot be parsed proves nothing about which profiles
  // are revoked. Reporting `[]` here would claim "no revocation" for a data root
  // where the doctor reports the same file as blocking.
  await fs.writeFile(path.join(shared, 'disabled.json'), '{ not json');
  const revoked = run(['list', '--data-root', env.root, '--json']);
  assert.equal(revoked.json.disableStatus, 'invalid');
  assert.equal(revoked.json.records[0].disabledProfiles, null, 'unknown is not an empty revocation list');
  assert.equal(revoked.json.ok, false, 'the verdict covers the state the report read');
  assert.equal(revoked.code, 2, 'the header documents 2 for unreadable state');
  // The restart projection is reported in every state, a failed verdict
  // included: a missing key reads as "nothing pending", while the empty arrays
  // say "no *provable* pending restart" for a state this report cannot read.
  assert.deepEqual(revoked.json.pendingRestartProfiles, [], 'an unreadable revocation table still reports the projection');
  assert.deepEqual(revoked.json.pendingRestartDetails, [], 'the details key is never dropped');
  await fs.rm(path.join(shared, 'disabled.json'));

  // Same shape for a consumer's own state: no activation rows cannot be proven.
  await fs.mkdir(path.join(shared, 'consumers'), { recursive: true });
  await fs.writeFile(path.join(shared, 'consumers', 'acp.json'), '{ oops');
  const damaged = run(['list', '--data-root', env.root, '--json']);
  assert.equal(damaged.json.consumers.acp.status, 'invalid');
  assert.equal(damaged.json.consumers.acp.plugins, null);
  assert.deepEqual(damaged.json.consumers.web.plugins, [], 'an absent state was never recorded, so it has no rows');
  assert.equal(damaged.json.ok, false);
  assert.equal(damaged.code, 2);
  assert.deepEqual(damaged.json.pendingRestartProfiles, []);
  assert.deepEqual(damaged.json.pendingRestartDetails, []);

  // The healthy data root is unchanged: absent tables are a real "none".
  await fs.rm(path.join(shared, 'consumers', 'acp.json'));
  const healthy = run(['list', '--data-root', env.root, '--json']);
  assert.equal(healthy.json.ok, true);
  assert.equal(healthy.code, 0);
  assert.deepEqual(healthy.json.records[0].disabledProfiles, []);
});

test('reset reports cleared:false when no activation row matches', async (t) => {
  const env = await fixture(t);
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, env.record);
  await fs.mkdir(path.join(env.root, 'shared-plugins', 'consumers'), { recursive: true });
  const state = consumerStateDocument({
    profile: 'acp', host: env.record.host, indexUpdatedAt: '2026-01-02T00:00:00.000Z', compositionPath: null,
    plugins: [{ id: pluginId, status: 'failed', reason: 'plugin-apply-failed' }],
  });
  await writeConsumerState({ dataRoot: env.root }, 'acp', state);

  // A typo'd but well-shaped id, and the wrong profile for a real failure, both
  // have no row to reset: the receipt must not claim a change that did not
  // happen, and the sticky failure must stay exactly as it was.
  const typo = run(['reset', '--data-root', env.root, '--plugin', 'evolution-promoted-ffffffffffff', '--profile', 'acp', '--json']);
  assert.equal(typo.code, 0, typo.stderr);
  assert.equal(typo.json.cleared, false);
  assert.equal(typo.json.detail, 'no-activation-row');
  const wrongProfile = run(['reset', '--data-root', env.root, '--plugin', pluginId, '--profile', 'web', '--json']);
  assert.equal(wrongProfile.json.cleared, false);
  const listed = run(['list', '--data-root', env.root, '--json']);
  assert.equal(listed.json.consumers.acp.plugins[0].status, 'failed', 'the sticky failure was not rewritten');

  const real = run(['reset', '--data-root', env.root, '--plugin', pluginId, '--profile', 'acp', '--json']);
  assert.equal(real.json.cleared, true);
});

// A separate case rather than more assertions in the mixed one above, because
// that fixture publishes and writes consumer state first (both take the publish
// lock, so `.publish.lock.sqlite` legitimately exists) and ends in a successful
// reset; the negative and positive halves would then fight over the same file.
// The guarantee under test is about bytes and locks, not only the receipt.
test('a reset with no matching activation row takes no publish lock and rewrites no bytes', async (t) => {
  const env = await fixture(t);
  const sharing = sharingPaths({ dataRoot: env.root });
  const stateFile = sharing.statePath('acp');
  const otherId = 'evolution-promoted-ffffffffffff';
  const failedRow = (id) => consumerStateDocument({
    profile: 'acp', host: env.record.host, indexUpdatedAt: '2026-01-02T00:00:00.000Z', compositionPath: null,
    plugins: [{ id, status: 'failed', reason: 'plugin-apply-failed' }],
  });
  assert.equal((await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, env.record)).status, 'published');
  await writeConsumerState({ dataRoot: env.root }, 'acp', failedRow(otherId));
  // Publishing and the state write above both take the publish lock, so setup
  // leaves the lock database behind: the command under test starts from a root
  // where it does not exist, so its presence afterwards can only be its own.
  await fs.rm(sharing.lockPath, { force: true });
  assert.equal(await exists(sharing.lockPath), false);
  const before = HEX(await fs.readFile(stateFile));

  const noMatch = run(['reset', '--data-root', env.root, '--plugin', pluginId, '--profile', 'acp', '--json']);
  assert.equal(noMatch.code, 0, noMatch.stderr);
  assert.equal(noMatch.json.cleared, false);
  assert.equal(noMatch.json.detail, 'no-activation-row');
  assert.equal(await exists(sharing.lockPath), false, 'a no-op reset must not acquire the publish session lock');
  assert.equal(HEX(await fs.readFile(stateFile)), before, 'the consumer state document must stay byte-identical');

  // Positive control: the same command on a *matching* row must still serialize
  // under the publish lock. Without this, "no lock database" above would also
  // pass if the write path had simply stopped locking.
  await writeConsumerState({ dataRoot: env.root }, 'acp', failedRow(pluginId));
  await fs.rm(sharing.lockPath, { force: true });
  const matched = run(['reset', '--data-root', env.root, '--plugin', pluginId, '--profile', 'acp', '--json']);
  assert.equal(matched.code, 0, matched.stderr);
  assert.equal(matched.json.cleared, true);
  assert.equal(await exists(sharing.lockPath), true, 'the write path still serializes under the publish session lock');
  const cleared = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  assert.equal(cleared.plugins.length, 1);
  assert.equal(cleared.plugins[0].id, pluginId);
  assert.equal(cleared.plugins[0].status, 'pending-restart');
  assert.equal(cleared.plugins[0].reason, 'operator-reset');
});

test('revalidate adopts isolated-host evidence and refuses mismatched bytes', async (t) => {
  const env = await fixture(t);
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, env.record);
  const evidence = {
    schemaVersion: 1,
    kind: 'dsh-evolution-cross-entry-evidence',
    host: { dsh: '0.2.3-rc.1', cordis: '4.1.2', include: '1.1.4', node: 'v24.21.0' },
    plugins: [{ id: pluginId, sourceSha256: env.record.sourceSha256, profiles: { acp: { active: true }, web: { active: true } } }],
  };
  const evidencePath = path.join(env.root, 'evidence.json');
  await fs.writeFile(evidencePath, JSON.stringify(evidence));
  const result = run(['revalidate', '--data-root', env.root, '--evidence', evidencePath, '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.json.adopted[0].profiles, ['acp', 'web']);
  assert.equal(result.json.adopted[0].hostIdentityUpdated, true, 'every approved profile was verified');
  const index = await readSharedIndex({ dataRoot: env.root, pluginRoot: env.pluginRoot });
  assert.equal(index.records[0].host.dsh, '0.2.3-rc.1');
  assert.equal(index.records[0].revalidation.length, 1);
  assert.equal(index.records[0].revalidation[0].evidenceSha256, HEX(await fs.readFile(evidencePath)));
  assert.equal(index.records[0].publishedAt, env.record.publishedAt, 'revalidation keeps the publication identity');

  // Evidence that does not prove activation, or names other bytes, is refused.
  const noActivation = { ...evidence, plugins: [{ id: pluginId, sourceSha256: env.record.sourceSha256, profiles: { acp: { active: false } } }] };
  await fs.writeFile(evidencePath, JSON.stringify(noActivation));
  assert.equal(run(['revalidate', '--data-root', env.root, '--evidence', evidencePath]).code, 1);
  const otherBytes = { ...evidence, plugins: [{ id: pluginId, sourceSha256: 'f'.repeat(64), profiles: { acp: { active: true } } }] };
  await fs.writeFile(evidencePath, JSON.stringify(otherBytes));
  assert.equal(run(['revalidate', '--data-root', env.root, '--evidence', evidencePath]).code, 1);
});

test('revalidate parses and digests one single read of the evidence file', async (t) => {
  // The receipt digest is what the operator compares against the digest of the
  // evidence they reviewed, so the parsed host identity and that digest have to
  // describe the same bytes. Reading the path twice let a replacement in
  // between adopt a host identity from the first read while recording the digest
  // of the second: the receipt then describes evidence nobody reviewed. The
  // preload makes a second read return different bytes and counts the reads.
  const env = await fixture(t);
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, env.record);
  const reviewed = {
    schemaVersion: 1,
    kind: 'dsh-evolution-cross-entry-evidence',
    host: { dsh: '0.2.3-rc.1', cordis: '4.1.2', include: '1.1.4', node: 'v24.21.0' },
    plugins: [{ id: pluginId, sourceSha256: env.record.sourceSha256, profiles: { acp: { active: true }, web: { active: true } } }],
  };
  const replacement = { ...reviewed, host: { ...reviewed.host, dsh: '0.2.4-rc.1' } };
  const evidencePath = path.join(env.root, 'evidence.json');
  await fs.writeFile(evidencePath, JSON.stringify(reviewed));
  const replacementPath = path.join(env.root, 'replacement.json');
  await fs.writeFile(replacementPath, JSON.stringify(replacement));
  const countPath = path.join(env.root, 'evidence-reads.txt');
  const preload = path.join(REPO_ROOT, 'test', 'fixtures', 'G8', 'evidence-read-once.mjs');
  const result = spawnSync(process.execPath,
    ['--import', pathToFileURL(preload).href, CLI, 'revalidate', '--data-root', env.root, '--evidence', evidencePath, '--json'],
    {
      encoding: 'utf8',
      env: { ...process.env, EVIDENCE_SWAP_PATH: evidencePath, EVIDENCE_SWAP_REPLACEMENT: replacementPath, EVIDENCE_SWAP_COUNT: countPath },
    });
  assert.equal(result.status, 0, result.stderr);
  const index = await readSharedIndex({ dataRoot: env.root, pluginRoot: env.pluginRoot });
  assert.equal(await fs.readFile(countPath, 'utf8'), '1', 'the evidence file is read once, so no second snapshot can be adopted');
  assert.equal(index.records[0].host.dsh, '0.2.3-rc.1', 'the adopted host identity is the reviewed one');
  assert.equal(index.records[0].revalidation[0].evidenceSha256, HEX(await fs.readFile(evidencePath)),
    'the receipt digest describes the bytes that were parsed');
  assert.notEqual(index.records[0].revalidation[0].evidenceSha256, HEX(await fs.readFile(replacementPath)),
    'the digest is not taken from a later read of the same path');
});

test('usage errors and unknown commands fail closed', () => {
  assert.equal(run(['--help']).code, 0);
  assert.equal(run([]).code, 0);
  assert.equal(run(['frobnicate']).code, 1);
  assert.equal(run(['list', '--bogus']).code, 1);
});

async function secondRecord(env, suffix = '123456123456') {
  const id = `evolution-promoted-${suffix}`;
  const pluginName = `dsh-${id}`;
  const dir = path.join(env.pluginRoot, pluginName, 'lib');
  await fs.mkdir(dir, { recursive: true });
  const modulePath = path.join(dir, 'index.js');
  const source = 'export const name = "iteration";\nexport const inject = [];\nexport function apply() {}\n';
  await fs.writeFile(modulePath, source);
  const manifest = path.join(env.pluginRoot, pluginName, 'package.json');
  await fs.writeFile(manifest, `${JSON.stringify({ name: pluginName, version: '0.1.0', type: 'module', main: 'lib/index.js' })}\n`);
  return {
    ...env.record,
    id, pluginName, moduleUrl: pathToFileURL(modulePath).href,
    sourceSha256: HEX(source), manifestSha256: HEX(await fs.readFile(manifest)),
  };
}

test('approve widens an existing stable record without a new experiment or new bytes', async (t) => {
  const env = await fixture(t);
  // The record starts Desktop-only: approval is the only thing that changes.
  const record = { ...env.record, approvedProfiles: ['acp'] };
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, record);
  const result = run(['approve', '--data-root', env.root, '--plugin', pluginId, '--profile', 'web', '--approval', 'I approve sharing this verified plugin with Web', '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.status, 'updated');
  assert.deepEqual(result.json.approvedProfiles, ['acp', 'web']);
  const index = await readSharedIndex({ dataRoot: env.root, pluginRoot: env.pluginRoot });
  assert.deepEqual(index.records[0].approvedProfiles, ['acp', 'web']);
  assert.equal(index.records[0].sourceSha256, env.record.sourceSha256, 'verified bytes are unchanged');
  assert.equal(index.records[0].stable.committedAt, env.record.stable.committedAt, 'stable proof is unchanged');
  assert.equal(index.records[0].approvalExtensions.length, 1);
  assert.equal(index.records[0].approvalExtensions[0].profile, 'web');

  // Idempotent, and still refuses a missing approval.
  assert.equal(run(['approve', '--data-root', env.root, '--plugin', pluginId, '--profile', 'web']).code, 1);
  const repeat = run(['approve', '--data-root', env.root, '--plugin', pluginId, '--profile', 'web', '--approval', 'again', '--json']);
  assert.equal(repeat.json.status, 'already-approved');

  // A file changed after publication cannot be re-approved.
  await fs.writeFile(env.modulePath, 'export const name = "tampered";\n');
  assert.equal(run(['approve', '--data-root', env.root, '--plugin', pluginId, '--profile', 'acp', '--approval', 'x']).code, 1);
});

test('supersede and revoke-supersede are bounded, byte-bound and reversible', async (t) => {
  const env = await fixture(t);
  const replacement = await secondRecord(env);
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, env.record);
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, replacement);

  // Both must be approved in the profile already; approval is explicit.
  assert.equal(run(['supersede', '--data-root', env.root, '--old', pluginId, '--new', replacement.id, '--profile', 'acp']).code, 1);
  const approved = run(['approve', '--data-root', env.root, '--plugin', replacement.id, '--profile', 'acp', '--approval', 'approve the iteration', '--json']);
  assert.equal(approved.code, 0, approved.stderr);

  const superseded = run(['supersede', '--data-root', env.root, '--old', pluginId, '--new', replacement.id, '--profile', 'acp', '--approval', 'replace the older policy', '--json']);
  assert.equal(superseded.code, 0, superseded.stderr);
  const index = await readSharedIndex({ dataRoot: env.root, pluginRoot: env.pluginRoot });
  assert.equal(index.records[0].supersededBy.acp.recordId, replacement.id);
  assert.equal(index.records[0].supersededBy.acp.sourceSha256, replacement.sourceSha256);
  assert.equal(index.records[0].sourceSha256, env.record.sourceSha256, 'old bytes are preserved for rollback');
  assert.deepEqual(index.records[1].approvedProfiles, ['acp', 'web']);

  // Revoking disables the replacement in the profile and clears the marker.
  const revoked = run(['revoke-supersede', '--data-root', env.root, '--old', pluginId, '--profile', 'acp', '--approval', 'roll back to the previous plugin', '--json']);
  assert.equal(revoked.code, 0, revoked.stderr);
  const after = await readSharedIndex({ dataRoot: env.root, pluginRoot: env.pluginRoot });
  assert.equal(after.records[0].supersededBy, undefined);
  const disabled = run(['list', '--data-root', env.root, '--json']);
  assert.deepEqual(disabled.json.records[1].disabledProfiles, ['acp']);

  // A tampered replacement cannot be used as the new authority.
  await fs.writeFile(path.join(env.pluginRoot, replacement.pluginName, 'lib', 'index.js'), 'export const name = "tampered";\n');
  const reapply = run(['supersede', '--data-root', env.root, '--old', pluginId, '--new', replacement.id, '--profile', 'acp', '--approval', 'x']);
  assert.equal(reapply.code, 1);
});

test('supersession is stored per profile and chained replacements are refused', async (t) => {
  const env = await fixture(t);
  const replacement = await secondRecord(env);
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, env.record);
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, replacement);
  assert.equal(run(['approve', '--data-root', env.root, '--plugin', replacement.id, '--profile', 'acp', '--approval', 'ok acp']).code, 0);
  for (const profile of ['acp', 'web']) {
    const result = run(['supersede', '--data-root', env.root, '--old', pluginId, '--new', replacement.id, '--profile', profile, '--approval', `replace in ${profile}`, '--json']);
    assert.equal(result.code, 0, result.stderr);
  }
  const index = await readSharedIndex({ dataRoot: env.root, pluginRoot: env.pluginRoot });
  assert.deepEqual(Object.keys(index.records[0].supersededBy).sort(), ['acp', 'web']);

  // A second iteration in the same profile is bounded by the replacement's
  // own marker: repeating the same pair is a no-op, a different target is a
  // new generation that the consumer resolves to its terminal version.
  const chained = run(['supersede', '--data-root', env.root, '--old', pluginId, '--new', replacement.id, '--profile', 'acp', '--approval', 'again', '--json']);
  assert.equal(chained.json.status, 'already-superseded');
  const third = await secondRecord(env, '999999999999');
  await publishSharedRecord({ dataRoot: env.root, pluginRoot: env.pluginRoot }, third);
  assert.equal(run(['approve', '--data-root', env.root, '--plugin', third.id, '--profile', 'acp', '--approval', 'ok third']).code, 0);
  assert.equal(run(['supersede', '--data-root', env.root, '--old', replacement.id, '--new', third.id, '--profile', 'acp', '--approval', 'chain']).code, 0);
  const afterChain = await readSharedIndex({ dataRoot: env.root, pluginRoot: env.pluginRoot });
  assert.equal(afterChain.records[1].supersededBy.acp.recordId, third.id);
});

function runScript(script, args) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

test('doctor treats -h after a value option as a missing value', async (t) => {
  for (const flag of ['-h', '--help']) {
    const help = runScript(DOCTOR, [flag]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /dsh-evolution-doctor/);
    assert.equal(help.stderr, '');
  }

  const homeWithProfiles = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-doctor-short-help-profiles-'));
  t.after(() => fs.rm(homeWithProfiles, { recursive: true, force: true }));
  await fs.mkdir(path.join(homeWithProfiles, 'profiles', 'acp'), { recursive: true });
  await fs.writeFile(path.join(homeWithProfiles, 'profiles', 'acp', 'package.json'), `${JSON.stringify({ dsh: { profile: { bundles: ['dsh-evolution'] } } })}\n`);
  const missingHelpValue = runScript(DOCTOR, [
    '--json', '--home', homeWithProfiles, '--no-composition', '--profile', '-h',
  ]);
  assert.equal(missingHelpValue.status, 3);
  assert.match(missingHelpValue.stderr, /requires a value/);
  assert.doesNotMatch(missingHelpValue.stderr, /unknown --profile/);
  assert.equal(missingHelpValue.stdout, '');

  const missingLongHelpValue = runScript(DOCTOR, [
    '--json', '--home', homeWithProfiles, '--no-composition', '--profile', '--help',
  ]);
  assert.equal(missingLongHelpValue.status, 3);
  assert.match(missingLongHelpValue.stderr, /requires a value/);

  const homeWithoutProfiles = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-doctor-short-help-empty-'));
  t.after(() => fs.rm(homeWithoutProfiles, { recursive: true, force: true }));
  const shortValue = runScript(DOCTOR, [
    '--json', '--home', homeWithoutProfiles, '--no-composition', '--profile', '-web',
  ]);
  assert.notEqual(shortValue.status, 3, shortValue.stderr);
  assert.equal(JSON.parse(shortValue.stdout).detection.profile, '-web');

  const missingDataRootValue = runScript(DOCTOR, ['--data-root']);
  assert.equal(missingDataRootValue.status, 3);
  assert.match(missingDataRootValue.stderr, /requires a value/);
});

test('every package bin --help prints its own name on stdout and nothing on stderr', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const bins = Object.entries(manifest.bin || {});
  assert.ok(bins.length > 0, 'package.json declares at least one bin');
  for (const [name, script] of bins) {
    const result = runScript(path.join(REPO_ROOT, script), ['--help']);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.ok(result.stdout.length > 0, `${name}: stdout is empty`);
    assert.equal(result.stderr, '', `${name}: help must not write stderr`);
    const firstLine = result.stdout.split(/\r?\n/, 1)[0];
    assert.ok(firstLine.includes(name), `${name}: first help line is ${JSON.stringify(firstLine)}`);
  }
  const setupShort = runScript(path.join(REPO_ROOT, manifest.bin['dsh-evolution-setup']), ['-h']);
  assert.equal(setupShort.status, 0, setupShort.stderr);
  assert.equal(setupShort.stderr, '');
  assert.match(setupShort.stdout, /dsh-evolution-setup/);
});

test('import-evolution-data --help documents the real positional arguments on stdout', () => {
  for (const flag of ['--help', '-h']) {
    const result = runScript(IMPORT_DATA, [flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /Usage:/);
    assert.match(result.stdout, /node scripts\/import-evolution-data\.mjs <preset-snapshot> <destination> \[dockyard-snapshot\]/);
  }
});

test('doctor rejects an unknown --profile as usage, but keeps the empty-profile case unchanged', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-doctor-profile-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const args = ['--json', '--home', home, '--no-composition'];

  // No profiles/ directory: a requested name is not a typo we can prove.
  const empty = runScript(DOCTOR, [...args, '--profile', 'x']);
  assert.notEqual(empty.status, 3, empty.stderr);
  assert.ok(empty.stdout.length > 0, 'the existing diagnostic report is still produced');

  for (const profile of ['acp', 'web']) {
    const directory = path.join(home, 'profiles', profile);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'package.json'), `${JSON.stringify({ dsh: { profile: { bundles: ['dsh-evolution'] } } })}\n`);
  }
  const unknown = runScript(DOCTOR, [...args, '--profile', 'nosuch']);
  assert.equal(unknown.status, 3, unknown.stderr);
  assert.match(unknown.stderr, /unknown --profile "nosuch"/);
  assert.match(unknown.stderr, /acp/);
  assert.match(unknown.stderr, /web/);
  assert.equal(unknown.stdout, '', 'no diagnostic report for a usage error');

  const known = runScript(DOCTOR, [...args, '--profile', 'acp']);
  assert.notEqual(known.status, 3, known.stderr);
  assert.equal(JSON.parse(known.stdout).detection.profile, 'acp');

  // Mixed registration: only `desktop` lists dsh-evolution, but `acp` and `web`
  // are still real profile directories the operator can select explicitly, so
  // the usage error must not hide them.
  const mixed = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-doctor-profile-mixed-'));
  t.after(() => fs.rm(mixed, { recursive: true, force: true }));
  const mixedArgs = ['--json', '--home', mixed, '--no-composition'];
  for (const [profile, bundles] of [['desktop', ['dsh-evolution']], ['acp', []], ['web', []]]) {
    const directory = path.join(mixed, 'profiles', profile);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'package.json'), `${JSON.stringify({ dsh: { profile: { bundles } } })}\n`);
  }

  const typo = runScript(DOCTOR, [...mixedArgs, '--profile', 'webx']);
  assert.equal(typo.status, 3, typo.stderr);
  assert.equal(typo.stdout, '', 'no diagnostic report for a usage error');
  assert.match(typo.stderr, /unknown --profile "webx"/);
  assert.match(typo.stderr, /\bdesktop\b/, 'the profile that lists dsh-evolution is listed');
  assert.match(typo.stderr, /\bweb\b/, 'selectable profiles without dsh-evolution are listed too');

  const unregistered = runScript(DOCTOR, [...mixedArgs, '--profile', 'web']);
  assert.notEqual(unregistered.status, 3, unregistered.stderr);
  assert.equal(JSON.parse(unregistered.stdout).detection.profile, 'web');

  const auto = runScript(DOCTOR, mixedArgs);
  assert.notEqual(auto.status, 3, auto.stderr);
  const autoDetection = JSON.parse(auto.stdout).detection;
  assert.equal(autoDetection.profile, 'desktop');
  assert.equal(autoDetection.source, 'detected');
});

// An expected argument error is an operator-facing message, not a crash: one
// line on stderr, no call frames and no absolute paths from this machine. The
// assertion is exact equality so a trailing stack trace cannot slip through;
// the number of stack frames is deliberately not a contract anywhere.
test('doctor reports expected argument errors as exactly one stderr line', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-doctor-usage-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const base = ['--home', home, '--no-composition'];
  const cases = [
    { args: [...base, '--profile', '-h'], message: '--profile requires a value' },
    { args: [...base, '--profile', '--help'], message: '--profile requires a value' },
    { args: [...base, '--profile'], message: '--profile requires a value' },
    { args: ['--home'], message: '--home requires a value' },
    { args: ['--profile'], message: '--profile requires a value' },
    { args: ['--data-root'], message: '--data-root requires a value' },
    { args: ['--dsh-cli'], message: '--dsh-cli requires a value' },
    { args: [...base, '--data-root'], message: '--data-root requires a value' },
    { args: [...base, '--dsh-cli'], message: '--dsh-cli requires a value' },
    // --json must not change how a usage error is reported.
    { args: ['--json', '--profile', '-h'], message: '--profile requires a value' },
    { args: ['--json', '--profile', '--help'], message: '--profile requires a value' },
    { args: ['--json', '--home'], message: '--home requires a value' },
    { args: ['--json', '--data-root'], message: '--data-root requires a value' },
    { args: ['--json', '--dsh-cli'], message: '--dsh-cli requires a value' },
    { args: ['--no-composition', '--json', '--homes'], message: 'unknown argument: --homes' },
    { args: ['--bogus'], message: 'unknown argument: --bogus' },
    { args: ['--json', '--bogus'], message: 'unknown argument: --bogus' },
  ];
  for (const { args, message } of cases) {
    const result = runScript(DOCTOR, args);
    assert.equal(result.status, 3, `${JSON.stringify(args)}: ${result.stderr}`);
    assert.equal(result.stdout, '', `${JSON.stringify(args)}: a usage error prints no report`);
    assert.equal(result.stderr, `${message}\n`, `${JSON.stringify(args)}: expected one line, no stack`);
  }
});

// An unreadable directory is a finding, not a crash: the `doctor failed:` stack
// wrapper in doctor.mjs still exists for a real bug, but no input in these
// fixtures reaches it any more (every listing crosses a reported boundary).
test('an unlistable profiles directory is reported as unknown install state, not thrown out of the report', async (t) => {
  // This fixture used to escape as an uncaught throw: stdout empty and exit 3,
  // which the CLI documents as "the command line could not be parsed", exactly
  // when the operator needs the report most. A path that can be stat'ed but not
  // enumerated proves nothing about the profiles inside, so it is reported as
  // unknown install state instead of "no profile".
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-doctor-crash-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.writeFile(path.join(home, 'profiles'), 'not a directory\n');
  for (const args of [['--home', home], ['--home', home, '--json']]) {
    const result = runScript(DOCTOR, args);
    assert.ok([1, 2].includes(result.status), `${JSON.stringify(args)}: exit ${result.status}: ${result.stderr}`);
    assert.equal(result.stdout.length > 0, true, `${JSON.stringify(args)}: the report is still produced`);
    assert.doesNotMatch(result.stderr, /doctor failed:/, `${JSON.stringify(args)}: no uncaught throw`);
    assert.match(result.stdout, /ENOTDIR/, `${JSON.stringify(args)}: names the real listing error`);
    assert.doesNotMatch(result.stdout, /No profile under \$DSH_HOME\/profiles|No DSH profile directory/, `${JSON.stringify(args)}: an unlistable directory is not an absent one`);
  }
});

// The other half of the case above: a genuine unexpected throw must still keep
// its stack. No fixture input reaches the top-level wrapper any more, so this
// one injects the throw at the first unguarded fs call in `detectProfile`
// (`fs.existsSync(<home>/profiles)`; only the `readdirSync` after it is guarded).
// It depends on the wrapper alone, not on any unfixed defect shape.
test('an unexpected throw out of detectProfile still reports doctor failed: with a stack', async (t) => {
  // The injection rides on NODE_OPTIONS with an fs path, which is POSIX-shaped.
  if (process.platform === 'win32') { t.skip('NODE_OPTIONS --require injection is POSIX-only here'); return; }
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-doctor-injected-crash-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const stub = path.join(REPO_ROOT, 'test', 'fixtures', 'doctor-unexpected-throw.cjs');
  const spawnDoctor = (throwOn) => spawnSync(process.execPath, [DOCTOR, '--home', home, '--json'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : ''}--require ${stub}`,
      EVO_DOCTOR_THROW_STAT_ON: throwOn,
    },
  });

  const crashed = spawnDoctor(path.join(home, 'profiles'));
  assert.equal(crashed.status, 3, crashed.stderr);
  assert.equal(crashed.stdout.trim(), '', 'no report is printed once the throw escapes');
  assert.match(crashed.stderr, /doctor failed:/, 'keeps the crash prefix');
  assert.match(crashed.stderr, /ENOTDIR|EACCES/, 'keeps the real error');
  assert.match(crashed.stderr, /^\s+at /m, 'keeps the stack frames');

  // The stub is scoped to that one path: pointed anywhere else, the same
  // injected process produces the identical report an uninjected run does.
  const uninjected = runScript(DOCTOR, ['--home', home, '--json']);
  const elsewhere = spawnDoctor(path.join(home, 'not-profiles'));
  assert.equal(elsewhere.status, uninjected.status, `${elsewhere.stderr}${uninjected.stderr}`);
  const projection = (result) => {
    const report = JSON.parse(result.stdout);
    delete report.generatedAt; // the only field that moves between two runs
    return report;
  };
  assert.deepEqual(projection(elsewhere), projection(uninjected), 'the stub never changes an unrelated stat');
});

// ---------------------------------------------------------------------------
// Per-profile verified host identity
//
// `revalidate` used to move the record's single `host` for every approved
// profile, so an ACP-only evidence file also marked the record verified for
// Web. The fixture below is the whole decision: the same record, the same live
// host, and the consumer's own evaluation for each profile.
// ---------------------------------------------------------------------------

const LIVE_HOST = { dsh: '0.3.0-rc.1', cordis: '4.2.0', include: '1.2.0', node: 'v24.21.0' };
const CAPABILITIES = { fiberLifecycle: true, fiberAwait: true, include: true, toolsRegistry: true };
const SERVICES = { has: (name) => name === 'tools', memberPresent: () => true };

async function mountVerdict(root, pluginRoot, profile, host = LIVE_HOST) {
  const index = await readSharedIndex({ dataRoot: root, pluginRoot });
  const record = index.records.find((row) => row.id === pluginId);
  const result = await evaluateSharedRecord({
    paths: { dataRoot: root, pluginRoot }, record, profile, host, capabilities: CAPABILITIES, services: SERVICES, mountedModuleUrls: [],
  });
  return { status: result.status, reason: result.reason };
}

async function writeEvidence(root, name, host, profiles) {
  const file = path.join(root, name);
  await fs.writeFile(file, `${JSON.stringify({
    schemaVersion: 1,
    kind: 'dsh-evolution-cross-entry-evidence',
    host,
    plugins: [{ id: pluginId, sourceSha256: HEX('unused'), profiles }],
  }, null, 2)}\n`);
  return file;
}

function recordOfIndex(index) {
  return index.records.find((row) => row.id === pluginId);
}

test('revalidate adopts ACP-only evidence without granting Web the same host', async (t) => {
  const env = await fixture(t);
  const paths = { dataRoot: env.root, pluginRoot: env.pluginRoot };
  await publishSharedRecord(paths, env.record);
  // Both entries refuse the upgraded host before any evidence exists.
  assert.deepEqual(await mountVerdict(env.root, env.pluginRoot, 'acp'), { status: 'pending-revalidation', reason: 'host-version-mismatch' });
  assert.deepEqual(await mountVerdict(env.root, env.pluginRoot, 'web'), { status: 'pending-revalidation', reason: 'host-version-mismatch' });

  const evidencePath = path.join(env.root, 'evidence-acp.json');
  await fs.writeFile(evidencePath, `${JSON.stringify({
    schemaVersion: 1,
    kind: 'dsh-evolution-cross-entry-evidence',
    host: LIVE_HOST,
    plugins: [{ id: pluginId, sourceSha256: env.record.sourceSha256, approvedProfiles: ['acp', 'web'], profiles: { acp: { active: true } } }],
  }, null, 2)}\n`);
  const adopted = run(['revalidate', '--data-root', env.root, '--evidence', evidencePath, '--json']);
  assert.equal(adopted.code, 0, adopted.stderr);
  assert.deepEqual(adopted.json.adopted[0].profiles, ['acp']);
  assert.equal(adopted.json.adopted[0].hostIdentityUpdated, false, 'Web was never verified, so the record identity must not move');

  const index = await readSharedIndex(paths);
  const record = recordOfIndex(index);
  assert.deepEqual(record.host, env.record.host, 'the fallback identity of the unverified profile is untouched');
  assert.deepEqual(record.revalidation[0].profiles, ['acp']);
  assert.equal(record.revalidation[0].dsh, LIVE_HOST.dsh);
  assert.equal(record.revalidation[0].node, LIVE_HOST.node, 'the generation carries the host it proved');
  assert.deepEqual(recordedHostForProfile(record, 'acp'), {
    dsh: LIVE_HOST.dsh, cordis: LIVE_HOST.cordis, include: LIVE_HOST.include, node: LIVE_HOST.node,
  });
  assert.deepEqual(recordedHostForProfile(record, 'web'), env.record.host);
  // The verified profile mounts; the unverified one keeps refusing. An ACP-only
  // run can therefore never mask Web, which is the whole point.
  assert.deepEqual(await mountVerdict(env.root, env.pluginRoot, 'acp'), { status: 'eligible', reason: null });
  assert.deepEqual(await mountVerdict(env.root, env.pluginRoot, 'web'), { status: 'pending-revalidation', reason: 'host-version-mismatch' });

  // Web's own evidence is attributed to Web only, even when it names a
  // different (still compatible) host: the two identities never overwrite
  // each other.
  const webHost = { dsh: LIVE_HOST.dsh, cordis: '4.2.9', include: '1.2.9', node: 'v24.21.1' };
  const webEvidence = path.join(env.root, 'evidence-web.json');
  await fs.writeFile(webEvidence, `${JSON.stringify({
    schemaVersion: 1,
    kind: 'dsh-evolution-cross-entry-evidence',
    host: webHost,
    plugins: [{ id: pluginId, sourceSha256: env.record.sourceSha256, profiles: { web: { active: true } } }],
  }, null, 2)}\n`);
  assert.equal(run(['revalidate', '--data-root', env.root, '--evidence', webEvidence, '--json']).code, 0);
  const both = recordOfIndex(await readSharedIndex(paths));
  assert.equal(both.revalidation.length, 2);
  assert.equal(recordedHostForProfile(both, 'acp').cordis, LIVE_HOST.cordis, 'ACP keeps its own identity');
  assert.equal(recordedHostForProfile(both, 'web').cordis, '4.2.9');
  assert.equal(both.host.dsh, env.record.host.dsh, 'two partial adoptions still never move the record identity');
  assert.deepEqual(await mountVerdict(env.root, env.pluginRoot, 'web', { ...LIVE_HOST, cordis: '4.2.9', include: '1.2.9' }), { status: 'eligible', reason: null });

  // A final adoption that covers every approved profile moves the record-level
  // identity, exactly as before (legacy shape preserved).
  const fullEvidence = path.join(env.root, 'evidence-both.json');
  await fs.writeFile(fullEvidence, `${JSON.stringify({
    schemaVersion: 1,
    kind: 'dsh-evolution-cross-entry-evidence',
    host: LIVE_HOST,
    plugins: [{ id: pluginId, sourceSha256: env.record.sourceSha256, profiles: { acp: { active: true }, web: { active: true } } }],
  }, null, 2)}\n`);
  const full = run(['revalidate', '--data-root', env.root, '--evidence', fullEvidence, '--json']);
  assert.equal(full.code, 0, full.stderr);
  assert.equal(full.json.adopted[0].hostIdentityUpdated, true);
  const covered = recordOfIndex(await readSharedIndex(paths));
  assert.equal(covered.host.dsh, LIVE_HOST.dsh);
  assert.equal(recordedHostForProfile(covered, 'acp').cordis, LIVE_HOST.cordis, 'the newest generation wins');
  assert.equal(recordedHostForProfile(covered, 'web').cordis, LIVE_HOST.cordis);
});

test('revalidate keeps the legacy judgement byte-identical for a record without per-profile evidence', async (t) => {
  const env = await fixture(t);
  const paths = { dataRoot: env.root, pluginRoot: env.pluginRoot };
  await publishSharedRecord(paths, env.record);
  const record = recordOfIndex(await readSharedIndex(paths));
  // No generation: every profile is governed by the record-level identity.
  const hostFields = (host) => ({ dsh: host.dsh, cordis: host.cordis, include: host.include, node: host.node });
  for (const profile of ['acp', 'web']) {
    // The exact record-level object, not a re-typed copy of it.
    assert.equal(recordedHostForProfile(record, profile), record.host);
    assert.deepEqual(hostFields(recordedHostForProfile(record, profile)), hostFields(record.host));
  }
  assert.equal(recordedHostForProfile({ host: record.host, revalidation: [] }, 'acp'), record.host);
  // A generation that proves the host the record already names changes nothing.
  const versions = ['acp', 'web'].map((profile) => mountVerdict(env.root, env.pluginRoot, profile));
  const sameHostEvidence = path.join(env.root, 'evidence-same-host.json');
  await fs.writeFile(sameHostEvidence, `${JSON.stringify({
    schemaVersion: 1,
    kind: 'dsh-evolution-cross-entry-evidence',
    host: { dsh: record.host.dsh, cordis: record.host.cordis, include: record.host.include, node: record.host.node },
    plugins: [{ id: pluginId, sourceSha256: env.record.sourceSha256, profiles: { acp: { active: true } } }],
  }, null, 2)}\n`);
  assert.equal(run(['revalidate', '--data-root', env.root, '--evidence', sameHostEvidence, '--json']).code, 0);
  const sameHost = recordOfIndex(await readSharedIndex(paths));
  assert.deepEqual(recordedHostForProfile(sameHost, 'web'), record.host);
  // A generation that names the identity the record already carries resolves to
  // the record's own object, so every projection that embeds it keeps the bytes
  // (and the extra facts) it had before per-profile resolution existed.
  assert.equal(recordedHostForProfile(sameHost, 'acp'), sameHost.host);
  assert.equal(JSON.stringify(recordedHostForProfile(sameHost, 'acp')), JSON.stringify(record.host));
  assert.deepEqual(await versions[0], { status: 'pending-revalidation', reason: 'host-version-mismatch' });
  assert.deepEqual(await versions[1], { status: 'pending-revalidation', reason: 'host-version-mismatch' });
});

test('revalidate refuses partial evidence whose bytes or activation do not match', async (t) => {
  const env = await fixture(t);
  const paths = { dataRoot: env.root, pluginRoot: env.pluginRoot };
  await publishSharedRecord(paths, env.record);
  const evidencePath = path.join(env.root, 'evidence.json');
  const write = async (plugins) => fs.writeFile(evidencePath, `${JSON.stringify({
    schemaVersion: 1, kind: 'dsh-evolution-cross-entry-evidence', host: LIVE_HOST, plugins,
  })}\n`);
  // Wrong bytes for an ACP-only claim are still refused.
  await write([{ id: pluginId, sourceSha256: 'f'.repeat(64), profiles: { acp: { active: true } } }]);
  assert.equal(run(['revalidate', '--data-root', env.root, '--evidence', evidencePath]).code, 1);
  // No activation proof for any profile is still refused.
  await write([{ id: pluginId, sourceSha256: env.record.sourceSha256, profiles: { acp: { active: false } } }]);
  assert.equal(run(['revalidate', '--data-root', env.root, '--evidence', evidencePath]).code, 1);
  // A record outside the index is still refused.
  await write([{ id: 'evolution-promoted-000000000000', sourceSha256: env.record.sourceSha256, profiles: { acp: { active: true } } }]);
  assert.equal(run(['revalidate', '--data-root', env.root, '--evidence', evidencePath]).code, 1);
  // Nothing was adopted and nothing was annotated by the refusals.
  const record = recordOfIndex(await readSharedIndex(paths));
  assert.deepEqual(record.revalidation, []);
  assert.deepEqual(record.host, env.record.host);
});
