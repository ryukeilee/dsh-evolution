// P1/M6 acceptance: re-running the explicit usage producer without
// --assessments must not silently discard an owner's recorded assessment when
// the record source is unchanged, while a changed source resets to unknown.
//
// Separate file because it drives the shipped CLI end-to-end (spawned child
// process) over a synthetic home/data root and pins the additive assessment
// carry marker plus privacy bounds.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readUsageProjection } from '../lib/capability-usage.js';

const SCRIPT = fileURLToPath(new URL('../docs/audit/replay/capability-usage.mjs', import.meta.url));
const RECORD_ID = 'evolution-promoted-aaaaaaaaaaaa';
const OTHER_ID = 'evolution-promoted-bbbbbbbbbbbb';
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const SENTINEL = 'TRANSCRIPT_SENTINEL_MUST_NOT_LEAK';

const WIDGET_SOURCE = [
  'const tool = harness.defineTool({ name: "widget_tool", description: "widget" });',
  'return { name: "widget-plugin", inject: ["tools"], apply(ctx) { harness.registerTool(ctx, tool); } };',
].join('\n');

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-m6-assessments-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, 'storages', 'evolution');
  fs.mkdirSync(path.join(dataRoot, 'shared-plugins'), { recursive: true });
  return { root, dataRoot };
}

function writeRecord(env, { id = RECORD_ID, source = WIDGET_SOURCE } = {}) {
  const pluginName = `dsh-${id}`;
  const modulePath = path.join(env.dataRoot, 'promoted', pluginName, 'lib', 'index.js');
  fs.mkdirSync(path.dirname(modulePath), { recursive: true });
  fs.writeFileSync(modulePath, source);
  const manifest = `${JSON.stringify({ name: pluginName, version: '1.0.0', type: 'module', main: 'lib/index.js' })}\n`;
  fs.writeFileSync(path.join(path.dirname(path.dirname(modulePath)), 'package.json'), manifest);
  const record = {
    schemaVersion: 1,
    id,
    experimentId: `experiment-${id.slice(-8)}`,
    pluginName,
    entry: 'lib/index.js',
    moduleUrl: pathToFileURL(modulePath).href,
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
  return { record, modulePath };
}

function writeSession(root, name, lines) {
  const dir = path.join(root, 'sessions', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl'),
    Buffer.from(lines.map((line) => JSON.stringify(line)).join('\n')),
  );
}

function run(home, extra = []) {
  const out = spawnSync(process.execPath, [SCRIPT, '--home', home, ...extra], { encoding: 'utf8' });
  assert.equal(out.status === 0 || out.status === 3, true, `producer crashed (${out.status}): ${out.stderr}`);
  return { status: out.status, projection: JSON.parse(out.stdout), stderr: out.stderr };
}

function usageFile(env) {
  return path.join(env.dataRoot, 'shared-plugins', 'usage.json');
}

function writeAssessments(env, map) {
  const file = path.join(env.root, 'assessments.json');
  fs.writeFileSync(file, JSON.stringify({ assessments: map }));
  return file;
}

test('a same-source rescan without --assessments carries the reviewed assessment with a marker', async (t) => {
  const env = scratch(t);
  writeRecord(env, { id: RECORD_ID });
  writeSession(env.root, 'one', [
    { type: 'tool/call', data: { callId: 'c1', name: 'widget_tool' } },
    { type: 'tool/result', data: { toolCallId: 'c1', message: { isError: false } } },
    { type: 'message', data: { text: SENTINEL } },
  ]);

  const first = run(env.root, ['--write', '--assessments', writeAssessments(env, { [RECORD_ID]: 'self-contained' })]);
  assert.equal(first.projection.records[RECORD_ID].capabilityAssessment, 'self-contained');
  assert.equal(first.projection.records[RECORD_ID].assessmentCarried, undefined,
    'an explicit fresh assessment is not a carried one');

  const second = run(env.root, ['--write']);
  const row = second.projection.records[RECORD_ID];
  assert.equal(row.workflowInvocations, 1, 'the scan still produces the real counts');
  assert.equal(row.capabilityAssessment, 'self-contained',
    'a rescan without --assessments must not reset an unchanged source assessment to unknown');
  assert.equal(row.assessmentCarried, true,
    'the carried assessment must be traceable with an additive marker');

  const loaded = await readUsageProjection({ dataRoot: env.dataRoot });
  assert.equal(loaded.status, 'ok');
  assert.equal(loaded.usage.records[RECORD_ID].capabilityAssessment, 'self-contained',
    'the runtime reader must still read the carried value');
});

test('a changed source or a new record does not carry an old assessment', async (t) => {
  const env = scratch(t);
  const firstRecord = writeRecord(env, { id: RECORD_ID });
  writeSession(env.root, 'one', [{ type: 'tool/call', data: { callId: 'c1', name: 'widget_tool' } }]);
  run(env.root, ['--write', '--assessments', writeAssessments(env, { [RECORD_ID]: 'self-contained' })]);

  // Rewrite the promoted plugin source and keep the publication index coherent
  // with the new bytes, so this is a real source change rather than a corrupt
  // fixture. The recorded assessment must not survive.
  const changedSource = `${WIDGET_SOURCE}\n// source changed after assessment\n`;
  fs.writeFileSync(firstRecord.modulePath, changedSource);
  const indexFile = path.join(env.dataRoot, 'shared-plugins', 'published.json');
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  const stored = index.plugins.find((entry) => entry.id === RECORD_ID);
  stored.sourceSha256 = sha256(changedSource);
  fs.writeFileSync(indexFile, `${JSON.stringify(index)}\n`);

  const changed = run(env.root, ['--write']);
  const resetRow = changed.projection.records[RECORD_ID];
  assert.equal(resetRow.capabilityAssessment, 'unknown',
    'an assessment bound to old source bytes must reset to unknown after the source changed');
  assert.notEqual(resetRow.assessmentCarried, true, 'a reset assessment is not marked as carried');

  // A record that did not exist when the assessment was recorded stays unknown.
  writeRecord(env, { id: OTHER_ID });
  const added = run(env.root, ['--write']);
  const newRow = added.projection.records[OTHER_ID];
  assert.equal(newRow.capabilityAssessment, 'unknown', 'a new record has no assessment to carry');
  assert.notEqual(newRow.assessmentCarried, true);
});

test('valid assessments supplied on a later scan still update the verdict', async (t) => {
  const env = scratch(t);
  writeRecord(env, { id: RECORD_ID });
  writeSession(env.root, 'one', [{ type: 'tool/call', data: { callId: 'c1', name: 'widget_tool' } }]);
  run(env.root, ['--write', '--assessments', writeAssessments(env, { [RECORD_ID]: 'self-contained' })]);
  const carried = run(env.root, ['--write']);
  assert.equal(carried.projection.records[RECORD_ID].capabilityAssessment, 'self-contained');

  const updated = run(env.root, [
    '--write',
    '--assessments',
    writeAssessments(env, { [RECORD_ID]: 'workflow-relevant' }),
  ]);
  assert.equal(updated.projection.records[RECORD_ID].capabilityAssessment, 'workflow-relevant',
    'an explicit later assessment must update the stored value');
  assert.notEqual(updated.projection.records[RECORD_ID].assessmentCarried, true);
});

test('the persisted projection never contains transcript text or record source paths', (t) => {
  const env = scratch(t);
  writeRecord(env, { id: RECORD_ID });
  writeSession(env.root, 'one', [
    { type: 'tool/call', data: { callId: 'c1', name: 'widget_tool' } },
    { type: 'message', data: { text: SENTINEL } },
  ]);
  run(env.root, ['--write']);
  const raw = fs.readFileSync(usageFile(env), 'utf8');
  assert.equal(raw.includes(SENTINEL), false, 'session transcript content must never enter usage.json');
  const parsed = JSON.parse(raw);
  assert.equal(JSON.stringify(parsed.records).includes(env.root), false,
    'record rows must not persist promoted plugin paths');
  assert.equal(Object.hasOwn(parsed.records[RECORD_ID], 'sourcePath'), false);
});
