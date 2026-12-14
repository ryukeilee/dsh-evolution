import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const runner = await import(pathToFileURL(path.join(ROOT, 'scripts/acceptance/run-revalidation.mjs')).href);

const TARGET_A = 'evolution-promoted-aaaaaaaaaaaa';
const TARGET_B = 'evolution-promoted-bbbbbbbbbbbb';

test('revalidation runner: a partially revoked record still has its other profile as a target', () => {
  const record = { id: TARGET_A, approvedProfiles: ['acp', 'web'] };
  const disable = { entries: [{ pluginId: TARGET_A, profile: 'web', reason: 'operator test' }] };
  assert.equal(runner.profileIsRevalidationTarget(record, 'acp', disable), true);
  assert.equal(runner.profileIsRevalidationTarget(record, 'web', disable), false,
    'a revoked profile must never be expected active in verification or post-adoption checks');
  assert.equal(runner.profileIsRevalidationTarget({ id: TARGET_B, approvedProfiles: ['acp'] }, 'web', disable), false);
  // A fully revoked record is excluded earlier by the target selector.
  const allRevoked = { entries: [
    { pluginId: TARGET_A, profile: 'acp' }, { pluginId: TARGET_A, profile: 'web' },
  ] };
  assert.equal(runner.profileIsRevalidationTarget(record, 'acp', allRevoked), false);
  assert.equal(runner.profileIsRevalidationTarget(record, 'web', allRevoked), false);
});

test('revalidation runner: a superseded record is expected disabled while its replacement is a target', () => {
  const replacement = { id: TARGET_B, approvedProfiles: ['acp', 'web'], sourceSha256: 'b'.repeat(64) };
  const previous = {
    id: TARGET_A,
    approvedProfiles: ['acp', 'web'],
    supersededBy: { acp: { recordId: TARGET_B, sourceSha256: 'b'.repeat(64) } },
  };
  assert.deepEqual(runner.expectedRecordStatus(previous, 'acp', [previous, replacement], { entries: [] }), { status: 'disabled', reason: 'superseded-by' });
  assert.deepEqual(runner.expectedRecordStatus(previous, 'web', [previous, replacement], { entries: [] }), { status: 'active' });
  // A changed replacement digest or a revoked replacement restores the old plugin.
  const tampered = { ...replacement, sourceSha256: 'c'.repeat(64) };
  assert.deepEqual(runner.expectedRecordStatus(previous, 'acp', [previous, tampered], { entries: [] }), { status: 'active' });
  const revoked = { entries: [{ pluginId: TARGET_B, profile: 'acp' }] };
  assert.deepEqual(runner.expectedRecordStatus(previous, 'acp', [previous, replacement], revoked), { status: 'active' });
});

test('revalidation runner: evidence clone strips supersession, post-adoption clone keeps it', () => {
  const index = { plugins: [{ id: TARGET_A, pluginName: 'dsh-a', supersededBy: { acp: { recordId: TARGET_B } } }] };
  const evidence = runner.rewriteIndexForVerification(index, { dataRoot: os.tmpdir() });
  assert.equal(evidence.plugins[0].supersededBy, undefined, 'a superseded target must be verifiable on its own');
  const adopted = runner.rewriteIndexForVerification(index, { dataRoot: os.tmpdir(), stripSupersession: false });
  assert.equal(adopted.plugins[0].supersededBy.acp.recordId, TARGET_B, 'the final mounted topology must still be checked');
});

test('revalidation runner: a disabled middle link keeps the chain terminal expectation', () => {
  const THIRD = 'evolution-promoted-cccccccccccc';
  const first = { id: TARGET_A, approvedProfiles: ['acp'], supersededBy: { acp: { recordId: TARGET_B, sourceSha256: 'b'.repeat(64) } } };
  const middle = { id: TARGET_B, approvedProfiles: ['acp'], sourceSha256: 'b'.repeat(64), supersededBy: { acp: { recordId: THIRD, sourceSha256: 'f'.repeat(64) } } };
  const tail = { id: THIRD, approvedProfiles: ['acp'], sourceSha256: 'f'.repeat(64) };
  const disable = { entries: [{ pluginId: TARGET_B, profile: 'acp' }] };
  const records = [first, middle, tail];
  assert.deepEqual(runner.expectedRecordStatus(first, 'acp', records, disable), { status: 'disabled', reason: 'superseded-by' });
  assert.deepEqual(runner.expectedRecordStatus(middle, 'acp', records, disable), { status: 'disabled', reason: 'operator-disabled' });
  assert.deepEqual(runner.expectedRecordStatus(tail, 'acp', records, disable), { status: 'active' });
});

test('revalidation runner: an ineligible tail restores its predecessor after adoption', () => {
  const THIRD = 'evolution-promoted-cccccccccccc';
  const records = [
    { id: TARGET_A, approvedProfiles: ['acp'], supersededBy: { acp: { recordId: TARGET_B, sourceSha256: 'b'.repeat(64) } } },
    { id: TARGET_B, approvedProfiles: ['acp'], sourceSha256: 'b'.repeat(64), supersededBy: { acp: { recordId: THIRD, sourceSha256: 'f'.repeat(64) } } },
    { id: THIRD, approvedProfiles: ['acp'], sourceSha256: 'f'.repeat(64) },
  ];
  const evidence = new Map([
    [TARGET_A, { status: 'active' }],
    [TARGET_B, { status: 'active' }],
    [THIRD, { status: 'skipped-incompatible', reason: 'missing-service' }],
  ]);
  const result = runner.expectedAfterAdoption(records, 'acp', evidence);
  assert.equal(result.get(TARGET_A).status, 'disabled');
  assert.equal(result.get(TARGET_A).reason, 'superseded-by');
  assert.equal(result.get(TARGET_A).supersededBy, TARGET_B);
  assert.equal(result.get(TARGET_B).status, 'eligible', 'B is the restored terminal for A');
  assert.equal(result.get(THIRD).status, 'skipped-incompatible');
});

test('revalidation runner: parses its operator flags', () => {
  const options = runner.parseArgs(['--home', '/tmp/home', '--apply', '--json', '--timeout-ms', '9000']);
  assert.equal(options.home, path.resolve('/tmp/home'));
  assert.equal(options.apply, true);
  assert.equal(options.json, true);
  assert.equal(options.timeoutMs, 9000);
  assert.throws(() => runner.parseArgs(['--home']), /requires a value/);
  assert.throws(() => runner.parseArgs(['--nope']), /unknown argument/);
});

test('revalidation runner: the clone index moves module URLs and only target hosts', () => {
  const host = { dsh: '0.2.2-rc.3', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0' };
  const index = {
    schemaVersion: 1,
    kind: 'dsh-evolution-shared-plugins',
    updatedAt: '2026-01-01T00:00:00.000Z',
    plugins: [
      { id: TARGET_A, pluginName: 'p-a', host: { dsh: '0.2.2-rc.2', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0' }, moduleUrl: 'file:///real/a.js' },
      { id: TARGET_B, pluginName: 'p-b', host: { dsh: '0.2.2-rc.2', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0' }, moduleUrl: 'file:///real/b.js' },
    ],
  };
  const dataRoot = '/clone/storages/evolution';
  const rewritten = runner.rewriteIndexForVerification(index, {
    dataRoot,
    host,
    targets: [TARGET_A],
    now: '2026-01-02T00:00:00.000Z',
  });
  assert.equal(rewritten.plugins[0].moduleUrl, pathToFileURL(path.join(dataRoot, 'promoted', 'p-a', 'lib', 'index.js')).href);
  assert.equal(rewritten.plugins[1].moduleUrl, pathToFileURL(path.join(dataRoot, 'promoted', 'p-b', 'lib', 'index.js')).href);
  assert.equal(rewritten.plugins[0].host.dsh, '0.2.2-rc.3');
  assert.equal(rewritten.plugins[0].host.verifiedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(rewritten.plugins[1].host.dsh, '0.2.2-rc.2');
  assert.equal(rewritten.updatedAt, '2026-01-02T00:00:00.000Z');
  // The clone is a deep copy: the index read from the source home is untouched.
  assert.equal(index.plugins[0].moduleUrl, 'file:///real/a.js');
  assert.equal(index.plugins[0].host.dsh, '0.2.2-rc.2');
  // A record whose module URL is already inside the data root stays correct.
  const again = runner.rewriteIndexForVerification(rewritten, { dataRoot, host: null, targets: [] });
  assert.equal(again.plugins[0].moduleUrl, rewritten.plugins[0].moduleUrl);
  assert.equal(again.plugins[0].host.dsh, '0.2.2-rc.3');
});

test('revalidation runner: plans expand $WORK and reject a tool-less entry', () => {
  const plans = {
    plans: {
      [TARGET_A]: {
        tool: 'readonly_git_file',
        arguments: { workdir: '$WORK/git-fixture', nested: { file: '$WORK/p' } },
        expect: { contains: 'ok' },
      },
    },
  };
  const plan = runner.planFor(plans, TARGET_A, '/tmp/work');
  assert.equal(plan.tool, 'readonly_git_file');
  assert.equal(plan.arguments.workdir, '/tmp/work/git-fixture');
  assert.equal(plan.arguments.nested.file, '/tmp/work/p');
  assert.deepEqual(plan.expect, { contains: 'ok' });
  assert.equal(runner.planFor(plans, TARGET_B, '/tmp/work'), null);
  assert.throws(() => runner.planFor({ plans: { [TARGET_A]: { arguments: {} } } }, TARGET_A, '/tmp/work'), /has no tool/);
});

test('revalidation runner: the shipped plan file only names published record ids', () => {
  const plans = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'acceptance', 'revalidation-plans.json'), 'utf8'));
  assert.equal(plans.schemaVersion, 1);
  assert.equal(plans.kind, 'dsh-evolution-revalidation-plans');
  for (const [id, plan] of Object.entries(plans.plans)) {
    assert.match(id, /^evolution-promoted-[a-f0-9]{12}$/);
    assert.equal(typeof plan.tool, 'string');
    assert.ok(plan.tool.length > 0);
    assert.ok(plan.arguments && typeof plan.arguments === 'object' && !Array.isArray(plan.arguments));
  }
});

test('revalidation runner: tool expectations fail on an error, a missing text or a wrong JSON field', () => {
  assert.equal(runner.checkToolExpectation({ name: 'x', isError: false, text: '{"ok":true}' }), null);
  assert.match(runner.checkToolExpectation({ name: 'x', isError: true, text: 'boom' }), /reported an error/);
  assert.match(
    runner.checkToolExpectation({ name: 'x', isError: false, text: 'plain', expect: { contains: 'needle' } }),
    /does not contain/,
  );
  assert.match(
    runner.checkToolExpectation({ name: 'x', isError: false, text: 'not json', expect: { json: { ok: true } } }),
    /is not JSON/,
  );
  assert.match(
    runner.checkToolExpectation({ name: 'x', isError: false, text: '{"ok":false}', expect: { json: { ok: true } } }),
    /returned ok=false/,
  );
  assert.equal(runner.checkToolExpectation({ name: 'x', isError: false, text: '{"ok":true,"n":2}', expect: { json: { ok: true, n: 2 } } }), null);
});

test('revalidation runner: the git fixture is a real repository', (t) => {
  const available = (() => {
    try {
      return String(process.env.PATH || '').split(path.delimiter).some((entry) => {
        try { return fs.existsSync(path.join(entry, 'git')); } catch { return false; }
      });
    } catch { return false; }
  })();
  if (!available) {
    t.skip('git is not on PATH');
    return;
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revalidation-fixture-'));
  try {
    runner.writeGitFixture(directory);
    assert.equal(fs.readFileSync(path.join(directory, 'README.md'), 'utf8').includes('revalidation fixture'), true);
    assert.ok(fs.existsSync(path.join(directory, '.git')));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('revalidation runner: help documents the operator command and the adoption flag', () => {
  assert.match(runner.HELP, /--home/);
  assert.match(runner.HELP, /--apply/);
  assert.match(runner.HELP, /--evidence/);
});
test('revalidation runner: the clone keeps relative profile links anchored at the source home', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revalidation-links-'));
  try {
    const source = path.join(root, 'source');
    // A real DSH home is <parent>/.dsh, so a four-level relative link from
    // <parent>/.dsh/profiles/acp/node_modules resolves inside <parent>.
    const shared = path.join(root, '.local', 'share', 'dsh-plugins', 'thing');
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, 'package.json'), '{"name":"thing"}');
    const modules = path.join(source, 'profiles', 'acp', 'node_modules');
    fs.mkdirSync(modules, { recursive: true });
    // The source link is anchored four levels above node_modules, i.e. at the
    // home's parent, exactly like a real linked profile bundle.
    fs.symlinkSync('../../../../.local/share/dsh-plugins/thing', path.join(modules, 'thing'));
    const clone = path.join(root, 'clone');
    runner.cloneHome(source, clone);
    const link = path.join(clone, 'profiles', 'acp', 'node_modules', 'thing');
    const target = fs.readlinkSync(link);
    assert.equal(path.isAbsolute(target), true, 'the clone link must be absolute');
    assert.equal(target, shared, 'the clone link must point at the source bundle, not inside the clone');
    assert.equal(fs.existsSync(path.join(target, 'package.json')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('revalidation runner: adoption proofs go to a sidecar and leave the evidence bytes alone', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revalidation-report-'));
  try {
    const evidence = path.join(directory, 'evidence.json');
    const bytes = '{"schemaVersion":1,"kind":"dsh-evolution-cross-entry-evidence"}\n';
    fs.writeFileSync(evidence, bytes);
    const digest = runner.sha256File(evidence);
    assert.equal(runner.adoptionReportPath(evidence), path.join(directory, 'evidence.report.json'));
    assert.equal(runner.adoptionReportPath('/tmp/no-suffix'), '/tmp/no-suffix.report.json');
    const reportFile = runner.writeAdoptionReport(evidence, { evidenceSha256: digest, adoption: { ok: true } });
    assert.equal(reportFile, path.join(directory, 'evidence.report.json'));
    // The index pins the evidence digest; a post-adoption rewrite would orphan it.
    assert.equal(fs.readFileSync(evidence, 'utf8'), bytes);
    assert.equal(runner.sha256File(evidence), digest);
    assert.deepEqual(JSON.parse(fs.readFileSync(reportFile, 'utf8')), { evidenceSha256: digest, adoption: { ok: true } });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('revalidation runner: evidence redaction covers the home, the scratch tree and the repository root', () => {
  const home = path.join(os.tmpdir(), 'redact-home');
  const work = path.join(os.tmpdir(), 'redact-work');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const redacted = runner.redact({
    home,
    work,
    probe: path.join(repoRoot, 'scripts', 'acceptance', 'probes', 'cross-entry-consumer-probe.mjs'),
    texts: [home + '/storages', work + '/logs'],
  }, home, work);
  assert.equal(redacted.home, '$DSH_HOME');
  assert.equal(redacted.work, '<work>');
  assert.equal(redacted.probe, '<repo>/scripts/acceptance/probes/cross-entry-consumer-probe.mjs');
  assert.deepEqual(redacted.texts, ['$DSH_HOME/storages', '<work>/logs']);
});

// ---------------------------------------------------------------------------
// ACP-only verification
//
// A `--profile acp` run must boot the ACP entry and nothing else, and the
// evidence it writes must contain no Web activation proof and no Web host fact.
// The fixture is a synthetic data root and a fake `dsh` CLI: it records every
// invocation and answers with the consumer state a real entry would write on
// that host, so the runner's own boot loop is the code under test.
// ---------------------------------------------------------------------------

const FAKE_CLI = `import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const profile = args[args.indexOf('--profile') + 1];
const home = process.env.DSH_HOME;
const repo = process.env.FAKE_REPO;
const { hostCompatible, recordedHostForProfile, consumerStateDocument, sha256 } = await import(
  new URL('file://' + path.join(repo, 'lib', 'promoted-sharing.js'))
);
const host = { profile, dsh: process.env.FAKE_DSH, cordis: process.env.FAKE_CORDIS, include: process.env.FAKE_INCLUDE, node: process.version };
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ profile, argv: args }) + '\\n');
const sharedRoot = path.join(home, 'storages', 'evolution', 'shared-plugins');
const index = JSON.parse(fs.readFileSync(path.join(sharedRoot, 'published.json'), 'utf8'));
const expect = JSON.parse(process.env.EVOLUTION_CROSS_ENTRY_EXPECT || '{}');
const hostDigest = sha256(JSON.stringify({ dsh: host.dsh, cordis: host.cordis, include: host.include, node: host.node }));
const rows = [];
for (const record of index.plugins || []) {
  const expectation = expect[record.id];
  if (expectation) {
    rows.push({ id: record.id, status: expectation.status, reason: expectation.reason ?? null, sourceSha256: record.sourceSha256, hostDigest });
    continue;
  }
  if (!record.approvedProfiles.includes(profile)) {
    rows.push({ id: record.id, status: 'skipped-unapproved', reason: 'profile-not-approved', sourceSha256: record.sourceSha256 });
    continue;
  }
  const verdict = hostCompatible(recordedHostForProfile(record, profile), host);
  rows.push({
    id: record.id, status: verdict.ok ? 'active' : 'pending-revalidation', reason: verdict.ok ? null : verdict.reason,
    sourceSha256: record.sourceSha256, hostDigest,
  });
}
fs.mkdirSync(path.join(sharedRoot, 'consumers'), { recursive: true });
fs.writeFileSync(path.join(sharedRoot, 'consumers', profile + '.json'), JSON.stringify(consumerStateDocument({
  profile, host, indexUpdatedAt: index.updatedAt, compositionPath: null, plugins: rows,
}), null, 2) + '\\n');
fs.writeFileSync(process.env.EVOLUTION_ENTRY_PROBE_OUT, JSON.stringify({
  ok: true, rows, toolNames: ['read'], evolutionToolNames: [], kernelPresent: true, toolCalls: [],
}));
`;

const FAKE_HOST = { dsh: '0.3.0-rc.1', cordis: '4.2.0', include: '1.2.0' };

function runnerHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revalidation-runner-'));
  const dataRoot = path.join(root, 'storages', 'evolution');
  const pluginName = 'dsh-evolution-promoted-abcdefabcdef';
  const recordId = 'evolution-promoted-abcdefabcdef';
  const pluginDir = path.join(dataRoot, 'promoted', pluginName);
  fs.mkdirSync(path.join(pluginDir, 'lib'), { recursive: true });
  const source = 'export const name = "shared";\nexport const inject = [];\nexport function apply() {}\n';
  const manifest = `${JSON.stringify({ name: pluginName, version: '0.1.0', type: 'module', main: 'lib/index.js' })}\n`;
  fs.writeFileSync(path.join(pluginDir, 'lib', 'index.js'), source);
  fs.writeFileSync(path.join(pluginDir, 'package.json'), manifest);
  const hex = (value) => runner.sha256(value);
  const record = {
    id: recordId, schemaVersion: 1, experimentId: 'exp-runner-profile', pluginName,
    moduleUrl: pathToFileURL(path.join(pluginDir, 'lib', 'index.js')).href, entry: 'lib/index.js',
    sourceSha256: hex(source), manifestSha256: hex(manifest), publisherProfile: 'desktop',
    approvedProfiles: ['acp', 'web'],
    stable: { committedAt: '2026-01-02T00:00:00.000Z', promotionTimestamp: '2026-01-01T00:00:00.000Z', decision: 'benefit', canary: { healthObservationWindow: 2, observations: 2, startupVerified: true } },
    requiredServices: ['tools'], serviceMembers: {}, requiredCapabilities: ['fiberLifecycle', 'fiberAwait', 'include', 'toolsRegistry'],
    hostOnly: true,
    host: { dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0', verifiedAt: '2026-01-02T00:00:00.000Z' },
    revalidation: [], publishedAt: '2026-01-02T00:00:00.000Z',
  };
  const sharedRoot = path.join(dataRoot, 'shared-plugins');
  fs.mkdirSync(sharedRoot, { recursive: true });
  fs.writeFileSync(path.join(sharedRoot, 'published.json'), `${JSON.stringify({
    schemaVersion: 1, kind: 'dsh-evolution-shared-plugins', updatedAt: '2026-01-02T00:00:00.000Z',
    publisher: { profile: 'desktop' }, plugins: [record],
  }, null, 2)}\n`);
  return { root, dataRoot, recordId };
}

function runRunner(env, extraArgs) {
  // The runner spawns the CLI itself, so the fixture is an executable wrapper
  // around the fake entry, exactly like the installed `dsh` shell script.
  const module = path.join(env.root, 'fake-dsh.mjs');
  fs.writeFileSync(module, FAKE_CLI);
  fs.mkdirSync(path.join(env.root, 'bin'), { recursive: true });
  const cli = path.join(env.root, 'bin', 'dsh');
  fs.writeFileSync(cli, `#!/bin/sh\nexec "${process.execPath}" "${module}" "$@"\n`);
  fs.chmodSync(cli, 0o755);
  const log = path.join(env.root, 'fake-cli.log');
  fs.writeFileSync(log, '');
  const out = path.join(env.root, 'evidence.json');
  const result = spawnSync(process.execPath, [
    path.join(ROOT, 'scripts', 'acceptance', 'run-revalidation.mjs'),
    '--home', env.root, '--cli', cli, '--out', out, '--json', '--timeout-ms', '20000', ...extraArgs,
  ], {
    encoding: 'utf8',
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DSH_'))),
      FAKE_LOG: log, FAKE_REPO: ROOT, FAKE_DSH: FAKE_HOST.dsh, FAKE_CORDIS: FAKE_HOST.cordis, FAKE_INCLUDE: FAKE_HOST.include,
    },
  });
  const invocations = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const evidence = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : null;
  return { result, invocations, evidence, out };
}

test('revalidation runner: --profile selects one consumer entry and nothing else', () => {
  const options = runner.parseArgs(['--home', '/tmp/home', '--profile', 'acp']);
  assert.deepEqual(options.profiles, ['acp']);
  assert.deepEqual(runner.selectedProfiles(options), ['acp']);
  // The default is unchanged: both entries, in the canonical order.
  assert.deepEqual(runner.selectedProfiles(runner.parseArgs(['--home', '/tmp/home'])), ['acp', 'web']);
  // A selection narrows, it never widens, and an unknown entry is refused.
  assert.deepEqual(runner.selectedProfiles(runner.parseArgs(['--profile', 'web', '--profile', 'acp'])), ['acp', 'web']);
  assert.deepEqual(runner.selectedProfiles(runner.parseArgs(['--profile', 'acp', '--profile', 'acp'])), ['acp']);
  assert.throws(() => runner.parseArgs(['--profile', 'desktop']), /--profile must be one of acp, web/);
  assert.throws(() => runner.parseArgs(['--profile']), /requires a value/);
  assert.match(runner.HELP, /--profile/);
});

test('revalidation runner: the evidence clone rewrites the per-profile identities of targets only', () => {
  const host = { dsh: '0.3.0-rc.1', cordis: '4.2.0', include: '1.2.0', node: 'v24.21.0' };
  const generation = (dsh, profiles) => ({ at: '2026-01-01T00:00:00.000Z', dsh, cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0', profiles, evidenceSha256: 'a'.repeat(64) });
  const index = {
    schemaVersion: 1, kind: 'dsh-evolution-shared-plugins', updatedAt: '2026-01-01T00:00:00.000Z',
    plugins: [
      { id: TARGET_A, pluginName: 'p-a', moduleUrl: 'file:///real/a.js', host: { dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0' }, revalidation: [generation('0.2.2-rc.2', ['acp'])] },
      { id: TARGET_B, pluginName: 'p-b', moduleUrl: 'file:///real/b.js', host: { dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0' }, revalidation: [generation('0.2.2-rc.2', ['web'])] },
    ],
  };
  const rewritten = runner.rewriteIndexForVerification(index, { dataRoot: '/clone/storages/evolution', host, targets: [TARGET_A] });
  // The target's generation is what really governs its profile, so a rewrite
  // that stops at the record-level host would leave the entry pending.
  assert.equal(rewritten.plugins[0].revalidation[0].dsh, '0.3.0-rc.1');
  assert.equal(rewritten.plugins[0].revalidation[0].cordis, '4.2.0');
  assert.equal(rewritten.plugins[0].revalidation[0].profiles[0], 'acp', 'the verified profiles stay recorded');
  assert.equal(rewritten.plugins[0].revalidation[0].evidenceSha256, 'a'.repeat(64), 'the evidence binding is not invented');
  assert.equal(rewritten.plugins[1].revalidation[0].dsh, '0.2.2-rc.2', 'a non-target keeps its adopted identity');
  assert.equal(index.plugins[0].revalidation[0].dsh, '0.2.2-rc.2', 'the source index is never mutated');
});

test('revalidation runner: --profile acp boots only the ACP entry and writes no Web proof', (t) => {
  const env = runnerHome();
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }));
  const { result, invocations, evidence } = runRunner(env, ['--profile', 'acp']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(invocations.length, 2, `expected one baseline and one verification boot, got ${JSON.stringify(invocations.map((row) => row.profile))}`);
  assert.deepEqual([...new Set(invocations.map((row) => row.profile))], ['acp']);
  for (const invocation of invocations) {
    assert.equal(invocation.argv[invocation.argv.indexOf('--profile') + 1], 'acp', 'the ACP entry is the only one started');
  }
  // No Web activation proof, host fact or tool list anywhere in the document.
  assert.deepEqual(Object.keys(evidence.profiles), ['acp']);
  assert.deepEqual(evidence.verification.profiles, ['acp']);
  assert.deepEqual(evidence.plugins.map((row) => row.id), [env.recordId]);
  assert.deepEqual(Object.keys(evidence.plugins[0].profiles), ['acp']);
  assert.equal(evidence.plugins[0].profiles.acp.active, true);
  // The record's approval scope is reported as stored, not narrowed.
  assert.deepEqual(evidence.plugins[0].approvedProfiles, ['acp', 'web']);
  assert.equal(evidence.host.dsh, FAKE_HOST.dsh);
  // No Web activation proof or host fact exists for an entry that never booted.
  // (The record's own approval scope is a stored fact and stays reported above.)
  assert.equal(evidence.profiles.web, undefined);
  assert.equal(evidence.profiles.acp.consumerStateHost.dsh, FAKE_HOST.dsh);
  for (const plugin of evidence.plugins) {
    assert.equal(plugin.profiles.web, undefined, 'an unverified profile must not carry an activation proof');
    assert.equal(plugin.profiles.acp.active, true);
  }
  assert.equal(JSON.stringify(evidence).includes('"consumerStateHost":{"web"'), false);
  // The run only writes inside the data root it was given.
  assert.equal(fs.existsSync(path.join(env.root, 'evidence.json')), true);
});

test('revalidation runner: the default still verifies both consumer entries', (t) => {
  const env = runnerHome();
  t.after(() => fs.rmSync(env.root, { recursive: true, force: true }));
  const { result, invocations, evidence } = runRunner(env, []);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.deepEqual([...new Set(invocations.map((row) => row.profile))], ['acp', 'web']);
  assert.deepEqual(Object.keys(evidence.profiles), ['acp', 'web']);
  assert.deepEqual(evidence.verification.profiles, ['acp', 'web']);
  assert.deepEqual(Object.keys(evidence.plugins[0].profiles), ['acp', 'web']);
  assert.equal(evidence.plugins[0].profiles.web.active, true);
});

test('revalidation runner: an aliased invocation runs instead of exiting 0 with no output', () => {
  // The entry point compared the script path by spelling, so a symbolic link to
  // the runner (or a checkout reached through one) read as "imported, not
  // executed": nothing was verified, no evidence was written, and the process
  // exited 0. That is the one outcome this runner must never report as success —
  // its evidence is what an operator adopts into the production index. The
  // comparison is by real path now, as in the release entry points.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revalidation-alias-'));
  try {
    const alias = path.join(scratch, 'revalidation-runner.mjs');
    fs.symlinkSync(path.join(ROOT, 'scripts', 'acceptance', 'run-revalidation.mjs'), alias);

    // A data root with no published index is a refusal, and it may not be silent:
    // the runner names the missing file and exits non-zero through the alias too.
    const home = path.join(scratch, 'empty-home');
    fs.mkdirSync(home);
    const viaAlias = spawnSync(process.execPath, [alias, '--home', home], { cwd: ROOT, encoding: 'utf8' });
    const direct = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'acceptance', 'run-revalidation.mjs'), '--home', home], { cwd: ROOT, encoding: 'utf8' });
    assert.notEqual(viaAlias.status, 0, `an aliased run must not report success (stdout ${JSON.stringify(viaAlias.stdout)})`);
    assert.match(viaAlias.stderr, /has no published plugin index/, 'the aliased run reaches the same refusal');
    assert.equal(viaAlias.status, direct.status, 'the alias changes nothing about the outcome');
    assert.equal(viaAlias.stderr.replace(alias, 'RUNNER'), direct.stderr.replace(path.join(ROOT, 'scripts', 'acceptance', 'run-revalidation.mjs'), 'RUNNER'),
      'the aliased and direct invocations produce the same report');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('revalidation runner: an aliased invocation of the frozen v1 baseline verifies instead of exiting 0 with no output', () => {
  // Same defect class as the case above, and this file is where it lives: the
  // entry points that decide "invoked directly?" must compare by real path, and
  // a symbolic link may not turn a check into a silent exit 0.
  // `scripts/benchmarks/shared-experience-v1-baseline.mjs` compared
  // `process.argv[1]` with `import.meta.url` by path spelling, so an aliased
  // `--verify-baseline` read as "imported, not executed": nothing was verified
  // and the process exited 0 with empty stdout. That self-check is the
  // reproduction command for the frozen v1 equivalence contract
  // (docs/performance/shared-experience-storage.md), so a silent success there
  // reports an unverified store layout as verified.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-benchmark-alias-'));
  try {
    const baseline = path.join(ROOT, 'scripts', 'benchmarks', 'shared-experience-v1-baseline.mjs');
    const alias = path.join(scratch, 'shared-experience-v1-baseline.mjs');
    fs.symlinkSync(baseline, alias);

    const viaAlias = spawnSync(process.execPath, [alias, '--verify-baseline'], { cwd: ROOT, encoding: 'utf8' });
    const direct = spawnSync(process.execPath, [baseline, '--verify-baseline'], { cwd: ROOT, encoding: 'utf8' });

    // The defect was exactly this shape: success status, no output at all.
    const silentSuccess = viaAlias.status === 0 && viaAlias.stdout === '' && viaAlias.stderr === '';
    assert.equal(silentSuccess, false, `an aliased run must not report success with no output (stdout ${JSON.stringify(viaAlias.stdout)}, stderr ${JSON.stringify(viaAlias.stderr)})`);
    assert.equal(viaAlias.status, direct.status, 'the alias changes nothing about the outcome');
    // The report (or the refusal) is byte-identical once the script path is folded:
    // the alias reaches the same verification, not a different one. Two child
    // processes cannot share a pid and Node prefixes its own warnings with
    // `(node:<pid>)`, so that token is folded too - otherwise the comparison
    // would fail on the runtime's pid rather than on the report, and a Node
    // release that starts warning about `node:sqlite` (22.x does, 26.x does not)
    // would make this case depend on the interpreter version.
    const fold = (text, scriptPath) => text
      .replace(scriptPath, 'BASELINE')
      .replace(/\(node:\d+\)/g, '(node:PID)');
    assert.equal(fold(viaAlias.stdout, alias), fold(direct.stdout, baseline),
      'the aliased and direct invocations print the same report');
    assert.equal(fold(viaAlias.stderr, alias), fold(direct.stderr, baseline),
      'the aliased and direct invocations report the same failure');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
