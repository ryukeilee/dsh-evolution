// The usage projection feeds the disable recommendation and now also feeds the
// runtime audit, so two properties are pinned here: an incomplete scan must
// never look like "zero calls", and an attribution the log cannot prove must
// never be guessed into usage or verification.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { sha256 } from '../lib/promoted-sharing.js';
import {
  CAPABILITY_USAGE_LIMITS,
  carryUsageAssessments,
  classifyUsageProjection,
  createSessionCounter,
  readUsageProjection,
  summarizeCapabilityUsage,
  toolNamesFromSource,
  USAGE_PROJECTION_COVERAGE,
  USAGE_PROJECTION_ISSUES,
} from '../lib/capability-usage.js';
import { readPublishedPluginReview } from '../lib/self-evolution-review.js';
import { collectDiagnostics, resolveEvolutionPaths } from '../lib/diagnostics.js';

const SCRIPT = fileURLToPath(new URL('../docs/audit/replay/capability-usage.mjs', import.meta.url));

test('the documented usage producer ships with the tarball', () => {
  const manifest = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
  const declared = manifest.files ?? [];
  assert.ok(declared.includes('docs/audit/replay/capability-usage.mjs'),
    'README instructs installed users to run the producer, so it must be distributed');
  assert.ok(declared.includes('lib'), 'the shared scanner implementation must be distributed too');
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(source, /from\s+['"](\.\.\/){3}lib\/capability-usage\.js['"]/,
    'the producer must import the shipped scanner through its relative package path');
});

const RECORD_ID = 'evolution-promoted-aaaaaaaaaaaa';
const SECOND_ID = 'evolution-promoted-bbbbbbbbbbbb';
const HOST = Object.freeze({ dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '2.0.3', node: process.version });

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'storages', 'evolution');
  fs.mkdirSync(path.join(dataRoot, 'shared-plugins'), { recursive: true });
  return { root, dataRoot, paths: { dataRoot, pluginRoot: path.join(dataRoot, 'promoted') } };
}

function writeRecord(env, { id = RECORD_ID, source, moduleUrl = null } = {}) {
  const pluginName = `dsh-${id}`;
  const modulePath = path.join(env.dataRoot, 'promoted', pluginName, 'lib', 'index.js');
  fs.mkdirSync(path.dirname(modulePath), { recursive: true });
  fs.writeFileSync(modulePath, source);
  const manifest = `${JSON.stringify({ name: pluginName, version: '1.0.0' })}\n`;
  fs.writeFileSync(path.join(path.dirname(path.dirname(modulePath)), 'package.json'), manifest);
  const record = {
    schemaVersion: 1,
    id,
    experimentId: `experiment-${id.slice(-8)}`,
    pluginName,
    entry: 'lib/index.js',
    moduleUrl: moduleUrl ?? pathToFileURL(modulePath).href,
    sourceSha256: sha256(source),
    manifestSha256: sha256(manifest),
    publisherProfile: 'desktop',
    approvedProfiles: ['acp'],
    stable: {
      committedAt: '2026-01-01T00:00:00.000Z',
      decision: 'benefit',
      canary: { startupVerified: true, healthObservationWindow: 1, observations: 1 },
    },
    requiredServices: [],
    serviceMembers: {},
    requiredCapabilities: ['fiberLifecycle', 'fiberAwait', 'include'],
    hostOnly: true,
    host: { dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '2.0.3', node: process.version },
    publishedAt: '2026-01-01T00:00:00.000Z',
  };
  const indexFile = path.join(env.dataRoot, 'shared-plugins', 'published.json');
  let plugins = [];
  try { plugins = JSON.parse(fs.readFileSync(indexFile, 'utf8')).plugins ?? []; } catch { plugins = []; }
  plugins.push(record);
  fs.writeFileSync(indexFile, `${JSON.stringify({
    schemaVersion: 1,
    kind: 'dsh-evolution-shared-plugins',
    updatedAt: '2026-01-01T00:00:00.000Z',
    plugins,
  })}\n`);
  return record;
}

function writeSession(root, name, lines, { corrupt = false, plain = false, fileName = null } = {}) {
  const dir = path.join(root, 'sessions', name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, fileName ?? (plain ? 'session.v4.jsonl' : 'session.v4.jsonl.zstd'));
  if (corrupt) fs.writeFileSync(file, Buffer.from('not a zstd frame'));
  else {
    const body = Buffer.from(lines.map((line) => JSON.stringify(line)).join('\n'));
    fs.writeFileSync(file, plain ? body : zlib.zstdCompressSync(body));
  }
  return file;
}

function call(name, callId) {
  return { type: 'tool/call', data: { callId, name } };
}

function result(callId) {
  return { type: 'tool/result', data: { toolCallId: callId, message: { isError: false } } };
}

/** The official PTC row shape (`dsh-tools` / `dsh-session`): ids and name live in `data`. */
function ptcStart(name, subCallId, parentCallId) {
  return {
    type: 'tool/ptc-dispatch-start',
    seq: 7,
    data: { rootCallId: parentCallId, parentCallId, subCallId, name },
  };
}

function ptcDispatch(name, subCallId, parentCallId) {
  return {
    type: 'tool/ptc-dispatch',
    seq: 8,
    data: { rootCallId: parentCallId, parentCallId, subCallId, name, isError: false },
  };
}

function run(home, extra = []) {
  const args = [SCRIPT, '--home', home, ...extra];
  const out = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { status: out.status, projection: JSON.parse(out.stdout), stderr: out.stderr };
}

const WIDGET_SOURCE = [
  'const tool = harness.defineTool({ name: "widget_tool", description: "widget" });',
  'return { name: "widget-plugin", inject: ["tools"], apply(ctx) { harness.registerTool(ctx, tool); } };',
].join('\n');

test('the registered tool names come from definition sites, not schema fields', () => {
  const source = [
    'const schema = { name: "not_a_tool", type: "string" };',
    'const a = defineTool({ name: "alpha_tool", parameters: { name: { type: "string" } } });',
    'ctx.tools.register({ name: "beta-tool", description: "beta" });',
    'return { name: "plugin-name", inject: ["tools"] };',
  ].join('\n');
  assert.deepEqual(toolNamesFromSource(source).sort(), ['alpha_tool', 'beta-tool']);
  assert.deepEqual(toolNamesFromSource('const x = { name: "only_a_field" };'), []);
});

test('a complete scan reports the real counts', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'one', [call('widget_tool', 'c1'), call('bash', 'c2')]);
  const { status, projection } = run(env.root);
  assert.equal(status, 0);
  assert.equal(projection.complete, true);
  assert.deepEqual(projection.records[RECORD_ID], {
    workflowInvocations: 1,
    verificationInvocations: 0,
    unattributedInvocations: 0,
    sourceSha256: sha256(WIDGET_SOURCE),
    capabilityAssessment: 'unknown',
  });
});

test('a call is verification only while the promotion call that runs it is open', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  // Inside `evolution_probe`: the candidate is executed by the lifecycle call.
  writeSession(env.root, 'verification', [
    call('evolution_probe', 'p1'),
    call('widget_tool', 'c1'),
    result('c1'),
    result('p1'),
  ]);
  // A normal task that merely also used evolution_probe earlier is usage.
  writeSession(env.root, 'mixed', [
    call('evolution_probe', 'p2'),
    result('p2'),
    call('widget_tool', 'c2'),
    result('c2'),
  ]);
  const { projection } = run(env.root);
  assert.equal(projection.complete, true);
  assert.equal(projection.records[RECORD_ID].verificationInvocations, 1);
  assert.equal(projection.records[RECORD_ID].workflowInvocations, 1);
  assert.equal(projection.records[RECORD_ID].unattributedInvocations, 0);
});

test('a call under a lifecycle call that never returned is unattributed, not zero', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'truncated', [call('evolution_trial', 't1'), call('widget_tool', 'c1')]);
  const { projection } = run(env.root);
  assert.equal(projection.complete, true);
  assert.deepEqual(
    { ...projection.records[RECORD_ID], capabilityAssessment: undefined },
    { workflowInvocations: 0, verificationInvocations: 0, unattributedInvocations: 1, sourceSha256: sha256(WIDGET_SOURCE), capabilityAssessment: undefined },
  );
});

test('an unreadable session log makes the counts unknown, not zero', (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'one', [call('widget_tool', 'c1')]);
  writeSession(env.root, 'two', [], { corrupt: true });
  const { status, projection } = run(env.root);
  assert.equal(status, 3, 'an incomplete scan is reported as incomplete');
  assert.equal(projection.complete, false);
  assert.equal(projection.failures.undecompressableSessions.length, 1);
  assert.equal(projection.records[RECORD_ID].workflowInvocations, null);
  assert.equal(projection.records[RECORD_ID].verificationInvocations, null);
});

test('an unreadable plugin source invalidates only that record', (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  fs.rmSync(path.join(env.dataRoot, 'promoted', `dsh-${RECORD_ID}`, 'lib', 'index.js'));
  writeSession(env.root, 'one', [call('widget_tool', 'c1')]);
  const { status, projection } = run(env.root);
  assert.equal(status, 3, 'a per-record unknown is still an incomplete projection');
  assert.equal(projection.complete, true, 'session coverage itself is complete');
  assert.equal(projection.recordsComplete, false);
  assert.deepEqual(projection.failures.unreadableSources.map((row) => row.id), [RECORD_ID]);
  assert.equal(projection.records[RECORD_ID].workflowInvocations, null);
});

test('one record without registered tools does not distrust another record\'s measured zero', async (t) => {
  const env = scratch(t);
  // A context-policy plugin registers no tool: its call count cannot describe
  // its use, so that row stays unknown — but the scan did read its source, so it
  // must not make the whole projection look damaged.
  writeRecord(env, { id: SECOND_ID, source: 'return { name: "context-policy", apply() {} };\n' });
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'one', [call('bash', 'c1')]);
  const assessments = path.join(env.root, 'assessments.json');
  fs.writeFileSync(assessments, JSON.stringify({ [RECORD_ID]: 'self-contained' }));
  const { status, projection } = run(env.root, ['--write', '--assessments', assessments]);
  assert.equal(status, 0, 'a capability with no call surface is not a damaged scan');
  assert.equal(projection.complete, true);
  assert.equal(projection.recordsComplete, true);
  assert.deepEqual(projection.uncountableRecords, [{ id: SECOND_ID, reason: 'no-tool-surface' }]);
  assert.deepEqual(projection.failures, undefined, 'no failure is manufactured');
  assert.equal(projection.records[SECOND_ID].workflowInvocations, null, 'no tool means no call count');
  assert.equal(projection.records[SECOND_ID].measurement, 'no-tool-surface');
  assert.equal(projection.records[RECORD_ID].workflowInvocations, 0);
  assert.equal(projection.records[RECORD_ID].measurement, undefined);
  const loaded = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(loaded.usage.recordsComplete, true, 'an uncountable row is not an invalid row');
  assert.equal(loaded.usage.records[SECOND_ID].measurement, 'no-tool-surface');
  const review = await readPublishedPluginReview({ paths: env.paths, host: HOST, usage: loaded.usage, usageStatus: 'ok' });
  const used = review.records.find((row) => row.id === RECORD_ID);
  const unmeasured = review.records.find((row) => row.id === SECOND_ID);
  assert.equal(used.value.invoked, false, 'a measured zero stays usable');
  assert.equal(used.value.workflowInvocations, 0);
  assert.equal(unmeasured.value.invoked, null);
  assert.equal(unmeasured.value.measurement, 'no-tool-surface');
  assert.equal(review.retirementCandidates.some((row) => row.recordId === SECOND_ID), false);
});

test('a tool name claimed by two records is ambiguous for both, never assigned to one', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeRecord(env, { id: SECOND_ID, source: WIDGET_SOURCE });
  writeSession(env.root, 'one', [call('widget_tool', 'c1')]);
  const { status, projection } = run(env.root);
  assert.equal(status, 3);
  assert.equal(projection.complete, true);
  assert.equal(projection.recordsComplete, false);
  assert.deepEqual(projection.failures.ambiguousToolNames, [{ tool: 'widget_tool', records: [RECORD_ID, SECOND_ID] }]);
  assert.equal(projection.records[RECORD_ID].workflowInvocations, null);
  assert.equal(projection.records[SECOND_ID].workflowInvocations, null);
});

test('--write persists the one projection the runtime audit reads', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'one', [call('widget_tool', 'c1')]);
  const assessments = path.join(env.root, 'assessments.json');
  fs.writeFileSync(assessments, JSON.stringify({ [RECORD_ID]: 'self-contained' }));
  const { status } = run(env.root, ['--write', '--assessments', assessments]);
  assert.equal(status, 0);
  const loaded = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(loaded.status, 'ok');
  assert.equal(loaded.usage.complete, true);
  assert.equal(loaded.usage.stale, false);
  assert.equal(loaded.usage.records[RECORD_ID].workflowInvocations, 1);
  assert.equal(loaded.usage.records[RECORD_ID].capabilityAssessment, 'self-contained');
  assert.equal((fs.statSync(path.join(env.dataRoot, 'shared-plugins', 'usage.json')).mode & 0o777), 0o600);
});

test('the runtime audit reads the projection but an unattributable call blocks a retirement', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'truncated', [call('evolution_trial', 't1'), call('widget_tool', 'c1')]);
  const assessments = path.join(env.root, 'assessments.json');
  fs.writeFileSync(assessments, JSON.stringify({ [RECORD_ID]: 'self-contained' }));
  run(env.root, ['--write', '--assessments', assessments]);
  const loaded = await readUsageProjection({ dataRoot: env.dataRoot });
  const usage = loaded.usage;
  assert.equal(usage.records[RECORD_ID].unattributedInvocations, 1);
  const review = await readPublishedPluginReview({ paths: env.paths, host: HOST, usage, usageStatus: 'ok' });
  assert.equal(review.records[0].value.invoked, null, 'one unresolved call is not a measured zero');
  assert.equal(review.retirementCandidates.length, 0);
  assert.equal(review.nextActions.some((row) => row.action === 'review-retirement'), false);
});

test('a stale projection cannot support "zero invocations" but still proves positive use', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const sharedPlugins = path.join(env.dataRoot, 'shared-plugins');
  const write = (capturedAt, workflowInvocations) => fs.writeFileSync(path.join(sharedPlugins, 'usage.json'), JSON.stringify({
    kind: 'dsh-evolution-capability-usage',
    schemaVersion: 1,
    source: 'session-evidence',
    complete: true,
    capturedAt,
    records: { [RECORD_ID]: { workflowInvocations, verificationInvocations: 0, unattributedInvocations: 0, capabilityAssessment: 'self-contained' } },
  }));
  write('2020-01-01T00:00:00.000Z', 0);
  const stale = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(stale.usage.stale, true);
  const staleReview = await readPublishedPluginReview({ paths: env.paths, host: HOST, usage: stale.usage, usageStatus: 'ok' });
  assert.equal(staleReview.records[0].value.invoked, null);
  assert.equal(staleReview.retirementCandidates.length, 0);
  assert.match(staleReview.records[0].value.reasons.join(' '), /incomplete or stale/);

  write('2020-01-01T00:00:00.000Z', 3);
  const usedStale = await readUsageProjection({ dataRoot: env.dataRoot });
  const usedReview = await readPublishedPluginReview({ paths: env.paths, host: HOST, usage: usedStale.usage, usageStatus: 'ok' });
  assert.equal(usedReview.records[0].value.invoked, true, 'a call that happened is still a fact');
  assert.equal(usedReview.records[0].value.tier, 'in-use');
});

test('a legacy projection without scan coverage cannot prove a zero', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const file = path.join(env.dataRoot, 'shared-plugins', 'usage.json');
  const row = { workflowInvocations: 0, verificationInvocations: 0, unattributedInvocations: 0, capabilityAssessment: 'self-contained' };
  const write = (coverage) => fs.writeFileSync(file, JSON.stringify({
    kind: 'dsh-evolution-capability-usage',
    schemaVersion: 1,
    ...(coverage ? { coverage } : {}),
    source: 'session-evidence',
    complete: true,
    capturedAt: new Date().toISOString(),
    records: { [RECORD_ID]: row },
  }));
  write(null);
  const legacy = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(legacy.usage.coverage, 'legacy');
  const legacyReview = await readPublishedPluginReview({ paths: env.paths, host: HOST, usage: legacy.usage, usageStatus: 'ok' });
  assert.equal(legacyReview.records[0].value.invoked, null);
  assert.equal(legacyReview.retirementCandidates.length, 0, 'an old scan cannot prove the newly covered calls were absent');
  write(USAGE_PROJECTION_COVERAGE);
  const current = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(current.usage.coverage, USAGE_PROJECTION_COVERAGE);
  const currentReview = await readPublishedPluginReview({ paths: env.paths, host: HOST, usage: current.usage, usageStatus: 'ok' });
  assert.equal(currentReview.records[0].value.invoked, false);
});

test('classifyUsageProjection: missing coverage is legacy-coverage', () => {
  const verdict = classifyUsageProjection({
    usage: {
      source: 'session-evidence',
      complete: true,
      recordsComplete: true,
      stale: false,
      records: { [RECORD_ID]: { workflowInvocations: 0 } },
    },
    status: 'ok',
    recordIds: [RECORD_ID],
  });
  assert.equal(verdict.ok, false);
  assert.deepEqual(verdict.issues, [USAGE_PROJECTION_ISSUES.LEGACY_COVERAGE]);
  assert.equal(verdict.primary, USAGE_PROJECTION_ISSUES.LEGACY_COVERAGE);
});

test('classifyUsageProjection: non-current coverage is legacy-coverage', () => {
  for (const coverage of ['legacy', 'native-only-v0']) {
    const verdict = classifyUsageProjection({
      usage: {
        source: 'session-evidence',
        coverage,
        complete: true,
        recordsComplete: true,
        stale: false,
        records: { [RECORD_ID]: { workflowInvocations: 0 } },
      },
      status: 'ok',
      recordIds: [RECORD_ID],
    });
    assert.equal(verdict.ok, false, coverage);
    assert.deepEqual(verdict.issues, [USAGE_PROJECTION_ISSUES.LEGACY_COVERAGE], coverage);
    assert.equal(verdict.primary, USAGE_PROJECTION_ISSUES.LEGACY_COVERAGE, coverage);
  }
});

test('classifyUsageProjection: current coverage is ok', () => {
  const verdict = classifyUsageProjection({
    usage: {
      source: 'session-evidence',
      coverage: USAGE_PROJECTION_COVERAGE,
      complete: true,
      recordsComplete: true,
      stale: false,
      records: { [RECORD_ID]: { workflowInvocations: 0 } },
    },
    status: 'ok',
    recordIds: [RECORD_ID],
  });
  assert.equal(verdict.ok, true);
  assert.deepEqual(verdict.issues, []);
  assert.equal(verdict.primary, null);
});

test('a missing-coverage legacy projection demands a rescan while positive counts stay facts', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const legacyUsage = (workflowInvocations) => ({
    source: 'session-evidence',
    capturedAt: new Date().toISOString(),
    complete: true,
    recordsComplete: true,
    stale: false,
    records: {
      [RECORD_ID]: {
        workflowInvocations,
        verificationInvocations: 0,
        unattributedInvocations: 0,
        capabilityAssessment: 'self-contained',
      },
    },
  });

  const zeroReview = await readPublishedPluginReview({
    paths: env.paths,
    host: HOST,
    usage: legacyUsage(0),
    usageStatus: 'ok',
  });
  const zeroActions = zeroReview.nextActions.filter((row) => row.code === 'usage-projection-legacy-coverage');
  assert.equal(zeroActions.length, 1, JSON.stringify(zeroReview.nextActions));
  const [action] = zeroActions;
  assert.equal(action.action, 'operator-action');
  assert.deepEqual(action.issues, [USAGE_PROJECTION_ISSUES.LEGACY_COVERAGE]);
  assert.equal(action.status, 'ok');
  assert.match(action.command, /capability-usage\.mjs/);
  assert.match(action.command, /--write/);
  assert.match(action.command, /--assessments/);
  assert.ok(action.command.includes(`--home '${env.root}'`), action.command);
  assert.ok(action.command.includes(`--data-root '${env.dataRoot}'`), action.command);
  assert.match(action.templateCommand, /--template/);
  assert.equal(/\$\{/.test(action.command + action.templateCommand), false);
  assert.equal(zeroReview.records[0].value.invoked, null);
  assert.equal(zeroReview.retirementCandidates.length, 0);

  const usedReview = await readPublishedPluginReview({
    paths: env.paths,
    host: HOST,
    usage: legacyUsage(4),
    usageStatus: 'ok',
  });
  assert.equal(usedReview.records[0].value.invoked, true);
  assert.equal(usedReview.records[0].value.tier, 'in-use');
  assert.equal(usedReview.records[0].value.workflowInvocations, 4);
  assert.equal(usedReview.retirementCandidates.length, 0);
  assert.equal(usedReview.nextActions.filter((row) => row.code === 'usage-projection-legacy-coverage').length, 1);
});

test('a damaged or oversized projection is reported, never guessed around', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const file = path.join(env.dataRoot, 'shared-plugins', 'usage.json');
  assert.equal((await readUsageProjection({ dataRoot: env.dataRoot })).status, 'absent');
  fs.writeFileSync(file, '{not json');
  assert.equal((await readUsageProjection({ dataRoot: env.dataRoot })).status, 'invalid');
  fs.writeFileSync(file, JSON.stringify({ kind: 'something-else', records: {} }));
  assert.equal((await readUsageProjection({ dataRoot: env.dataRoot })).evidence.reason, 'kind');
  fs.writeFileSync(file, 'x'.repeat(600 * 1024));
  assert.equal((await readUsageProjection({ dataRoot: env.dataRoot })).evidence.reason, 'size');
  fs.writeFileSync(file, JSON.stringify({
    kind: 'dsh-evolution-capability-usage',
    schemaVersion: 1,
    source: 'session-evidence',
    complete: true,
    capturedAt: new Date().toISOString(),
    records: { [RECORD_ID]: { workflowInvocations: 'many', verificationInvocations: 0, capabilityAssessment: 'self-contained' } },
  }));
  const loaded = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(loaded.usage.records[RECORD_ID].workflowInvocations, null);
  assert.equal(loaded.usage.recordsComplete, false, 'an unusable row makes that row unknown');
  assert.equal(loaded.usage.complete, true, 'the session coverage itself is unaffected');
});

test('an unreadable session file is reported, not thrown', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const dir = path.join(env.root, 'sessions', 'dangling');
  fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(path.join(dir, 'missing-target'), path.join(dir, 'session.v4.jsonl.zstd'));
  writeSession(env.root, 'one', [call('widget_tool', 'c1')]);
  const { status, projection } = run(env.root);
  assert.equal(status, 3);
  assert.equal(projection.complete, false);
  assert.deepEqual(projection.failures.unreadableSessions, [{ session: 'dangling' }]);
  assert.equal(projection.records[RECORD_ID].workflowInvocations, null);
});

test('an older projection without the unattributed bucket is still readable', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const file = path.join(env.dataRoot, 'shared-plugins', 'usage.json');
  fs.writeFileSync(file, JSON.stringify({
    source: 'session-evidence',
    complete: true,
    capturedAt: new Date().toISOString(),
    records: { [RECORD_ID]: { workflowInvocations: 0, verificationInvocations: 2, capabilityAssessment: 'self-contained' } },
  }));
  const loaded = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(loaded.status, 'ok');
  assert.equal(loaded.usage.records[RECORD_ID].unattributedInvocations, 0);
  assert.equal(loaded.usage.records[RECORD_ID].workflowInvocations, 0);
  // A row that omits a required count is unknown, not zero.
  fs.writeFileSync(file, JSON.stringify({
    source: 'session-evidence',
    complete: true,
    capturedAt: new Date().toISOString(),
    records: { [RECORD_ID]: { verificationInvocations: 0, capabilityAssessment: 'self-contained' } },
  }));
  const partial = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(partial.status, 'ok');
  assert.equal(partial.usage.records[RECORD_ID].workflowInvocations, null);
  assert.equal(partial.usage.recordsComplete, false);
});

test('the README-documented usage projection producer ships in the package', t => {
  // `evolution_plan` and the ACP audit read `<dataRoot>/shared-plugins/usage.json`,
  // but an installed user can only produce that file with this CLI. If the
  // allow-list drops it, every production record stays `usage-unknown` and the
  // review-retirement action is unreachable outside this repository.
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const producer = 'docs/audit/replay/capability-usage.mjs';
  assert.ok(pkg.files.includes(producer), 'the producer referenced by README must be distributed');
  assert.ok(fs.existsSync(SCRIPT), 'the referenced producer must exist at that path');
});

test('the scanner output is reproducible directly, without the CLI', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'one', [call('evolution_probe', 'p1'), call('widget_tool', 'c1'), result('c1'), result('p1')]);
  const projection = await summarizeCapabilityUsage({
    dataRoot: env.dataRoot,
    sessionsRoot: path.join(env.root, 'sessions'),
    now: Date.parse('2026-11-23T00:00:00.000Z'),
  });
  assert.equal(projection.capturedAt, '2026-11-23T00:00:00.000Z');
  assert.equal(projection.complete, true);
  assert.equal(projection.records[RECORD_ID].verificationInvocations, 1);
  assert.equal(projection.scannedSessions, 1);
  assert.equal(projection.scannedToolCalls, 2);
});

// 2026-11-24 reliability round: the ACP coordination tool is not a candidate
// execution lifecycle. Its read-only audit/status calls must never turn a real
// published-tool usage into verification traffic.
test('evolution_desktop coordination does not mark a published call as verification', () => {
  const counter = createSessionCounter(new Set(['mytool']));
  assert.equal(counter.call({ type: 'tool/call', data: { name: 'mytool', callId: 't1' } }), 'workflow');
  assert.equal(counter.call({ type: 'tool/call', data: { name: 'evolution_desktop', callId: 'e1' } }), 'ignored');
  assert.equal(counter.call({ type: 'tool/call', data: { name: 'mytool', callId: 't2' } }), 'workflow');
  counter.call({ type: 'tool/result', data: { toolCallId: 'e1' } });
  counter.call({ type: 'tool/result', data: { toolCallId: 't2' } });
  counter.call({ type: 'tool/result', data: { toolCallId: 't1' } });
  assert.deepEqual(Object.fromEntries(counter.finish()), {
    mytool: { workflow: 2, verification: 0, unattributed: 0 },
  });
});

test('a real promotion lifecycle call still marks an overlapping published call as verification', () => {
  const counter = createSessionCounter(new Set(['mytool']));
  counter.call({ type: 'tool/call', data: { name: 'evolution_trial', callId: 'life1' } });
  counter.call({ type: 'tool/call', data: { name: 'mytool', callId: 't1' } });
  counter.call({ type: 'tool/result', data: { toolCallId: 't1' } });
  counter.call({ type: 'tool/result', data: { toolCallId: 'life1' } });
  assert.deepEqual(Object.fromEntries(counter.finish()), {
    mytool: { workflow: 0, verification: 1, unattributed: 0 },
  });
});

// 2026-11-25 PTC usage attribution round. The counter contract is pinned at
// unit level first: native rows keep their old returns, a start only reserves
// a dispatch, a completed dispatch is counted once, and a start with no final
// dispatch is still an invocation at finish.
test('createSessionCounter counts native calls and PTC dispatches exactly once', () => {
  const counter = createSessionCounter(new Set(['mytool']));
  assert.equal(counter.call(call('mytool', 'native1')), 'workflow');
  assert.equal(counter.call(call('evolution_probe', 'p1')), 'lifecycle');
  assert.equal(counter.call(call('mytool', 'native2')), 'pending');
  assert.equal(counter.call(result('native2')), 'result');
  assert.equal(counter.call(result('p1')), 'result');
  assert.equal(counter.call(call('run_code', 'rc1')), 'ignored');
  assert.equal(counter.call(ptcStart('mytool', 'rc1:ptc:1', 'rc1')), 'ptc-start');
  assert.equal(counter.call(ptcDispatch('mytool', 'rc1:ptc:1', 'rc1')), 'workflow');
  assert.equal(counter.call(call('evolution_trial', 't1')), 'lifecycle');
  assert.equal(counter.call(ptcStart('mytool', 'rc1:ptc:2', 'rc1')), 'ptc-start');
  assert.equal(counter.call(ptcDispatch('mytool', 'rc1:ptc:2', 'rc1')), 'pending');
  // This start never completes: it is still a proven invocation at finish.
  assert.equal(counter.call(ptcStart('mytool', 'rc1:ptc:3', 'rc1')), 'ptc-start');
  assert.equal(counter.call(result('t1')), 'result');
  assert.deepEqual(Object.fromEntries(counter.finish()), {
    mytool: { workflow: 2, verification: 2, unattributed: 1 },
  });
});

test('a reused run_code id keeps the new instance open when an old result arrives', () => {
  const counter = createSessionCounter(new Set(['mytool']));
  const callRow = (seq, name, callId) => ({ type: 'tool/call', seq, data: { name, callId } });
  const resultRow = (seq, sourceSeqs, callId) => ({ type: 'tool/result', seq, sourceEventSeqs: sourceSeqs, data: { message: { toolCallId: callId } } });
  counter.call(callRow(1, 'run_code', 'reused'));
  counter.call(callRow(2, 'run_code', 'reused'));
  // The old execution's result cites seq 1; the seq 2 program is still open.
  counter.call(resultRow(9, [1], 'reused'));
  counter.call(ptcStart('mytool', 'm1', 'reused'));
  counter.call(ptcDispatch('mytool', 'm1', 'reused'));
  assert.deepEqual(Object.fromEntries(counter.finish()), {
    mytool: { workflow: 1, verification: 0, unattributed: 0 },
  });
});

test('a run_code result closes its own unfinished PTC lifecycle window', () => {
  const counter = createSessionCounter(new Set(['mytool']));
  counter.call({ type: 'tool/call', seq: 1, data: { name: 'run_code', callId: 'outer' } });
  counter.call(ptcStart('evolution_probe', 'p1', 'outer'));
  // The lifecycle final row is missing; the run_code result still ends the
  // program and must not leave the window to swallow the next program's call.
  counter.call({ type: 'tool/result', seq: 9, sourceEventSeqs: [1], data: { message: { toolCallId: 'outer' } } });
  counter.call({ type: 'tool/call', seq: 2, data: { name: 'run_code', callId: 'outer' } });
  counter.call(ptcStart('mytool', 'm1', 'outer'));
  counter.call(ptcDispatch('mytool', 'm1', 'outer'));
  assert.deepEqual(Object.fromEntries(counter.finish()), {
    mytool: { workflow: 1, verification: 0, unattributed: 0 },
  });
});

test('a PTC dispatch needs an open run_code instance, not any historical call id', () => {
  const counter = createSessionCounter(new Set(['mytool']));
  // A normal read used this id; it is not a model run_code program.
  counter.call(call('read', 'shared-id'));
  counter.call(ptcStart('mytool', 'p1', 'shared-id'));
  counter.call(ptcDispatch('mytool', 'p1', 'shared-id'));
  // A run_code that already returned cannot enclose a later dispatch either.
  counter.call(call('run_code', 'finished'));
  counter.call(result('finished'));
  counter.call(ptcStart('mytool', 'p2', 'finished'));
  counter.call(ptcDispatch('mytool', 'p2', 'finished'));
  assert.deepEqual(Object.fromEntries(counter.finish()), {
    mytool: { workflow: 0, verification: 0, unattributed: 2 },
  });
});

test('a PTC lifecycle window is unattributed when its final log can arrive after a normal call', () => {
  // The official executor appends `tool/ptc-dispatch` in an async log task. A
  // later program call can therefore start before the lifecycle's final row.
  // The log order alone cannot prove the call was enclosure traffic, so it is
  // unknown, not verification (a false verification would look like zero use).
  const counter = createSessionCounter(new Set(['mytool']));
  counter.call(ptcStart('evolution_probe', 'p1', 'outer'));
  counter.call(ptcStart('mytool', 'm1', 'outer'));
  counter.call(ptcStart('mytool', 'm2', 'outer'));
  counter.call(ptcDispatch('evolution_probe', 'p1', 'outer'));
  counter.call(ptcDispatch('mytool', 'm1', 'outer'));
  counter.call(ptcDispatch('mytool', 'm2', 'outer'));
  assert.deepEqual(Object.fromEntries(counter.finish()), {
    mytool: { workflow: 0, verification: 0, unattributed: 2 },
  });
});

test('a native published call is workflow while only a PTC lifecycle window is open', () => {
  const counter = createSessionCounter(new Set(['mytool']));
  counter.call(ptcStart('evolution_probe', 'p1', 'outer'));
  counter.call(call('mytool', 'native'));
  counter.call(result('native'));
  counter.call(ptcDispatch('evolution_probe', 'p1', 'outer'));
  assert.deepEqual(Object.fromEntries(counter.finish()), {
    mytool: { workflow: 1, verification: 0, unattributed: 0 },
  });
});

test('a published call after the PTC lifecycle result is normal workflow usage', () => {
  const counter = createSessionCounter(new Set(['mytool']));
  counter.call(call('run_code', 'outer'));
  counter.call(ptcStart('evolution_probe', 'p1', 'outer'));
  counter.call(ptcDispatch('evolution_probe', 'p1', 'outer'));
  counter.call(ptcStart('mytool', 'm1', 'outer'));
  counter.call(ptcDispatch('mytool', 'm1', 'outer'));
  assert.deepEqual(Object.fromEntries(counter.finish()), {
    mytool: { workflow: 1, verification: 0, unattributed: 0 },
  });
});

test('a model run_code PTC dispatch of a published tool is workflow usage', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'ptc-workflow', [
    call('run_code', 'rc1'),
    ptcStart('widget_tool', 'rc1:ptc:1', 'rc1'),
    ptcDispatch('widget_tool', 'rc1:ptc:1', 'rc1'),
  ]);
  const { status, projection } = run(env.root);
  assert.equal(status, 0);
  assert.equal(projection.complete, true);
  assert.deepEqual(projection.records[RECORD_ID], {
    workflowInvocations: 1,
    verificationInvocations: 0,
    unattributedInvocations: 0,
    sourceSha256: sha256(WIDGET_SOURCE),
    capabilityAssessment: 'unknown',
  });
  assert.equal(projection.scannedSessions, 1);
  // Native run_code row plus the completed PTC dispatch; the start is not a call.
  assert.equal(projection.scannedToolCalls, 2);
});

test('a PTC dispatch under an open evolution_probe is verification', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'ptc-verification', [
    call('evolution_probe', 'p1'),
    call('run_code', 'rc1'),
    ptcStart('widget_tool', 'rc1:ptc:1', 'rc1'),
    ptcDispatch('widget_tool', 'rc1:ptc:1', 'rc1'),
    result('rc1'),
    result('p1'),
  ]);
  const { projection } = run(env.root);
  assert.deepEqual(
    { ...projection.records[RECORD_ID], capabilityAssessment: undefined },
    { workflowInvocations: 0, verificationInvocations: 1, unattributedInvocations: 0, sourceSha256: sha256(WIDGET_SOURCE), capabilityAssessment: undefined },
  );
});

test('a PTC dispatch under a lifecycle call that never returns is unattributed', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'ptc-truncated', [
    call('evolution_trial', 't1'),
    call('run_code', 'rc1'),
    ptcStart('widget_tool', 'rc1:ptc:1', 'rc1'),
    ptcDispatch('widget_tool', 'rc1:ptc:1', 'rc1'),
  ]);
  const { projection } = run(env.root);
  assert.deepEqual(
    { ...projection.records[RECORD_ID], capabilityAssessment: undefined },
    { workflowInvocations: 0, verificationInvocations: 0, unattributedInvocations: 1, sourceSha256: sha256(WIDGET_SOURCE), capabilityAssessment: undefined },
  );
});

test('a host-driven PTC dispatch with no native parent call is unattributed', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'ptc-host-driven', [
    ptcStart('widget_tool', 'host:ptc:1', 'host-root'),
    ptcDispatch('widget_tool', 'host:ptc:1', 'host-root'),
  ]);
  const { projection } = run(env.root);
  assert.equal(projection.complete, true);
  assert.deepEqual(
    { ...projection.records[RECORD_ID], capabilityAssessment: undefined },
    { workflowInvocations: 0, verificationInvocations: 0, unattributedInvocations: 1, sourceSha256: sha256(WIDGET_SOURCE), capabilityAssessment: undefined },
  );
});

test('a dangling PTC dispatch-start is unattributed, never a measured zero', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'ptc-dangling', [
    call('run_code', 'rc1'),
    ptcStart('widget_tool', 'rc1:ptc:1', 'rc1'),
  ]);
  const { projection } = run(env.root);
  assert.equal(projection.complete, true);
  assert.deepEqual(
    { ...projection.records[RECORD_ID], capabilityAssessment: undefined },
    { workflowInvocations: 0, verificationInvocations: 0, unattributedInvocations: 1, sourceSha256: sha256(WIDGET_SOURCE), capabilityAssessment: undefined },
  );
  assert.equal(projection.scannedToolCalls, 1, 'a start is not a completed call');
});

test('a non-published PTC dispatch is ignored', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'ptc-unpublished', [
    call('run_code', 'rc1'),
    ptcStart('bash', 'rc1:ptc:1', 'rc1'),
    ptcDispatch('bash', 'rc1:ptc:1', 'rc1'),
  ]);
  const { status, projection } = run(env.root);
  assert.equal(status, 0);
  assert.deepEqual(
    { ...projection.records[RECORD_ID], capabilityAssessment: undefined },
    { workflowInvocations: 0, verificationInvocations: 0, unattributedInvocations: 0, sourceSha256: sha256(WIDGET_SOURCE), capabilityAssessment: undefined },
  );
});

test('ignored PTC rows do not change the native call path', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'native', [
    call('evolution_probe', 'p1'),
    call('widget_tool', 'c1'),
    result('c1'),
    result('p1'),
    call('widget_tool', 'c2'),
    ptcStart('bash', 'rc1:ptc:1', 'rc1'),
    ptcDispatch('bash', 'rc1:ptc:1', 'rc1'),
  ]);
  const { projection } = run(env.root);
  assert.deepEqual(
    { ...projection.records[RECORD_ID], capabilityAssessment: undefined },
    { workflowInvocations: 1, verificationInvocations: 1, unattributedInvocations: 0, sourceSha256: sha256(WIDGET_SOURCE), capabilityAssessment: undefined },
  );
});

test('a plaintext v4 session counts a real call like the zstd encoding', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'plain', [call('widget_tool', 'c1')], { plain: true });
  const { status, projection } = run(env.root);
  assert.equal(status, 0);
  assert.equal(projection.complete, true);
  assert.equal(projection.scannedSessions, 1);
  assert.equal(projection.scannedToolCalls, 1);
  assert.equal(projection.records[RECORD_ID].workflowInvocations, 1);
});

test('other canonical session generations are reported unscanned, never a measured zero', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'current', [call('widget_tool', 'c1')]);
  writeSession(env.root, 'legacy-plain', [call('widget_tool', 'old1')], { plain: true, fileName: 'session.v3.jsonl' });
  writeSession(env.root, 'legacy-zstd', [call('widget_tool', 'old2')], { fileName: 'session.v3.jsonl.zstd' });
  writeSession(env.root, 'unversioned', [call('widget_tool', 'old3')], { plain: true, fileName: 'session.jsonl' });
  const { status, projection } = run(env.root);
  assert.equal(status, 3);
  assert.equal(projection.complete, false);
  assert.equal(projection.recordsComplete, false);
  assert.deepEqual(
    [...projection.failures.unsupportedSessionFormats].sort((left, right) => left.session.localeCompare(right.session)),
    [
      { session: 'legacy-plain', file: 'session.v3.jsonl' },
      { session: 'legacy-zstd', file: 'session.v3.jsonl.zstd' },
      { session: 'unversioned', file: 'session.jsonl' },
    ],
  );
  assert.equal(projection.scannedSessions, 1, 'only the current generation is parsed');
  assert.equal(projection.records[RECORD_ID].workflowInvocations, null);
  assert.equal(projection.records[RECORD_ID].verificationInvocations, null);
  assert.equal(projection.records[RECORD_ID].unattributedInvocations, null);
});

test('one session directory with both current encodings is ambiguous, never double counted', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  // A compression change leaves the old encoding next to the current one; both
  // describe the same session.
  writeSession(env.root, 'both', [call('widget_tool', 'z1')]);
  writeSession(env.root, 'both', [call('widget_tool', 'p1')], { plain: true });
  const { status, projection } = run(env.root);
  assert.equal(status, 3);
  assert.equal(projection.complete, false);
  assert.equal(projection.scannedSessions, 0);
  assert.deepEqual(projection.failures.ambiguousSessionEncoding, [{
    session: 'both',
    files: ['session.v4.jsonl', 'session.v4.jsonl.zstd'],
  }]);
  assert.equal(projection.records[RECORD_ID].workflowInvocations, null);
});

test('historical generations beside a current file are one session, not unsupported copies', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'migrated', [call('widget_tool', 'c1')]);
  writeSession(env.root, 'migrated', [call('widget_tool', 'old1')], { fileName: 'session.v3.jsonl.zstd' });
  const { status, projection } = run(env.root);
  assert.equal(status, 0);
  assert.equal(projection.complete, true);
  assert.equal(projection.scannedSessions, 1);
  assert.equal(projection.records[RECORD_ID].workflowInvocations, 1);
  assert.equal(projection.failures, undefined);
});

test('--template exports every published record with tool names, source paths and current counts', async (t) => {
  const env = scratch(t);
  fs.mkdirSync(path.join(env.root, 'sessions'), { recursive: true });
  writeRecord(env, { source: WIDGET_SOURCE });
  writeRecord(env, { id: SECOND_ID, source: 'return { name: "context-policy", apply() {} };\n' });
  writeSession(env.root, 'one', [call('widget_tool', 'c1')]);
  const templatePath = path.join(env.root, 'assessments-template.json');
  const { status, projection: template } = run(env.root, ['--template', templatePath]);
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(templatePath, 'utf8')), template);
  assert.equal(fs.statSync(templatePath).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(env.dataRoot, 'shared-plugins', 'usage.json')), false);
  assert.equal(template.kind, 'dsh-evolution-capability-assessments-template');
  assert.deepEqual(Object.keys(template.assessments).sort(), [RECORD_ID, SECOND_ID].sort());
  assert.ok(Object.values(template.assessments).every((value) => value === 'unknown'));
  const byId = new Map(template.records.map((row) => [row.id, row]));
  assert.deepEqual(byId.get(RECORD_ID).toolNames, ['widget_tool']);
  assert.equal(byId.get(RECORD_ID).sourcePath, path.join(env.dataRoot, 'promoted', `dsh-${RECORD_ID}`, 'lib', 'index.js'));
  assert.equal(byId.get(RECORD_ID).counts.workflowInvocations, 1);
  assert.equal(byId.get(RECORD_ID).capabilityAssessment, 'unknown');
  assert.deepEqual(byId.get(SECOND_ID).toolNames, []);
  assert.equal(byId.get(SECOND_ID).sourcePath, path.join(env.dataRoot, 'promoted', `dsh-${SECOND_ID}`, 'lib', 'index.js'));
  assert.equal(byId.get(SECOND_ID).counts.workflowInvocations, null, 'no tool surface has no count');
  // The template describes the same counts a scan would persist, without persisting them.
  const { status: scanStatus, projection: scanned } = run(env.root, ['--out', path.join(env.root, 'projection.json')]);
  assert.equal(scanStatus, 0);
  assert.equal(byId.get(RECORD_ID).counts.workflowInvocations, scanned.records[RECORD_ID].workflowInvocations);
  assert.equal(fs.existsSync(path.join(env.dataRoot, 'shared-plugins', 'usage.json')), false);
});

test('an unedited template keeps every assessment unknown and produces no retirement candidate', async (t) => {
  const env = scratch(t);
  fs.mkdirSync(path.join(env.root, 'sessions'), { recursive: true });
  writeRecord(env, { source: WIDGET_SOURCE });
  const templatePath = path.join(env.root, 'assessments-template.json');
  assert.equal(run(env.root, ['--template', templatePath]).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(templatePath, 'utf8')).assessments[RECORD_ID], 'unknown');
  assert.equal(run(env.root, ['--write', '--assessments', templatePath]).status, 0);
  const loaded = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(loaded.status, 'ok');
  assert.equal(loaded.usage.complete, true);
  assert.equal(loaded.usage.records[RECORD_ID].workflowInvocations, 0);
  assert.equal(loaded.usage.records[RECORD_ID].capabilityAssessment, 'unknown');
  const review = await readPublishedPluginReview({ paths: env.paths, host: HOST, usage: loaded.usage, usageStatus: 'ok' });
  assert.equal(review.records[0].value.capabilityAssessment, 'unknown');
  assert.equal(review.retirementCandidates.length, 0);
  assert.equal(review.nextActions.some((row) => row.action === 'review-retirement'), false);
});

test('--template is read-only and cannot be combined with --write', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const templatePath = path.join(env.root, 'assessments-template.json');
  const out = spawnSync(process.execPath, [SCRIPT, '--home', env.root, '--template', templatePath, '--write'], { encoding: 'utf8' });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /cannot be combined/);
  assert.equal(fs.existsSync(templatePath), false);
  assert.equal(fs.existsSync(path.join(env.dataRoot, 'shared-plugins', 'usage.json')), false);
});

test('doctor says every in-scope record is unmeasured when no projection exists', async (t) => {
  const env = scratch(t);
  const ids = Array.from({ length: 6 }, (_, index) => `evolution-promoted-${(index + 1).toString(16).padStart(12, '0')}`);
  for (const id of ids) writeRecord(env, { id, source: WIDGET_SOURCE });
  const report = await collectDiagnostics({ home: env.root, paths: resolveEvolutionPaths({ dshHome: env.root }) });
  const check = report.checks.find((row) => row.id === 'promotion.usage');
  assert.equal(check.evidence.status, 'absent');
  assert.equal(check.evidence.publishedRecordCount, 6);
  assert.equal(check.evidence.missingRecordCount, 6);
  assert.equal(check.evidence.unmeasuredRecordCount, 6);
  assert.match(check.summary, /all 6 published record\(s\) in scope are unmeasured/);
  assert.doesNotMatch(check.summary, /0 absent from the projection/);
});

test('the review hand-off keeps a concrete home for a custom data root', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'one', [call('widget_tool', 'c1')]);
  const customRoot = path.join(env.root, 'storages', 'custom');
  const customShared = path.join(customRoot, 'shared-plugins');
  fs.mkdirSync(customShared, { recursive: true });
  const customModule = path.join(customRoot, 'promoted', `dsh-${RECORD_ID}`, 'lib', 'index.js');
  fs.mkdirSync(path.dirname(customModule), { recursive: true });
  fs.copyFileSync(path.join(env.dataRoot, 'promoted', `dsh-${RECORD_ID}`, 'lib', 'index.js'), customModule);
  fs.copyFileSync(path.join(env.dataRoot, 'promoted', `dsh-${RECORD_ID}`, 'package.json'), path.join(path.dirname(path.dirname(customModule)), 'package.json'));
  const index = JSON.parse(fs.readFileSync(path.join(env.dataRoot, 'shared-plugins', 'published.json'), 'utf8'));
  index.plugins[0].moduleUrl = pathToFileURL(customModule).href;
  fs.writeFileSync(path.join(customShared, 'published.json'), `${JSON.stringify(index)}\n`);
  const loaded = await readUsageProjection({ dataRoot: customRoot });
  assert.equal(loaded.evidence.status, 'absent');
  const review = await readPublishedPluginReview({
    // Deliberately no dshHome: the audit only resolved a custom data root.
    paths: { dataRoot: customRoot, pluginRoot: path.join(customRoot, 'promoted') },
    host: HOST, usage: loaded.usage, usageStatus: loaded.evidence.status,
  });
  const action = review.nextActions.find((row) => typeof row.code === 'string' && row.code.startsWith('usage-projection-'));
  assert.ok(action, JSON.stringify(review.nextActions));
  assert.ok(action.command.includes(`--home '${env.root}'`), action.command);
  assert.ok(action.command.includes(`--data-root '${customRoot}'`), action.command);
  assert.doesNotMatch(action.command, /\$\{/);
  // The exact commands from the real review entry must work with no shell env.
  const bare = { PATH: process.env.PATH };
  const templateRun = spawnSync('sh', ['-c', action.templateCommand], { encoding: 'utf8', env: bare });
  assert.ok(templateRun.status === 0 || templateRun.status === 3, templateRun.stderr);
  const writeRun = spawnSync('sh', ['-c', action.command], { encoding: 'utf8', env: bare });
  assert.ok(writeRun.status === 0 || writeRun.status === 3, writeRun.stderr);
  const after = await readUsageProjection({ dataRoot: customRoot });
  assert.equal(after.status, 'ok');
  // One real call in the resolved home was counted, not silently turned into zero.
  assert.equal(after.usage.records[RECORD_ID].workflowInvocations, 1);
});

test('--template refuses the projection path and its symlinked aliases', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const usagePath = path.join(env.dataRoot, 'shared-plugins', 'usage.json');
  const direct = spawnSync(process.execPath, [SCRIPT, '--home', env.root, '--template', usagePath], { encoding: 'utf8' });
  assert.notEqual(direct.status, 0);
  assert.match(direct.stderr, /must not target the usage projection/);
  assert.equal(fs.existsSync(usagePath), false);

  const alias = path.join(env.root, 'alias');
  fs.symlinkSync(path.join(env.dataRoot, 'shared-plugins'), alias);
  const aliased = spawnSync(process.execPath, [SCRIPT, '--home', env.root, '--template', path.join(alias, 'usage.json')], { encoding: 'utf8' });
  assert.notEqual(aliased.status, 0);
  assert.match(aliased.stderr, /must not target the usage projection/);
  assert.equal(fs.existsSync(usagePath), false);
});

test('--template never overwrites an already reviewed template', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const templatePath = path.join(env.root, 'assessments-template.json');
  const edited = { assessments: { [RECORD_ID]: 'self-contained' } };
  fs.writeFileSync(templatePath, JSON.stringify(edited));
  const out = spawnSync(process.execPath, [SCRIPT, '--home', env.root, '--template', templatePath], { encoding: 'utf8' });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /already exists/);
  assert.deepEqual(JSON.parse(fs.readFileSync(templatePath, 'utf8')), edited);
  assert.equal(fs.existsSync(path.join(env.dataRoot, 'shared-plugins', 'usage.json')), false);
});

test('a missing --template value fails before the producer scans or writes', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const missing = spawnSync(process.execPath, [SCRIPT, '--home', env.root, '--template', '--write'], { encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /--template requires a value/);
  const reversed = spawnSync(process.execPath, [SCRIPT, '--home', env.root, '--write', '--template', path.join(env.root, 'template.json')], { encoding: 'utf8' });
  assert.notEqual(reversed.status, 0);
  assert.match(reversed.stderr, /cannot be combined/);
  assert.equal(fs.existsSync(path.join(env.dataRoot, 'shared-plugins', 'usage.json')), false);
});

test('--template refuses a case-only alias of usage.json even before it exists', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const usagePath = path.join(env.dataRoot, 'shared-plugins', 'usage.json');
  // The guard is intentionally uniform: a filename that differs only by case
  // is refused on both case-sensitive and case-insensitive filesystems.
  const alias = path.join(path.dirname(usagePath), path.basename(usagePath).toUpperCase());
  const out = spawnSync(process.execPath, [SCRIPT, '--home', env.root, '--template', alias], { encoding: 'utf8' });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /must not target the usage projection/);
  assert.equal(fs.existsSync(usagePath), false, 'the projection itself is never replaced by a template');
  assert.equal(fs.existsSync(alias), false);
});

test('--template refuses a projection reached through a symlinked ancestor', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const link = path.join(env.root, 'data-link');
  fs.symlinkSync(env.dataRoot, link);
  const alias = path.join(link, 'shared-plugins', 'usage.json');
  const out = spawnSync(process.execPath, [SCRIPT, '--home', env.root, '--data-root', env.dataRoot, '--template', alias], { encoding: 'utf8' });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /must not target the usage projection/);
  assert.equal(fs.existsSync(path.join(env.dataRoot, 'shared-plugins', 'usage.json')), false);
  assert.equal(fs.existsSync(path.join(env.dataRoot, 'shared-plugins', 'usage-assessments.json')), false);
});

test('--template refuses the target of a dangling usage.json symlink', async (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  const shared = path.join(env.dataRoot, 'shared-plugins');
  const target = path.join(env.root, 'elsewhere', 'target.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(target, path.join(shared, 'usage.json'));
  const out = spawnSync(process.execPath, [SCRIPT, '--home', env.root, '--template', target], { encoding: 'utf8' });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /must not target the usage projection/);
  assert.equal(fs.existsSync(target), false);
});

test('V: session symlink directories are reported as unreadable and never scanned outside sessionsRoot', (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  fs.mkdirSync(path.join(env.root, 'sessions'), { recursive: true });
  const outside = path.join(env.root, 'outside-sessions');
  fs.mkdirSync(outside, { recursive: true });
  const body = Buffer.from(JSON.stringify(call('widget_tool', 'outside-call')));
  fs.writeFileSync(path.join(outside, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(body));
  fs.symlinkSync(outside, path.join(env.root, 'sessions', 'linked-session'));
  const { status, projection } = run(env.root);
  assert.equal(status, 3);
  assert.equal(projection.complete, false);
  assert.deepEqual(projection.failures.unreadableSessions, [{ session: 'linked-session' }]);
  assert.equal(projection.records[RECORD_ID].workflowInvocations, null);
  assert.equal(projection.scannedToolCalls, 0, 'the symlinked session file was never read');
});

test('V: an intermediate symlink or oversized published source invalidates only that record', (t) => {
  const env = scratch(t);
  writeRecord(env, { source: WIDGET_SOURCE });
  writeSession(env.root, 'one', [call('widget_tool', 'c1')]);
  const pluginName = `dsh-${RECORD_ID}`;
  const pluginDir = path.join(env.dataRoot, 'promoted', pluginName);
  const outside = path.join(env.root, 'outside-source');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'index.js'), WIDGET_SOURCE);
  fs.rmSync(path.join(pluginDir, 'lib'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(pluginDir, 'lib'));
  const linked = run(env.root);
  assert.equal(linked.status, 3);
  assert.equal(linked.projection.complete, true, 'session coverage itself is complete');
  assert.equal(linked.projection.recordsComplete, false);
  assert.deepEqual(linked.projection.failures.unreadableSources.map((row) => row.id), [RECORD_ID]);
  assert.equal(linked.projection.records[RECORD_ID].workflowInvocations, null);

  const large = scratch(t);
  const oversizedSource = `// ${'x'.repeat(CAPABILITY_USAGE_LIMITS.maxSourceBytes + 1)}\n`;
  writeRecord(large, { source: oversizedSource });
  writeSession(large.root, 'one', [call('widget_tool', 'c1')]);
  const tooLarge = run(large.root);
  assert.equal(tooLarge.status, 3);
  assert.equal(tooLarge.projection.recordsComplete, false);
  assert.deepEqual(tooLarge.projection.failures.unreadableSources.map((row) => row.id), [RECORD_ID]);
  assert.equal(tooLarge.projection.records[RECORD_ID].workflowInvocations, null);
});

test('W: a projection whose records table is missing or not an object reports every scoped record missing', () => {
  for (const records of [null, undefined, [], 'not-an-object']) {
    const verdict = classifyUsageProjection({
      usage: {
        source: 'session-evidence',
        coverage: USAGE_PROJECTION_COVERAGE,
        complete: true,
        recordsComplete: true,
        stale: false,
        records,
      },
      status: 'ok',
      recordIds: [RECORD_ID, SECOND_ID],
    });
    assert.equal(verdict.ok, false, String(records));
    assert.ok(verdict.issues.includes(USAGE_PROJECTION_ISSUES.INCOMPLETE), String(records));
    assert.equal(verdict.missingRecordCount, 2, String(records));
  }
  // An empty usable records object is still a complete zero-set for no ids,
  // and a normal covered pair stays ok.
  assert.equal(classifyUsageProjection({
    usage: {
      source: 'session-evidence', coverage: USAGE_PROJECTION_COVERAGE,
      complete: true, recordsComplete: true, stale: false,
      records: { [RECORD_ID]: { workflowInvocations: 0 } },
    },
    status: 'ok',
    recordIds: [RECORD_ID],
  }).ok, true);
});

test('a previous row without sourceSha256 resets a recorded assessment to unknown', () => {
  const result = carryUsageAssessments({
    projection: {
      records: {
        [RECORD_ID]: {
          workflowInvocations: 1,
          sourceSha256: sha256(WIDGET_SOURCE),
          capabilityAssessment: 'unknown',
        },
      },
    },
    previousUsage: {
      records: {
        [RECORD_ID]: { capabilityAssessment: 'self-contained' },
      },
    },
  });
  assert.equal(result.projection.records[RECORD_ID].capabilityAssessment, 'unknown');
  assert.notEqual(result.projection.records[RECORD_ID].assessmentCarried, true);
  assert.deepEqual(result.reset, [RECORD_ID]);
  assert.deepEqual(result.carried, []);

  // A new record has no previous assessment to reset and starts unknown.
  const fresh = carryUsageAssessments({
    projection: { records: { [SECOND_ID]: { capabilityAssessment: 'unknown' } } },
    previousUsage: { records: {} },
  });
  assert.equal(fresh.projection.records[SECOND_ID].capabilityAssessment, 'unknown');
  assert.deepEqual(fresh.reset, []);
});

test('carryUsageAssessments preserves an own __proto__ record key without prototype pollution', () => {
  const digest = sha256(WIDGET_SOURCE);
  const projection = JSON.parse(`{"records":{"__proto__":{"workflowInvocations":1,"sourceSha256":"${digest}","capabilityAssessment":"unknown"},"other":{"workflowInvocations":1,"sourceSha256":"${digest}","capabilityAssessment":"unknown"}}}`);
  const previousUsage = JSON.parse(`{"records":{"__proto__":{"sourceSha256":"${digest}","capabilityAssessment":"self-contained"},"other":{"sourceSha256":"${digest}","capabilityAssessment":"workflow-relevant"}}}`);
  const result = carryUsageAssessments({ projection, previousUsage });
  assert.equal(Object.hasOwn(result.projection.records, '__proto__'), true);
  assert.equal(Object.getPrototypeOf(result.projection.records), Object.prototype);
  assert.equal(Object.getOwnPropertyDescriptor(result.projection.records, '__proto__').value.capabilityAssessment, 'self-contained');
  assert.equal(result.projection.records.other.capabilityAssessment, 'workflow-relevant');
  assert.deepEqual([...result.carried].sort(), ['__proto__', 'other']);
  assert.deepEqual(result.reset, []);
});

// ---------------------------------------------------------------------------
// F3: single source read per published record, with production output pinned.
// ---------------------------------------------------------------------------

test('summarizeCapabilityUsage reads each published source once and keeps descriptor/failure boundaries', async (t) => {
  const env = scratch(t);
  const ids = {
    matched: 'evolution-promoted-000000000001',
    ambiguousA: 'evolution-promoted-000000000002',
    ambiguousB: 'evolution-promoted-000000000003',
    mismatch: 'evolution-promoted-000000000004',
    noTool: 'evolution-promoted-000000000005',
    missing: 'evolution-promoted-000000000006',
    oversized: 'evolution-promoted-000000000007',
    secondMatched: 'evolution-promoted-000000000008',
  };
  const sources = {
    matched: 'ctx.tools.register({ name: "matched_tool" });\n',
    ambiguousA: 'ctx.tools.register({ name: "shared_tool" });\n',
    ambiguousB: 'ctx.tools.register({ name: "shared_tool" });\n',
    mismatch: 'ctx.tools.register({ name: "mismatch_tool" });\n',
    noTool: 'return { name: "context-policy", apply() {} };\n',
    missing: 'ctx.tools.register({ name: "missing_tool" });\n',
    oversized: 'ctx.tools.register({ name: "oversized_tool" });\n',
    secondMatched: 'ctx.tools.register({ name: "second_tool" });\n',
  };
  const modulePathFor = (id) => path.join(env.dataRoot, 'promoted', `dsh-${id}`, 'lib', 'index.js');
  for (const key of Object.keys(ids)) {
    writeRecord(env, { id: ids[key], source: sources[key] });
  }
  const modulePaths = Object.fromEntries(Object.keys(ids).map((key) => [key, modulePathFor(ids[key])]));
  // A digest mismatch binds no sourceSha256 to the record, but its readable
  // source still contributes tool names.
  const indexFile = path.join(env.dataRoot, 'shared-plugins', 'published.json');
  const indexDoc = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const mismatchRow = indexDoc.plugins.find((row) => row.id === ids.mismatch);
  mismatchRow.sourceSha256 = 'f'.repeat(64);
  fs.writeFileSync(indexFile, `${JSON.stringify(indexDoc)}\n`);
  // One record has no source file and one exceeds the source bound.
  fs.rmSync(modulePaths.missing);
  fs.writeFileSync(modulePaths.oversized, Buffer.alloc(CAPABILITY_USAGE_LIMITS.maxSourceBytes + 1, 0x61));
  const sessionsRoot = path.join(env.root, 'sessions');
  fs.mkdirSync(sessionsRoot, { recursive: true });

  const originalOpen = fsp.open;
  const opens = new Map();
  fsp.open = function observedOpen(file, ...args) {
    const key = path.resolve(String(file));
    opens.set(key, (opens.get(key) ?? 0) + 1);
    return originalOpen.call(this, file, ...args);
  };
  const metadata = {};
  let projection;
  try {
    projection = await summarizeCapabilityUsage({
      dataRoot: env.dataRoot,
      sessionsRoot,
      assessments: {},
      now: Date.parse('2026-10-01T00:00:00.000Z'),
      metadata,
    });
  } finally {
    fsp.open = originalOpen;
  }

  assert.equal(projection.complete, true);
  assert.equal(projection.recordsComplete, false);
  assert.deepEqual(metadata.records, [
    { id: ids.matched, toolNames: ['matched_tool'], sourcePath: modulePaths.matched, sourceSha256: sha256(sources.matched) },
    { id: ids.ambiguousA, toolNames: ['shared_tool'], sourcePath: modulePaths.ambiguousA, sourceSha256: sha256(sources.ambiguousA) },
    { id: ids.ambiguousB, toolNames: ['shared_tool'], sourcePath: modulePaths.ambiguousB, sourceSha256: sha256(sources.ambiguousB) },
    { id: ids.mismatch, toolNames: ['mismatch_tool'], sourcePath: modulePaths.mismatch, sourceSha256: null },
    { id: ids.noTool, toolNames: [], sourcePath: modulePaths.noTool, sourceSha256: sha256(sources.noTool) },
    { id: ids.missing, toolNames: [], sourcePath: null, sourceSha256: null },
    { id: ids.oversized, toolNames: [], sourcePath: null, sourceSha256: null },
    { id: ids.secondMatched, toolNames: ['second_tool'], sourcePath: modulePaths.secondMatched, sourceSha256: sha256(sources.secondMatched) },
  ]);
  assert.deepEqual(projection.uncountableRecords, [{ id: ids.noTool, reason: 'no-tool-surface' }]);
  assert.deepEqual(projection.failures.unreadableSources, [
    { id: ids.missing, reason: 'source-unreadable' },
    { id: ids.oversized, reason: 'source-unreadable' },
  ]);
  assert.deepEqual(projection.failures.ambiguousToolNames, [{
    tool: 'shared_tool',
    records: [ids.ambiguousA, ids.ambiguousB].sort(),
  }]);
  assert.deepEqual(projection.failures.unreadableSessions, []);
  assert.deepEqual(projection.failures.undecompressableSessions, []);
  assert.deepEqual(projection.records, {
    [ids.matched]: {
      workflowInvocations: 0, verificationInvocations: 0, unattributedInvocations: 0,
      sourceSha256: sha256(sources.matched), capabilityAssessment: 'unknown',
    },
    [ids.ambiguousA]: {
      workflowInvocations: null, verificationInvocations: null, unattributedInvocations: null,
      sourceSha256: sha256(sources.ambiguousA), capabilityAssessment: 'unknown',
    },
    [ids.ambiguousB]: {
      workflowInvocations: null, verificationInvocations: null, unattributedInvocations: null,
      sourceSha256: sha256(sources.ambiguousB), capabilityAssessment: 'unknown',
    },
    [ids.mismatch]: {
      workflowInvocations: 0, verificationInvocations: 0, unattributedInvocations: 0,
      capabilityAssessment: 'unknown',
    },
    [ids.noTool]: {
      workflowInvocations: null, verificationInvocations: null, unattributedInvocations: null,
      measurement: 'no-tool-surface', sourceSha256: sha256(sources.noTool), capabilityAssessment: 'unknown',
    },
    [ids.missing]: {
      workflowInvocations: null, verificationInvocations: null, unattributedInvocations: null,
      capabilityAssessment: 'unknown',
    },
    [ids.oversized]: {
      workflowInvocations: null, verificationInvocations: null, unattributedInvocations: null,
      capabilityAssessment: 'unknown',
    },
    [ids.secondMatched]: {
      workflowInvocations: 0, verificationInvocations: 0, unattributedInvocations: 0,
      sourceSha256: sha256(sources.secondMatched), capabilityAssessment: 'unknown',
    },
  });

  for (const key of ['matched', 'ambiguousA', 'ambiguousB', 'mismatch', 'noTool', 'secondMatched']) {
    assert.equal(opens.get(path.resolve(modulePaths[key])) ?? 0, 1, `source ${ids[key]} must be opened exactly once`);
  }
  for (const key of ['missing', 'oversized']) {
    assert.equal(opens.get(path.resolve(modulePaths[key])) ?? 0, 0, `unreadable source ${ids[key]} must not be opened`);
  }
});

test('summarizeCapabilityUsage opens each of 200 published sources once', async (t) => {
  const env = scratch(t);
  const count = CAPABILITY_USAGE_LIMITS.maxRecords;
  const sources = new Map();
  const modulePaths = [];
  for (let index = 0; index < count; index += 1) {
    const id = `evolution-promoted-${index.toString(16).padStart(12, '0')}`;
    const source = `ctx.tools.register({ name: "tool_${index}" });\n`;
    writeRecord(env, { id, source });
    sources.set(id, source);
    modulePaths.push(path.join(env.dataRoot, 'promoted', `dsh-${id}`, 'lib', 'index.js'));
  }
  const sessionsRoot = path.join(env.root, 'sessions');
  fs.mkdirSync(sessionsRoot, { recursive: true });

  const originalOpen = fsp.open;
  const moduleOpenCounts = new Map();
  fsp.open = function observedOpen(file, ...args) {
    const key = path.resolve(String(file));
    if (modulePaths.some((modulePath) => path.resolve(modulePath) === key)) {
      moduleOpenCounts.set(key, (moduleOpenCounts.get(key) ?? 0) + 1);
    }
    return originalOpen.call(this, file, ...args);
  };
  const metadata = {};
  let projection;
  try {
    projection = await summarizeCapabilityUsage({
      dataRoot: env.dataRoot,
      sessionsRoot,
      assessments: {},
      now: Date.parse('2026-10-01T00:00:00.000Z'),
      metadata,
    });
  } finally {
    fsp.open = originalOpen;
  }

  assert.equal(projection.complete, true);
  assert.equal(projection.recordsComplete, true);
  assert.equal(metadata.records.length, count);
  assert.equal(Object.keys(projection.records).length, count);
  let totalOpens = 0;
  for (const modulePath of modulePaths) {
    const opens = moduleOpenCounts.get(path.resolve(modulePath)) ?? 0;
    totalOpens += opens;
    assert.equal(opens, 1, `source ${modulePath} must be opened exactly once`);
  }
  assert.equal(totalOpens, count);
});

