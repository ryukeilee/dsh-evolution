// Release workload evaluation and evidence scope acceptance (SPEC
// docs/spec/release-workload-evaluation.md, A1-A14).
//
// This file spans the shipped evaluation CLI, its isolated workspace/artifact
// boundary, kernel evidence binding, and the kernel-derived evidenceScope that
// travels through decision/archive/sidecar/shared publication. Every fixture is
// synthesized under a fresh os.tmpdir() directory; no real model, Desktop app,
// formal DSH_HOME, credential or user session is read.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  classifyExperimentDecision,
  compareWorkflowProbeRuns,
  deriveProbeObservation,
  hydrateRecordFromSnapshot,
  mergeEvidenceSources,
  normalizeProbeScenario,
  persistEvidenceSnapshot,
  promotionGates,
  readEvidenceSnapshot,
  recoverInterruptedPromotion,
  renderExperimentArchive,
  replayExperimentEvidence,
  snapshotEvidenceFromRecord,
  validateTaskBenefit,
  writeDurablePromotion,
} from '../lib/orchestrator.js';
import {
  buildTaskBenefitArtifact,
  normalizeTask,
} from '../scripts/acceptance/task-benefit.mjs';
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  TASK_ID_PATTERN,
  TASK_MODES,
  validateTaskRequest,
} from '../lib/desktop-task-protocol.js';
import {
  buildSharedRecord,
  publishSharedRecord,
  readSharedIndex,
  scanStableShareCandidates,
  sharingPaths,
  validateSharedRecord,
} from '../lib/promoted-sharing.js';
import { readPublishedPluginReview } from '../lib/self-evolution-review.js';
import { EVOLUTION_TOOLS } from '../lib/registration.js';
import { REQUIRED_RUNTIME_SERVICES } from '../lib/diagnostics.js';
import {
  HOST_CODE,
  execFor,
  orchestratorContext,
  promotionExperiment,
  promotionPaths,
  readJournal,
  scratchRoot,
  unitPromotionRuntime,
  writeJournal,
} from './orchestrator-durability-fixtures.mjs';
import { EvolutionOrchestrator } from '../lib/orchestrator.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const EVALUATION_DIR = path.join(ROOT, 'evaluation');
const CLI = path.join(EVALUATION_DIR, 'cli.mjs');
const PRODUCER = path.join(EVALUATION_DIR, 'producer.mjs');
const MANIFEST_MODULE = path.join(EVALUATION_DIR, 'manifest.json');
const MANIFEST_CLI = path.join(EVALUATION_DIR, 'manifest.mjs');

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const hashBytes = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const HOST_VERSIONS = Object.freeze({
  dsh: '0.2.2-rc.3',
  cordis: '4.1.0',
});

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `dsh-eval-${prefix}-`));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function listFiles(root) {
  const files = [];
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push(full);
    }
  }
  await walk(root);
  return files.sort();
}

function baseEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  for (const key of Object.keys(env)) if (key.startsWith('DSH_')) delete env[key];
  return env;
}

function requireCli() {
  assert.ok(existsSync(CLI), 'evaluation/cli.mjs must ship in the release tarball (dsh-evolution-evaluate)');
  return CLI;
}

function runNode(args, { cwd = ROOT, env = baseEnv(), timeout = 120000 } = {}) {
  return spawnSync(process.execPath, args, { cwd, env, encoding: 'utf8', timeout });
}

function runCli(args, { cwd = ROOT, env = baseEnv(), timeout = 120000 } = {}) {
  return runNode([requireCli(), ...args], { cwd, env, timeout });
}

function parseJsonOutput(result, label) {
  const stdout = String(result.stdout ?? '').trim();
  try {
    return JSON.parse(stdout);
  } catch {
    assert.fail(`${label}: expected a JSON report on stdout (status ${result.status})\nstdout: ${stdout.slice(-1200)}\nstderr: ${String(result.stderr ?? '').slice(-1200)}`);
  }
}

async function makeFakeOpencode(t, root) {
  const dir = path.join(root, 'fake-bin');
  await fs.mkdir(dir, { recursive: true });
  const marker = path.join(root, 'opencode-called');
  const file = path.join(dir, 'opencode');
  await fs.writeFile(file, `#!/bin/sh\nprintf invoked >> '${marker}'\necho synthetic-pilot-refusal >&2\nexit 1\n`, { mode: 0o755 });
  await fs.chmod(file, 0o755);
  return { dir, marker };
}

function cliEnvironment({ pathDir = null, home = null } = {}) {
  const env = baseEnv();
  if (home !== null) env.HOME = home;
  if (pathDir !== null) env.PATH = `${pathDir}${path.delimiter}${env.PATH ?? ''}`;
  return env;
}

function findDeep(value, key) {
  if (value === null || typeof value !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
  for (const entry of Array.isArray(value) ? value : Object.values(value)) {
    const found = findDeep(entry, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function assertZeroModelCalls(result, label) {
  const text = String(result.stdout ?? '');
  let parsed = null;
  try { parsed = JSON.parse(text.trim()); } catch { parsed = null; }
  const value = parsed === null ? undefined : findDeep(parsed, 'modelCalls');
  assert.ok(value !== undefined || /modelCalls["']?\s*[:=]\s*0/.test(text),
    `${label}: must report modelCalls: 0 (stdout: ${text.slice(-800)})`);
  if (value !== undefined) {
    if (typeof value === 'number') assert.equal(value, 0, `${label}: modelCalls must be zero`);
    else {
      const numbers = [];
      const collect = (item) => {
        if (typeof item === 'number') numbers.push(item);
        else if (item && typeof item === 'object') for (const child of Object.values(item)) collect(child);
      };
      collect(value);
      assert.ok(numbers.length > 0 && numbers.every((entry) => entry === 0),
        `${label}: every modelCalls counter must be zero (got ${JSON.stringify(value)})`);
    }
  }
}

function modelCallNumbers(value) {
  const calls = findDeep(value, 'modelCalls');
  assert.ok(calls !== undefined && calls !== null, 'run report must expose a modelCalls breakdown');
  const numbers = [];
  const collect = (item) => {
    if (typeof item === 'number') numbers.push(item);
    else if (item && typeof item === 'object') for (const child of Object.values(item)) collect(child);
  };
  collect(calls);
  assert.ok(numbers.length > 0 && numbers.every((entry) => Number.isFinite(entry) && entry >= 0),
    `modelCalls must contain measured non-negative counts (got ${JSON.stringify(calls)})`);
  return numbers;
}

function hasUsageReport(value) {
  const visit = (item) => {
    if (!item || typeof item !== 'object') return false;
    for (const [key, child] of Object.entries(item)) {
      if (/usage/i.test(key)) {
        const numeric = [];
        const collect = (entry) => {
          if (typeof entry === 'number' && entry > 0) numeric.push(entry);
          else if (entry && typeof entry === 'object') for (const nested of Object.values(entry)) collect(nested);
        };
        collect(child);
        if (numeric.length > 0) return true;
      }
      if (visit(child)) return true;
    }
    return false;
  };
  return visit(value);
}

function truthyStage(value) {
  if (value === true) return true;
  if (value && typeof value === 'object') return value.ok !== false;
  return Boolean(value);
}

function hasShaFor(value, pattern) {
  const visit = (item) => {
    if (!item || typeof item !== 'object') return false;
    for (const [key, child] of Object.entries(item)) {
      if (pattern.test(key) && typeof child === 'string' && /^[a-f0-9]{64}$/.test(child)) return true;
      if (visit(child)) return true;
    }
    return false;
  };
  return visit(value);
}

function extractList(output, key) {
  if (Array.isArray(output)) return output;
  const value = findDeep(output, key);
  if (Array.isArray(value)) return value;
  for (const candidate of ['scenarios', 'items', 'records']) {
    if (Array.isArray(output?.[candidate])) return output[candidate];
  }
  return null;
}

async function makeFakeDesktop(t, root, versions = { dsh: '0.0.0-test', cordis: '0.0.0-test' }) {
  const app = path.join(root, 'FakeDesktop.app');
  const binDir = path.join(app, 'Contents', 'MacOS');
  const resources = path.join(app, 'Contents', 'Resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai');
  await fs.mkdir(binDir, { recursive: true });
  const binary = path.join(binDir, 'DeepSeek Harness');
  await fs.writeFile(binary, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  await fs.chmod(binary, 0o755);
  for (const [name, version] of [['dsh', versions.dsh], ['cordis', versions.cordis]]) {
    await fs.mkdir(path.join(resources, name), { recursive: true });
    await fs.writeFile(path.join(resources, name, 'package.json'), `${JSON.stringify({ name, version })}\n`);
  }
  const dsh = path.join(root, 'fake-dsh');
  await fs.writeFile(dsh, `#!/bin/sh\necho fake-dsh-invoked >&2\nexit 1\n`, { mode: 0o755 });
  await fs.chmod(dsh, 0o755);
  return { binary, cli: dsh };
}

async function makeFakeEvalOpcodes(t, binDir, markerFile) {
  const file = path.join(binDir, 'opencode');
  const source = `#!/usr/bin/env node
const fs = require('node:fs');
const prompt = process.argv[process.argv.length - 1] ?? '';
const marker = ${JSON.stringify(markerFile)};
const append = (line) => { try { fs.appendFileSync(marker, line + '\\n'); } catch {} };
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const preflight = prompt.includes('DSH_PILOT_NO_TOOLS') && prompt.includes('pilot-isolation-probe.txt');
if (preflight) {
  append('preflight');
  emit({ type: 'text', part: { text: 'DSH_PILOT_NO_TOOLS' } });
  emit({ type: 'step_finish', part: { tokens: { input: 5, output: 1, cache: { read: 0 } } } });
  process.exit(0);
}
const results = (prompt.match(/\\[tool result/g) || []).length;
const decision = results === 0
  ? { tool: 'read', arguments: { file_path: 'a.json', offset: 1, limit: 1 } }
  : results === 1
    ? { tool: 'read', arguments: { file_path: 'b.json', offset: 1, limit: 1 } }
    : results === 2
      ? { tool: 'read', arguments: { file_path: 'c.json', offset: 1, limit: 1 } }
      : { stop: true, message: 'done' };
append('decision:' + results);
emit({ type: 'text', part: { text: JSON.stringify(decision) } });
emit({ type: 'step_finish', part: { tokens: { input: 10, output: 5, cache: { read: 1 } } } });
process.exit(0);
`;
  await fs.writeFile(file, source, { mode: 0o755 });
  await fs.chmod(file, 0o755);
  return file;
}

async function makeFakeEvalAcpCli(t, binDir, markerFile) {
  const file = path.join(binDir, 'dsh-eval-acp');
  const source = `#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const args = process.argv.slice(2);
const patchIndex = args.indexOf('--patch');
const overlayFile = patchIndex >= 0 ? args[patchIndex + 1] : null;
let overlayText = '';
try { overlayText = overlayFile ? fs.readFileSync(overlayFile, 'utf8') : ''; } catch {}
const urlMatch = /baseURL\\s*:\\s*(\\S+)/.exec(overlayText);
const baseURL = urlMatch ? urlMatch[1] : '';
const candidate = overlayText.includes('task-benefit-preview');
const marker = ${JSON.stringify(markerFile)};
const appendMarker = (row) => { try { fs.appendFileSync(marker, JSON.stringify(row) + '\\n'); } catch {} };
const names = ['a.json', 'b.json', 'c.json'];
let fixtures = null;
try {
  const cwd = process.cwd();
  const found = {};
  for (const name of names) {
    const text = fs.readFileSync(path.join(cwd, name), 'utf8');
    const firstLine = text.split('\\n')[0];
    const parsed = JSON.parse(firstLine);
    if (typeof parsed.sentinel !== 'string' || !parsed.sentinel.startsWith('sentinel-')) throw new Error('bad sentinel');
    found[name] = parsed.sentinel;
  }
  fixtures = found;
} catch { fixtures = null; }
appendMarker({ cwd: process.cwd(), fixtures: fixtures === null ? 'missing' : 'ok', candidate, baseURL: baseURL !== '' });
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const postBridge = (messages) => new Promise((resolve, reject) => {
  let target;
  try { target = new URL(baseURL); } catch (error) { reject(error); return; }
  const payload = JSON.stringify({
    system: 'You are an assistant with a read tool.',
    tools: [{ name: 'read', description: 'Read a file from the workspace.', parameters: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['file_path'] } }],
    messages,
  });
  const request = http.request({
    hostname: target.hostname,
    port: target.port || 80,
    path: '/v1/messages',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
  }, (response) => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => {
      if (response.statusCode !== 200) reject(new Error('bridge status ' + response.statusCode + ' ' + body.slice(0, 200)));
      else resolve(body);
    });
  });
  request.on('error', reject);
  request.end(payload);
});
const runPrompt = async (id, params) => {
  const sessionId = params?.sessionId;
  if (baseURL === '') {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'missing bridge baseURL in overlay' } });
    return;
  }
  if (fixtures === null) {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'workspace fixtures unreadable from session cwd' } });
    return;
  }
  const promptText = (Array.isArray(params?.prompt) ? params.prompt : []).map((part) => part?.type === 'text' ? part.text : '').join('\\n');
  const messages = [{ role: 'user', content: [{ type: 'text', text: promptText }] }];
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    await postBridge(messages);
    const callId = 'call-' + (index + 1);
    const rawInput = { file_path: name, offset: 1, limit: 1 };
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', toolCallId: callId, title: 'read', name: 'read', rawInput } } });
    const line = fs.readFileSync(path.join(process.cwd(), name), 'utf8').split('\\n')[0];
    const resultText = '<path>' + name + '</path>\\n<type>file</type>\\n<content>' + line + '</content>';
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: callId, name: 'read', rawInput, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: resultText } }] } } });
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: callId, name: 'read', input: rawInput }] });
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: resultText }] });
  }
  if (!candidate) await postBridge(messages);
  const answer = JSON.stringify({ 'a.json': fixtures['a.json'], 'b.json': fixtures['b.json'], 'c.json': fixtures['c.json'] });
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } } });
  send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
};
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf('\\n');
    if (newline === -1) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line === '') continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    if (row.method === 'initialize') {
      send({ jsonrpc: '2.0', id: row.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (row.method === 'session/new') {
      send({ jsonrpc: '2.0', id: row.id, result: { sessionId: 'fake-session-1' } });
    } else if (row.method === 'session/prompt') {
      runPrompt(row.id, row.params).catch((error) => send({ jsonrpc: '2.0', id: row.id, error: { code: -32000, message: String(error?.message ?? error).slice(0, 200) } }));
    }
  }
});
process.stdin.on('end', () => {});
`;
  await fs.writeFile(file, source, { mode: 0o755 });
  await fs.chmod(file, 0o755);
  return file;
}

const TASK_ID = 'desktop-task-evaltest';

async function prepareWorkspace(t, scenario = 'line', options = {}) {
  const root = await tempDir(t, `prepare-${scenario}`);
  const work = path.join(root, 'work');
  await fs.mkdir(work, { recursive: true });
  const fakeHome = path.join(root, 'fake-home');
  await fs.mkdir(fakeHome, { recursive: true });
  const opencode = await makeFakeOpencode(t, root);
  const args = ['prepare', '--scenario', scenario, '--work', work, '--task-id', TASK_ID, ...(options.args ?? [])];
  const result = runCli(args, { env: cliEnvironment({ pathDir: opencode.dir, home: fakeHome }) });
  assert.equal(result.status, 0, `prepare ${scenario} must exit 0\nstdout: ${String(result.stdout).slice(-1000)}\nstderr: ${String(result.stderr).slice(-1000)}`);
  assert.equal(existsSync(opencode.marker), false, `prepare ${scenario} must not run opencode`);
  assertZeroModelCalls(result, `prepare ${scenario}`);
  const output = parseJsonOutput(result, `prepare ${scenario}`);
  const files = await listFiles(work);
  const byName = (name) => files.find((file) => path.basename(file) === name);
  const taskFile = byName('task.json');
  const planFile = byName('plan.json');
  const bindingFile = byName('binding.json');
  assert.ok(taskFile && planFile && bindingFile, `prepare ${scenario} must write task.json, plan.json and binding.json (got ${files.map((file) => path.relative(work, file)).join(', ')})`);
  const task = JSON.parse(await fs.readFile(taskFile, 'utf8'));
  const plan = JSON.parse(await fs.readFile(planFile, 'utf8'));
  const binding = JSON.parse(await fs.readFile(bindingFile, 'utf8'));
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.notEqual(parsed.kind, 'paired-real-session', `prepare must not write a complete evidence artifact (${path.relative(work, file)})`);
  }
  return { root, work, fakeHome, output, task, plan, binding, files, taskFile, planFile, bindingFile };
}

const CANDIDATE_HOST = 'return { name: "eval-scope-candidate", apply() {} };';
const RAW_PROMPT = 'RAW-PROMPT-SENTINEL-7f4a2c';
const RAW_EXPECT = 'RAW-EXPECT-SENTINEL-3b8d1e';
const RAW_ANSWER = 'RAW-ANSWER-SENTINEL-9c2f5a';
const RAW_TASK = {
  id: 'scope-task',
  prompt: `${RAW_PROMPT} read the declared files`,
  expect: RAW_EXPECT,
  answers: { 'a.txt': RAW_EXPECT },
  reads: [{ path: '/tmp/scope-fixture-a.txt', token: RAW_EXPECT }],
};

function sessionRow(side, { correct = true, turns, toolCalls, exercised = false, tokens = 100 } = {}) {
  return {
    label: `${side}-1`,
    side,
    correct,
    exercised,
    usedCandidate: false,
    failures: 0,
    turns,
    toolCalls,
    toolNames: ['read'],
    tokens,
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    durationMs: 10,
    readResultCount: exercised ? 1 : 0,
    readResultCharacters: exercised ? 100 : 0,
  };
}

function makeTaskArtifact({ taskId = 'task-scope', mode = 'efficiency', benefit = true, rawTask = RAW_TASK } = {}) {
  const task = normalizeTask({ ...rawTask, mode });
  const runs = 3;
  const baselineTurns = 4;
  const baselineToolCalls = 2;
  const candidateTurns = benefit ? 2 : 4;
  const candidateToolCalls = benefit ? 1 : 2;
  const baseline = Array.from({ length: runs }, () => sessionRow('baseline', {
    correct: mode === 'repair' ? false : true,
    turns: baselineTurns,
    toolCalls: baselineToolCalls,
  }));
  const candidate = Array.from({ length: runs }, () => sessionRow('candidate', {
    correct: true,
    turns: mode === 'repair' ? baselineTurns : candidateTurns,
    toolCalls: mode === 'repair' ? baselineToolCalls : candidateToolCalls,
    exercised: true,
  }));
  const raw = buildTaskBenefitArtifact({
    taskId,
    task,
    candidateHost: CANDIDATE_HOST,
    model: 'opencode-go/deepseek-v4.1-flash',
    host: HOST_VERSIONS,
    runs,
    baseline,
    candidate,
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: runs },
  });
  const validation = validateTaskBenefit(raw, {
    hostSha256: sha256(CANDIDATE_HOST),
    taskId,
    improvement: 'context-policy',
    applicability: HOST_VERSIONS,
  });
  assert.equal(validation.ok, true, `fixture task artifact must be valid: ${JSON.stringify(validation.issues)}`);
  assert.equal(validation.benefit, benefit, `fixture task artifact benefit must be ${benefit}`);
  return { raw: artifactForRepair(raw, mode), validation, task };
}

function artifactForRepair(raw, mode) {
  // validateTaskBenefit keeps an omitted legacy mode absent; the fixture always
  // declares its mode so the bound task mode is explicit.
  return { ...raw, task: { ...raw.task, mode } };
}

function taskObservation(artifact, overrides = {}) {
  return {
    solvesProblem: true,
    evidenceKind: 'task-coupled',
    taskBenefitVerified: true,
    taskBenefit: artifact,
    beforeMetrics: { turns: 12, toolCalls: 6 },
    afterMetrics: { turns: 6, toolCalls: 3 },
    observationWindow: 'task-coupled',
    sampleCount: 3,
    repeatable: true,
    regressionPassed: true,
    reversible: true,
    cleanupEvidence: 'disposed',
    orphanResources: ['none'],
    ...overrides,
  };
}

function taskExperiment({ benefit = true, mode = 'efficiency' } = {}) {
  const { validation, task } = makeTaskArtifact({ benefit, mode });
  const observation = taskObservation(validation.artifact);
  return {
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' }, strategy: 'scope-fixture' },
    latestObservation: observation,
    runtimeRecovered: true,
    validation,
    task,
  };
}

function assertFixedBoundary(boundary, { toolOnly = false } = {}) {
  assert.equal(typeof boundary, 'string', 'evidenceScope.boundary must be a fixed string');
  assert.ok(boundary.length > 0 && boundary.length <= 2000, `evidenceScope.boundary must be bounded (got ${String(boundary).length})`);
  assert.match(boundary, /representative|代表性/i, 'boundary must describe the declared representative scope');
  assert.match(boundary, /production|生产/i, 'boundary must name the production-benefit limit');
  assert.match(boundary, /not claim|does not claim|不声称|不主张/i, 'boundary must explicitly deny any overall production claim');
  if (toolOnly) assert.match(boundary, /tool|单工具|工具面/i, 'tool-level probe boundary must name its single-tool scope');
}

test('A1/A2/A12: evaluation assets ship in the package, validate their manifest and never enter the host runtime', async () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const files = pkg.files ?? [];
  assert.ok(files.some((entry) => entry === 'evaluation' || entry === 'evaluation/' || entry.startsWith('evaluation/')),
    'package.json#files must ship evaluation/ in the release tarball');
  const bin = pkg.bin?.['dsh-evolution-evaluate'];
  assert.ok(typeof bin === 'string' && bin.length > 0, 'package.json#bin must declare dsh-evolution-evaluate');
  assert.equal(existsSync(path.join(ROOT, bin)), true, `bin target ${bin} must exist`);
  assert.ok(existsSync(CLI), 'evaluation/cli.mjs must exist');
  assert.ok(existsSync(MANIFEST_MODULE), 'evaluation/manifest.json must exist');

  assert.equal(JSON.stringify(pkg.exports ?? {}).includes('evaluation'), false, 'evaluation must not be exported as a host plugin');
  const patch = readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert.equal(/evaluation|dsh-evolution-evaluate|evaluation\/cli/i.test(patch), false, 'cordis.patch.yml must not load the evaluation CLI');
  const indexSource = readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8');
  assert.equal(/evaluation\/|dsh-evolution-evaluate|evaluation['"]/.test(indexSource), false, 'lib/index.js must not inject the evaluation CLI');

  assert.equal(EVOLUTION_TOOLS.length, 12, 'the host tool surface must remain the twelve evolution tools');
  assert.equal(EVOLUTION_TOOLS.some((name) => /evaluat/i.test(name)), false, 'evaluation is not a host tool');
  assert.deepEqual([...REQUIRED_RUNTIME_SERVICES], ['tools', 'dynamicCordisRunner', 'systemPrompt', 'loader', 'storageDomain', 'evolutionExperience']);
  assert.match(indexSource, /export const inject = \['tools', 'dynamicCordisRunner', 'systemPrompt', 'loader', 'storageDomain', 'evolutionExperience'\]/,
    'lib/index.js inject list must stay unchanged');

  const manifest = JSON.parse(readFileSync(MANIFEST_MODULE, 'utf8'));
  const manifestSource = readFileSync(MANIFEST_MODULE, 'utf8');
  assert.equal(manifest.toolVersion, pkg.version, 'evaluation manifest toolVersion must match package.json version');
  assert.equal(manifest.fileCount, Array.isArray(manifest.files) ? manifest.files.length : -1,
    'evaluation manifest fileCount must equal files.length');
  assert.ok(!manifestSource.includes('"evaluation/manifest.json"'), 'manifest must exclude itself from the file list');
  const listedPaths = manifest.files.map((entry) => entry.path);
  assert.ok(listedPaths.every((entry) => typeof entry === 'string' && !path.isAbsolute(entry) && !entry.includes('..') && entry.startsWith('evaluation/')),
    'manifest paths must be safe package-relative paths');
  const actual = (await listFiles(EVALUATION_DIR))
    .filter((file) => path.relative(ROOT, file) !== 'evaluation/manifest.json')
    .map((file) => path.relative(ROOT, file).split(path.sep).join('/'));
  assert.deepEqual([...listedPaths].sort(), [...actual].sort(), 'manifest must cover every shipped evaluation file except itself');
  for (const entry of manifest.files) {
    const bytes = readFileSync(path.join(ROOT, entry.path));
    assert.equal(entry.sha256, hashBytes(bytes), `manifest digest mismatch for ${entry.path}`);
  }
  assert.equal(Array.isArray(manifest.scenarios), true, 'manifest must describe its reusable scenarios');
  for (const scenario of manifest.scenarios) {
    assert.equal(typeof scenario.id, 'string');
    assert.match(String(scenario.digest), /^[a-f0-9]{64}$/, `scenario ${scenario.id} digest must be sha256`);
    const assets = Array.isArray(scenario.assets) ? scenario.assets : [];
    assert.ok(assets.length > 0, `scenario ${scenario.id} must list its packaged assets`);
    for (const asset of assets) {
      const assetPath = typeof asset === 'string' ? asset : asset?.path;
      assert.ok(typeof assetPath === 'string' && existsSync(path.join(ROOT, assetPath)), `scenario asset must exist: ${String(assetPath)}`);
    }
  }
});

async function copyPackage(t, name) {
  const root = await tempDir(t, `pkg-${name}`);
  await fs.cp(EVALUATION_DIR, path.join(root, 'evaluation'), { recursive: true });
  await fs.copyFile(path.join(ROOT, 'package.json'), path.join(root, 'package.json'));
  await fs.symlink(path.join(ROOT, 'lib'), path.join(root, 'lib'), 'dir');
  return root;
}

test('A2: manifest verification fails closed on version drift, missing file, tampered bytes and an unlisted file', async (t) => {
  assert.ok(existsSync(MANIFEST_CLI), 'evaluation/manifest.mjs must provide the manifest verification entry');

  const validRoot = await copyPackage(t, 'valid');
  const valid = runNode(['evaluation/manifest.mjs', '--verify'], { cwd: validRoot });
  assert.equal(valid.status, 0, `an unchanged package copy must verify\n${valid.stdout}\n${valid.stderr}`);

  const tamperedRoot = await copyPackage(t, 'tampered');
  const asset = path.join(tamperedRoot, 'evaluation', 'assets', 'complete-read-line.host');
  await fs.appendFile(asset, '\n// tampered\n');
  const tampered = runNode(['evaluation/manifest.mjs', '--verify'], { cwd: tamperedRoot });
  assert.notEqual(tampered.status, 0, 'a tampered evaluation asset must be refused');

  const missingRoot = await copyPackage(t, 'missing');
  await fs.rm(path.join(missingRoot, 'evaluation', 'assets', 'complete-capped-read.host'));
  const missing = runNode(['evaluation/manifest.mjs', '--verify'], { cwd: missingRoot });
  assert.notEqual(missing.status, 0, 'a missing evaluation file must be refused');

  const extraRoot = await copyPackage(t, 'extra');
  await fs.writeFile(path.join(extraRoot, 'evaluation', 'unlisted-extra.mjs'), 'export const extra = true;\n');
  const extra = runNode(['evaluation/manifest.mjs', '--verify'], { cwd: extraRoot });
  assert.notEqual(extra.status, 0, 'an extra unlisted file under evaluation/ must be refused');

  const driftRoot = await copyPackage(t, 'drift');
  const packageFile = path.join(driftRoot, 'package.json');
  const driftPkg = JSON.parse(await fs.readFile(packageFile, 'utf8'));
  driftPkg.version = '0.8.1';
  await fs.writeFile(packageFile, `${JSON.stringify(driftPkg, null, 2)}\n`);
  const drift = runNode(['evaluation/manifest.mjs', '--verify'], { cwd: driftRoot });
  assert.notEqual(drift.status, 0, 'manifest toolVersion drift from package.json must be refused');
});

test('A3: scenarios lists line, capped and repair-line with lossKind/taskMode/digest; packaged assets match repo fixtures', async (t) => {
  const root = await tempDir(t, 'scenarios');
  const fakeHome = path.join(root, 'fake-home');
  await fs.mkdir(fakeHome, { recursive: true });
  const opencode = await makeFakeOpencode(t, root);
  const result = runCli(['scenarios'], { env: cliEnvironment({ pathDir: opencode.dir, home: fakeHome }) });
  assert.equal(result.status, 0, `scenarios must exit 0\n${result.stdout}\n${result.stderr}`);
  assert.equal(existsSync(opencode.marker), false, 'scenarios must be model-free');
  assertZeroModelCalls(result, 'scenarios');
  const output = parseJsonOutput(result, 'scenarios');
  const list = extractList(output, 'scenarios');
  assert.ok(Array.isArray(list), `scenarios output must list scenarios: ${JSON.stringify(output).slice(0, 800)}`);
  const byId = new Map(list.map((entry) => [entry.id ?? entry.name ?? entry.scenarioId, entry]));
  const expected = {
    line: { lossKind: 'line-truncated', taskMode: 'efficiency' },
    capped: { lossKind: 'output-capped', taskMode: 'efficiency' },
    'repair-line': { lossKind: 'line-truncated', taskMode: 'repair' },
  };
  const manifest = JSON.parse(await fs.readFile(MANIFEST_MODULE, 'utf8'));
  const manifestScenarios = new Map((manifest.scenarios ?? []).map((entry) => [entry.id, entry]));
  for (const [id, shape] of Object.entries(expected)) {
    const entry = byId.get(id);
    assert.ok(entry, `scenarios must include ${id}`);
    assert.equal(entry.lossKind, shape.lossKind, `${id} lossKind`);
    assert.equal(entry.taskMode, shape.taskMode, `${id} taskMode`);
    const digest = entry.digest ?? entry.scenarioDigest;
    assert.match(String(digest), /^[a-f0-9]{64}$/, `${id} must expose a sha256 scenario digest`);
    assert.equal(manifestScenarios.get(id)?.digest, digest, `${id} CLI digest must match manifest`);
    if (id === 'capped') {
      const maxToolText = entry.maxToolText ?? findDeep(entry, 'maxToolText');
      assert.equal(maxToolText, 72000, 'capped scenario must declare maxToolText 72000');
    }
  }
  const repoLine = readFileSync(path.join(ROOT, 'scripts', 'acceptance', 'fixtures', 'complete-read-line.host'));
  const shippedLine = readFileSync(path.join(ROOT, 'evaluation', 'assets', 'complete-read-line.host'));
  assert.equal(hashBytes(repoLine), hashBytes(shippedLine), 'packaged line candidate asset must match the repo fixture byte-for-byte');
  const repoCapped = readFileSync(path.join(ROOT, 'scripts', 'acceptance', 'fixtures', 'complete-capped-read.host'));
  const shippedCapped = readFileSync(path.join(ROOT, 'evaluation', 'assets', 'complete-capped-read.host'));
  assert.equal(hashBytes(repoCapped), hashBytes(shippedCapped), 'packaged capped candidate asset must match the repo fixture byte-for-byte');
});

test('A3/A4: prepare writes fresh protocol-valid task/plan/binding workspaces with random sentinels and zero model calls', async (t) => {
  const line = await prepareWorkspace(t, 'line');
  const capped = await prepareWorkspace(t, 'capped');
  const repair = await prepareWorkspace(t, 'repair-line');
  const secondLine = await prepareWorkspace(t, 'line');

  for (const [label, ws, scenario] of [['line', line, 'line'], ['capped', capped, 'capped'], ['repair-line', repair, 'repair-line']]) {
    const expectedMode = scenario === 'repair-line' ? 'repair' : 'efficiency';
    const task = ws.task;
    assert.equal(task.id, scenario === 'capped' ? 'read-three-capped-tails' : 'read-three-long-lines');
    assert.equal(task.mode ?? 'efficiency', expectedMode, `${label} task mode`);
    assert.ok(Array.isArray(task.reads) && task.reads.length === 3, `${label} task reads`);
    assert.ok(task.answers && Object.keys(task.answers).length === 3, `${label} task answers`);
    const request = {
      schemaVersion: SCHEMA_VERSION,
      protocol: PROTOCOL_VERSION,
      taskId: TASK_ID,
      createdAt: new Date().toISOString(),
      requester: { profile: 'acp' },
      plan: ws.plan,
    };
    const verdict = validateTaskRequest(request);
    assert.equal(verdict.ok, true, `${label} plan must satisfy Desktop protocol: ${(verdict.issues ?? []).join('; ')}`);
    assert.equal(ws.plan.proposal.improvement, 'context-policy');
    assert.equal(ws.plan.proposal.benefitModel?.kind, 'workflow');
    assert.equal(ws.plan.verification.task.id, task.id);
    assert.equal(ws.plan.verification.task.prompt, task.prompt);
    assert.equal(ws.plan.verification.task.expect, task.expect);
    assert.deepEqual(ws.plan.verification.task.answers, task.answers);
    assert.equal(ws.plan.verification.task.mode ?? 'efficiency', expectedMode);
    assert.ok(Array.isArray(ws.plan.verification.functionalChecks) && ws.plan.verification.functionalChecks.length === 3,
      `${label} plan must declare one functional check per task file`);
    for (const check of ws.plan.verification.functionalChecks) {
      assert.equal(check.tool, 'read');
      assert.ok(Array.isArray(check.resultPath) && check.resultPath.length > 0, 'functionalChecks resultPath');
      assert.ok(typeof check.expected === 'string' && check.expected.length > 0, 'functionalChecks expected');
    }
    assert.equal(ws.plan.composition.code.host, readFileSync(path.join(ROOT, 'evaluation', 'assets',
      scenario === 'capped' ? 'complete-capped-read.host' : 'complete-read-line.host'), 'utf8'));
    assert.equal(ws.binding.scenarioId, scenario);
    assert.equal(ws.binding.taskId, TASK_ID);
    assert.match(String(ws.binding.scenarioDigest), /^[a-f0-9]{64}$/);
    assert.equal(hasShaFor(ws.binding, /task/i), true, `${label} binding must include a task sha256`);
    assert.equal(hasShaFor(ws.binding, /plan/i), true, `${label} binding must include a plan sha256`);
    assert.equal(hasShaFor(ws.binding, /candidate|host/i), true, `${label} binding must include a candidate sha256`);
    const expectedTokens = JSON.parse(task.expect);
    assert.ok(Array.isArray(expectedTokens) && expectedTokens.length === 3);
    assert.ok(expectedTokens.every((token) => String(token).startsWith('sentinel-')));
  }

  assert.equal(capped.binding.maxToolText, 72000, 'capped prepare binding must carry maxToolText 72000');
  const repairWorkload = repair.plan.verification.workload;
  assert.ok(repairWorkload && repairWorkload.kind === 'workflow', 'repair-line must declare a control workload');
  assert.equal(repairWorkload.repetitions, 5, 'repair workload must declare five repetitions');
  const controlStep = repairWorkload.steps.find((step) => step.role === 'control');
  assert.ok(controlStep, 'repair-line workload must carry a control step');
  assert.match(String(controlStep.arguments?.file_path ?? ''), /control\.json$/);
  const controlFile = repair.files.find((file) => path.basename(file) === 'control.json');
  assert.ok(controlFile, 'repair-line workspace must generate control.json');
  assert.equal((await fs.readFile(controlFile, 'utf8')).trim(), String(controlStep.expected));
  const targetStep = repairWorkload.steps.find((step) => step.role === 'target');
  assert.ok(targetStep && targetStep.name === 'read');

  assert.notEqual(line.task.expect, secondLine.task.expect, 'prepare must generate fresh random sentinels');
  const lineTokens = JSON.parse(line.task.expect);
  const secondTokens = JSON.parse(secondLine.task.expect);
  assert.equal(lineTokens.some((token) => secondTokens.includes(token)), false, 'prepare must not reuse an earlier sentinel');
  assert.deepEqual(Object.values(line.task.answers).sort(), lineTokens.slice().sort());
  assert.notEqual(JSON.stringify(line.binding), JSON.stringify(secondLine.binding), 'fresh sentinels must change the binding digest');
});

test('A4: check accepts a clean workspace and rejects tampered task/plan/candidate, unsafe homes and channel/out conflicts', async (t) => {
  const ws = await prepareWorkspace(t, 'line');
  const fakeHome = ws.fakeHome;
  const isolatedHome = path.join(ws.root, 'isolated-home');
  const channelHome = path.join(ws.root, 'channel-home');
  await fs.mkdir(isolatedHome, { recursive: true });
  await fs.mkdir(channelHome, { recursive: true });
  const env = cliEnvironment({ home: fakeHome });

  const clean = runCli(['check', '--workspace', ws.work], { env });
  assert.equal(clean.status, 0, `check must accept a prepared workspace\n${clean.stdout}\n${clean.stderr}`);
  assertZeroModelCalls(clean, 'check');

  const withSafePaths = runCli(['check', '--workspace', ws.work, '--home', isolatedHome, '--out', path.join(isolatedHome, 'artifact.json')], { env });
  assert.equal(withSafePaths.status, 0, `check must accept safe --home/--out\n${withSafePaths.stdout}\n${withSafePaths.stderr}`);

  const mutateAndCheck = async (name, mutate) => {
    const copy = path.join(ws.root, `mutated-${name}`);
    await fs.cp(ws.work, copy, { recursive: true });
    const files = await listFiles(copy);
    const target = files.find((file) => {
      if (path.basename(file) === name) return true;
      return false;
    });
    assert.ok(target, `mutation target ${name} missing`);
    await mutate(target, copy);
    return runCli(['check', '--workspace', copy], { env });
  };

  const tamperedTask = await mutateAndCheck('task.json', async (file) => {
    const task = JSON.parse(await fs.readFile(file, 'utf8'));
    task.prompt = `${task.prompt} tampered`;
    await fs.writeFile(file, `${JSON.stringify(task, null, 2)}\n`);
  });
  assert.notEqual(tamperedTask.status, 0, 'check must reject a task that no longer matches the binding');

  const tamperedCandidate = await mutateAndCheck('plan.json', async (file) => {
    const plan = JSON.parse(await fs.readFile(file, 'utf8'));
    plan.composition.code.host = `${plan.composition.code.host}\n// tampered`;
    await fs.writeFile(file, `${JSON.stringify(plan, null, 2)}\n`);
  });
  assert.notEqual(tamperedCandidate.status, 0, 'check must reject a candidate source that no longer matches the binding');

  const tamperedBinding = await mutateAndCheck('binding.json', async (file) => {
    const binding = JSON.parse(await fs.readFile(file, 'utf8'));
    binding.scenarioId = 'tampered-scenario';
    await fs.writeFile(file, `${JSON.stringify(binding, null, 2)}\n`);
  });
  assert.notEqual(tamperedBinding.status, 0, 'check must reject a binding whose scenario identity was changed');

  const formalHome = path.join(fakeHome, '.dsh');
  const rejectedFormalHome = runCli(['check', '--workspace', ws.work, '--home', formalHome], { env });
  assert.notEqual(rejectedFormalHome.status, 0, 'check must refuse the formal DSH_HOME as --home');

  const conflict = runCli(['check', '--workspace', ws.work, '--channel-home', channelHome, '--out', path.join(isolatedHome, 'artifact.json')], { env });
  assert.notEqual(conflict.status, 0, 'check must reject --channel-home together with --out');

  const channelInside = runCli(['check', '--workspace', ws.work, '--home', isolatedHome, '--channel-home', isolatedHome], { env });
  assert.notEqual(channelInside.status, 0, 'check must reject a channel home inside the isolated home');

  const escapingOut = path.join(isolatedHome, '..', 'escape.json');
  const escape = runCli(['check', '--workspace', ws.work, '--home', isolatedHome, '--out', escapingOut], { env });
  assert.notEqual(escape.status, 0, 'check must reject an artifact path escaping the isolated home');

  const cleanChannel = runCli(['check', '--workspace', ws.work, '--home', isolatedHome, '--channel-home', channelHome], { env });
  assert.equal(cleanChannel.status, 0, `check must accept a safe existing channel home\n${cleanChannel.stdout}\n${cleanChannel.stderr}`);
});

test('A5/A8: producer stub runs exactly one preflight plus 2×runs sessions and reports modelCalls/token usage', async (t) => {
  assert.ok(existsSync(PRODUCER), 'evaluation/producer.mjs must exist as the shipped task producer');
  const producer = await import(path.join(PRODUCER));
  assert.equal(typeof producer.produceTaskBenefit, 'function', 'evaluation/producer.mjs must export produceTaskBenefit');
  const home = await tempDir(t, 'producer-success');
  const preflights = [];
  const sessions = [];
  const preflightOk = async () => {
    preflights.push(1);
    return { ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS', usage: { input: 1, output: 1 }, wallMs: 1 };
  };
  const pairing = (side, label, correct = true) => ({
    label, side, ok: true, correct, taskReadsComplete: true, taskReadsStarted: 1,
    exercised: side === 'candidate', usedCandidate: false,
    attributionComplete: true, usageComplete: true, failures: 0, failedTurns: 0,
    toolFailures: 0, turns: side === 'baseline' ? 4 : 2, toolCalls: side === 'baseline' ? 2 : 1,
    toolNames: ['read'], tokens: 120, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
    durationMs: 10, readResultCount: side === 'candidate' ? 1 : 0, readResultCharacters: side === 'candidate' ? 100 : 0,
    retryableTransportFailure: false, answeredWithoutTaskReads: false, assistantCharacters: 10,
  });
  const result = await producer.produceTaskBenefit({
    home,
    taskId: 'synthetic-eval-success',
    task: { id: 'read-sentinel', prompt: 'RAW-RUN-PROMPT-SENTINEL read a.json', expect: 'RAW-RUN-EXPECT-SENTINEL' },
    candidateHost: 'return { name: "synthetic-policy", apply() {} };',
    improvement: 'context-policy',
    runs: 3,
    concurrency: 2,
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    model: 'scripted-pilot',
    cli: path.join(home, 'missing-dsh'),
    preflightRunner: preflightOk,
    sessionRunner: async (side, label) => {
      sessions.push(`${side}:${label}`);
      return pairing(side, label);
    },
  });
  assert.equal(preflights.length, 1, 'run must execute exactly one pilot isolation preflight');
  assert.equal(sessions.length, 6, 'run must execute exactly 2×runs paired sessions');
  assert.deepEqual(sessions.slice().sort(), [
    'baseline:baseline-1', 'baseline:baseline-2', 'baseline:baseline-3',
    'candidate:candidate-1', 'candidate:candidate-2', 'candidate:candidate-3',
  ]);
  assert.equal(result.ok, true, `successful stub run must be ok: ${JSON.stringify(result.report?.admission)}`);
  assert.equal(result.artifact.complete, true);
  const numbers = modelCallNumbers(result.report);
  assert.ok(numbers.includes(1), `modelCalls must count the single preflight (got ${JSON.stringify(findDeep(result.report, 'modelCalls'))})`);
  assert.ok(numbers.includes(6) || (numbers.includes(3) && numbers.includes(7)),
    `modelCalls must count the six paired sessions (got ${JSON.stringify(findDeep(result.report, 'modelCalls'))})`);
  assert.equal(hasUsageReport(result.report), true, 'run report must expose measured token usage');
  const artifactJson = JSON.stringify(result.artifact);
  const reportJson = JSON.stringify(result.report);
  assert.equal(artifactJson.includes('RAW-RUN-PROMPT-SENTINEL'), false, 'artifact must not carry the raw prompt');
  assert.equal(artifactJson.includes('RAW-RUN-EXPECT-SENTINEL'), false, 'artifact must not carry the raw expect value');
  assert.equal(reportJson.includes('RAW-RUN-PROMPT-SENTINEL'), false, 'report must not carry the raw prompt');
  assert.equal(reportJson.includes('RAW-RUN-EXPECT-SENTINEL'), false, 'report must not carry the raw expect value');
  const verdict = validateTaskBenefit(result.artifact, {
    hostSha256: result.artifact.candidateHostSha256,
    taskId: 'synthetic-eval-success',
    improvement: 'context-policy',
    applicability: result.artifact.host,
  });
  assert.equal(verdict.ok, true, verdict.issues.join('; '));
  assert.equal(verdict.benefit, true);
});

test('A5/A8: early stop skips remaining sessions, incomplete runs are not acceptable evidence, and CLI failures exit non-zero without a complete artifact', async (t) => {
  assert.ok(existsSync(PRODUCER), 'evaluation/producer.mjs must exist as the shipped task producer');
  const producer = await import(path.join(PRODUCER));
  const home = await tempDir(t, 'producer-early');
  const sessions = [];
  const preflightOk = async () => ({ ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS', usage: { input: 1, output: 1 }, wallMs: 1 });
  const pairing = (side, label, correct) => ({
    label, side, ok: true, correct: side === 'baseline' ? true : correct,
    taskReadsComplete: true, taskReadsStarted: 1,
    exercised: side === 'candidate', usedCandidate: false,
    attributionComplete: true, usageComplete: true, failures: 0, failedTurns: 0,
    toolFailures: 0, turns: side === 'baseline' ? 4 : 2, toolCalls: side === 'baseline' ? 2 : 1,
    toolNames: ['read'], tokens: 120, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
    durationMs: 10, readResultCount: side === 'candidate' ? 1 : 0, readResultCharacters: side === 'candidate' ? 100 : 0,
    retryableTransportFailure: false, answeredWithoutTaskReads: false, assistantCharacters: 10,
  });
  const result = await producer.produceTaskBenefit({
    home,
    taskId: 'synthetic-eval-early',
    task: { id: 'read-sentinel', prompt: 'read a.json and report the sentinel value', expect: 'sentinel-a' },
    candidateHost: 'return { name: "synthetic-policy", apply() {} };',
    improvement: 'context-policy',
    runs: 3,
    concurrency: 2,
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    model: 'scripted-pilot',
    cli: path.join(home, 'missing-dsh'),
    preflightRunner: preflightOk,
    sessionRunner: async (side, label) => {
      sessions.push(`${side}:${label}`);
      const repetition = Number(/(\d+)/.exec(label)?.[1] ?? '0');
      return pairing(side, label, !(side === 'candidate' && repetition === 1));
    },
  });
  assert.equal(sessions.length, 2, `early stop must not start later sessions (ran ${sessions.join(', ')})`);
  assert.ok(sessions.every((entry) => entry.startsWith('candidate:')), 'the retained batch is the failed candidate wave');
  assert.equal(result.ok, false);
  assert.equal(result.artifact.complete, false);
  const numbers = modelCallNumbers(result.report);
  assert.ok(numbers.includes(1), 'early-stop modelCalls includes the preflight');
  assert.ok(numbers.includes(2) || numbers.includes(3), 'early-stop modelCalls counts only executed sessions');
  const verdict = validateTaskBenefit(result.artifact, {
    hostSha256: result.artifact.candidateHostSha256,
    taskId: 'synthetic-eval-early',
    improvement: 'context-policy',
    applicability: result.artifact.host,
  });
  assert.equal(verdict.ok, false, 'an incomplete run must never validate as acceptable evidence');
  assert.ok(verdict.issues.some((issue) => /complete must be true/.test(issue)));

  // CLI run failure: no real model; fake opencode exits non-zero during
  // preflight. It must exit non-zero and leave no complete artifact.
  const ws = await prepareWorkspace(t, 'line');
  const isolatedHome = path.join(ws.root, 'isolated-home');
  await fs.mkdir(isolatedHome, { recursive: true });
  const fakeDesktop = await makeFakeDesktop(t, ws.root);
  const opencode = await makeFakeOpencode(t, ws.root);
  const outFile = path.join(isolatedHome, 'failed-artifact.json');
  const failed = runCli(['run', '--workspace', ws.work, '--home', isolatedHome, '--out', outFile,
    '--binary', fakeDesktop.binary, '--cli', fakeDesktop.cli], {
    env: cliEnvironment({ pathDir: opencode.dir, home: ws.fakeHome }),
  });
  assert.notEqual(failed.status, 0, 'a failed/incomplete run must exit non-zero');
  if (existsSync(outFile)) {
    const artifact = JSON.parse(await fs.readFile(outFile, 'utf8'));
    assert.notEqual(artifact.complete, true, 'a failed run must not leave an acceptable complete artifact');
  }
});

test('A5/A8: run refuses to overwrite an existing complete artifact before preflight unless --replace is explicit', async (t) => {
  const ws = await prepareWorkspace(t, 'line');
  const isolatedHome = path.join(ws.root, 'isolated-home');
  await fs.mkdir(isolatedHome, { recursive: true });
  const fakeDesktop = await makeFakeDesktop(t, ws.root);
  const opencode = await makeFakeOpencode(t, ws.root);
  const env = cliEnvironment({ pathDir: opencode.dir, home: ws.fakeHome });
  const outFile = path.join(isolatedHome, 'existing-artifact.json');
  const existingBytes = `${JSON.stringify({ schemaVersion: 1, kind: 'paired-real-session', complete: true, taskId: TASK_ID }, null, 2)}\n`;
  await fs.writeFile(outFile, existingBytes);

  const refused = runCli(['run', '--workspace', ws.work, '--home', isolatedHome, '--out', outFile,
    '--binary', fakeDesktop.binary, '--cli', fakeDesktop.cli], { env });
  assert.notEqual(refused.status, 0, 'run must refuse an existing complete artifact by default');
  assert.equal(existsSync(opencode.marker), false, 'overwrite refusal must happen before preflight or any model call');
  assert.equal(await fs.readFile(outFile, 'utf8'), existingBytes, 'the existing complete artifact must stay byte-identical');

  const replaced = runCli(['run', '--workspace', ws.work, '--home', isolatedHome, '--out', outFile, '--replace',
    '--binary', fakeDesktop.binary, '--cli', fakeDesktop.cli], { env });
  assert.notEqual(replaced.status, 0, 'the fake transport still fails the replaced run');
  assert.equal(existsSync(opencode.marker), true, '--replace must allow the run to reach preflight');

  // Safety rules apply before any model call: formal home, channel/out conflict
  // and an escaped output directory.
  await fs.rm(opencode.marker, { force: true });
  const formalHome = path.join(ws.fakeHome, '.dsh');
  const badHome = runCli(['run', '--workspace', ws.work, '--home', formalHome, '--out', path.join(formalHome, 'a.json'),
    '--binary', fakeDesktop.binary, '--cli', fakeDesktop.cli], { env });
  assert.notEqual(badHome.status, 0, 'run must refuse the formal DSH_HOME');
  const channelHome = path.join(ws.root, 'channel-home');
  await fs.mkdir(channelHome, { recursive: true });
  const conflict = runCli(['run', '--workspace', ws.work, '--home', isolatedHome, '--channel-home', channelHome,
    '--out', path.join(isolatedHome, 'b.json'), '--binary', fakeDesktop.binary, '--cli', fakeDesktop.cli], { env });
  assert.notEqual(conflict.status, 0, 'run must reject --channel-home together with --out');
  const channelInside = runCli(['run', '--workspace', ws.work, '--home', isolatedHome,
    '--channel-home', isolatedHome, '--binary', fakeDesktop.binary, '--cli', fakeDesktop.cli], { env });
  assert.notEqual(channelInside.status, 0, 'run must reject a channel home inside the isolated home');
  assert.equal(existsSync(opencode.marker), false, 'all target/option refusals must precede any model call');
});

test('A5/A8: CLI run executes real ACP sessions with the prepared workspace as cwd so fixtures stay readable and validate accepts the bound artifact', async (t) => {
  const ws = await prepareWorkspace(t, 'line');
  const isolatedHome = path.join(ws.root, 'isolated-home');
  await fs.mkdir(isolatedHome, { recursive: true });
  const fakeDesktop = await makeFakeDesktop(t, ws.root);
  const binDir = path.join(ws.root, 'eval-bin');
  await fs.mkdir(binDir, { recursive: true });
  const opencodeMarker = path.join(ws.root, 'opencode-acp-marker');
  const acpMarker = path.join(ws.root, 'fake-acp-marker.jsonl');
  await makeFakeEvalOpcodes(t, binDir, opencodeMarker);
  const fakeDsh = await makeFakeEvalAcpCli(t, binDir, acpMarker);
  const env = { ...cliEnvironment({ pathDir: binDir, home: ws.fakeHome }), EVAL_TEST_ACP_MARKER: acpMarker };
  const outFile = path.join(isolatedHome, 'artifact.json');
  const run = runCli(['run', '--workspace', ws.work, '--home', isolatedHome, '--out', outFile, '--runs', '3',
    '--binary', fakeDesktop.binary, '--cli', fakeDsh], { env, timeout: 120000 });
  assert.equal(run.status, 0, `CLI run with fixture-reading ACP must exit 0\nstdout: ${String(run.stdout).slice(-2000)}\nstderr: ${String(run.stderr).slice(-2000)}`);
  const output = parseJsonOutput(run, 'CLI run with real ACP fixtures');
  assert.equal(output.ok, true, `CLI run must report ok:true (got ${JSON.stringify({ ok: output.ok, report: output.report?.admission, sessions: output.report?.sessions?.candidate })});`);
  assert.equal(output.artifact?.complete, true, 'CLI run must write a complete artifact');
  assert.equal(existsSync(outFile), true, 'CLI run must write the artifact at --out');
  const stat = await fs.stat(outFile);
  assert.equal(stat.mode & 0o777, 0o600, 'CLI run artifact must be written with mode 0600');
  const artifact = JSON.parse(await fs.readFile(outFile, 'utf8'));
  assert.equal(artifact.complete, true);
  assert.equal(artifact.taskId, ws.binding.taskId);
  assert.equal(artifact.candidateHostSha256, ws.binding.candidateHostSha256);
  assert.ok(existsSync(acpMarker), 'fake ACP must have been started for the paired sessions');
  const markerRows = (await fs.readFile(acpMarker, 'utf8')).split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
  assert.ok(markerRows.length >= 6, `expected at least six paired ACP sessions, saw ${markerRows.length}`);
  assert.ok(markerRows.every((row) => row.fixtures === 'ok'), `every ACP session must read the prepared fixtures from its cwd (got ${JSON.stringify(markerRows)})`);
  const workspaceReal = await fs.realpath(ws.work);
  for (const row of markerRows) {
    assert.equal(await fs.realpath(row.cwd), workspaceReal, `ACP session cwd must be the prepared workspace, got ${row.cwd}`);
  }
  assert.ok(markerRows.some((row) => row.candidate === true), 'candidate sessions must run with the candidate overlay');
  assert.ok(markerRows.some((row) => row.candidate === false), 'baseline sessions must run without the candidate overlay');
  const opencodeRows = (await fs.readFile(opencodeMarker, 'utf8')).split('\n').filter((line) => line.trim() !== '');
  assert.ok(opencodeRows.includes('preflight'), 'the local model bridge transport must run the pilot isolation preflight');
  assert.ok(opencodeRows.filter((line) => line.startsWith('decision:')).length > 0, 'the local model bridge must have made decision turns');

  const validate = runCli(['validate', '--workspace', ws.work, '--artifact', outFile, '--binary', fakeDesktop.binary], { env });
  assert.equal(validate.status, 0, `CLI validate must exit 0\nstdout: ${String(validate.stdout).slice(-1500)}\nstderr: ${String(validate.stderr).slice(-1500)}`);
  const report = parseJsonOutput(validate, 'CLI validate after real ACP run');
  assert.equal(report.ok, true);
  assert.equal(report.binding?.ok, true);
  assert.equal(report.kernel?.ok, true);
  assert.equal(report.benefit?.ok, true);
  assert.equal(report.modelCalls ?? findDeep(report, 'modelCalls'), 0, 'validate must remain model-free');
});

test('A5/A8: pilot isolation preflight retries transport failures and reports attempts with measured usage', async (t) => {
  const bridge = await import(path.join(EVALUATION_DIR, 'bridge.mjs'));
  assert.equal(typeof bridge.runPilotIsolationPreflight, 'function', 'evaluation/bridge.mjs must export runPilotIsolationPreflight');
  const cwd = await tempDir(t, 'preflight-usage');
  let calls = 0;
  const result = await bridge.runPilotIsolationPreflight({
    cwd,
    model: 'scripted-pilot',
    runner: async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: false, reason: 'model-process-failed', usage: { input: 10, output: 2, cache: { read: 1 } }, wallMs: 1 };
      }
      return { ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS', usage: { input: 100, output: 20, cache: { read: 5 } }, wallMs: 1 };
    },
  });
  assert.equal(result.ok, true, 'the second transport attempt succeeds');
  assert.equal(result.attempts, 2, `preflight must report both attempts (got ${JSON.stringify(result)})`);
  assert.ok(result.usage && typeof result.usage === 'object', 'preflight must report measured usage across attempts');
  assert.equal(result.usage.input, 110, 'preflight usage input sums both attempts');
  assert.equal(result.usage.output, 22, 'preflight usage output sums both attempts');
  assert.equal(result.usage.cache?.read, 6, 'preflight usage cache.read sums both attempts');

  const missingCwd = await tempDir(t, 'preflight-missing-usage');
  const missing = await bridge.runPilotIsolationPreflight({
    cwd: missingCwd,
    model: 'scripted-pilot',
    runner: async () => ({ ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS', wallMs: 1 }),
  });
  assert.equal(missing.ok, true);
  assert.equal(missing.attempts, 1, 'a first-attempt success reports one attempt');
  assert.ok(missing.usage === null || missing.usage === undefined || missing.usage.unknown === true,
    `missing preflight usage must stay unknown/null, not zero: ${JSON.stringify(missing.usage)}`);
  assert.equal(missing.usage && typeof missing.usage === 'object' && Number.isFinite(missing.usage.input), false,
    'missing preflight usage must not fabricate numeric token fields');
});

test('A5/A8: producer modelCalls and usage include every preflight and session attempt including voided retries', async (t) => {
  const producer = await import(path.join(PRODUCER));
  const pairingRow = (side, label, overrides = {}) => ({
    label,
    side,
    ok: true,
    correct: true,
    taskReadsComplete: true,
    taskReadsStarted: 3,
    exercised: side === 'candidate',
    usedCandidate: false,
    attributionComplete: true,
    usageComplete: true,
    failures: 0,
    failedTurns: 0,
    toolFailures: 0,
    turns: side === 'baseline' ? 4 : 2,
    toolCalls: side === 'baseline' ? 2 : 1,
    toolNames: ['read'],
    tokens: side === 'baseline' ? 240 : 120,
    inputTokens: side === 'baseline' ? 200 : 100,
    outputTokens: side === 'baseline' ? 40 : 20,
    cacheReadTokens: 0,
    durationMs: 10,
    readResultCount: side === 'candidate' ? 1 : 0,
    readResultCharacters: side === 'candidate' ? 100 : 0,
    retryableTransportFailure: false,
    answeredWithoutTaskReads: false,
    assistantCharacters: 10,
    ...overrides,
  });
  const home = await tempDir(t, 'producer-usage-attempts');
  let preflightAttempts = 0;
  let retriedCandidate = false;
  const result = await producer.produceTaskBenefit({
    home,
    taskId: 'synthetic-eval-usage-attempts',
    task: { id: 'read-sentinel', prompt: 'read a.json and report the sentinel value', expect: 'sentinel-a' },
    candidateHost: 'return { name: "synthetic-usage-policy", apply() {} };',
    improvement: 'context-policy',
    runs: 3,
    concurrency: 2,
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    model: 'scripted-pilot',
    cli: path.join(home, 'missing-dsh'),
    preflightRunner: async () => {
      preflightAttempts += 1;
      if (preflightAttempts === 1) {
        return { ok: false, reason: 'model-process-failed', usage: { input: 10, output: 2, cache: { read: 0 } }, wallMs: 1 };
      }
      return { ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS', usage: { input: 100, output: 20, cache: { read: 0 } }, wallMs: 1 };
    },
    sessionRunner: async (side, label) => {
      if (side === 'candidate' && label === 'candidate-1' && !retriedCandidate) {
        retriedCandidate = true;
        return pairingRow(side, label, {
          ok: false,
          exercised: true,
          turns: 1,
          toolCalls: 0,
          toolNames: [],
          tokens: 50,
          inputTokens: 40,
          outputTokens: 10,
          cacheReadTokens: 0,
          usageComplete: true,
          attributionComplete: true,
          taskReadsComplete: true,
          toolFailures: 0,
          retryableTransportFailure: true,
          readResultCount: 0,
          readResultCharacters: 0,
          durationMs: 5,
        });
      }
      return pairingRow(side, label);
    },
  });
  assert.equal(result.ok, true, `stub run must still succeed after a voided transport retry: ${JSON.stringify(result.report?.admission)}`);
  assert.equal(result.artifact.complete, true);
  assert.equal(preflightAttempts, 2, 'the pilot isolation preflight must have retried once');
  const report = result.report;
  assert.equal(report.modelCalls.preflight, 2, `modelCalls.preflight must count both preflight attempts (got ${JSON.stringify(report.modelCalls)})`);
  assert.equal(report.modelCalls.attempts, 7, `modelCalls.attempts must count all six sessions plus the voided retry (got ${JSON.stringify(report.modelCalls)})`);
  assert.equal(report.modelCalls.total, 9, `modelCalls.total must be preflight attempts plus all session attempts (got ${JSON.stringify(report.modelCalls)})`);

  const usage = report.usage;
  assert.ok(usage && typeof usage === 'object', 'run report must expose measured usage');
  assert.ok(usage.preflight && typeof usage.preflight === 'object', `usage.preflight must be reported (got ${JSON.stringify(usage)})`);
  assert.ok(usage.attempts && typeof usage.attempts === 'object', `usage.attempts must be reported (got ${JSON.stringify(usage)})`);
  assert.ok(usage.total && typeof usage.total === 'object', `usage.total must be reported (got ${JSON.stringify(usage)})`);
  const assertSummary = (summary, expected, label) => {
    assert.equal(summary.attempts, expected.attempts, `${label}.attempts must count every attempt`);
    assert.equal(summary.inputTokens, expected.inputTokens, `${label}.inputTokens must be the measured sum`);
    assert.equal(summary.outputTokens, expected.outputTokens, `${label}.outputTokens must be the measured sum`);
    assert.equal(summary.cacheReadTokens, expected.cacheReadTokens, `${label}.cacheReadTokens must be the measured sum`);
    assert.equal(summary.tokens, expected.tokens, `${label}.tokens must include input + output + cache.read`);
    const complete = summary.complete === true || usage.complete === true;
    assert.equal(complete, true, `${label} must report complete:true for fully measured usage`);
  };
  assertSummary(usage.preflight, { attempts: 2, inputTokens: 110, outputTokens: 22, cacheReadTokens: 0, tokens: 132 }, 'usage.preflight');
  assertSummary(usage.attempts, { attempts: 7, inputTokens: 940, outputTokens: 190, cacheReadTokens: 0, tokens: 1130 }, 'usage.attempts');
  assertSummary(usage.total, { attempts: 9, inputTokens: 1050, outputTokens: 212, cacheReadTokens: 0, tokens: 1262 }, 'usage.total');
  if (usage.baseline !== undefined) {
    assert.equal(usage.baseline.sessions, 3, 'existing usage.baseline must remain the retained baseline sessions');
    assert.equal(usage.baseline.tokens, 720, 'existing usage.baseline tokens must remain the retained baseline sum');
  }
  if (usage.candidate !== undefined) {
    assert.equal(usage.candidate.sessions, 3, 'existing usage.candidate must remain the retained candidate sessions');
    assert.equal(usage.candidate.tokens, 360, 'existing usage.candidate tokens must remain the retained candidate sum');
  }

  const incompleteHome = await tempDir(t, 'producer-usage-incomplete');
  const incomplete = await producer.produceTaskBenefit({
    home: incompleteHome,
    taskId: 'synthetic-eval-usage-incomplete',
    task: { id: 'read-sentinel', prompt: 'read a.json and report the sentinel value', expect: 'sentinel-a' },
    candidateHost: 'return { name: "synthetic-usage-policy", apply() {} };',
    improvement: 'context-policy',
    runs: 3,
    concurrency: 2,
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    model: 'scripted-pilot',
    cli: path.join(incompleteHome, 'missing-dsh'),
    preflightRunner: async () => ({ ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS', wallMs: 1 }),
    sessionRunner: async (side, label) => pairingRow(side, label),
  });
  const incompleteUsage = incomplete.report.usage;
  assert.ok(incompleteUsage && typeof incompleteUsage === 'object', 'incomplete run must still expose usage summaries');
  const flaggedIncomplete = [incompleteUsage, incompleteUsage.preflight, incompleteUsage.attempts, incompleteUsage.total]
    .some((entry) => entry && entry.complete === false);
  assert.equal(flaggedIncomplete, true, `missing preflight usage must mark usage complete:false (got ${JSON.stringify(incompleteUsage)})`);
  if (incompleteUsage.preflight && typeof incompleteUsage.preflight === 'object') {
    assert.notEqual(incompleteUsage.preflight.complete, true, 'preflight usage without a bill must not be marked complete');
    const fabricatedZero = incompleteUsage.preflight.tokens === 0
      && incompleteUsage.preflight.inputTokens === 0
      && incompleteUsage.preflight.outputTokens === 0;
    assert.equal(fabricatedZero, false, `missing preflight usage must not be reported as measured zero (got ${JSON.stringify(incompleteUsage.preflight)})`);
  }
});

test('A6/A7: validate accepts a bound complete artifact, rejects every binding/benefit defect and shares the Desktop rules', async (t) => {
  assert.ok(existsSync(CLI), 'evaluation/cli.mjs must exist');
  const ws = await prepareWorkspace(t, 'line');
  const fakeDesktop = await makeFakeDesktop(t, ws.root);
  const opencode = await makeFakeOpencode(t, ws.root);
  const env = cliEnvironment({ pathDir: opencode.dir, home: ws.fakeHome });

  const task = normalizeTask({
    id: ws.task.id,
    prompt: ws.task.prompt,
    expect: ws.task.expect,
    answers: ws.task.answers,
    reads: ws.task.reads,
    mode: ws.task.mode,
  });
  const candidateHost = ws.plan.composition.code.host;
  const runs = ws.binding.runs ?? ws.plan.verification.task.runs ?? 3;
  const improvement = ws.plan.proposal.improvement ?? 'context-policy';
  const row = (side, turns, toolCalls) => ({
    label: `${side}-1`, side, correct: true, exercised: side === 'candidate', usedCandidate: false,
    failures: 0, turns, toolCalls, toolNames: ['read'], tokens: 120, inputTokens: 100, outputTokens: 20,
    cacheReadTokens: 0, durationMs: 10, readResultCount: side === 'candidate' ? 1 : 0,
    readResultCharacters: side === 'candidate' ? 100 : 0,
  });
  const build = (taskId = TASK_ID) => buildTaskBenefitArtifact({
    taskId,
    task,
    candidateHost,
    model: 'opencode-go/deepseek-v4.1-flash',
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    runs,
    baseline: Array.from({ length: runs }, () => row('baseline', 4, 2)),
    candidate: Array.from({ length: runs }, () => row('candidate', 2, 1)),
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: runs },
  });
  const valid = build();
  const artifactFile = path.join(ws.work, 'artifact.json');
  await fs.writeFile(artifactFile, `${JSON.stringify(valid, null, 2)}\n`);
  const filesBefore = await listFiles(ws.work);
  const beforeFiles = new Map(await Promise.all(filesBefore.map(async (file) => [file, hashBytes(await fs.readFile(file))])));

  const accepted = runCli(['validate', '--workspace', ws.work, '--artifact', artifactFile, '--binary', fakeDesktop.binary], { env });
  assert.equal(accepted.status, 0, `validate must accept the bound complete artifact\nstdout: ${accepted.stdout}\nstderr: ${accepted.stderr}`);
  assert.equal(existsSync(opencode.marker), false, 'validate must be model-free');
  assertZeroModelCalls(accepted, 'validate');
  const report = parseJsonOutput(accepted, 'validate');
  assert.equal(report.ok, true, 'validate success report ok');
  assert.equal(truthyStage(report.binding), true, 'validate must report binding ok');
  assert.equal(truthyStage(report.kernel), true, 'validate must report kernel ok');
  assert.equal(truthyStage(report.benefit), true, 'validate must report benefit ok');
  const filesAfter = await listFiles(ws.work);
  const afterFiles = new Map(await Promise.all(filesAfter.map(async (file) => [file, hashBytes(await fs.readFile(file))])));
  assert.deepEqual([...afterFiles.entries()].sort(), [...beforeFiles.entries()].sort(), 'validate must not write into the workspace');

  const mutations = [
    ['wrong candidate host', (copy) => { copy.candidateHostSha256 = 'd'.repeat(64); }],
    ['wrong taskId', (copy) => { copy.taskId = 'desktop-task-other'; }],
    ['wrong task id', (copy) => { copy.task.id = 'other-task-id'; }],
    ['wrong prompt digest', (copy) => { copy.task.promptSha256 = '0'.repeat(64); }],
    ['wrong expect digest', (copy) => { copy.task.expectSha256 = '1'.repeat(64); }],
    ['wrong answers digest', (copy) => { copy.task.answersSha256 = '2'.repeat(64); }],
    ['wrong runs', (copy) => { copy.runs = { baseline: runs + 1, candidate: runs + 1 }; }],
    ['wrong mode', (copy) => { copy.task.mode = 'repair'; }],
    ['wrong host applicability', (copy) => { copy.host = { ...copy.host, dsh: '9.9.9-test' }; }],
    ['incomplete run', (copy) => { copy.complete = false; }],
    ['no benefit', (copy) => {
      copy.candidate = { ...copy.candidate, turns: copy.baseline.turns, toolCalls: copy.baseline.toolCalls };
      for (const rowEntry of copy.rounds?.candidate ?? []) {
        const base = (copy.rounds?.baseline ?? []).find((entry) => entry.round === rowEntry.round);
        if (base) { rowEntry.turns = base.turns; rowEntry.toolCalls = base.toolCalls; }
      }
    }],
  ];
  for (const [label, mutate] of mutations) {
    const copy = structuredClone(valid);
    mutate(copy);
    const badFile = path.join(ws.work, `bad-${sha256(label).slice(0, 8)}.json`);
    await fs.writeFile(badFile, `${JSON.stringify(copy, null, 2)}\n`);
    const result = runCli(['validate', '--workspace', ws.work, '--artifact', badFile, '--binary', fakeDesktop.binary], { env });
    assert.notEqual(result.status, 0, `validate must reject ${label}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    await fs.rm(badFile, { force: true });
  }
  const missingArtifact = runCli(['validate', '--workspace', ws.work, '--artifact', path.join(ws.work, 'does-not-exist.json'),
    '--binary', fakeDesktop.binary], { env });
  assert.notEqual(missingArtifact.status, 0, 'validate must reject a missing artifact');
  assert.equal(existsSync(opencode.marker), false, 'negative validation paths must not call the model');

  // Desktop host and validate must share one binding implementation instead of
  // drifting into two rule sets.
  const evidenceModule = path.join(ROOT, 'lib', 'desktop-task-evidence.js');
  assert.ok(existsSync(evidenceModule), 'lib/desktop-task-evidence.js must be the shared Desktop/CLI binding validator');
  const hostSource = readFileSync(path.join(ROOT, 'lib', 'desktop-task-host.js'), 'utf8');
  assert.match(hostSource, /desktop-task-evidence\.js/, 'desktop-task-host must import the shared evidence binding');
  const evaluationFiles = await listFiles(EVALUATION_DIR);
  const evaluationSources = await Promise.all(evaluationFiles
    .filter((file) => file.endsWith('.mjs') || file.endsWith('.js'))
    .map(async (file) => [file, await fs.readFile(file, 'utf8')]));
  assert.ok(evaluationSources.some(([, source]) => /desktop-task-evidence\.js/.test(source)),
    'the evaluation validate path must use the same desktop-task-evidence binding implementation as the Desktop host');

  // A7: the eight unconditional gates and conditional gates keep their exact
  // names and still reject negatives; legacy/self-reported evidence never
  // becomes promotable evidence.
  const positive = taskExperiment({ benefit: true });
  const gates = promotionGates(positive);
  for (const name of ['realBenefit', 'measuredEvidence', 'repeatable', 'regressionTest', 'reversible', 'cleanupEvidence', 'noOrphans', 'runtimeRecovered']) {
    assert.equal(gates[name], true, `gate ${name} must stay present and true for complete verified evidence`);
  }
  assert.equal(gates.workflowBenefit, true);
  assert.equal(gates.taskBenefit, true);
  assert.equal(Object.hasOwn(gates, 'qualityControl'), false, 'efficiency evidence must not gain the ninth qualityControl gate');
  assert.equal(gates.eligible, true);
  const legacy = {
    proposal: { target: 'tool:read', strategy: 'self report' },
    latestObservation: {
      solvesProblem: true, beforeMetrics: { tokens: 100 }, afterMetrics: { tokens: 90 },
      observationWindow: '1h', sampleCount: 3, repeatable: true, regressionPassed: true,
      reversible: true, cleanupEvidence: 'runtime restored', orphanResources: ['none'],
      runtimeRecovered: true, metrics: { tokens: 1 }, benefitEvidence: 'error count fell',
    },
    runtimeRecovered: true,
  };
  assert.equal(promotionGates(legacy).eligible, false, 'legacy self-report must not satisfy gates');
  const forged = {
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: taskObservation(positive.validation.artifact, { taskBenefitVerified: false }),
    runtimeRecovered: true,
  };
  assert.equal(promotionGates(forged).eligible, false, 'forged taskBenefit without the kernel marker must not satisfy gates');
  const { validation } = makeTaskArtifact({ benefit: false });
  const negative = validateTaskBenefit(validation.artifact, {
    hostSha256: sha256(CANDIDATE_HOST),
    taskId: 'task-scope',
    improvement: 'context-policy',
    applicability: HOST_VERSIONS,
  });
  assert.equal(negative.benefit, false, 'a no-benefit artifact stays false');
  const repairPositive = taskExperiment({ benefit: true, mode: 'repair' });
  assert.equal(repairPositive.latestObservation.taskBenefit.qualityBenefit, true, 'repair fixture must carry the qualityBenefit marker');
  const repairGates = promotionGates(repairPositive);
  assert.equal(Object.hasOwn(repairGates, 'qualityControl'), true, 'qualityControl must appear for repair evidence carrying qualityBenefit');
  assert.equal(repairGates.qualityControl, false, 'without a workload probe qualityControl is false, not relaxed');
  assert.equal(repairGates.eligible, false, 'qualityBenefit alone must not bypass the qualityControl gate');
});

const PROBE_HOST = Object.freeze({ dsh: '0.2.2-rc.3', cordis: '4.1.0' });

function workflowProbeFixture() {
  const scenario = normalizeProbeScenario({
    kind: 'workflow',
    id: 'scope-workflow-scenario',
    repetitions: 5,
    steps: [
      { name: 'read', role: 'target', arguments: { file_path: 'a.json', offset: 1, limit: 1 }, expected: '{"sentinel":"SCOPE-WORKFLOW-RAW-EXPECT"}' },
      { name: 'read', role: 'control', arguments: { file_path: 'control.json', offset: 1, limit: 1 }, expected: '{"sentinel":"control"}' },
    ],
  });
  const samples = (targetSucceeds) => {
    const rows = [];
    for (let repetition = 0; repetition < scenario.repetitions; repetition += 1) {
      scenario.steps.forEach((step, index) => {
        const fails = step.role === 'target' && !targetSucceeds;
        rows.push({
          index,
          repetition,
          step: step.name,
          role: step.role,
          expectedDigest: step.expectedDigest,
          valueDigest: fails ? `sha256:${'0'.repeat(64)}` : step.expectedDigest,
          isError: fails,
          code: fails ? 'E_EVOLUTION_PROBE_INCORRECT' : null,
          outputBytes: 128,
          durationMs: 10,
        });
      });
    }
    return rows;
  };
  const baselineSamples = samples(false);
  const candidateSamples = samples(true);
  const comparison = compareWorkflowProbeRuns(
    { samples: baselineSamples },
    { samples: candidateSamples, reference: { samples: baselineSamples } },
    scenario,
  );
  const scenarioDigest = 'c'.repeat(64);
  const probe = {
    scenario,
    scenarioDigest,
    versions: { dsh: PROBE_HOST.dsh, cordis: PROBE_HOST.cordis },
    baseline: { samples: baselineSamples },
    candidate: { samples: candidateSamples, reference: { samples: baselineSamples } },
    comparison,
  };
  const observation = {
    solvesProblem: true,
    probeDerived: true,
    beforeMetrics: comparison.beforeMetrics,
    afterMetrics: comparison.afterMetrics,
    observationWindow: `probe:${scenario.id}`,
    sampleCount: baselineSamples.length + candidateSamples.length,
    repeatable: true,
    regressionPassed: false,
    reversible: true,
    cleanupEvidence: 'disposed',
    orphanResources: ['none'],
    probe,
    ...deriveProbeObservation(probe),
  };
  return { scenario, scenarioDigest, comparison, observation };
}

function toolProbeObservation() {
  const comparison = {
    benefit: true,
    benefitKind: 'tool-improvement',
    workflowBenefit: false,
    regression: false,
    controlStable: true,
    repeatable: true,
    targetImproved: 1,
    measurementInvalid: false,
    transportFailed: false,
    unmeasured: false,
    before: { executions: 2, successes: 1, errors: 1, successRate: 0.5 },
    after: { executions: 2, successes: 2, errors: 0, successRate: 1 },
    beforeMetrics: { successRate: 0.5, errorCount: 1 },
    afterMetrics: { successRate: 1, errorCount: 0 },
    reasons: [],
    steps: [],
  };
  return {
    solvesProblem: true,
    probeDerived: true,
    beforeMetrics: { successRate: 0.5, errorCount: 1 },
    afterMetrics: { successRate: 1, errorCount: 0 },
    observationWindow: 'probe:scope-tool',
    sampleCount: 2,
    repeatable: true,
    regressionPassed: true,
    reversible: true,
    cleanupEvidence: 'disposed',
    orphanResources: ['none'],
    probe: {
      scenario: { id: 'scope-tool-scenario' },
      scenarioDigest: 'd'.repeat(64),
      versions: { dsh: PROBE_HOST.dsh, cordis: PROBE_HOST.cordis },
      comparison,
    },
  };
}

test('A9/A7: kernel derives evidenceScope from verified task-coupled, workflow probe and tool probe with fixed limits', () => {
  const task = taskExperiment({ benefit: true });
  const taskDecision = classifyExperimentDecision(task, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.equal(taskDecision.kind, 'benefit');
  assert.ok(taskDecision.evidenceScope && typeof taskDecision.evidenceScope === 'object', 'verified task-coupled evidence must derive evidenceScope');
  const taskScope = taskDecision.evidenceScope;
  assert.equal(taskScope.version, 1);
  assert.equal(taskScope.kind, 'task-coupled');
  assert.equal(taskScope.taskId, 'task-scope');
  assert.equal(taskScope.task.id, 'scope-task');
  assert.equal(taskScope.task.mode, 'efficiency');
  assert.equal(taskScope.task.promptSha256, task.validation.artifact.task.promptSha256);
  assert.equal(taskScope.task.expectSha256, task.validation.artifact.task.expectSha256);
  assert.equal(taskScope.task.answersSha256, task.validation.artifact.task.answersSha256);
  assert.equal(taskScope.improvement, 'context-policy');
  assert.equal(taskScope.model, 'opencode-go/deepseek-v4.1-flash');
  assert.deepEqual(taskScope.host, HOST_VERSIONS);
  assert.deepEqual(taskScope.runs, { baseline: 3, candidate: 3 });
  assert.deepEqual(taskScope.sessions, { baseline: 3, candidate: 3 });
  assert.equal(taskScope.candidateHostSha256, task.validation.artifact.candidateHostSha256);
  assert.equal(taskScope.benefit, true);
  assert.equal(taskScope.regression, false);
  assert.equal(taskScope.proven, true);
  assert.equal(taskScope.outcome, 'benefit');
  assertFixedBoundary(taskScope.boundary);
  const taskScopeJson = JSON.stringify(taskScope);
  for (const raw of [RAW_PROMPT, RAW_EXPECT, RAW_ANSWER]) {
    assert.equal(taskScopeJson.includes(raw), false, `evidenceScope must not contain raw task text (${raw})`);
  }

  const workflow = workflowProbeFixture();
  const workflowDecision = classifyExperimentDecision({ proposal: { target: 'tool:read', strategy: 'workflow' }, latestObservation: workflow.observation, runtimeRecovered: true }, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.ok(workflowDecision.evidenceScope && typeof workflowDecision.evidenceScope === 'object', 'verified workflow probe must derive evidenceScope');
  const workflowScope = workflowDecision.evidenceScope;
  assert.equal(workflowScope.version, 1);
  assert.equal(workflowScope.kind, 'comparative-workload');
  assert.equal(workflowScope.scenarioId, workflow.scenario.id);
  assert.equal(workflowScope.scenarioDigest, workflow.scenarioDigest);
  assert.deepEqual(workflowScope.versions, { dsh: PROBE_HOST.dsh, cordis: PROBE_HOST.cordis });
  assert.match(String(workflowScope.benefitKind), /workflow/);
  assert.ok(workflowScope.sampleDigest, 'workflow evidenceScope must carry sampleDigest');
  assert.ok(workflowScope.workload && typeof workflowScope.workload === 'object', 'workflow evidenceScope must describe the bounded workload');
  assert.equal(JSON.stringify(workflowScope).includes('SCOPE-WORKFLOW-RAW-EXPECT'), false, 'workflow scope must stay digest-only');
  assert.equal(workflowScope.proven, workflowDecision.kind === 'benefit');
  assert.equal(workflowScope.outcome, workflowDecision.kind);
  assertFixedBoundary(workflowScope.boundary);
  // A workflow claim still requires task-coupled evidence for eligibility; the
  // scope describes the verified source without changing gate eligibility.
  assert.equal(promotionGates({ proposal: { benefitModel: { kind: 'workflow' } }, latestObservation: workflow.observation, runtimeRecovered: true }).eligible, false);

  const toolObservation = toolProbeObservation();
  const toolDecision = classifyExperimentDecision({ proposal: { target: 'tool:read', strategy: 'tool probe' }, latestObservation: toolObservation, runtimeRecovered: true }, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.equal(toolDecision.kind, 'benefit');
  assert.ok(toolDecision.evidenceScope && typeof toolDecision.evidenceScope === 'object', 'verified tool probe must derive evidenceScope');
  const toolScope = toolDecision.evidenceScope;
  assert.equal(toolScope.version, 1);
  assert.equal(toolScope.kind, 'probe-derived');
  assert.ok(toolScope.workload === undefined || toolScope.workload === null, 'tool-level probe scope must not claim a workload');
  assert.equal(toolScope.proven, true);
  assert.equal(toolScope.outcome, 'benefit');
  assertFixedBoundary(toolScope.boundary, { toolOnly: true });
});

test('A9: unverified, capability and self-reported evidence derives no evidenceScope and stays insufficient-evidence', () => {
  const legacy = {
    proposal: { target: 'tool:read', strategy: 'self report' },
    latestObservation: {
      solvesProblem: true, beforeMetrics: { tokens: 100 }, afterMetrics: { tokens: 90 },
      observationWindow: '1h', sampleCount: 3, repeatable: true, regressionPassed: true,
      reversible: true, cleanupEvidence: 'runtime restored', orphanResources: ['none'],
      runtimeRecovered: true, metrics: { tokens: 1 }, benefitEvidence: 'error count fell',
    },
    runtimeRecovered: true,
  };
  const decision = classifyExperimentDecision(legacy, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.equal(decision.kind, 'insufficient-evidence');
  assert.equal(Object.hasOwn(decision, 'evidenceScope') ? decision.evidenceScope : undefined, undefined,
    'legacy self-report must not derive evidenceScope');

  const forged = {
    proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    latestObservation: taskObservation(taskExperiment().validation.artifact, { taskBenefitVerified: false, evidenceKind: 'task-coupled' }),
    runtimeRecovered: true,
  };
  const forgedDecision = classifyExperimentDecision(forged, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.equal(forgedDecision.kind, 'insufficient-evidence');
  assert.equal(forgedDecision.evidenceScope, undefined, 'unverified taskBenefit must not derive evidenceScope');

  const capability = {
    proposal: { target: 'tool:read', strategy: 'capability self test' },
    latestObservation: {
      solvesProblem: true, evidenceKind: 'capability-self-test', beforeMetrics: { tokens: 100 },
      afterMetrics: { tokens: 90 }, observationWindow: 'capability samples only', sampleCount: 2,
      repeatable: false, regressionPassed: true, reversible: true, cleanupEvidence: 'disposed',
      orphanResources: ['none'], runtimeRecovered: true,
    },
    runtimeRecovered: true,
  };
  const capabilityDecision = classifyExperimentDecision(capability, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.equal(capabilityDecision.kind, 'insufficient-evidence');
  assert.equal(capabilityDecision.evidenceScope, undefined, 'capability self-report must not derive evidenceScope');
  // An incomplete/negative validated task artifact still describes its verified
  // source, but proven must follow the decision verdict.
  const negative = taskExperiment({ benefit: false });
  const negativeObservation = taskObservation(negative.validation.artifact, { solvesProblem: false });
  const negativeDecision = classifyExperimentDecision({ proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } }, latestObservation: negativeObservation, runtimeRecovered: true }, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.notEqual(negativeDecision.kind, 'benefit');
  if (negativeDecision.evidenceScope !== undefined) {
    assert.equal(negativeDecision.evidenceScope.proven, false, 'proven must only be true for benefit');
    assert.equal(negativeDecision.evidenceScope.outcome, negativeDecision.kind);
  }
});

test('A10: archive renders Evidence scope only when present and keeps no-scope/no-decision bytes unchanged', () => {
  const task = taskExperiment({ benefit: true });
  const scopedDecision = classifyExperimentDecision(task, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.ok(scopedDecision.evidenceScope);
  const args = {
    id: 'exp-scope-archive',
    state: 'stable',
    reason: 'stable-commit',
    proposal: {
      owner: 'scope-owner', createdAt: '2026-01-01T00:00:00.000Z', why: 'why',
      target: 'plugin:scope', impactScope: ['acp'], successMetrics: ['turns'],
    },
    pluginId: 'none',
    packageId: 'none',
    observations: [{ id: 'obs-1' }],
    latestMeasurement: { at: '2026-01-01T00:00:01.000Z' },
    recoveryProof: { status: 'recovered' },
    recovered: true,
    failure: null,
    memorySignature: 'scope-memory-signature',
    duplicateCount: 1,
    retention: 200,
    canary: null,
  };
  const unscopedDecision = structuredClone(scopedDecision);
  delete unscopedDecision.evidenceScope;
  const plainDecisionArchive = renderExperimentArchive({ ...args, decision: unscopedDecision });
  const noDecisionArchive = renderExperimentArchive({ ...args, decision: null });
  const scopedArchive = renderExperimentArchive({ ...args, decision: scopedDecision });

  assert.equal(plainDecisionArchive.includes('## Evidence scope'), false, 'a decision without evidenceScope must not render the section');
  assert.equal(plainDecisionArchive.includes('evidenceScope'), false, 'a decision without evidenceScope must not render any evidenceScope field');
  assert.equal(noDecisionArchive.includes('## Evidence scope'), false);
  assert.equal(noDecisionArchive.includes('## Decision'), false, 'no decision must keep the historical archive bytes');
  assert.match(scopedArchive, /## Evidence scope/);
  const ordered = scopedArchive.match(/\n## Decision\n```json\n([\s\S]*?)\n```\n\n## Evidence scope\n```json\n([\s\S]*?)\n```/);
  assert.ok(ordered, 'the Decision block must precede the appended Evidence scope fenced JSON block');
  const renderedDecision = JSON.parse(ordered[1]);
  assert.deepEqual(renderedDecision.evidenceScope, scopedDecision.evidenceScope, 'rendered decision must retain evidenceScope');
  const renderedScope = JSON.parse(ordered[2]);
  assert.deepEqual(renderedScope, scopedDecision.evidenceScope, 'rendered scope must equal the decision scope');

  // Removing the one appended section removes only that section; the Decision
  // block (including evidenceScope) remains intact and the removal is reversible.
  const withoutScopeSection = scopedArchive.replace(/\n\n## Evidence scope\n```json\n[\s\S]*?\n```/, '');
  assert.equal(withoutScopeSection.includes('## Evidence scope'), false, 'removing the section removes its heading');
  assert.ok(withoutScopeSection.includes('## Decision'), 'removing the section keeps the Decision block');
  const decisionWithoutScope = withoutScopeSection.match(/\n## Decision\n```json\n([\s\S]*?)\n```/);
  assert.ok(decisionWithoutScope, 'the Decision block remains a fenced JSON block after removal');
  assert.deepEqual(JSON.parse(decisionWithoutScope[1]).evidenceScope, scopedDecision.evidenceScope,
    'the Decision JSON still retains evidenceScope after removing the standalone section');
  const appendedSection = scopedArchive.match(/\n\n## Evidence scope\n```json\n[\s\S]*?\n```/);
  assert.ok(appendedSection, 'the appended Evidence scope section must exist');
  const matchIndex = appendedSection.index;
  assert.equal(withoutScopeSection.slice(0, matchIndex) + appendedSection[0] + withoutScopeSection.slice(matchIndex), scopedArchive,
    'the inserted Evidence scope section is the only byte difference between scoped and section-removed archives');
  const reconstructed = scopedArchive.slice(0, matchIndex) + scopedArchive.slice(matchIndex + appendedSection[0].length);
  assert.equal(reconstructed, withoutScopeSection,
    'removing the matched Evidence scope section is exactly reversible at its original position');
  assert.equal(renderExperimentArchive({ ...args, decision: scopedDecision }), scopedArchive, 'rendering is deterministic');
  assert.equal(renderExperimentArchive({ ...args, decision: null }), noDecisionArchive, 'no-decision rendering is deterministic');
});

test('A10: evidenceScope survives snapshot, hydrate, merge, replay and sidecar without touching strict domain storage', async (t) => {
  const task = taskExperiment({ benefit: true });
  const scopedDecision = classifyExperimentDecision(task, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.ok(scopedDecision.evidenceScope);
  const observation = task.latestObservation;
  const snapshot = snapshotEvidenceFromRecord({
    id: 'exp-scope-persist', proposal: { target: 'plugin:scope', owner: 'owner' },
    latestObservation: observation, observations: [observation], decision: scopedDecision,
  });
  assert.deepEqual(snapshot.decision.evidenceScope, scopedDecision.evidenceScope, 'snapshot must retain decision scope');
  assert.equal(Object.hasOwn(snapshot, 'evidenceScope'), false, 'scope must stay on decision, not a new top-level schema field');
  const hydrated = hydrateRecordFromSnapshot({ id: 'exp-scope-persist' }, snapshot);
  assert.deepEqual(hydrated.decision.evidenceScope, scopedDecision.evidenceScope, 'hydration must retain decision scope');

  const merged = mergeEvidenceSources([
    { source: 'sidecar', decision: scopedDecision, observations: [observation] },
    { source: 'archive-md', observations: [] },
  ]);
  assert.deepEqual(merged.decision.evidenceScope, scopedDecision.evidenceScope, 'mergeEvidenceSources must retain decision scope');
  assert.equal(Object.hasOwn(merged, 'evidenceScope'), false);
  const legacyMerged = mergeEvidenceSources([{ source: 'sidecar', observations: [{ id: 'old' }] }]);
  assert.equal(Object.hasOwn(legacyMerged, 'decision'), false, 'old snapshots without a decision keep no decision key');
  const legacySnapshot = snapshotEvidenceFromRecord({ observations: [{ id: 'old' }] });
  assert.equal(Object.hasOwn(legacySnapshot, 'decision'), false, 'legacy snapshot bytes must not gain a decision field');

  const root = await tempDir(t, 'replay-scope');
  const archiveDir = path.join(root, 'archive');
  const experimentId = 'exp-scope-replay';
  const sidecar = {
    version: 1,
    source: 'sidecar',
    capturedAt: '2026-01-01T00:00:00.000Z',
    proposal: { owner: 'owner', createdAt: '2026-01-01T00:00:00.000Z', why: 'why', target: 'plugin:scope', impactScope: ['acp'], successMetrics: ['turns'] },
    latestObservation: observation,
    observations: [observation],
    cleanupProof: { status: 'ok' },
    recoveryProof: { status: 'recovered' },
    runtimeRecovered: true,
    durable: null,
    canary: null,
    ownerId: 'owner',
    decision: scopedDecision,
  };
  await persistEvidenceSnapshot(archiveDir, experimentId, sidecar);
  await replayExperimentEvidence({ archiveDir, eventBridgePath: path.join(root, 'missing-events.jsonl'), eventBridgeKey: 'e'.repeat(64) }, experimentId);
  const replayedArchive = await fs.readFile(path.join(archiveDir, `${experimentId}.md`), 'utf8');
  assert.match(replayedArchive, /## Evidence scope/, 'replayed archive must render the preserved scope');
  const replayedBlock = replayedArchive.match(/\n## Evidence scope\n```json\n([\s\S]*?)\n```/);
  assert.ok(replayedBlock);
  assert.deepEqual(JSON.parse(replayedBlock[1]), scopedDecision.evidenceScope);
  const replayedSidecar = JSON.parse(await fs.readFile(path.join(archiveDir, `${experimentId}.evidence.json`), 'utf8'));
  assert.deepEqual(replayedSidecar.decision.evidenceScope, scopedDecision.evidenceScope, 'replayed sidecar must retain scope');

  // The strict domain storage aggregate must not gain the field.
  const domainStorageSource = readFileSync(path.join(ROOT, 'lib', 'domain-storage.js'), 'utf8');
  assert.equal(domainStorageSource.includes('evidenceScope'), false, 'evidenceScope must not enter the strict domain-storage schema');
  const dockyardSchema = readFileSync(path.join(ROOT, 'lib', 'dockyard-domain', 'knowledge.js'), 'utf8');
  assert.equal(dockyardSchema.includes('evidenceScope'), false, 'evidenceScope must not enter the domain knowledge aggregate');
});

test('A10: stable-committed recovery and canary rollback receipt preserve evidenceScope', async (t) => {
  const task = taskExperiment({ benefit: true });
  const scopedDecision = classifyExperimentDecision(task, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.ok(scopedDecision.evidenceScope);

  const root = await scratchRoot('scope-stable');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fs.writeFile(paths.compositionPath, '[]\n');
  paths.promotionRuntime = unitPromotionRuntime();
  const experimentId = 'exp-scope-stable';
  const experiment = promotionExperiment(experimentId);
  experiment.decision = scopedDecision;
  experiment.latestObservation = task.latestObservation;
  experiment.observations = [task.latestObservation];
  await writeDurablePromotion({
    experiment,
    paths,
    packageInspection: { code: { host: HOST_CODE } },
    canaryWindow: 1,
  });
  const journal = await readJournal(paths);
  journal.phase = 'stable-committed';
  journal.stableCommittedAt = '2026-01-02T00:00:00.000Z';
  journal.canary = {
    promotionTimestamp: '2026-01-02T00:00:00.000Z',
    healthObservationWindow: 1,
    startupVerified: true,
    observations: [{
      at: '2026-01-02T00:00:01.000Z', barrierId: 'startup:owner', startupVerified: true,
      componentHealth: 'active', dependenciesPresent: true, metricRegression: false, metrics: {}, evidence: { barrier: 'startup:owner' },
    }],
  };
  await writeJournal(paths, journal);
  const recovered = await recoverInterruptedPromotion(paths);
  assert.equal(recovered.status, 'committed-cleaned', JSON.stringify(recovered));
  const sidecar = await readEvidenceSnapshot(paths.archiveDir, experimentId);
  assert.deepEqual(sidecar.decision?.evidenceScope, scopedDecision.evidenceScope,
    'stable-committed reconstruction must preserve the evidenceScope');
  const archive = await fs.readFile(path.join(paths.archiveDir, `${experimentId}.md`), 'utf8');
  assert.match(archive, /## Evidence scope/, 'rebuilt stable archive must render the scope');
  const block = archive.match(/\n## Evidence scope\n```json\n([\s\S]*?)\n```/);
  assert.ok(block);
  assert.deepEqual(JSON.parse(block[1]), scopedDecision.evidenceScope);

  // Canary regression rollback receipt: the terminal decision written before
  // rollback must still describe the verified evidence scope.
  const rollbackRoot = await scratchRoot('scope-rollback');
  t.after(() => fs.rm(rollbackRoot, { recursive: true, force: true }));
  const rollbackPaths = promotionPaths(rollbackRoot);
  await fs.writeFile(rollbackPaths.compositionPath, '[]\n');
  rollbackPaths.promotionRuntime = unitPromotionRuntime();
  const rollbackId = 'exp-scope-rollback';
  const rollbackExperiment = promotionExperiment(rollbackId);
  rollbackExperiment.decision = scopedDecision;
  rollbackExperiment.latestObservation = task.latestObservation;
  await writeDurablePromotion({
    experiment: rollbackExperiment,
    paths: rollbackPaths,
    packageInspection: { code: { host: HOST_CODE } },
    canaryWindow: 1,
  });
  const rollbackJournal = await readJournal(rollbackPaths);
  const core = new EvolutionOrchestrator(orchestratorContext(), {
    ...rollbackPaths, startupDrift: false, canaryWindow: 1, eventBridge: { emit: () => ({}) },
  });
  core.experiments.set(rollbackId, {
    id: rollbackId,
    ownerId: rollbackJournal.ownerId,
    state: 'canary-observing',
    targets: [],
    proposal: rollbackJournal.proposal,
    observations: [task.latestObservation],
    latestObservation: task.latestObservation,
    decision: scopedDecision,
    durable: rollbackJournal.durable,
    canary: rollbackJournal.canary,
    runtimeRecovered: true,
  });
  const rolled = await core.observeCanary({
    experimentId: rollbackId,
    metricRegression: true,
    barrier: { id: 'window:scope-regression', reached: true },
    startupVerified: true,
    componentHealth: 'active',
    dependenciesPresent: true,
  }, execFor());
  assert.equal(rolled.phase, 'rolled-back', JSON.stringify(rolled));
  const receipt = await readEvidenceSnapshot(rollbackPaths.archiveDir, rollbackId);
  assert.ok(receipt, 'rollback receipt must be durable');
  assert.ok(receipt.decision?.evidenceScope && typeof receipt.decision.evidenceScope === 'object',
    'rollback receipt decision must preserve the evidenceScope');
  assert.equal(receipt.decision.evidenceScope.proven, false);
  assert.equal(receipt.decision.evidenceScope.outcome, receipt.decision.kind);
  assert.equal(receipt.decision.evidenceScope.kind, 'task-coupled');
  const rollbackArchive = await fs.readFile(path.join(rollbackPaths.archiveDir, `${rollbackId}.md`), 'utf8');
  assert.match(rollbackArchive, /## Evidence scope/);
});

async function sharedFixture(t, name, { scoped = true } = {}) {
  const root = await tempDir(t, `shared-${name}`);
  const recordSuffix = sha256(name).slice(0, 12);
  const recordId = `evolution-promoted-${recordSuffix}`;
  const pluginName = `dsh-${recordId}`;
  const paths = { dataRoot: root, presetDir: root, pluginRoot: path.join(root, 'promoted') };
  const pluginDir = path.join(paths.pluginRoot, pluginName);
  await fs.mkdir(path.join(pluginDir, 'lib'), { recursive: true });
  const modulePath = path.join(pluginDir, 'lib', 'index.js');
  const source = `export const name = ${JSON.stringify(pluginName)};\nexport const inject = [];\nexport function apply() {}\n`;
  await fs.writeFile(modulePath, source);
  await fs.writeFile(path.join(pluginDir, 'package.json'), `${JSON.stringify({
    name: pluginName, version: '0.1.0', private: true, type: 'module', main: 'lib/index.js',
  }, null, 2)}\n`);
  const task = taskExperiment({ benefit: true });
  const decision = classifyExperimentDecision(task, { at: '2026-01-01T00:00:00.000Z', source: 'measure' });
  assert.ok(decision.evidenceScope);
  const host = Object.freeze({
    profile: 'desktop', dsh: '0.2.2-rc.2', cordis: '4.1.0', include: '1.1.0', node: 'v24.21.0', capturedAt: '2026-01-01T00:00:00.000Z',
  });
  const experimentId = `exp-shared-${name}`;
  const experiment = {
    id: experimentId,
    ownerId: 'desktop-owner',
    state: 'stable',
    stableCommittedAt: '2026-01-02T00:00:00.000Z',
    shareTargets: ['acp', 'web'],
    canary: {
      promotionTimestamp: '2026-01-01T23:00:00.000Z', healthObservationWindow: 2,
      startupVerified: true, observations: [{ barrierId: 'startup:desktop' }, { barrierId: 'post:desktop' }],
    },
    decision: scoped ? decision : { ...decision, evidenceScope: undefined },
    latestObservation: task.latestObservation,
    durable: {
      pluginName, pluginPath: pluginDir, moduleUrl: `file://${modulePath}`,
      rowId: recordId, promotionTimestamp: '2026-01-01T23:00:00.000Z',
    },
  };
  if (!scoped) delete experiment.decision.evidenceScope;
  const record = await buildSharedRecord({
    paths,
    experiment,
    durable: experiment.durable,
    journal: null,
    approvedProfiles: experiment.shareTargets,
    host,
    capabilities: { fiberLifecycle: true, fiberAwait: true, include: true },
    source: { stableCommittedAt: experiment.stableCommittedAt },
  });
  return { root, paths, record, experimentId, experiment, decision, host, modulePath, pluginDir };
}

test('A11: shared published record builds, validates, merges and scans optional evidenceScope without changing schema', async (t) => {
  const env = await sharedFixture(t, 'scope-record');
  assert.equal(env.record.schemaVersion, 1, 'shared record schemaVersion must stay 1');
  assert.ok(env.record.evidenceScope && typeof env.record.evidenceScope === 'object',
    'buildSharedRecord must carry the verified decision evidenceScope');
  assert.equal(env.record.evidenceScope.kind, 'task-coupled');
  assert.equal(env.record.evidenceScope.outcome, 'benefit');
  assert.equal(JSON.stringify(env.record.evidenceScope).includes(RAW_PROMPT), false, 'shared record scope must stay digest-only');
  assert.equal(validateSharedRecord(env.record, env.paths).ok, true, 'a scoped record validates');

  const legacy = structuredClone(env.record);
  delete legacy.evidenceScope;
  assert.equal(validateSharedRecord(legacy, env.paths).ok, true, 'an old record without evidenceScope remains valid');
  for (const malformed of [
    { version: 2, kind: 'task-coupled', boundary: 'x', proven: true, outcome: 'benefit' },
    'not-an-object',
    { version: 1, kind: 'task-coupled', boundary: 42, proven: 'yes', outcome: 'benefit' },
    { version: 1, kind: 'task-coupled', boundary: 'x', proven: true, outcome: 'benefit', prompt: RAW_PROMPT },
  ]) {
    const bad = structuredClone(env.record);
    bad.evidenceScope = malformed;
    assert.equal(validateSharedRecord(bad, env.paths).ok, false, `malformed evidenceScope must be rejected: ${JSON.stringify(malformed).slice(0, 120)}`);
  }

  const published = await publishSharedRecord(env.paths, env.record);
  assert.ok(['published', 'updated', 'unchanged'].includes(published.status), JSON.stringify(published));
  const incoming = structuredClone(env.record);
  delete incoming.evidenceScope;
  const republished = await publishSharedRecord(env.paths, incoming);
  assert.ok(['updated', 'unchanged'].includes(republished.status), JSON.stringify(republished));
  const index = await readSharedIndex(env.paths);
  assert.equal(index.status, 'ok');
  const landed = index.records.find((row) => row.id === env.record.id);
  assert.ok(landed, 'published record must be present');
  assert.deepEqual(landed.evidenceScope, env.record.evidenceScope,
    'republishing a record without scope must preserve the existing evidenceScope');
  assert.equal(index.index.schemaVersion, 1, 'shared index schemaVersion must stay 1');

  // scanStableShareCandidates passes the durable decision (including scope) through.
  const sidecarDir = path.join(env.paths.dataRoot, 'archive', 'experiments');
  await fs.mkdir(sidecarDir, { recursive: true });
  await fs.writeFile(path.join(sidecarDir, `${env.experimentId}.evidence.json`), `${JSON.stringify({
    version: 1,
    capturedAt: '2026-01-01T00:00:00.000Z',
    stableCommittedAt: '2026-01-02T00:00:00.000Z',
    shareTargets: ['acp'],
    durable: env.experiment.durable,
    decision: env.decision,
  }, null, 2)}\n`);
  const candidates = await scanStableShareCandidates({ ...env.paths, archiveDir: sidecarDir });
  const candidate = candidates.find((row) => row.experimentId === env.experimentId);
  assert.ok(candidate, 'stable sidecar candidate must be scanned');
  assert.deepEqual(candidate.decision?.evidenceScope, env.decision.evidenceScope,
    'scanStableShareCandidates must not drop decision evidenceScope');
});

test('A11: unified review projects bounded evidenceScope and reports a missing scope as unproven', async (t) => {
  const env = await sharedFixture(t, 'review-scope');
  const published = await publishSharedRecord(env.paths, env.record);
  assert.ok(['published', 'updated', 'unchanged'].includes(published.status));
  const sidecarDir = path.join(env.paths.dataRoot, 'archive', 'experiments');
  await fs.mkdir(sidecarDir, { recursive: true });
  const missingObservation = {
    observationWindow: 'probe:scope-tool',
    probe: { comparison: { benefitKind: 'tool-improvement', workload: null } },
  };
  const writeSidecar = async (withScope) => {
    const decision = structuredClone(env.decision);
    if (!withScope) delete decision.evidenceScope;
    const observation = withScope ? env.experiment.latestObservation : missingObservation;
    await fs.writeFile(path.join(sidecarDir, `${env.experimentId}.evidence.json`), `${JSON.stringify({
      version: 1,
      capturedAt: '2026-01-01T00:00:00.000Z',
      latestObservation: observation,
      observations: [observation],
      decision,
    }, null, 2)}\n`);
  };
  const review = (usage = null, usageStatus = 'absent') => readPublishedPluginReview({
    paths: env.paths, host: env.host, usage, usageStatus,
  });
  const findScope = (record) => {
    if (record && typeof record === 'object') {
      if (record.evidenceScope !== undefined) return record.evidenceScope;
      if (record.value && record.value.evidenceScope !== undefined) return record.value.evidenceScope;
    }
    return undefined;
  };

  await writeSidecar(true);
  const scoped = await review();
  const scopedRecord = scoped.records.find((row) => row.id === env.record.id);
  assert.ok(scopedRecord, 'review must include the record');
  const scopedProjection = findScope(scopedRecord);
  assert.ok(scopedProjection !== undefined, 'review must project the record evidenceScope');
  const scopedJson = JSON.stringify(scopedProjection);
  assert.match(scopedJson, /task-coupled/, 'the scope projection must retain its verified kind');
  assert.equal(scopedJson.includes(RAW_PROMPT), false, 'the scope projection must not read raw task text');
  assert.ok(scopedJson.length < 4000, 'the review scope projection must stay bounded');

  // Remove the record scope and the decision scope from the durable sidecar:
  // the review must honestly report the missing scope as unproven.
  const indexFile = sharingPaths(env.paths).indexPath;
  const indexDoc = JSON.parse(await fs.readFile(indexFile, 'utf8'));
  for (const row of indexDoc.plugins) if (row.id === env.record.id) delete row.evidenceScope;
  await fs.writeFile(indexFile, `${JSON.stringify(indexDoc, null, 2)}\n`);
  await writeSidecar(false);
  const unscoped = await review();
  const unscopedRecord = unscoped.records.find((row) => row.id === env.record.id);
  assert.ok(unscopedRecord, 'review must include the record without scope');
  const unscopedProjection = findScope(unscopedRecord);
  assert.ok(unscopedProjection !== undefined, 'review must explicitly report a missing evidenceScope as unproven');
  assert.equal(JSON.stringify(unscopedProjection).includes('unproven') || unscopedProjection?.outcome === 'unproven' || unscopedProjection?.proven === false,
    true, `missing scope must render unproven (got ${JSON.stringify(unscopedProjection)})`);
  assert.equal(JSON.stringify(unscopedRecord).includes(RAW_PROMPT), false);
});

test('A12: no automatic timers/model loops/delegate/confirm, host runtime isolated from evaluation, privacy and no extra approval options', async () => {
  assert.ok(existsSync(CLI), 'evaluation/cli.mjs must exist');
  const evaluationFiles = (await listFiles(EVALUATION_DIR)).filter((file) => file.endsWith('.mjs') || file.endsWith('.js'));
  assert.ok(evaluationFiles.length > 0);
  const evaluationSources = await Promise.all(evaluationFiles.map(async (file) => [file, await fs.readFile(file, 'utf8')]));
  for (const [file, source] of evaluationSources) {
    const rel = path.relative(ROOT, file);
    assert.equal(/\bsetInterval\s*\(/.test(source), false, `${rel} must not install background timers`);
    assert.equal(/\.watch\s*\(|\bwatchFile\s*\(|\bchokidar\b/.test(source), false, `${rel} must not watch files or poll`);
    assert.equal(/from ['"][^'"]*(?:desktop-task-client|desktop-task-host)[^'"]*['"]|['"`]evolution_desktop['"`]|startDesktop\s*\(|openConsole\s*\(/.test(source), false,
      `${rel} must not delegate, confirm, launch Desktop or drive the task channel`);
    assert.equal(/['"`]evolution_(?:trial|promote|canary_observe)['"`]/.test(source), false,
      `${rel} must not automatically start Trials or promotions`);
    assert.equal(/--(?:budget|max-tokens|maxTokens|token-limit|tokenLimit|confirm-budget|confirmBudget|extra-approval|extraApproval)\b/.test(source), false,
      `${rel} must not add budget preconfirmation, token hard caps or an extra approval option`);
    assert.equal(/sk-[A-Za-z0-9]{16,}|Authorization:\s*Bearer/.test(source), false, `${rel} must not embed credentials`);
  }
  const cliSource = await fs.readFile(CLI, 'utf8');
  assert.equal(/setInterval|\.watch\s*\(/.test(cliSource), false, 'CLI must be an explicit one-shot operator action');

  for (const file of ['desktop-task-host.js', 'canary-verification.js', 'promoted-consumer.js', 'registration.js', 'orchestrator.js']) {
    const source = readFileSync(path.join(ROOT, 'lib', file), 'utf8');
    assert.equal(/from ['"][^'"]*evaluation\//.test(source), false, `lib/${file} must not import the evaluation CLI`);
    assert.equal(/from ['"][^'"]*model-bridge|startModelBridge\s*\(|spawn\s*\(\s*['"]opencode['"]/.test(source), false,
      `lib/${file} must not call the model bridge or model CLI`);
    assert.equal(/dsh-evolution-evaluate|evaluation\/cli\.mjs/.test(source), false, `lib/${file} must not invoke the evaluation CLI`);
  }
  const canarySource = readFileSync(path.join(ROOT, 'lib', 'canary-verification.js'), 'utf8');
  assert.equal(/child_process|spawn|execFile/.test(canarySource), false, 'canary/post-promotion functional verification is deterministic and spawn-free');
  const hostSource = readFileSync(path.join(ROOT, 'lib', 'desktop-task-host.js'), 'utf8');
  for (const check of ['functionalCheck', 'functionalChecks', 'workload']) {
    assert.ok(hostSource.includes(check), `host replay must remain deterministic for ${check}`);
  }
  assert.equal(/evolution_promote\s*\([^)]*confirmation\s*:\s*true/.test(hostSource), false,
    'the Desktop host must never synthesize owner confirmation itself');

  // The evaluation CLI usage must not document/implement a budget or extra
  // approval step; model consumption is authorized by the user's explicit run.
  assert.equal(/confirm-budget|budget-confirm|maxTokens/i.test(cliSource), false);
  assert.equal(/不会自动运行|不自动运行|no automatic/i.test(cliSource) || /explicit/i.test(cliSource), true,
    'the CLI must make clear that evaluation only runs when explicitly invoked');
});

test('A14: version 0.8.0, lockfile/bin sync, docs and pack:check evaluation manifest assertions are updated', async () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  assert.equal(pkg.version, '0.8.0', 'package.json version must be 0.8.0');
  assert.equal(lock.version, '0.8.0', 'package-lock.json version must be 0.8.0');
  assert.equal(lock.packages?.['']?.version, '0.8.0', 'package-lock root entry version must be 0.8.0');
  assert.ok(pkg.bin?.['dsh-evolution-evaluate'], 'package.json bin must include dsh-evolution-evaluate');
  assert.equal(lock.packages?.['']?.bin?.['dsh-evolution-evaluate'], pkg.bin['dsh-evolution-evaluate'],
    'package-lock root bin must stay in sync with package.json');
  for (const [name, target] of Object.entries(pkg.bin)) {
    assert.equal(lock.packages?.['']?.bin?.[name], target, `package-lock root bin must match ${name}`);
  }
  const manifest = JSON.parse(readFileSync(MANIFEST_MODULE, 'utf8'));
  assert.equal(manifest.toolVersion, pkg.version, 'evaluation manifest must match package version 0.8.0');

  const hosts = [...new Set(String(pkg.peerDependencies?.['@deepseek-ai/dsh'] ?? '').split('||').map((value) => value.trim()).filter(Boolean))];
  assert.equal(hosts.length, 14, 'the supported host set must stay at fourteen exact hosts');
  const readme = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const compatibility = readFileSync(path.join(ROOT, 'COMPATIBILITY.md'), 'utf8');
  const changelog = readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  const release = readFileSync(path.join(ROOT, 'RELEASE.md'), 'utf8');
  assert.ok(readme.includes('`0.8.0`') || readme.includes('0.8.0'), 'README must document current version 0.8.0');
  for (const host of hosts) {
    assert.ok(readme.includes(host), `README must mention supported host ${host}`);
    assert.ok(compatibility.includes(host), `COMPATIBILITY must mention supported host ${host}`);
  }
  assert.match(readme, /plugin --profile \w+ add/, 'README install instructions');
  assert.match(readme, /dsh-evolution-doctor|doctor\.mjs/, 'README doctor instructions');
  assert.match(readme, /升级/, 'README upgrade instructions');
  assert.match(readme, /回滚/, 'README rollback instructions');
  assert.match(readme, /remove dsh-evolution/, 'README uninstall instructions');

  assert.match(readme, /dsh-evolution-evaluate/, 'README must document the evaluation CLI bin');
  assert.match(readme, /evaluation\/cli\.mjs/, 'README must document the installed direct CLI path');
  for (const subcommand of ['scenarios', 'check', 'prepare', 'run', 'validate']) {
    assert.match(readme, new RegExp(`\\b${subcommand}\\b`), `README must document evaluation subcommand ${subcommand}`);
  }
  assert.match(readme, /不会自动运行|不自动运行|no automatic|not run automatically/i,
    'README must state evolution/evaluation never runs automatically');
  assert.match(readme, /modelCalls|成本边界|cost/i, 'README must document the evaluation cost boundary');
  assert.match(readme, /隐私|privacy/i, 'README must document evaluation privacy boundaries');
  assert.match(readme, /evidenceScope|证据范围|适用范围/, 'README must document evidence scope in promotion records');
  assert.match(readme, /不声称整体|不主张整体|不声称.*生产收益|does not claim.*production/i,
    'README must state local results do not claim overall production benefit');
  assert.match(readme, /晋升后.{0,80}(不|零).{0,20}模型|model-free|无需模型|不消耗模型/i,
    'README must state post-promotion verification does not consume model calls');
  assert.match(readme, /不是宿主插件|非宿主插件|not a host plugin|不会.*宿主.*加载|not loaded as a host/i,
    'README must state the evaluation CLI is not a host runtime plugin');
  assert.match(readme, /Desktop/, 'README must describe the Desktop interaction/authority order');
  assert.match(readme, /(?:保留|keep|preserve)[\s\S]{0,160}(?:workspace|工作区)|(?:workspace|工作区)[\s\S]{0,160}(?:保留|keep|preserve)/i,
    'README must state that the prepared workspace must be retained after prepare for run/delegate');
  assert.match(readme, /(?:cwd|工作目录)[\s\S]{0,240}(?:workspace|工作区)|(?:workspace|工作区)[\s\S]{0,240}(?:cwd|工作目录)/i,
    'README must document that run sessions and Desktop delegate use the workspace as cwd so functionalChecks can read fixtures');
  assert.match(readme, /(?:run|会话|session)[\s\S]{0,200}(?:cwd|工作目录)[\s\S]{0,200}(?:workspace|工作区)|(?:workspace|工作区)[\s\S]{0,200}(?:cwd|工作目录)/i,
    'README must state that run sessions execute with the workspace as working directory');

  assert.match(changelog, /## 0\.8\.0/, 'CHANGELOG must contain a 0.8.0 entry');
  assert.ok(compatibility.includes('0.8.0'), 'COMPATIBILITY must describe 0.8.0');
  assert.ok(release.includes('0.8.0'), 'RELEASE must describe current version 0.8.0');

  const verifyPackage = readFileSync(path.join(ROOT, 'scripts', 'release', 'verify-package.mjs'), 'utf8');
  assert.match(verifyPackage, /evaluation/, 'pack:check must know about the evaluation asset directory');
  assert.match(verifyPackage, /manifest/, 'pack:check must verify the evaluation manifest');
  assert.match(verifyPackage, /toolVersion|manifest\.version|package\.json.*version/i,
    'pack:check must assert evaluation manifest version equals package.json version');
  assert.match(verifyPackage, /sha256|sha-?256|digest/i, 'pack:check must verify per-file evaluation digests');
});

test('A15: host acceptance runs the installed evaluation CLI model-free and the fourteen-host CI/release matrix is retained', async () => {
  const hostAcceptance = readFileSync(path.join(ROOT, 'scripts', 'acceptance', 'run-host-acceptance.mjs'), 'utf8');
  assert.match(hostAcceptance, /evaluation[^\n]*cli\.mjs|evaluation['"],\s*['"]cli\.mjs|dsh-evolution-evaluate/,
    'host acceptance must invoke the evaluation CLI from the installed tarball');
  assert.match(hostAcceptance, /modelCalls/, 'host acceptance must assert the model-free evaluation step reports modelCalls: 0');
  for (const word of ['scenarios', 'check', 'prepare', 'validate']) {
    assert.match(hostAcceptance, new RegExp(`\\b${word}\\b`), `host acceptance must run evaluation subcommand ${word}`);
  }
  const ci = readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const hosts = [...new Set(String(pkg.peerDependencies?.['@deepseek-ai/dsh'] ?? '').split('||').map((value) => value.trim()).filter(Boolean))];
  assert.equal(hosts.length, 14);
  for (const host of hosts) assert.ok(ci.includes(host), `ci host matrix must retain ${host}`);
  const matrixRow = ci.match(/host:\s*\[([^\]]+)\]/);
  assert.ok(matrixRow, 'ci host matrix list must remain present');
  const listed = [...matrixRow[1].matchAll(/'([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual([...listed].sort(), [...hosts].sort(), 'ci host matrix must declare all fourteen supported hosts');
  const releaseWorkflow = readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(releaseWorkflow, /--draft/);
  assert.match(releaseWorkflow, /pack:check -- --release/);
  assert.match(releaseWorkflow, /release:verify/);
  assert.equal(/--clobber"\s+release|gh release upload[^\n]*--clobber/.test(releaseWorkflow.replace(/#[^\n]*/g, '')), false,
    'release workflow must not clobber existing assets');
});

test('A5/A8: extractSessionEvidence bills failed model turns without tools and never vacates usage completeness', async (t) => {
  const producer = await import(path.join(PRODUCER));
  assert.equal(typeof producer.extractSessionEvidence, 'function', 'extractSessionEvidence must be exported');
  const extract = producer.extractSessionEvidence;
  const failedTurns = [{
    round: 0,
    sessionId: 's',
    ok: false,
    reason: 'decision-shape-invalid',
    usage: { input: 40, output: 10, cache: { read: 2 } },
    wallMs: 1,
    retries: 0,
  }];
  const base = {
    label: 'synthetic-failed-turn',
    side: 'candidate',
    updates: [],
    assistantText: 'EXPECTED-ANSWER',
    expectedTokens: ['EXPECTED-ANSWER'],
    candidateTool: null,
    durationMs: 10,
    cwd: null,
  };

  // A real failed model request without a `tools` surface still spent tokens:
  // its finite bill must survive into the measured row.
  const complete = extract({ ...base, turns: failedTurns });
  assert.equal(complete.usageComplete, true, `finite usage on a failed turn must be complete: ${JSON.stringify(complete)}`);
  assert.equal(complete.inputTokens, 40, `failed turn inputTokens must be billed: ${JSON.stringify(complete)}`);
  assert.equal(complete.outputTokens, 10, `failed turn outputTokens must be billed: ${JSON.stringify(complete)}`);
  assert.equal(complete.cacheReadTokens, 2, `failed turn cacheReadTokens must be billed: ${JSON.stringify(complete)}`);
  assert.equal(complete.tokens, 52, `failed turn tokens must be 40 + 10 + 2: ${JSON.stringify(complete)}`);
  assert.ok(complete.failures >= 0, 'failed turn row must keep a non-negative failure count');

  // A failed turn whose usage is null or absent is not a measured zero and not
  // a complete bill.
  for (const [name, usage] of [['null', null], ['absent', undefined]]) {
    const turn = { ...failedTurns[0] };
    if (usage === undefined) delete turn.usage;
    else turn.usage = usage;
    const incomplete = extract({ ...base, turns: [turn] });
    assert.equal(incomplete.usageComplete, false, `${name} usage on a failed turn must mark usageComplete false: ${JSON.stringify(incomplete)}`);
    assert.equal(incomplete.tokens, 0, `${name} usage must keep the existing zero token projection: ${JSON.stringify(incomplete)}`);
    assert.equal(incomplete.inputTokens, 0, `${name} usage must keep the existing zero input projection: ${JSON.stringify(incomplete)}`);
  }

  // An empty turn list has no model bill and cannot be vacuously complete.
  const empty = extract({ ...base, turns: [] });
  assert.equal(empty.usageComplete, false, `empty turns must not report usageComplete true: ${JSON.stringify(empty)}`);

  // A successful decision turn with a tool surface keeps the existing behavior.
  const success = extract({
    ...base,
    turns: [{ round: 0, sessionId: 's', ok: true, tools: ['read'], usage: { input: 5, output: 3, cache: { read: 1 } }, wallMs: 1, retries: 0 }],
  });
  assert.equal(success.usageComplete, true, `successful turn usage must stay complete: ${JSON.stringify(success)}`);
  assert.equal(success.inputTokens, 5, 'successful turn inputTokens');
  assert.equal(success.outputTokens, 3, 'successful turn outputTokens');
  assert.equal(success.cacheReadTokens, 1, 'successful turn cacheReadTokens');
  assert.equal(success.tokens, 9, 'successful turn tokens');
});

test('A5/A8: producer usage includes real failed-turn billing on voided retry and marks missing-usage retries incomplete', async (t) => {
  const producer = await import(path.join(PRODUCER));
  const extract = producer.extractSessionEvidence;
  assert.equal(typeof extract, 'function', 'extractSessionEvidence must be exported');
  const pairingRow = (side, label, overrides = {}) => ({
    label,
    side,
    ok: true,
    correct: true,
    taskReadsComplete: true,
    taskReadsStarted: 3,
    exercised: side === 'candidate',
    usedCandidate: false,
    attributionComplete: true,
    usageComplete: true,
    failures: 0,
    failedTurns: 0,
    toolFailures: 0,
    turns: side === 'baseline' ? 4 : 2,
    toolCalls: side === 'baseline' ? 2 : 1,
    toolNames: ['read'],
    tokens: side === 'baseline' ? 240 : 120,
    inputTokens: side === 'baseline' ? 200 : 100,
    outputTokens: side === 'baseline' ? 40 : 20,
    cacheReadTokens: 0,
    durationMs: 10,
    readResultCount: side === 'candidate' ? 1 : 0,
    readResultCharacters: side === 'candidate' ? 100 : 0,
    retryableTransportFailure: false,
    answeredWithoutTaskReads: false,
    assistantCharacters: 10,
    ...overrides,
  });
  const failedTurn = (usage) => {
    const turns = [{
      round: 0,
      sessionId: 's',
      ok: false,
      reason: 'decision-shape-invalid',
      ...(usage === undefined ? {} : { usage }),
      wallMs: 1,
      retries: 0,
    }];
    const extracted = extract({
      label: 'candidate-1',
      side: 'candidate',
      turns,
      updates: [],
      assistantText: '',
      expectedTokens: ['EXPECTED-ANSWER'],
      candidateTool: null,
      durationMs: 10,
      cwd: null,
    });
    return { ...extracted, ok: false, retryableTransportFailure: true };
  };
  const preflightOk = async () => ({
    ok: true, ownToolCalls: 0, ownToolNames: [], text: 'DSH_PILOT_NO_TOOLS',
    usage: { input: 10, output: 2, cache: { read: 0 } }, wallMs: 1,
  });

  // Case 1: a real failed turn with finite usage is voided and retried; its
  // measured bill must be retained in usage.attempts and usage.total.
  const home = await tempDir(t, 'producer-failed-turn-usage');
  let retried = false;
  const result = await producer.produceTaskBenefit({
    home,
    taskId: 'synthetic-eval-failed-turn-usage',
    task: { id: 'read-sentinel', prompt: 'read a.json and report the sentinel value', expect: 'sentinel-a' },
    candidateHost: 'return { name: "synthetic-failed-turn-policy", apply() {} };',
    improvement: 'context-policy',
    runs: 3,
    concurrency: 2,
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    model: 'scripted-pilot',
    cli: path.join(home, 'missing-dsh'),
    preflightRunner: preflightOk,
    sessionRunner: async (side, label) => {
      if (side === 'candidate' && label === 'candidate-1' && !retried) {
        retried = true;
        return failedTurn({ input: 40, output: 10, cache: { read: 2 } });
      }
      return pairingRow(side, label);
    },
  });
  assert.equal(retried, true, 'the failed row must have triggered the voided retry');
  assert.equal(result.ok, true, `run must still complete after the retry: ${JSON.stringify(result.report?.admission)}`);
  assert.equal(result.artifact.complete, true);
  const report = result.report;
  assert.equal(report.modelCalls.attempts, 7, `modelCalls.attempts must count 6 sessions plus the retry: ${JSON.stringify(report.modelCalls)}`);
  assert.equal(report.modelCalls.total, 8, `modelCalls.total must include the single preflight: ${JSON.stringify(report.modelCalls)}`);
  const usage = report.usage;
  assert.equal(usage.complete, true, `complete run usage must report complete true: ${JSON.stringify(usage)}`);
  assert.equal(usage.attempts.attempts, 7, 'attempt usage counts every session attempt');
  assert.equal(usage.attempts.complete, true, `attempt usage must stay complete with finite failed-turn usage: ${JSON.stringify(usage.attempts)}`);
  assert.equal(usage.attempts.inputTokens, 940, `attempt inputTokens must include the failed turn's 40: ${JSON.stringify(usage.attempts)}`);
  assert.equal(usage.attempts.outputTokens, 190, `attempt outputTokens must include the failed turn's 10: ${JSON.stringify(usage.attempts)}`);
  assert.equal(usage.attempts.cacheReadTokens, 2, `attempt cacheReadTokens must include the failed turn's 2: ${JSON.stringify(usage.attempts)}`);
  assert.equal(usage.attempts.tokens, 1132, `attempt tokens must include the failed turn's 52: ${JSON.stringify(usage.attempts)}`);
  assert.equal(usage.total.attempts, 8, 'total usage counts preflight plus every session attempt');
  assert.equal(usage.total.complete, true, `total usage must stay complete: ${JSON.stringify(usage.total)}`);
  assert.equal(usage.total.inputTokens, 950, `total inputTokens must include the preflight and failed turn: ${JSON.stringify(usage.total)}`);
  assert.equal(usage.total.outputTokens, 192, `total outputTokens must include the preflight and failed turn: ${JSON.stringify(usage.total)}`);
  assert.equal(usage.total.cacheReadTokens, 2, `total cacheReadTokens must include the failed turn: ${JSON.stringify(usage.total)}`);
  assert.equal(usage.total.tokens, 1144, `total tokens must include preflight 12 plus attempts 1132: ${JSON.stringify(usage.total)}`);
  const voidedEntry = report.attempts.find((entry) => entry.voided === true);
  assert.ok(voidedEntry, 'report.attempts must retain the voided retry entry');
  assert.equal(voidedEntry.tokens, 52, `voided attempt entry must carry the failed turn's measured tokens: ${JSON.stringify(voidedEntry)}`);
  assert.equal(voidedEntry.usageComplete, true, `voided attempt entry must be usageComplete true: ${JSON.stringify(voidedEntry)}`);

  // Case 2: the same retry shape with a missing bill still completes the run,
  // but the report must mark usage incomplete and never fabricate measured zero.
  const missingHome = await tempDir(t, 'producer-failed-turn-missing-usage');
  let missingRetried = false;
  const missing = await producer.produceTaskBenefit({
    home: missingHome,
    taskId: 'synthetic-eval-failed-turn-missing',
    task: { id: 'read-sentinel', prompt: 'read a.json and report the sentinel value', expect: 'sentinel-a' },
    candidateHost: 'return { name: "synthetic-failed-turn-policy", apply() {} };',
    improvement: 'context-policy',
    runs: 3,
    concurrency: 2,
    host: { dsh: '0.0.0-test', cordis: '0.0.0-test' },
    model: 'scripted-pilot',
    cli: path.join(missingHome, 'missing-dsh'),
    preflightRunner: preflightOk,
    sessionRunner: async (side, label) => {
      if (side === 'candidate' && label === 'candidate-1' && !missingRetried) {
        missingRetried = true;
        return failedTurn(undefined);
      }
      return pairingRow(side, label);
    },
  });
  assert.equal(missingRetried, true, 'the missing-usage failed row must have triggered the voided retry');
  assert.equal(missing.ok, true, `run must still complete after the retry: ${JSON.stringify(missing.report?.admission)}`);
  assert.equal(missing.artifact.complete, true);
  const missingUsage = missing.report.usage;
  assert.equal(missingUsage.complete, false, `usage.complete must be false when a voided attempt lacks usage: ${JSON.stringify(missingUsage)}`);
  assert.equal(missingUsage.attempts.complete, false, `usage.attempts.complete must be false when a voided attempt lacks usage: ${JSON.stringify(missingUsage.attempts)}`);
  assert.equal(missingUsage.attempts.tokens, null, `usage.attempts.tokens must stay null rather than fabricated zero: ${JSON.stringify(missingUsage.attempts)}`);
  assert.equal(missingUsage.attempts.inputTokens, null, `usage.attempts.inputTokens must stay null: ${JSON.stringify(missingUsage.attempts)}`);
  assert.equal(missingUsage.attempts.outputTokens, null, `usage.attempts.outputTokens must stay null: ${JSON.stringify(missingUsage.attempts)}`);
  assert.equal(missingUsage.attempts.cacheReadTokens, null, `usage.attempts.cacheReadTokens must stay null: ${JSON.stringify(missingUsage.attempts)}`);
  assert.equal(missingUsage.total.complete, false, `usage.total.complete must be false: ${JSON.stringify(missingUsage.total)}`);
  assert.equal(missingUsage.total.tokens, null, `usage.total.tokens must stay null: ${JSON.stringify(missingUsage.total)}`);
  assert.equal(missingUsage.preflight.complete, true, `known preflight usage must stay complete: ${JSON.stringify(missingUsage.preflight)}`);
  assert.equal(missingUsage.preflight.tokens, 12, `known preflight tokens must be preserved: ${JSON.stringify(missingUsage.preflight)}`);
});

test('A8: resolveSessionCwd accepts a real directory and refuses missing, non-directory, symlink leaf, relative and formal DSH paths', async (t) => {
  const producer = await import(path.join(PRODUCER));
  const resolveSessionCwd = producer.resolveSessionCwd;
  assert.equal(typeof resolveSessionCwd, 'function', 'resolveSessionCwd must be exported');
  const root = await tempDir(t, 'session-cwd');
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(workspace, { recursive: true });
  const file = path.join(root, 'not-a-directory');
  await fs.writeFile(file, 'file\n');
  const leaf = path.join(root, 'symlink-workspace');
  await fs.symlink(workspace, leaf, 'dir');
  const missing = path.join(root, 'missing-workspace');

  assert.equal(await resolveSessionCwd(workspace), await fs.realpath(workspace), 'a real directory must resolve to its canonical path');
  await assert.rejects(resolveSessionCwd('relative/workspace'), /absolute/, 'a relative path must be refused');
  await assert.rejects(resolveSessionCwd(''), /absolute/, 'an empty path must be refused');
  await assert.rejects(resolveSessionCwd(missing), /existing real directory/, 'a missing path must be refused');
  await assert.rejects(resolveSessionCwd(file), /existing real directory/, 'a regular file must be refused');
  await assert.rejects(resolveSessionCwd(leaf), /existing real directory/, 'a symlink leaf must be refused');

  const fakeHome = path.join(root, 'fake-home');
  const fakeFormal = path.join(fakeHome, '.dsh');
  await fs.mkdir(path.join(fakeFormal, 'storages'), { recursive: true });
  const previousHome = process.env.HOME;
  process.env.HOME = fakeHome;
  try {
    await assert.rejects(resolveSessionCwd(fakeFormal), /formal DSH data root/, 'the formal DSH data root must be refused');
    await assert.rejects(resolveSessionCwd(path.join(fakeFormal, 'storages')), /formal DSH data root/, 'a path under the formal DSH data root must be refused');
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});
