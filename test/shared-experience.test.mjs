import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openSharedExperience, experienceEventId } from '../lib/shared-experience.js';
import { safeErrorDto } from '../lib/error-boundary.js';
import { planEvolutionCandidates } from '../lib/experience-plan.js';
import { normalizeKnowledgeEvent, mergeKnowledgeEntry } from '../lib/dockyard-domain/knowledge.js';
import { managedPatch, setupPlan } from '../scripts/setup-experience.mjs';
import yaml from 'js-yaml';
import * as OfficialInclude from '@deepseek-ai/cordis-plugin-include';
import { EvolutionEventBridge } from '../lib/orchestrator.js';
import { apply as applyCore } from '../lib/registration.js';
import { Context } from '@deepseek-ai/cordis';
import * as collector from '../lib/experience-collector.js';
import { composeEntries } from '@deepseek-ai/dsh-app-boot';
import { finalizeExperienceRecall } from '../lib/experience-recall.js';

const moduleUrl = new URL('../lib/shared-experience.js', import.meta.url).href;
const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-experience-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const input = n => ({ id: experienceEventId('test', n), type: 'tool/error', code: 'ENOENT', target: 'tool:read_file' });
function parseOfficialPatch(text) {
  return typeof OfficialInclude.parseEntryYaml === 'function'
    ? OfficialInclude.parseEntryYaml(text)
    : yaml.load(text, { schema: OfficialInclude.entryListSchema });
}
const MANAGED_IDS = ['hmr', 'evolution-experience', 'evolution-experience-history', 'evolution-orchestrator', 'evolution-promoted-consumer', 'evolution-desktop-task-host', 'evolution-desktop-task-client'];
function expectProfileRows(rows, profile) {
  assert.deepEqual(rows.map((row) => row.id), MANAGED_IDS);
  const disabled = new Map(rows.map((row) => [row.id, row.disabled]));
  assert.equal(disabled.get('hmr'), true);
  assert.equal(disabled.get('evolution-experience'), false);
  assert.equal(disabled.get('evolution-experience-history'), profile === 'desktop');
  assert.equal(disabled.get('evolution-orchestrator'), profile !== 'desktop');
  assert.equal(disabled.get('evolution-promoted-consumer'), profile === 'desktop');
  assert.equal(disabled.get('evolution-desktop-task-host'), profile !== 'desktop');
  assert.equal(disabled.get('evolution-desktop-task-client'), profile !== 'acp');
}
function child(code) {
  const process = spawn(globalThis.process.execPath, ['--max-old-space-size=4096', '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; process.stderr.on('data', value => { stderr += value; });
  return { process, done: once(process, 'exit').then(([code]) => { assert.equal(code, 0, stderr); }) };
}

test('committed facts survive reopen; permanent event ledger dedups beyond canonical window', t => {
  const root = temporary(t);
  let store = openSharedExperience(root);
  for (let n = 0; n < 300; n++) store.recordFailure(input(n));
  store.close(); store = openSharedExperience(root); t.after(() => store.close());
  assert.equal(store.recordFailure(input(0)).duplicate, true);
  assert.deepEqual(store.stats(), { events: 300, knowledge: 1 });
  const row = store.recall({ problem: 'read_file' }).records[0];
  assert.equal(row.occurrences, 300);
  assert.equal(row.state, 'LEARNING');
  assert.equal(row.successCount, 0);
  assert.throws(() => store.recordFailure({ ...input(0), code: 'EACCES' }), /E_EXPERIENCE_EVENT_CONFLICT/);
  assert.equal(store.recall({ problem: 'read_file' }).records[0].occurrences, 300);
});

test('four concurrent host processes cannot overwrite facts; replay is exactly once', async t => {
  const root = temporary(t);
  const workers = Array.from({ length: 4 }, (_, worker) => child(`
    import {openSharedExperience,experienceEventId} from ${JSON.stringify(moduleUrl)};
    const s=openSharedExperience(${JSON.stringify(root)});
    for(let n=0;n<80;n++) s.recordFailure({id:experienceEventId('concurrent',${worker},n),type:'tool/error',code:'ENOENT',target:'tool:read_file'});
    s.recordFailure({id:experienceEventId('common'),code:'EACCES',target:'tool:read_file'});s.close();`));
  await Promise.all(workers.map(worker => worker.done));
  const store = openSharedExperience(root); t.after(() => store.close());
  assert.deepEqual(store.stats(), { events: 321, knowledge: 2 });
  assert.equal(store.recall({ problem: 'read_file' }).records.reduce((n, row) => n + row.occurrences, 0), 321);
});

test('a writer waits out a write lock held by another process instead of dropping the fact', async t => {
  const root = temporary(t);
  const store = openSharedExperience(root); t.after(() => store.close());
  // Hold the write lock for longer than the old 250 ms bound, so only a wait
  // that outlives a single timeout can commit this record.
  const script = `import {DatabaseSync} from 'node:sqlite';
    const db=new DatabaseSync(${JSON.stringify(path.join(root, 'experience.sqlite'))});
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('locked\\n');
    setTimeout(()=>{db.exec('COMMIT');db.close();process.exit(0);},1000);`;
  const holder = spawn(process.execPath, ['--max-old-space-size=4096', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; let stderr = '';
  holder.stderr.on('data', value => { stderr += value; });
  holder.stdout.on('data', value => { output += value; });
  const exited = once(holder, 'exit');
  try {
    const deadline = Date.now() + 30000;
    while (!output.includes('locked') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(output.includes('locked'), `the helper process did not take the write lock: ${stderr}`);
    const started = Date.now();
    const result = store.recordFailure({ id: experienceEventId('busy-wait'), type: 'tool/error', code: 'ENOENT', target: 'tool:read_file' });
    assert.equal(result.committed, true);
    // The helper becomes visible to the parent within a small scheduling delay,
    // so the wait is ~1 s minus that delay: 250 ms still proves the old bound
    // could not have committed this record without making the assertion depend
    // on how fast the parent observes "locked".
    assert.ok(Date.now() - started >= 250, 'the writer must have waited past the old single-wait bound');
  } finally { const [code] = await exited; assert.equal(code, 0, stderr); }
  assert.deepEqual(store.stats(), { events: 1, knowledge: 1 });
});

test('SIGKILL after COMMIT retains facts; interrupted SQLite transaction rolls back on reopen', async t => {
  const root = temporary(t);
  const script = `import {openSharedExperience,experienceEventId} from ${JSON.stringify(moduleUrl)};
    import {DatabaseSync} from 'node:sqlite'; const s=openSharedExperience(${JSON.stringify(root)});
    s.recordFailure({id:experienceEventId('committed'),code:'ENOENT',target:'tool:read_file'});
    const db=new DatabaseSync(${JSON.stringify(path.join(root, 'experience.sqlite'))});
    db.exec("BEGIN IMMEDIATE; DELETE FROM events; DELETE FROM knowledge;");
    console.log('transaction-open');setInterval(()=>{},1000);`;
  const p = spawn(process.execPath, ['--max-old-space-size=4096', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(p, 'exit');
  await once(p.stdout, 'data'); p.kill('SIGKILL'); await exited;
  const store = openSharedExperience(root); t.after(() => store.close());
  assert.deepEqual(store.stats(), { events: 1, knowledge: 1 });
  assert.equal(store.recall({ problem: 'read_file' }).records[0].occurrences, 1);
});

test('only metadata is persisted; hostile text never crosses the storage boundary', t => {
  const root = temporary(t); const store = openSharedExperience(root); t.after(() => store.close());
  store.recordFailure({ ...input(1), code: 'secret: password', target: 'secret token=private', message: 'private payload', arguments: { key: 'private' } });
  store.close();
  const bytes = fs.readFileSync(path.join(root, 'experience.sqlite')).toString();
  assert.ok(!bytes.includes('private payload')); assert.ok(!bytes.includes('secret token'));
  assert.ok(!bytes.includes('secret: password'));
});

test('failure canonical output uses existing domain semantics', t => {
  const root = temporary(t); const store = openSharedExperience(root); t.after(() => store.close());
  store.recordFailure(input(1));
  const event = normalizeKnowledgeEvent({ type: 'tool/error', code: 'ENOENT', componentId: 'tool:read_file',
    severity: 'error', status: 'failed', message: 'Official operation failed (ENOENT)', eventId: input(1).id }, { sourceCollection: 'observations' });
  const baseline = mergeKnowledgeEntry(null, event);
  const actual = store.recall({ problem: 'read_file' }).records[0];
  assert.equal(actual.key, baseline.knowledgeKey); assert.equal(actual.failureCount, baseline.failureCount);
});

test('only a stable canary commit becomes successful knowledge', t => {
  const root = temporary(t); const store = openSharedExperience(root); t.after(() => store.close());
  assert.deepEqual(store.recordEvolution({ eventType: 'trial-completed' }, 'test'), { ignored: true });
  const receipt = sequence => ({ writer: 'dsh-evolution-orchestrator', sequence });
  const lifecycle = store.recordEvolution({ eventType: 'promotion-succeeded', target: 'tool-a', eventId: 'evolution:promotion-succeeded:exp-a' }, 'core-a', receipt(1));
  // Entering canary is a lifecycle milestone: the promotion can still roll back,
  // so it is not a shared problem fact at all. It remains on the event bridge.
  assert.equal(lifecycle.ignored, true);
  assert.equal(store.recall({ target: 'tool-a' }).records.length, 0);
  store.recordEvolution({ eventType: 'canary-passed', target: 'tool-a', eventId: 'evolution:canary-passed:exp-a' }, 'core-a', receipt(2));
  assert.equal(store.recall({ target: 'tool-a' }).records[0].successCount, 1);
  assert.equal(store.recall({ target: 'tool-a' }).records[0].state, 'KNOWN');
  store.recordEvolution({ eventType: 'canary-failed', target: 'tool-a', eventId: 'evolution:canary-failed:exp-a' }, 'core-a', receipt(3));
  const regressed = store.recall({ target: 'tool-a' }).records;
  assert.equal(regressed.length, 1);
  assert.equal(regressed[0].state, 'REGRESSED');
  assert.equal(regressed[0].regressionCount, 1);
  const final = finalizeExperienceRecall({ target: 'tool-a' }, [store.recall({ target: 'tool-a' })]);
  assert.equal(final.resolved.length, 0); assert.equal(final.candidates.length, 0);
  assert.equal(final.failures.length, 1);
  assert.ok(final.advice.every(line => !line.includes('reusing') && !line.includes('reuse the recorded')));
});

test('terminal promotion facts accept the normalized problem identity with spaces', t => {
  const root = temporary(t); const store = openSharedExperience(root); t.after(() => store.close());
  const receipt = sequence => ({ writer: 'dsh-evolution-orchestrator', sequence });
  // `evolution_plan` reports this exact scope, and the acceptance loop passes it
  // straight back as the experiment target. A terminal fact must not be silently
  // ignored just because the identity contains a space.
  const written = store.recordEvolution({
    eventType: 'canary-passed', target: 'tool read', eventId: 'evolution:canary-passed:exp-space',
  }, 'core-a', receipt(1));
  assert.equal(written.committed, true);
  const discovered = store.discover({ window: 500 });
  assert.ok(discovered.records.some(row => row.problem === 'tool read' && row.successCount === 1));
  assert.deepEqual(
    store.recordEvolution({ eventType: 'canary-passed', target: '   ', eventId: 'evolution:canary-passed:exp-blank' }, 'core-a', receipt(2)),
    { ignored: true },
  );
});

test('setup is idempotent and preserves unrelated profile contents byte for byte', () => {
  const user = '- id: tstack-skills\n  config:\n    customSkillDirs: []\n';
  const next = managedPatch(user, 'acp');
  assert.ok(next.startsWith(user)); assert.equal(managedPatch(next, 'acp'), next);
  assert.match(next, /evolution-experience-history\n  disabled: false/); assert.match(next, /evolution-orchestrator\n  disabled: true/);
  assert.match(managedPatch(user, 'desktop'), /evolution-orchestrator\n  disabled: false/);
  assert.throws(() => managedPatch('# BEGIN dsh-evolution shared experience\n', 'web'), /Ambiguous/);
  // The managed block owns the role selection for every evolution row,
  // including the cross-entry consumer row: it stays enabled for ACP/Web and is
  // disabled on Desktop, which mounts promoted plugins through its own Include.
  const managed = yaml.load(managedPatch('# official stock\n[]\n', 'acp'));
  assert.deepEqual(managed.map((row) => row.id), ['hmr', 'evolution-experience', 'evolution-experience-history', 'evolution-orchestrator', 'evolution-promoted-consumer', 'evolution-desktop-task-host', 'evolution-desktop-task-client']);
  assert.equal(managed.find((row) => row.id === 'evolution-promoted-consumer').disabled, false);
  assert.equal(yaml.load(managedPatch('# official stock\n[]\n', 'desktop')).find((row) => row.id === 'evolution-promoted-consumer').disabled, true);
  // The task host runs only inside Desktop; the ACP client mounts only on ACP.
  assert.equal(managed.find((row) => row.id === 'evolution-desktop-task-host').disabled, true);
  assert.equal(managed.find((row) => row.id === 'evolution-desktop-task-client').disabled, false);
  const desktop = yaml.load(managedPatch('# official stock\n[]\n', 'desktop'));
  assert.equal(desktop.find((row) => row.id === 'evolution-desktop-task-host').disabled, false);
  assert.equal(desktop.find((row) => row.id === 'evolution-desktop-task-client').disabled, true);
  const web = yaml.load(managedPatch('# official stock\n[]\n', 'web'));
  assert.equal(web.find((row) => row.id === 'evolution-desktop-task-host').disabled, true);
  assert.equal(web.find((row) => row.id === 'evolution-desktop-task-client').disabled, true);
});

test('setup patch rewrites safe YAML shapes into a valid single document for every profile', () => {
  const inputs = [
    { text: '---\n[]\n', userRows: [] },
    { text: '  - id: hmr\n    disabled: false\n', userRows: [{ id: 'hmr', disabled: false }] },
    { text: '- id: hmr\n...\n', userRows: [{ id: 'hmr' }] },
  ];
  for (const profile of ['acp', 'web', 'desktop']) {
    for (const { text, userRows } of inputs) {
      const next = managedPatch(text, profile);
      const rows = parseOfficialPatch(next);
      assert.ok(Array.isArray(rows), `${profile} must produce an entry list`);
      assert.deepEqual(rows.slice(0, userRows.length), userRows, `${profile} preserves user rows`);
      expectProfileRows(rows.slice(userRows.length), profile);
      assert.equal(managedPatch(next, profile), next, `${profile} rewrite is idempotent`);
    }
  }
  const stock = '# official stock\n[]\n';
  const stockNext = managedPatch(stock, 'acp');
  assert.match(stockNext, /^# official stock\n/);
  expectProfileRows(parseOfficialPatch(stockNext), 'acp');
  assert.equal(managedPatch(stockNext, 'acp'), stockNext);
  const documentEnd = managedPatch('- id: hmr\n...\n', 'web');
  assert.match(documentEnd, /\.\.\.\n$/);
});

test('setup patch preserves comments and expression configs and refuses unsafe documents', () => {
  const user = '# user comment\n- id: custom\n  config:\n    script: !!js process.env.EXAMPLE\n    nested: [1, 2]\n# tail\n';
  for (const profile of ['acp', 'web', 'desktop']) {
    const first = managedPatch(user, profile);
    assert.ok(first.startsWith(user));
    const rows = parseOfficialPatch(first);
    assert.deepEqual(rows[0], { id: 'custom', config: { script: { __jsExpr: 'process.env.EXAMPLE' }, nested: [1, 2] } });
    expectProfileRows(rows.slice(1), profile);
    assert.equal(managedPatch(first, profile), first);
  }
  const acp = managedPatch(user, 'acp');
  const switched = managedPatch(acp, 'desktop');
  assert.deepEqual(switched.slice(0, user.length), user);
  const switchedRows = parseOfficialPatch(switched);
  assert.deepEqual(switchedRows[0], { id: 'custom', config: { script: { __jsExpr: 'process.env.EXAMPLE' }, nested: [1, 2] } });
  expectProfileRows(switchedRows.slice(1), 'desktop');
  assert.equal(managedPatch(switched, 'desktop'), switched);

  const privateValue = 'private-user-value';
  const rejected = [
    `[{ id: ${privateValue} }]\n`,
    `- id: ${privateValue}\n---\n- id: second\n`,
    `id: ${privateValue}\n`,
    `not: [${privateValue}\n`,
    '[\n]\n',
    `- id: custom\n  name: !!unknownTag ${privateValue}\n`,
  ];
  for (const text of rejected) {
    assert.throws(() => managedPatch(text, 'acp'), (error) => {
      assert.ok(!error.message.includes(privateValue), 'refusal must not echo user data');
      assert.match(error.message, /profile patch|Flow-style|single document|manual/i);
      return true;
    });
  }
});

test('setup refuses unsafe profile patches in planning and after CLI install without overwriting', (t) => {
  if (process.platform === 'win32') { t.skip('the stub CLI is a POSIX shell script'); return; }
  const root = temporary(t);
  const tarball = path.join(root, 'candidate.tgz');
  fs.writeFileSync(tarball, 'candidate bytes');
  const secret = 'private-profile-value';
  const unsafe = `[{ id: ${secret} }]\n`;

  const planHome = path.join(root, 'plan-home');
  const planFile = path.join(planHome, 'profiles', 'acp', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(planFile), { recursive: true });
  fs.writeFileSync(planFile, unsafe);
  assert.throws(() => setupPlan({ home: planHome, tarball, cli: 'dsh' }), (error) => {
    assert.ok(!error.message.includes(secret));
    assert.ok(!error.message.includes(planHome));
    assert.match(error.message, /profile patch|Flow-style|single document|manual/i);
    return true;
  });
  assert.equal(fs.readFileSync(planFile, 'utf8'), unsafe);

  const home = path.join(root, 'apply-home');
  const file = path.join(home, 'profiles', 'acp', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '[]\n');
  const fakeCli = path.join(root, 'fake-cli.mjs');
  fs.writeFileSync(fakeCli, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const profile = args[args.indexOf('--profile') + 1];
const dir = path.join(process.env.DSH_HOME, 'profiles', profile, 'node_modules', 'dsh-evolution');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-evolution', version: '0.4.0' }));
if (profile === 'acp') fs.writeFileSync(path.join(process.env.DSH_HOME, 'profiles', profile, 'cordis.patch.yml'), ${JSON.stringify(unsafe)});
`);
  const stub = path.join(root, 'fake-dsh');
  fs.writeFileSync(stub, `#!/bin/sh\nexec "${process.execPath}" "${fakeCli}" "$@"\n`, { mode: 0o755 });
  const run = spawnSync(process.execPath, ['--max-old-space-size=4096',
    path.join(repoRoot, 'scripts', 'setup-experience.mjs'),
    '--tarball', tarball, '--home', home, '--cli', stub, '--apply',
  ], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.status, 1, `exit ${run.status}: ${run.stdout}\n${run.stderr}`);
  assert.equal(fs.readFileSync(file, 'utf8'), unsafe, 'the file is preserved when readback refuses it');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['cordis.patch.yml', 'node_modules'], 'no temporary file is left behind');
  assert.ok(!run.stderr.includes(secret), 'reported error must not echo user data');
  assert.ok(!run.stderr.includes(home), 'reported error must not echo private paths');
  const summary = JSON.parse(run.stdout.slice(run.stdout.indexOf('{\n  "installSummary"')));
  assert.equal(summary.installSummary.profiles.find((row) => row.profile === 'acp').status, 'failed');
});

test('setup CLI rejects missing option values without invoking the installer', (t) => {
  if (process.platform === 'win32') { t.skip('the stub CLI is a POSIX shell script'); return; }
  const root = temporary(t);
  const home = path.join(root, 'home');
  const tarball = path.join(root, 'candidate.tgz');
  const marker = path.join(root, 'stub-called');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(tarball, 'candidate bytes');
  const stub = path.join(root, 'stub-dsh');
  fs.writeFileSync(stub, '#!/bin/sh\nprintf called > "$SETUP_STUB_MARKER"\nexit 0\n', { mode: 0o755 });
  const script = path.join(repoRoot, 'scripts', 'setup-experience.mjs');
  const baseArgs = (option) => {
    const args = [];
    if (option !== '--home') args.push('--home', home);
    if (option !== '--tarball') args.push('--tarball', tarball);
    if (option !== '--cli') args.push('--cli', stub);
    return args;
  };
  for (const option of ['--home', '--tarball', '--cli']) {
    for (const trailing of [undefined, '--apply', '--help', '-h', '--unknown-option']) {
      const args = ['--max-old-space-size=4096', script, ...baseArgs(option), option];
      if (trailing !== undefined) args.push(trailing);
      const run = spawnSync(process.execPath, args, {
        encoding: 'utf8', env: { ...process.env, DSH_HOME: home, SETUP_STUB_MARKER: marker },
      });
      assert.equal(run.status, 1, `${option} ${trailing ?? '<missing>'} exits nonzero: ${run.stderr}`);
      assert.match(run.stderr, new RegExp(`${option} requires a value`), `${option} ${trailing ?? '<missing>'}`);
      assert.ok(!run.stderr.includes(home), 'argument errors must not echo private paths');
      assert.equal(fs.existsSync(marker), false, 'the CLI must not be invoked');
      assert.equal(fs.existsSync(path.join(home, 'profiles')), false, 'no profile files are written');
    }
  }
  for (const flag of ['--help', '-h']) {
    const help = spawnSync(process.execPath, ['--max-old-space-size=4096', script, flag], {
      encoding: 'utf8', env: { ...process.env, DSH_HOME: home, SETUP_STUB_MARKER: marker },
    });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage:/);
    assert.equal(help.stderr, '');
    assert.equal(fs.existsSync(marker), false);
  }
  const dry = spawnSync(process.execPath, ['--max-old-space-size=4096', script,
    '--home', home, '--tarball', tarball, '--cli', stub], {
    encoding: 'utf8', env: { ...process.env, DSH_HOME: home, SETUP_STUB_MARKER: marker },
  });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).apply, false);
  assert.deepEqual(JSON.parse(dry.stdout).profiles.map((row) => row.profile), ['acp', 'web', 'desktop']);
  assert.equal(fs.existsSync(marker), false);
});

test('setup failure writing the package cache leaves no partial artifact behind', (t) => {
  if (process.platform === 'win32') { t.skip('the stub CLI is a POSIX shell script'); return; }
  const root = temporary(t);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const tarball = path.join(root, 'candidate.tgz');
  fs.writeFileSync(tarball, 'candidate bytes');
  const hook = path.join(root, 'fail-cache-write.mjs');
  fs.writeFileSync(hook, `import fs from 'node:fs';
const openSync = fs.openSync;
const writeFileSync = fs.writeFileSync;
const closeSync = fs.closeSync;
let cacheFd = null;
fs.openSync = function (target, flags, ...rest) {
  const fd = openSync.call(fs, target, flags, ...rest);
  if (typeof target === 'string' && target.includes('evolution-package-cache')
    && target.endsWith('.tgz') && flags === 'wx') cacheFd = fd;
  return fd;
};
fs.writeFileSync = function (file, data, options) {
  if (file === cacheFd) {
    const bytes = Buffer.from(data);
    writeFileSync.call(fs, file, bytes.subarray(0, Math.max(1, Math.floor(bytes.length / 2))), options);
    const error = new Error('ENOSPC: no space left on device, write');
    error.code = 'ENOSPC';
    throw error;
  }
  return writeFileSync.call(fs, file, data, options);
};
fs.closeSync = function (fd) {
  if (fd === cacheFd) cacheFd = null;
  return closeSync.call(fs, fd);
};
`);
  const stub = path.join(root, 'stub-dsh');
  fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const run = spawnSync(process.execPath, [
    '--max-old-space-size=4096', '--import', pathToFileURL(hook).href,
    path.join(repoRoot, 'scripts', 'setup-experience.mjs'),
    '--tarball', tarball, '--home', home, '--cli', stub, '--apply',
  ], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.status, 1, `exit ${run.status}: ${run.stdout}\n${run.stderr}`);
  assert.match(run.stderr, /ENOSPC/);
  const cacheDir = path.join(home, 'storages', 'evolution-package-cache');
  const leftovers = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir) : [];
  assert.deepEqual(leftovers, [], 'a failed cache write must remove the entry this run created');
});

test('daily collector configuration leaves manual lifecycle and startup canary hooks intact', () => {
  const listeners = new Map(); const names = [];
  const ctx = { dynamicCordisRunner: {}, tools: { register: definition => names.push(definition.name) },
    systemPrompt: { section() {} }, on: (name, callback) => listeners.set(name, callback) };
  const core = applyCore(ctx, { memory: {}, eventBridge: {}, startupDrift: false,
    domainStorage: {}, dailyAutonomousObservation: false, autonomous: true });
  assert.ok(listeners.has('agent/pre-step'));
  assert.ok(!listeners.has('agent/error')); assert.ok(!listeners.has('tools/result'));
  for (const name of ['evolution_trial', 'evolution_measure', 'evolution_promote', 'evolution_revert']) assert.ok(names.includes(name));
  assert.equal(typeof core.trial, 'function');
});

test('different bytes at one development tarball path produce different official install identities', t => {
  const root = temporary(t); const tarball = path.join(root, 'development.tgz');
  fs.writeFileSync(tarball, 'first candidate');
  const first = setupPlan({ home: root, tarball, cli: 'dsh' });
  fs.writeFileSync(tarball, 'second candidate');
  const second = setupPlan({ home: root, tarball, cli: 'dsh' });
  assert.notEqual(first[0].artifact, second[0].artifact);
  assert.equal(first.length, 3);
  assert.ok(first.every(item => item.artifact === first[0].artifact));
  assert.ok(!fs.existsSync(first[0].artifact), 'planning must not write a cache or profile');
});

test('setup installs the profiles a plain CLI can manage before the Electron-managed one', t => {
  if (process.platform === 'win32') { t.skip('the stub CLI is a POSIX shell script'); return; }
  const root = temporary(t);
  const tarball = path.join(root, 'candidate.tgz');
  fs.writeFileSync(tarball, 'candidate bytes');
  // Order is the only thing that decides what is installed when one profile
  // fails: the Desktop profile is Electron-managed and the ordinary official CLI
  // refuses it, so attempting it first used to stop the run before acp and web.
  assert.deepEqual(setupPlan({ home: root, tarball, cli: 'dsh' }).map((item) => item.profile), ['acp', 'web', 'desktop']);
  const stub = path.join(root, 'stub-dsh');
  fs.writeFileSync(stub, `#!/bin/sh
profile=
previous=
for argument in "$@"; do
  if [ "$previous" = "--profile" ]; then profile="$argument"; fi
  previous="$argument"
done
if [ "$profile" = "desktop" ]; then
  echo 'error: profile "desktop" is managed exclusively by the Electron application' >&2
  exit 1
fi
mkdir -p "$DSH_HOME/profiles/$profile/node_modules/dsh-evolution" || exit 1
printf '{"name":"dsh-evolution","version":"0.3.0"}' > "$DSH_HOME/profiles/$profile/node_modules/dsh-evolution/package.json"
`, { mode: 0o755 });
  const run = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts', 'setup-experience.mjs'),
    '--tarball', tarball, '--home', root, '--cli', stub, '--apply',
  ], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  // The failed profile is named, and the completed set is reported truthfully.
  assert.match(run.stderr, /Installation stopped at desktop; completed: acp, web/);
  for (const profile of ['acp', 'web']) {
    assert.ok(fs.existsSync(path.join(root, 'profiles', profile, 'node_modules', 'dsh-evolution', 'package.json')),
      `${profile} must be installed before the unmanageable profile is attempted`);
  }
  assert.equal(fs.existsSync(path.join(root, 'profiles', 'desktop')), false);
});

test('shared publication can recover from the authenticated bridge without trusting a foreign event', t => {
  const root = temporary(t); const store = openSharedExperience(path.join(root, 'shared')); t.after(() => store.close());
  const file = path.join(root, 'execution-events.jsonl'); const key = 'a'.repeat(64);
  const bridge = new EvolutionEventBridge({ file, key });
  bridge.emit('canary-passed', { id: 'exp-a', proposal: { target: 'tool-a' } });
  const publish = (event, order) => store.recordEvolution(event, file, order);
  new EvolutionEventBridge({ file, key, onVerifiedEvent: publish });
  new EvolutionEventBridge({ file, key, onVerifiedEvent: publish });
  assert.deepEqual(store.stats(), { events: 1, knowledge: 1 });
  const foreign = new EvolutionEventBridge({ file: path.join(root, 'foreign.jsonl'), key, writer: 'another-writer' });
  foreign.emit('canary-passed', { id: 'exp-b', proposal: { target: 'tool-b' } });
  fs.appendFileSync(file, fs.readFileSync(foreign.file));
  new EvolutionEventBridge({ file, key, onVerifiedEvent: publish });
  assert.equal(store.stats().events, 1);
});

test('collector dedups a repeated receipt but counts a real new execution reusing callId (unit event fixture)', async t => {
  const root = temporary(t); const app = new Context();
  app.provide('tools', { register() {} });
  const fiber = app.plugin(collector, { dshHome: root }); await fiber.await();
  try {
    const exec = { callId: 'reused', name: 'read', agent: { id: 'agent-a' } };
    const result = { isError: true };
    app.emit('tools/result', exec, result); app.emit('tools/result', exec, result);
    const store = app.get('evolutionExperience').store;
    assert.equal(store.stats().events, 1);
    app.emit('tools/result', { ...exec }, result);
    assert.equal(store.stats().events, 2);
  } finally { await fiber.dispose(); }
});

test('managed setup preserves effective config through the official patch composer', () => {
  const bundle = yaml.load(fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8'));
  const previous = `- id: evolution-orchestrator\n  config:\n    dataRoot: /isolated/custom-core\n    canaryWindow: 7\n- id: evolution-experience\n  config:\n    experienceRoot: /isolated/shared\n`;
  for (const profile of ['desktop', 'acp', 'web']) {
    const warnings = [];
    const entries = composeEntries([bundle, yaml.load(managedPatch(previous, profile))], warning => warnings.push(warning));
    assert.deepEqual(warnings.filter(warning => !warning.includes('hmr')), []);
    assert.deepEqual(entries.find(row => row.id === 'evolution-orchestrator').config,
      { dataRoot: '/isolated/custom-core', canaryWindow: 7 });
    assert.deepEqual(entries.find(row => row.id === 'evolution-experience').config,
      { experienceRoot: '/isolated/shared' });
    assert.equal(entries.find(row => row.id === 'evolution-experience-history').disabled, profile === 'desktop');
  }
});

test('Trial cleanup cannot invalidate a proven production outcome, but durable rollback can', t => {
  const root = temporary(t); const store = openSharedExperience(path.join(root, 'shared')); t.after(() => store.close());
  const file = path.join(root, 'bridge.jsonl');
  const bridge = new EvolutionEventBridge({ file, key: 'b'.repeat(64),
    onVerifiedEvent: (event, order) => store.recordEvolution(event, file, order) });
  const base = { id: 'production', proposal: { target: 'tool-a' }, durable: { adapter: 'official-include', rowId: 'fixture-row' } };
  bridge.emit('canary-passed', base);
  bridge.emit('promotion-reverted', { id: 'trial-only', proposal: base.proposal }, { status: 'reverted' });
  assert.equal(store.recall({ target: 'tool-a' }).records[0].state, 'KNOWN');
  assert.equal(store.stats().events, 1);
  bridge.emit('promotion-reverted', base, { status: 'rolled-back' });
  assert.equal(store.recall({ target: 'tool-a' }).records[0].state, 'REGRESSED');
});

test('verified bridge backfill preserves latest outcome even when timestamps tie and a prior publish was missed', t => {
  const root = temporary(t); const store = openSharedExperience(path.join(root, 'shared')); t.after(() => store.close());
  const file = path.join(root, 'bridge.jsonl'); const key = 'c'.repeat(64); const at = '2026-11-10T00:00:00.000Z';
  const bridge = new EvolutionEventBridge({ file, key,
    onVerifiedEvent: (event, order) => { if (order.sequence > 1) store.recordEvolution(event, file, order); } });
  const base = { id: 'production', proposal: { target: 'tool-a' } };
  bridge.emit('canary-passed', base, { at });
  bridge.emit('canary-failed', base, { at });
  assert.equal(store.stats().events, 1);
  new EvolutionEventBridge({ file, key, onVerifiedEvent: (event, order) => store.recordEvolution(event, file, order) });
  const row = store.recall({ target: 'tool-a' }).records[0];
  assert.equal(row.state, 'REGRESSED'); assert.equal(row.lastOutcome, 'regression');
  assert.equal(row.occurrences, 2); assert.equal(store.stats().events, 2);
  const final = finalizeExperienceRecall({ target: 'tool-a' }, [store.recall({ target: 'tool-a' })]);
  assert.equal(final.resolved.length, 0); assert.equal(final.failures.length, 1);
  bridge.emit('canary-passed', { ...base, id: 'new-production' }, { at });
  assert.equal(store.recall({ target: 'tool-a' }).records[0].state, 'KNOWN', 'a genuinely newer stable commit can recover the target');
  new EvolutionEventBridge({ file, key, onVerifiedEvent: (event, order) => store.recordEvolution(event, file, order) });
  assert.equal(store.recall({ target: 'tool-a' }).records[0].state, 'KNOWN');
  assert.equal(store.stats().events, 3);
});

test('setup bin invoked through a symlink runs its argument validation', t => {
  const root = temporary(t); const link = path.join(root, 'dsh-evolution-setup');
  fs.symlinkSync(new URL('../scripts/setup-experience.mjs', import.meta.url), link);
  const result = spawnSync(process.execPath, ['--max-old-space-size=4096', link], { encoding: 'utf8' });
  assert.equal(result.status, 1); assert.match(result.stderr, /--tarball is required/);
});
test('a metrics-bearing failure keeps the frozen opener replay digest', t => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  t.after(() => store.close());
  const id = experienceEventId('metrics-replay');
  assert.equal(store.recordFailure({ id, type: 'tool/error', code: 'ENOENT', target: 'tool:read_file', metrics: { successesSinceFailure: 3, attemptsSinceFailure: 4 } }).duplicate, false);
  // The frozen schema-1 opener replays the same id without the new field. Its
  // digest must still match, so it sees a duplicate, never a conflict.
  assert.equal(store.recordFailure({ id, type: 'tool/error', code: 'ENOENT', target: 'tool:read_file' }).duplicate, true);
});

test('discover focus is bounded to the newest scan range and reports truncation honestly', t => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  for (let index = 0; index < 5; index += 1) {
    store.recordFailure({ id: experienceEventId('focus-target', index), type: 'tool/error', code: 'ENOENT', target: 'tool:read' });
  }
  for (let index = 0; index < 600; index += 1) {
    store.recordFailure({ id: experienceEventId('focus-noise', index), type: 'tool/error', code: 'ENOENT', target: `tool:noise_${index}` });
  }
  // No focus keeps the original 500-row window and truncation semantics.
  const unfocused = store.discover({ window: 500 });
  assert.equal(unfocused.records.length, 500);
  assert.equal(unfocused.considered, 500);
  assert.equal(unfocused.truncated, true);
  assert.equal(unfocused.records.some((row) => row.scope === 'tool read'), false);

  // Focus scans the bounded newest range and finds the older target.
  const focused = store.discover({ window: 500, focus: 'tool:read' });
  assert.equal(focused.records.length, 1);
  assert.equal(focused.records[0].scope, 'tool read');
  assert.equal(focused.truncated, false);
  assert.equal(focused.considered, 1);

  const none = store.discover({ window: 500, focus: 'no-such-target' });
  assert.deepEqual(none.records, []);
  assert.equal(none.truncated, false);
  assert.equal(none.considered, 0);

  // Push the old target outside the bounded scan range: the focused read must
  // stop at its scan limit and report the incomplete result instead of
  // scanning the whole table or claiming no signal.
  for (let index = 0; index < 2100; index += 1) {
    store.recordFailure({ id: experienceEventId('focus-overflow', index), type: 'tool/error', code: 'ENOENT', target: `tool:overflow_${index}` });
  }
  const overflow = store.discover({ window: 500, focus: 'tool:read' });
  assert.deepEqual(overflow.records, []);
  assert.equal(overflow.truncated, true, 'rows outside the bounded scan range make the focused answer incomplete');
});

test('promotion facts accept the canonical problem identity evolution_plan emits', t => {
  const root = temporary(t);
  const store = openSharedExperience(path.join(root, 'shared'));
  t.after(() => store.close());
  const file = path.join(root, 'bridge.jsonl');
  // plan() emits the canonical scope as the problem key (`tool:read` -> `tool
  // read`), and the closed-loop acceptance feeds that string back as
  // proposal.target. A stable canary fact under that identity must reach shared
  // experience; dropping it silently erases the resolved-problem signal the
  // next review depends on. `promotion-succeeded` only enters canary and is
  // deliberately not a resolution.
  const bridge = new EvolutionEventBridge({ file, key: 'd'.repeat(64),
    onVerifiedEvent: (event, order) => store.recordEvolution(event, file, order) });
  bridge.emit('canary-passed', { id: 'promo-canonical', proposal: { target: 'tool read' },
    durable: { adapter: 'official-include', rowId: 'canonical-row' } });
  assert.equal(store.stats().events, 1, 'a canonical target must not be silently ignored');
  assert.equal(store.recall({ target: 'tool read' }).records[0].state, 'KNOWN');
});

test('recordEvolution bounds canonical targets but still refuses blank ones', t => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  t.after(() => store.close());
  const at = new Date().toISOString();
  assert.equal(store.recordEvolution({ eventType: 'canary-passed', eventId: 'canary-space',
    target: 'agent pattern recovery', audit: { at } }, 'origin', { sequence: 1, writer: 'w' }).committed, true);
  assert.equal(store.recordEvolution({ eventType: 'canary-passed', eventId: 'canary-blank',
    target: '   ', audit: { at } }, 'origin', { sequence: 2, writer: 'w' }).ignored, true);
  assert.equal(store.recall({ problem: 'agent pattern recovery' }).records.length, 1);
});

// Focus narrows the set of relevant targets; it must not drop the state facts
// (recovery, degradation, resolutions) of a target whose failure row matched
// the focus words. Every row comes from the same bounded snapshot.
test('discover focus preserves same-target state facts that do not contain the focus word', t => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    const store = openSharedExperience(root);
    t.after(() => store.close());
    for (let index = 0; index < 3; index += 1) {
      store.recordFailure({ id: experienceEventId('focus-state-failure', index), type: 'tool/error',
        code: 'E_FOCUS_FAULT', target: 'tool:edge-cache' });
      store.recordDegradation({ id: experienceEventId('focus-state-loss', index), target: 'tool:edge-cache',
        kind: 'line-truncated', recoveryTool: 'bash', recoveryCalls: 1 });
    }
    store.recordFailure({ id: experienceEventId('focus-state-other'), type: 'tool/error',
      code: 'E_OTHER_WORD', target: 'tool:other-target' });
    mock.timers.setTime(t0 + 1000);
    store.recordToolRecovery({ id: experienceEventId('focus-state-recovery'), target: 'tool:edge-cache' });

    // The focus word appears in the failure fact only; the recovery and
    // degradation rows carry just the target scope.
    const focused = store.discover({ window: 500, focus: 'focus-fault' });
    const issueTypes = focused.records.map((row) => row.issueType).sort();
    assert.deepEqual(issueTypes, ['tool degradation', 'tool failure', 'tool recovery']);
    assert.ok(focused.records.every((row) => row.scope === 'tool edge-cache'),
      'unrelated targets stay outside the focused result');
    assert.equal(focused.considered, 3);
    assert.equal(focused.truncated, false);

    // A smaller window caps the preserved state facts and reports truncation
    // instead of hiding the omission.
    const windowed = store.discover({ window: 1, focus: 'focus-fault' });
    assert.equal(windowed.records.length, 1);
    assert.equal(windowed.considered, 1);
    assert.equal(windowed.truncated, true, 'a window that withheld same-target state facts must report truncation');

    const none = store.discover({ window: 500, focus: 'no-such-token' });
    assert.deepEqual(none.records, []);
    assert.equal(none.considered, 0);
    assert.equal(none.truncated, false);
  } finally {
    mock.timers.reset();
  }
});

test('focused discovery keeps the FOCUS_SCAN_LIMIT and one-row truncation probe', t => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  t.after(() => store.close());
  store.recordFailure({ id: experienceEventId('focus-boundary-target'), type: 'tool/error',
    code: 'E_FOCUS_FAULT', target: 'tool:edge-cache' });
  for (let index = 0; index < 1999; index += 1) {
    store.recordFailure({ id: experienceEventId('focus-boundary-noise', index), type: 'tool/error',
      code: 'E_NOISE', target: `tool:noise_${index}` });
  }
  const exact = store.discover({ window: 500, focus: 'focus-fault' });
  assert.deepEqual(exact.records.map((row) => row.scope), ['tool edge-cache']);
  assert.equal(exact.truncated, false);
  assert.equal(exact.count, 2000, 'the read materializes exactly the bounded scan range');
  assert.equal(exact.considered, 1);

  store.recordFailure({ id: experienceEventId('focus-boundary-extra'), type: 'tool/error',
    code: 'E_NOISE', target: 'tool:extra_noise' });
  const overflow = store.discover({ window: 500, focus: 'focus-fault' });
  assert.deepEqual(overflow.records, [], 'the oldest target falls outside the bounded scan');
  assert.equal(overflow.truncated, true);
  assert.equal(overflow.count, 2001, 'the one extra row proves the scan was truncated');
});

test('discover focus aggregates tokens per canonical target across records', t => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  for (const code of ['ALPHA', 'BETA', 'DELTA', 'ZULU']) {
    for (let index = 0; index < 3; index += 1) {
      store.recordFailure({
        id: Buffer.from(code + index).toString('hex').padStart(64, '0'),
        type: 'tool/error', code, target: 'tool:read',
      });
    }
  }
  const all = store.discover({ window: 500 });
  assert.equal(all.records.length, 4);
  assert.equal(all.truncated, false);

  for (const focus of ['alpha beta', 'alpha zulu', 'beta delta', 'zulu']) {
    const focused = store.discover({ window: 500, focus });
    assert.equal(focused.records.length, 4, `focus ${focus} must retain all same-target facts`);
    assert.equal(focused.considered, 4);
    assert.equal(focused.count, 4);
    assert.equal(focused.truncated, false);
    assert.ok(focused.records.every((row) => row.scope === 'tool read'));
    const planned = planEvolutionCandidates({ knowledge: focused.records }, { focus, now: Date.now() });
    assert.equal(planned.selected?.problemKey, 'tool read', `targeted plan for ${focus} must agree with the store`);
  }

  const missing = store.discover({ window: 500, focus: 'omega' });
  assert.deepEqual(missing.records, []);
  assert.equal(missing.considered, 0);
  assert.equal(missing.truncated, false);

  // Explicit tokenless focus is a query that matches nothing, not "no focus".
  const punctuation = store.discover({ window: 500, focus: '!!!' });
  assert.deepEqual(punctuation.records, []);
  assert.equal(punctuation.considered, 0);
  assert.equal(punctuation.truncated, false);
  assert.equal(store.discover({ window: 500, focus: '' }).records.length, 4);
  assert.equal(store.discover({ window: 500, focus: '   ' }).records.length, 4);
});

test('discover focus never combines tokens from different targets', t => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  for (let index = 0; index < 3; index += 1) {
    store.recordFailure({
      id: Buffer.from(`ALPHA${index}`).toString('hex').padStart(64, '0'),
      type: 'tool/error', code: 'ALPHA', target: 'tool:left',
    });
    store.recordFailure({
      id: Buffer.from(`BETA${index}`).toString('hex').padStart(64, '0'),
      type: 'tool/error', code: 'BETA', target: 'tool:right',
    });
  }
  const none = store.discover({ window: 500, focus: 'alpha beta' });
  assert.deepEqual(none.records, []);
  assert.equal(none.considered, 0);
  assert.equal(none.truncated, false);
  assert.equal(store.discover({ window: 500, focus: 'alpha' }).records[0].scope, 'tool left');
  assert.equal(store.discover({ window: 500, focus: 'beta' }).records[0].scope, 'tool right');
});

test('discover focus keeps same-target failure, loss, conclusion and recovery facts and planning still resolves', t => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const store = openSharedExperience(temporary(t));
    t.after(() => store.close());
    for (const code of ['ALPHA', 'BETA']) {
      for (let index = 0; index < 3; index += 1) {
        store.recordFailure({
          id: Buffer.from(code + index).toString('hex').padStart(64, '0'),
          type: 'tool/error', code, target: 'tool:edge-cache',
        });
      }
    }
    store.recordDegradation({
      id: Buffer.from('loss0').toString('hex').padStart(64, '0'),
      target: 'tool:edge-cache', kind: 'line-truncated', recoveryTool: 'bash', recoveryCalls: 1,
    });
    store.recordConclusion({
      experimentId: 'focus-conclusion', target: 'tool:edge-cache', strategy: 'stale fix',
      strategyFingerprint: 'abcdef0123456789', failureMode: 'timeout', rootCause: '',
      decision: 'no-benefit', occurredAt: new Date(t0).toISOString(),
    }, 'focus-test');
    mock.timers.setTime(t0 + 1000);
    store.recordToolRecovery({
      id: Buffer.from('recovered0').toString('hex').padStart(64, '0'),
      target: 'tool:edge-cache',
    });

    const focused = store.discover({ window: 500, focus: 'alpha beta' });
    const issueTypes = focused.records.map((row) => row.issueType).sort();
    assert.deepEqual(issueTypes, ['experiment-conclusion', 'tool degradation', 'tool failure', 'tool failure', 'tool recovery']);
    assert.ok(focused.records.every((row) => row.scope === 'tool edge-cache'));
    assert.equal(focused.truncated, false);

    const planned = planEvolutionCandidates({ knowledge: focused.records }, {
      focus: 'alpha beta', now: t0 + 2000, minOccurrences: 3,
    });
    assert.deepEqual(planned.candidates, []);
    assert.equal(planned.selected, null);
    assert.equal(planned.none?.reason, 'already-resolved');
    assert.equal(planned.rejected.find((row) => row.problemKey === 'tool edge-cache')?.reason, 'already-resolved');
  } finally {
    mock.timers.reset();
  }
});

test('discover focus keeps single Han and alphanumeric tokens and rejects tokenless input', t => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  store.recordFailure({
    id: experienceEventId('focus-single-alpha'), type: 'tool/error', code: 'ALPHA', target: 'tool:read',
  });
  store.recordConclusion({
    experimentId: 'focus-single-han', target: '工具:写', strategy: '修复写路径',
    strategyFingerprint: 'abcdef0123456789', failureMode: '写错', decision: 'no-benefit',
    occurredAt: new Date().toISOString(),
  }, 'focus-test');

  assert.equal(store.discover({ focus: 'a' }).records.length, 1, 'a single alphanumeric token matches the fact text, not JSON keys');
  assert.equal(store.discover({ focus: '写' }).records.length, 1);
  assert.equal(store.discover({ focus: '写' }).records[0].scope, '工具 写');
  assert.deepEqual(store.discover({ focus: '无' }).records, []);
  assert.deepEqual(store.discover({ focus: '!!!' }).records, []);
  assert.equal(store.discover({ focus: '' }).records.length, 2);
  assert.equal(store.discover({ focus: '   ' }).records.length, 2);
  assert.equal(store.discover({}).records.length, 2);
});

test('T: discover focus matches projected fact fields, not JSON keys or counter names', t => {
  const store = openSharedExperience(temporary(t));
  t.after(() => store.close());
  for (const [index, suffix] of ['one', 'two', 'three'].entries()) {
    store.recordFailure({
      id: experienceEventId('focus-projected-key', index),
      type: 'tool/error', code: 'E_TOOL_FAILED', target: 'tool:edge-cache',
    });
    store.recordDegradation({
      id: experienceEventId('focus-projected-loss', index),
      target: 'tool:edge-cache', kind: 'line-truncated', recoveryTool: 'bash', recoveryCalls: 1,
    });
  }
  // These substrings exist only as stored object key names / counters in the
  // raw row body; matching the raw JSON made any long body hit every word.
  for (const keyName of ['failurecount', 'successcount', 'knowledgekey', 'knowledgeKey', 'dimensions']) {
    assert.deepEqual(store.discover({ window: 500, focus: keyName }).records, [], keyName);
  }
  // Real projected facts still match, and same-target state facts stay grouped.
  const operation = store.discover({ window: 500, focus: 'operation' });
  assert.ok(operation.records.length > 0);
  assert.ok(operation.records.every((row) => row.scope === 'tool edge-cache'));
  assert.ok(operation.records.some((row) => row.issueType === 'tool degradation'),
    'a target selected by its failure fact keeps its same-target degradation rows');
});

const CORRUPT_MARKER = 'BODY_SENTINEL_F3_7d1e';

function damageCanonicalBody(body) {
  assert.ok(body.endsWith('}'), 'canonical bodies are JSON objects');
  return `${body.slice(0, -1)},"damaged":${CORRUPT_MARKER}}`;
}

function assertCorruptRecord(fn) {
  let error;
  try { fn(); } catch (caught) { error = caught; }
  assert.ok(error, 'a damaged canonical row must fail closed instead of being skipped');
  assert.equal(error.message, 'E_EXPERIENCE_CORRUPT_RECORD');
  assert.equal(error.message.includes(CORRUPT_MARKER), false, 'the error message must not echo stored body text');
  const dto = safeErrorDto(error, 'shared-experience-test');
  assert.equal(JSON.stringify(dto).includes(CORRUPT_MARKER), false, 'the error DTO must not echo stored body text');
}

test('a damaged canonical body fails closed across recall, record and latestToolFailure', (t) => {
  const root = temporary(t);
  let store = openSharedExperience(root);
  t.after(() => { try { store.close(); } catch { /* already closed by the test */ } });
  assert.equal(store.recordFailure(input(1)).committed, true);
  const normalRecall = store.recall({ problem: 'read_file' });
  const normalLatest = store.latestToolFailure('tool:read_file');
  assert.equal(normalRecall.records.length, 1);
  assert.equal(normalRecall.records[0].occurrences, 1);
  assert.equal(normalLatest.id, input(1).id);
  assert.equal(typeof normalLatest.occurredAt, 'string');
  store.close();
  store = openSharedExperience(root);
  assert.deepEqual(store.recall({ problem: 'read_file' }), normalRecall, 'normal bodies keep every recall field unchanged');
  assert.deepEqual(store.latestToolFailure('tool:read_file'), normalLatest, 'normal bodies keep every failure lookup field unchanged');
  store.close();

  const db = new DatabaseSync(path.join(root, 'experience.sqlite'));
  t.after(() => { try { db.close(); } catch { /* closed by the test */ } });
  const row = db.prepare('SELECT key,body FROM knowledge').get();
  assert.ok(row?.body.includes('"issueType":"tool failure"'));
  db.prepare('UPDATE knowledge SET body=? WHERE key=?').run(damageCanonicalBody(row.body), row.key);
  db.close();

  store = openSharedExperience(root);
  assertCorruptRecord(() => store.recall({ problem: 'read_file' }));
  assertCorruptRecord(() => store.latestToolFailure('tool:read_file'));
  assertCorruptRecord(() => store.recordFailure(input(2)));
  assert.deepEqual(store.stats(), { events: 1, knowledge: 1 }, 'the failed write leaves no partial event or row');
});

test('a damaged recovery body fails closed in the recovery lookup and the recovery write', (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const root = temporary(t);
    let store = openSharedExperience(root);
    t.after(() => { try { store.close(); } catch { /* already closed by the test */ } });
    assert.equal(store.recordFailure(input(1)).committed, true);
    mock.timers.setTime(t0 + 1000);
    assert.equal(store.recordToolRecovery({
      id: experienceEventId('recovery', 1), target: 'tool:read_file', expectedFailureId: input(1).id,
    }).committed, true);
    assert.equal(store.latestToolFailure('tool:read_file'), null, 'the recorded recovery resolves the failure');
    store.close();

    const db = new DatabaseSync(path.join(root, 'experience.sqlite'));
    t.after(() => { try { db.close(); } catch { /* closed by the test */ } });
    const row = db.prepare('SELECT key,body FROM knowledge').all()
      .find((entry) => entry.body.includes('"issueType":"tool recovery"'));
    assert.ok(row, 'one canonical recovery row was written');
    db.prepare('UPDATE knowledge SET body=? WHERE key=?').run(damageCanonicalBody(row.body), row.key);
    db.close();

    store = openSharedExperience(root);
    assertCorruptRecord(() => store.latestToolFailure('tool:read_file'));
    assertCorruptRecord(() => store.recordToolRecovery({
      id: experienceEventId('recovery', 2), target: 'tool:read_file',
    }));
    assert.deepEqual(store.stats(), { events: 2, knowledge: 2 }, 'the failed recovery write leaves stored facts unchanged');
  } finally {
    mock.timers.reset();
  }
});
