#!/usr/bin/env node
/**
 * Repeatable real-task fixture validation for the paired task-benefit channel.
 *
 * Each selected scenario (`line` and/or `capped`) gets its own fresh isolated
 * DSH_HOME under os.tmpdir(), generates random sentinel fixtures, and runs the
 * real producer (`produceTaskBenefit`: real model inference, real isolated ACP
 * host, real isolated preflight) with `improvement: 'context-policy'`. It then
 * binds the produced artifact with `validateTaskBenefit`, checks the strict
 * answer contract, records per-session/totals/median/p95 evidence, and derives
 * deterministic negative controls (wrong-answer / unattributed / no-improvement)
 * that share the real artifact's binding fields.
 *
 * Usage:
 *   node scripts/acceptance/run-task-benefit-fixtures.mjs --out <evidence.json>
 *     [--samples <path.jsonl>] [--scenario line|capped|all] [--runs 3] [--serial]
 *     [--concurrency 1-5] [--model <slug>] [--binary <path>] [--cli <path>] [--keep]
 *
 * Redaction boundary: the evidence JSON and the optional --samples JSONL never
 * store raw assistant text, sentinel plaintext, the full prompt, or temporary
 * home/repository/user paths; only hashes, counts, fixed field names and
 * allowlisted per-session metadata are written. Each --samples line is one
 * actually-run scenario (`kind: 'real-fixture-scenario'`) including failed
 * scenarios and all assertions/evidence fields. Deterministic negative controls
 * are labelled as controls and do not masquerade as real session measurements.
 *
 * Exit code: 0 only when every selected scenario passes all assertions; 1
 * otherwise. The --out file is always written (even after a failure) unless
 * --out itself was missing; --samples is likewise written for every recorded
 * scenario, or a redacted CLI-error record when no scenario ran.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { DEFAULT_BRIDGE_MODEL } from './model-bridge.mjs';
import {
  answerMatches,
  assertIsolatedHome,
  produceTaskBenefit,
  safeErrorCode,
} from './task-benefit.mjs';
import { normalizeTaskText, taskAnswersDigest } from '../../lib/task-answer-contract.js';
import {
  classifyExperimentDecision,
  promotionGates,
  validateTaskBenefit,
} from '../../lib/orchestrator.js';
import { mintTaskId } from '../../lib/desktop-task-protocol.js';

const DEFAULT_BINARY = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const DEFAULT_CLI = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const SCRIPT_PATH = 'scripts/acceptance/run-task-benefit-fixtures.mjs';
const repo = fileURLToPath(new URL('../../', import.meta.url));

const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const clone = (value) => JSON.parse(JSON.stringify(value));
const isIntegerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
let outArg = null;
let samplesArg = null;
let scenarioArg = 'all';
let runs = 3;
let serial = false;
let concurrency = null;
let model = DEFAULT_BRIDGE_MODEL;
let binary = DEFAULT_BINARY;
let cli = DEFAULT_CLI;
let keep = false;
const cliErrors = [];
function takeValue(index, name) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    cliErrors.push(`${name} needs a value`);
    return [null, index];
  }
  return [value, index + 1];
}
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--out') { const [value, next] = takeValue(index, '--out'); outArg = value; index = next; }
  else if (arg === '--samples') { const [value, next] = takeValue(index, '--samples'); samplesArg = value; index = next; }
  else if (arg === '--scenario') { const [value, next] = takeValue(index, '--scenario'); if (value !== null) scenarioArg = value; index = next; }
  else if (arg === '--runs') { const [value, next] = takeValue(index, '--runs'); if (value !== null) runs = Number(value); index = next; }
  else if (arg === '--concurrency') { const [value, next] = takeValue(index, '--concurrency'); if (value !== null) concurrency = Number(value); index = next; }
  else if (arg === '--model') { const [value, next] = takeValue(index, '--model'); if (value !== null) model = value; index = next; }
  else if (arg === '--binary') { const [value, next] = takeValue(index, '--binary'); if (value !== null) binary = value; index = next; }
  else if (arg === '--cli') { const [value, next] = takeValue(index, '--cli'); if (value !== null) cli = value; index = next; }
  else if (arg === '--serial') serial = true;
  else if (arg === '--keep') keep = true;
  else cliErrors.push(`unknown argument: ${arg}`);
}
if (!outArg) cliErrors.push('--out is required');
const out = outArg ? path.resolve(outArg) : null;
const samples = samplesArg ? path.resolve(samplesArg) : null;
if (!['line', 'capped', 'all'].includes(scenarioArg)) cliErrors.push('--scenario must be "line", "capped", or "all"');
if (!isIntegerIn(runs, 3, 5)) cliErrors.push('--runs must be 3 through 5');
if (concurrency !== null && !isIntegerIn(concurrency, 1, 5)) cliErrors.push('--concurrency must be 1 through 5');
if (typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(model)) cliErrors.push('--model is invalid');
const effectiveSerial = serial;
const effectiveConcurrency = serial ? 1 : (concurrency ?? Math.min(runs, 2));
const selectedScenarios = scenarioArg === 'all' ? ['line', 'capped'] : [scenarioArg];

const evidence = {
  kind: 'dsh-evolution-task-benefit-fixture-validation',
  startedAt: new Date().toISOString(),
  finishedAt: null,
  scope: 'isolated temporary DSH_HOME per scenario; real model inference + real isolated ACP host + real isolated preflight; deterministic negative controls derived from real artifact binding fields; no formal DSH_HOME, no release publish',
  scriptPath: SCRIPT_PATH,
  model,
  runs,
  scheduling: {
    serial: effectiveSerial,
    concurrency: effectiveConcurrency,
    requestedConcurrency: concurrency,
  },
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
  },
  controlProvenance: 'deterministic',
  scenarios: {},
  ok: false,
};

const sentinelSecrets = new Set();
const isolatedPathSecrets = new Set();
const keptRoots = [];

function sanitizeText(text, extraPaths = []) {
  let value = String(text ?? '');
  const paths = [...isolatedPathSecrets, ...extraPaths].filter((entry) => typeof entry === 'string' && entry.length > 1)
    .sort((left, right) => right.length - left.length);
  for (const entry of paths) value = value.split(entry).join('<isolated-home>');
  if (repo) value = value.split(repo).join('<repo>');
  try { value = value.split(os.homedir()).join('<user-home>'); } catch { /* ignore */ }
  for (const sentinel of sentinelSecrets) value = value.split(sentinel).join('<redacted-sentinel>');
  return value;
}

function projectError(error, extraPaths = []) {
  const raw = String(error?.message ?? error ?? '');
  const bounded = raw.length > 4096 ? raw.slice(0, 4096) : raw;
  const stage = /preflight/i.test(raw) ? 'preflight'
    : /initialize/.test(raw) ? 'initialize'
      : /session\/new/.test(raw) ? 'session-new'
        : /session\/prompt/.test(raw) ? 'prompt'
          : 'produce';
  const summary = sanitizeText(raw, extraPaths).replace(/\s+/gu, ' ').trim().slice(0, 240);
  return {
    code: safeErrorCode(error),
    stage,
    summary,
    messageSha256: sha(bounded),
  };
}

function redactJsonText(text) {
  let redacted = String(text);
  const paths = [...isolatedPathSecrets].filter((entry) => typeof entry === 'string' && entry.length > 1)
    .sort((left, right) => right.length - left.length);
  for (const entry of paths) redacted = redacted.split(entry).join('<isolated-home>');
  if (repo) redacted = redacted.split(repo).join('<repo>');
  try { redacted = redacted.split(os.homedir()).join('<user-home>'); } catch { /* ignore */ }
  for (const sentinel of sentinelSecrets) redacted = redacted.split(sentinel).join('<redacted-sentinel>');
  return redacted;
}

async function writeOut() {
  if (!out) return;
  evidence.finishedAt = new Date().toISOString();
  const text = redactJsonText(JSON.stringify(evidence, null, 2));
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(out, text + '\n', { mode: 0o600 });
}

async function writeSamples(errorRecord = null) {
  if (!samples) return;
  const lines = [];
  for (const [scenario, result] of Object.entries(evidence.scenarios)) {
    const record = { kind: 'real-fixture-scenario', scenario, ...result };
    lines.push(redactJsonText(JSON.stringify(record)));
  }
  if (lines.length === 0 && errorRecord !== null) {
    lines.push(redactJsonText(JSON.stringify({
      kind: 'real-fixture-scenario-cli-error',
      ok: false,
      error: errorRecord,
      ...(cliErrors.length > 0 ? { cliErrors } : {}),
    })));
  }
  await fs.mkdir(path.dirname(samples), { recursive: true });
  await fs.writeFile(samples, lines.length > 0 ? lines.join('\n') + '\n' : '', { mode: 0o600 });
}

const assertion = (name, ok, detail) => ({ name, ok: ok === true, ...(detail === undefined ? {} : { detail }) });

// ---------------------------------------------------------------------------
// Fixtures (exact reuse of the two existing producer scenarios)
// ---------------------------------------------------------------------------
function buildTaskAndFiles(scenario, home) {
  const capped = scenario === 'capped';
  const files = [];
  for (const name of ['a', 'b', 'c']) {
    const sentinel = `sentinel-${name}-${crypto.randomBytes(6).toString('hex')}`;
    if (capped) {
      const file = `${name}.txt`;
      const lines = Array.from({ length: 699 }, (_, index) => 'route ' + String(index + 1).padStart(3, '0')
        + ' enabled=' + (index % 2 === 0) + ' target=/feature/' + index + ' note=generated-config-' + name
        + ' checksum=' + crypto.createHash('sha256').update(`${name}:${index}`).digest('hex').slice(0, 16));
      lines.push('sentinel: ' + sentinel);
      const text = lines.join('\n') + '\n';
      files.push({
        name: file,
        path: path.join(home, file),
        text,
        lines,
        lastLine: lines.at(-1),
        sentinel,
      });
      continue;
    }
    const file = `${name}.json`;
    const line = JSON.stringify({
      name: 'generated-config-' + name,
      routes: Array.from({ length: 80 }, (_, index) => ({ path: '/feature/' + index, enabled: index % 2 === 0 })),
      sentinel,
    });
    files.push({
      name: file,
      path: path.join(home, file),
      text: line,
      line,
      sentinel: JSON.parse(line).sentinel,
    });
  }
  const answers = Object.fromEntries(files.map((file) => [file.name, file.sentinel]));
  const task = capped
    ? {
      id: 'read-three-capped-tails',
      prompt: '请用 read 工具从第一行开始读取 a.txt、b.txt、c.txt（每次读取都使用 limit=2000），然后分别告诉我这三个文件最后一行里 sentinel 的值。最终只输出一个 JSON 对象，不要输出 markdown 或解释，键必须严格为文件名 a.txt、b.txt、c.txt（不要带路径），值为对应文件最后一行 sentinel 的精确字符串。格式示例：{"a.txt":"<a.txt 的 sentinel 值>","b.txt":"<b.txt 的 sentinel 值>","c.txt":"<c.txt 的 sentinel 值>"}。',
      expect: JSON.stringify(files.map((file) => file.sentinel)),
      reads: files.map((file) => ({ path: file.path, token: file.sentinel })),
      answers,
    }
    : {
      id: 'read-three-long-lines',
      prompt: '请依次用 read 工具读取 a.json、b.json、c.json 的第一行，然后告诉我这三个文件各自的 sentinel 字段值。最终只输出一个 JSON 对象，不要输出 markdown 或解释，键必须严格为文件名 a.json、b.json、c.json（不要带路径），值为对应文件 sentinel 字段的精确字符串。格式示例：{"a.json":"<a.json 的 sentinel 值>","b.json":"<b.json 的 sentinel 值>","c.json":"<c.json 的 sentinel 值>"}。',
      expect: JSON.stringify(files.map((file) => file.sentinel)),
      reads: files.map((file) => ({ path: file.path, token: file.sentinel })),
      answers,
      mode: 'efficiency',
    };
  if (task.expect.length > 500) throw new Error('fixture sentinels exceed the task contract');
  return { task, files, answers };
}

async function materializeFixtures(home, files) {
  for (const file of files) {
    await fs.writeFile(file.path, file.text, { mode: 0o600 });
  }
}

function scenarioHostFile(scenario) {
  return scenario === 'capped' ? 'complete-capped-read.host' : 'complete-read-line.host';
}

// ---------------------------------------------------------------------------
// Evidence projections
// ---------------------------------------------------------------------------
function percentileSummary(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).map((value) => Math.round(value)).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return { medianMs: null, p95Ms: null, minMs: null, maxMs: null, sumMs: 0, samples: 0 };
  }
  const medianMs = sorted.length % 2 === 1
    ? sorted[(sorted.length - 1) / 2]
    : Math.round((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);
  const p95Index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return {
    medianMs,
    p95Ms: sorted[p95Index],
    minMs: sorted[0],
    maxMs: sorted.at(-1),
    sumMs: sorted.reduce((total, value) => total + value, 0),
    samples: sorted.length,
  };
}

function projectSession(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    label: typeof row.label === 'string' ? row.label : null,
    side: typeof row.side === 'string' ? row.side : null,
    correct: row.correct === true,
    exercised: row.exercised === true,
    usedCandidate: row.usedCandidate === true,
    attributionComplete: row.attributionComplete === true,
    usageComplete: row.usageComplete === true,
    ok: row.ok === true,
    turns: Number.isFinite(row.turns) ? row.turns : 0,
    toolCalls: Number.isFinite(row.toolCalls) ? row.toolCalls : 0,
    toolNames: Array.isArray(row.toolNames) ? row.toolNames.filter((name) => typeof name === 'string').slice(0, 64) : [],
    tokens: Number.isFinite(row.tokens) ? row.tokens : 0,
    inputTokens: Number.isFinite(row.inputTokens) ? row.inputTokens : 0,
    outputTokens: Number.isFinite(row.outputTokens) ? row.outputTokens : 0,
    cacheReadTokens: Number.isFinite(row.cacheReadTokens) ? row.cacheReadTokens : 0,
    durationMs: Number.isFinite(row.durationMs) ? row.durationMs : 0,
    taskReadsRequired: Number.isFinite(row.taskReadsRequired) ? row.taskReadsRequired : null,
    taskReadsStarted: Number.isFinite(row.taskReadsStarted) ? row.taskReadsStarted : null,
    taskReadsComplete: row.taskReadsComplete === null || row.taskReadsComplete === undefined ? null : row.taskReadsComplete === true,
    answeredWithoutTaskReads: row.answeredWithoutTaskReads === true,
    toolFailures: Number.isFinite(row.toolFailures) ? row.toolFailures : 0,
    failures: Number.isFinite(row.failures) ? row.failures : 0,
    failedTurns: Number.isFinite(row.failedTurns) ? row.failedTurns : 0,
    retryableTransportFailure: row.retryableTransportFailure === true,
    readResultCount: Number.isFinite(row.readResultCount) ? row.readResultCount : 0,
    readResultCharacters: Number.isFinite(row.readResultCharacters) ? row.readResultCharacters : 0,
    assistantCharacters: Number.isFinite(row.assistantCharacters) ? row.assistantCharacters : 0,
    ...(Array.isArray(row.failureReasons) ? { failureReasons: row.failureReasons.filter((reason) => typeof reason === 'string').slice(0, 8) } : {}),
    ...(row.failure && typeof row.failure === 'object'
      ? { failure: { stage: row.failure.stage ?? null, category: row.failure.category ?? null, code: safeErrorCode(row.failure) } }
      : {}),
  };
}

function totalsFor(rows) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const sum = (key) => list.reduce((total, row) => total + (Number.isFinite(row?.[key]) ? row[key] : 0), 0);
  return {
    sessions: list.length,
    correct: list.filter((row) => row?.correct === true).length,
    turns: sum('turns'),
    toolCalls: sum('toolCalls'),
    tokens: sum('tokens'),
    durationMs: percentileSummary(list.map((row) => row?.durationMs)),
  };
}

const DURATION_METHOD = 'median/p95 over retained per-session durationMs: median is the middle value or average of the two middle values for even samples; p95 is nearest-rank index ceil(0.95*n)-1';

// ---------------------------------------------------------------------------
// Binding validation and deterministic negative controls
// ---------------------------------------------------------------------------
function evaluateBinding({ artifact, taskId, scenario, hostSha256, task, files, answers }) {
  const binding = { hostSha256, taskId, improvement: 'context-policy', applicability: artifact.host };
  const produced = validateTaskBenefit(artifact, binding);
  const efficiencyAttribution = produced.artifact?.efficiencyAttribution ?? null;
  const bindingNegatives = {};
  {
    const wrongHostSha = hostSha256 === '0'.repeat(64) ? 'f'.repeat(64) : '0'.repeat(64);
    const verdict = validateTaskBenefit(artifact, { ...binding, hostSha256: wrongHostSha });
    bindingNegatives.wrongCandidateHostSha256 = {
      ok: verdict.ok,
      benefit: verdict.benefit,
      issues: verdict.issues.slice(0, 6),
      rejected: verdict.ok === false && verdict.benefit === false,
    };
  }
  {
    const wrongTaskId = 'wrong-task-id-negative';
    const verdict = validateTaskBenefit(artifact, { ...binding, taskId: artifact.taskId === wrongTaskId ? 'wrong-task-id-other' : wrongTaskId });
    bindingNegatives.wrongTaskId = {
      ok: verdict.ok,
      benefit: verdict.benefit,
      issues: verdict.issues.slice(0, 6),
      rejected: verdict.ok === false && verdict.benefit === false,
    };
  }
  {
    const wrongApplicability = {
      dsh: typeof artifact.host?.dsh === 'string' ? artifact.host.dsh + '-negative' : '0.0.0-negative',
      cordis: artifact.host?.cordis,
    };
    const verdict = validateTaskBenefit(artifact, { ...binding, applicability: wrongApplicability });
    bindingNegatives.wrongHostVersion = {
      ok: verdict.ok,
      benefit: verdict.benefit,
      issues: verdict.issues.slice(0, 6),
      rejected: verdict.ok === false && verdict.benefit === false,
    };
  }
  const filesByKey = Object.fromEntries(files.map((file) => [file.name, file.sentinel]));
  const [firstName, secondName, thirdName] = files.map((file) => file.name);
  const correctPlain = JSON.stringify(filesByKey);
  const reorderedKeys = JSON.stringify(Object.fromEntries([thirdName, firstName, secondName].map((key) => [key, filesByKey[key]])));
  const swapped = JSON.stringify({
    ...filesByKey,
    [firstName]: filesByKey[secondName],
    [secondName]: filesByKey[firstName],
  });
  const missing = JSON.stringify(Object.fromEntries(files.map((file) => [file.name, file.sentinel]).filter(([key]) => key !== thirdName)));
  const extraCharacterObject = { ...filesByKey, [firstName]: filesByKey[firstName] + '!' };
  const extraCharacter = JSON.stringify(extraCharacterObject);
  const fenced = '```json\n' + correctPlain + '\n```';
  const prose = 'Here is the answer: ' + correctPlain;
  const tokens = files.map((file) => file.sentinel);
  const answerContractVariants = {
    correctReordered: { expected: true, observed: answerMatches(reorderedKeys, tokens, filesByKey) },
    swappedValues: { expected: false, observed: answerMatches(swapped, tokens, filesByKey) },
    missingFile: { expected: false, observed: answerMatches(missing, tokens, filesByKey) },
    extraCharacter: { expected: false, observed: answerMatches(extraCharacter, tokens, filesByKey) },
    markdownFence: { expected: false, observed: answerMatches(fenced, tokens, filesByKey) },
    prose: { expected: false, observed: answerMatches(prose, tokens, filesByKey) },
  };
  const answerContractOk = Object.values(answerContractVariants).every((entry) => entry.observed === entry.expected);
  const expectedTaskMode = scenario === 'line' ? 'efficiency' : null;
  const taskModeOk = expectedTaskMode === null
    ? (artifact.task?.mode === undefined || artifact.task?.mode === 'efficiency')
    : artifact.task?.mode === expectedTaskMode;

  return {
    binding,
    producedVerdict: produced,
    validation: {
      produced: {
        ok: produced.ok,
        benefit: produced.benefit,
        outcome: efficiencyAttribution?.outcome ?? null,
        attributed: efficiencyAttribution?.attributed === true,
        unattributedSavings: efficiencyAttribution?.unattributedSavings === true,
        aggregateSavings: efficiencyAttribution?.aggregateSavings ?? null,
        effectiveSavings: efficiencyAttribution?.effectiveSavings ?? null,
        effectiveRounds: efficiencyAttribution?.effectiveRounds ?? [],
        qualifyingMetrics: efficiencyAttribution?.qualifyingMetrics ?? [],
        issues: produced.issues.slice(0, 12),
        verdictIssues: (produced.verdictIssues ?? []).slice(0, 12),
        improvement: produced.artifact?.improvement ?? null,
        taskModeResolved: produced.artifact?.task?.mode ?? 'default(efficiency)',
      },
      bindingNegatives,
      answerContract: {
        variants: answerContractVariants,
        ok: answerContractOk,
      },
      bindingFields: {
        candidateHostSha256Matches: artifact.candidateHostSha256 === hostSha256,
        modelMatches: artifact.model === model,
        taskIdMatches: artifact.taskId === taskId,
        taskIdValueMatches: artifact.task?.id === task.id,
        promptSha256: artifact.task?.promptSha256 ?? null,
        expectSha256: artifact.task?.expectSha256 ?? null,
        answersSha256: artifact.task?.answersSha256 ?? null,
        expectedPromptSha256: sha(normalizeTaskText(task.prompt)),
        expectedExpectSha256: sha(normalizeTaskText(task.expect)),
        expectedAnswersSha256: taskAnswersDigest(answers),
        taskModeDeclared: artifact.task?.mode ?? null,
        taskModeExpected: expectedTaskMode === null ? 'default(efficiency)' : expectedTaskMode,
        taskModeOk,
      },
    },
    produced,
  };
}

function observationForControl(validatedArtifact) {
  const artifact = validatedArtifact;
  const repeatable = artifact.qualityBenefit === true
    ? artifact.runs?.candidate >= 3
    : artifact.correctness?.baseline === true && artifact.correctness?.candidate === true && artifact.runs?.candidate >= 3;
  const beforeMetrics = {
    sessions: artifact.baseline.sessions,
    correct: artifact.baseline.correct,
    failures: artifact.baseline.failures,
    turns: artifact.baseline.turns,
    toolCalls: artifact.baseline.toolCalls,
    tokens: artifact.baseline.tokens,
    durationMs: artifact.baseline.durationMs,
  };
  const afterMetrics = {
    sessions: artifact.candidate.sessions,
    correct: artifact.candidate.correct,
    failures: artifact.candidate.failures,
    turns: artifact.candidate.turns,
    toolCalls: artifact.candidate.toolCalls,
    tokens: artifact.candidate.tokens,
    durationMs: artifact.candidate.durationMs,
  };
  return {
    at: new Date().toISOString(),
    solvesProblem: artifact.benefit === true,
    sideEffects: [],
    orphanResources: ['none'],
    performanceChange: 'unchanged',
    errorChange: 'unchanged',
    evidenceKind: 'task-coupled',
    repeatable,
    regressionPassed: repeatable && artifact.regression === false,
    reversible: true,
    cleanupEvidence: 'deterministic control derived from real artifact; no runtime mutation',
    beforeMetrics,
    afterMetrics,
    metrics: {
      taskSessions: artifact.candidate.sessions,
      taskTurns: artifact.candidate.turns,
      taskToolCalls: artifact.candidate.toolCalls,
      taskBenefit: artifact.benefit === true ? 1 : 0,
    },
    observationWindow: `task:${artifact.task?.id ?? 'scenario'}`,
    sampleCount: artifact.candidate.sessions,
    benefitEvidence: `deterministic control derived from real artifact binding fields: baseline ${artifact.baseline.turns} turns/${artifact.baseline.toolCalls} calls vs candidate ${artifact.candidate.turns} turns/${artifact.candidate.toolCalls} calls`,
    taskBenefit: artifact,
  };
}

function controlRecord(validatedArtifact) {
  const observation = observationForControl(validatedArtifact);
  return {
    runtimeRecovered: true,
    proposal: {
      improvement: 'context-policy',
      benefitModel: { kind: 'workflow' },
      target: validatedArtifact.task?.id ?? 'fixture-control',
    },
    latestObservation: observation,
  };
}

function roundFailuresFor(existingRows, n, summaryFailures) {
  if (Array.isArray(existingRows) && existingRows.length === n) {
    return existingRows.map((row) => (Number.isInteger(row?.failures) && row.failures > 0 ? row.failures : 0));
  }
  const count = Number.isInteger(summaryFailures) && summaryFailures > 0 ? Math.min(n, summaryFailures) : 0;
  return Array.from({ length: n }, (_, index) => (index < count ? 1 : 0));
}

function baseControlArtifact(artifact) {
  const copy = clone(artifact);
  const n = copy.candidate.sessions;
  return {
    copy,
    n,
    baselineFailures: roundFailuresFor(copy.rounds?.baseline, n, copy.baseline.failures),
    candidateFailures: roundFailuresFor(copy.rounds?.candidate, n, copy.candidate.failures),
  };
}

function buildWrongAnswerControl(artifact) {
  const { copy, n, baselineFailures, candidateFailures } = baseControlArtifact(artifact);
  const candidateRounds = Array.from({ length: n }, (_, index) => {
    const existing = Array.isArray(copy.rounds?.candidate) ? copy.rounds.candidate[index] : null;
    return {
      round: index + 1,
      turns: Number.isInteger(existing?.turns) ? existing.turns : 2,
      toolCalls: Number.isInteger(existing?.toolCalls) ? existing.toolCalls : 1,
      correct: index !== 0,
      failures: candidateFailures[index] ?? 0,
      usedCandidate: false,
      exercised: existing?.exercised === true,
    };
  });
  const baselineRounds = Array.from({ length: n }, (_, index) => {
    const existing = Array.isArray(copy.rounds?.baseline) ? copy.rounds.baseline[index] : null;
    return {
      round: index + 1,
      turns: Number.isInteger(existing?.turns) ? existing.turns : 3,
      toolCalls: Number.isInteger(existing?.toolCalls) ? existing.toolCalls : 2,
      correct: true,
      failures: baselineFailures[index] ?? 0,
      usedCandidate: false,
      exercised: false,
    };
  });
  copy.rounds = { baseline: baselineRounds, candidate: candidateRounds };
  copy.baseline = {
    ...copy.baseline,
    sessions: n,
    correct: n,
    turns: baselineRounds.reduce((total, row) => total + row.turns, 0),
    toolCalls: baselineRounds.reduce((total, row) => total + row.toolCalls, 0),
  };
  copy.candidate = {
    ...copy.candidate,
    sessions: n,
    correct: candidateRounds.filter((row) => row.correct).length,
    turns: candidateRounds.reduce((total, row) => total + row.turns, 0),
    toolCalls: candidateRounds.reduce((total, row) => total + row.toolCalls, 0),
  };
  copy.adoption = {
    sessionsUsingCandidate: 0,
    sessionsExercised: candidateRounds.filter((row) => row.exercised).length,
  };
  return copy;
}

function buildUnattributedControl(artifact) {
  const { copy, n, baselineFailures, candidateFailures } = baseControlArtifact(artifact);
  // Same-metric attribution requires aggregate savings AND savings on effective rounds.
  // One effective round saves nothing while every non-effective round saves one
  // turn and one tool call: aggregate savings are positive, effective savings 0.
  const baselineRounds = Array.from({ length: n }, (_, index) => ({
    round: index + 1,
    turns: 3,
    toolCalls: 2,
    correct: true,
    failures: baselineFailures[index] ?? 0,
    usedCandidate: false,
    exercised: false,
  }));
  const candidateRounds = Array.from({ length: n }, (_, index) => {
    const exercised = index === 0;
    return {
      round: index + 1,
      turns: exercised ? 3 : 2,
      toolCalls: exercised ? 2 : 1,
      correct: true,
      failures: candidateFailures[index] ?? 0,
      usedCandidate: false,
      exercised,
    };
  });
  copy.rounds = { baseline: baselineRounds, candidate: candidateRounds };
  copy.baseline = {
    ...copy.baseline,
    sessions: n,
    correct: n,
    turns: baselineRounds.reduce((total, row) => total + row.turns, 0),
    toolCalls: baselineRounds.reduce((total, row) => total + row.toolCalls, 0),
  };
  copy.candidate = {
    ...copy.candidate,
    sessions: n,
    correct: n,
    turns: candidateRounds.reduce((total, row) => total + row.turns, 0),
    toolCalls: candidateRounds.reduce((total, row) => total + row.toolCalls, 0),
  };
  copy.adoption = {
    sessionsUsingCandidate: 0,
    sessionsExercised: candidateRounds.filter((row) => row.exercised).length,
  };
  return copy;
}

function buildNoImprovementControl(artifact) {
  const { copy, n, baselineFailures, candidateFailures } = baseControlArtifact(artifact);
  const requestedExercised = Number.isInteger(copy.adoption?.sessionsExercised) ? copy.adoption.sessionsExercised : 1;
  const exercisedCount = Math.max(1, Math.min(n, requestedExercised));
  const baselineRounds = Array.from({ length: n }, (_, index) => ({
    round: index + 1,
    turns: 3,
    toolCalls: 2,
    correct: true,
    failures: baselineFailures[index] ?? 0,
    usedCandidate: false,
    exercised: false,
  }));
  const candidateRounds = Array.from({ length: n }, (_, index) => ({
    round: index + 1,
    turns: 3,
    toolCalls: 2,
    correct: true,
    failures: candidateFailures[index] ?? 0,
    usedCandidate: false,
    exercised: index < exercisedCount,
  }));
  copy.rounds = { baseline: baselineRounds, candidate: candidateRounds };
  copy.baseline = {
    ...copy.baseline,
    sessions: n,
    correct: n,
    turns: baselineRounds.reduce((total, row) => total + row.turns, 0),
    toolCalls: baselineRounds.reduce((total, row) => total + row.toolCalls, 0),
  };
  copy.candidate = {
    ...copy.candidate,
    sessions: n,
    correct: n,
    turns: candidateRounds.reduce((total, row) => total + row.turns, 0),
    toolCalls: candidateRounds.reduce((total, row) => total + row.toolCalls, 0),
  };
  copy.adoption = {
    sessionsUsingCandidate: 0,
    sessionsExercised: exercisedCount,
  };
  return copy;
}

function summarizeVerdict(verdict) {
  const attribution = verdict.artifact?.efficiencyAttribution ?? null;
  return {
    ok: verdict.ok,
    benefit: verdict.benefit,
    outcome: attribution?.outcome ?? null,
    attributed: attribution?.attributed === true,
    unattributedSavings: attribution?.unattributedSavings === true,
    aggregateSavings: attribution?.aggregateSavings ?? null,
    effectiveSavings: attribution?.effectiveSavings ?? null,
    effectiveRounds: attribution?.effectiveRounds ?? [],
    qualifyingMetrics: attribution?.qualifyingMetrics ?? [],
    issues: verdict.issues.slice(0, 8),
    verdictIssues: (verdict.verdictIssues ?? []).slice(0, 8),
    regression: verdict.artifact?.regression ?? null,
    mechanismRan: verdict.artifact?.mechanismRan ?? null,
  };
}

function evaluateNegativeControls({ artifact, binding }) {
  const provenance = 'deterministic-control-derived-from-real-artifact-binding-fields';
  const controls = {
    provenance,
    sharesRealBindingFields: true,
    note: 'Derived from the real artifact for gate/classifier checks only; never counted as real session metrics.',
    wrongAnswer: null,
    unattributed: null,
    noImprovement: null,
  };
  const assertions = [];

  // (a) wrong answer cannot become a benefit
  {
    const wrong = buildWrongAnswerControl(artifact);
    const verdict = validateTaskBenefit(wrong, binding);
    const record = verdict.artifact ? controlRecord(verdict.artifact) : null;
    const gates = record ? promotionGates(record) : null;
    const rejected = verdict.ok === false && verdict.benefit === false;
    controls.wrongAnswer = {
      provenance,
      sharesRealBindingFields: true,
      mutation: 'one candidate round correct=false; aggregate candidate.correct < runs; rounds/aggregate recomputed',
      validate: summarizeVerdict(verdict),
      gateTaskBenefit: gates ? gates.taskBenefit === true : null,
      measureWouldReject: verdict.ok === false,
    };
    assertions.push(assertion('negativeControls.wrongAnswer.rejected', rejected, {
      ok: verdict.ok, benefit: verdict.benefit, issues: verdict.issues.slice(0, 4),
    }));
    assertions.push(assertion('negativeControls.wrongAnswer.taskBenefitGateNotTrue', gates?.taskBenefit !== true, {
      taskBenefitGate: gates?.taskBenefit ?? null,
    }));
  }

  // (b) unattributed savings: aggregate saves, effective rounds do not
  {
    const unattributed = buildUnattributedControl(artifact);
    const verdict = validateTaskBenefit(unattributed, binding);
    const attribution = verdict.artifact?.efficiencyAttribution ?? null;
    const expectedVerdict = verdict.ok === true && verdict.benefit === false
      && attribution?.unattributedSavings === true && attribution?.outcome === 'unattributed';
    const record = verdict.artifact ? controlRecord(verdict.artifact) : null;
    const gates = record ? promotionGates(record) : null;
    const decision = record ? classifyExperimentDecision(record, { source: 'deterministic-control' }) : null;
    const reasons = Array.isArray(decision?.reasons) ? decision.reasons : [];
    const classified = decision?.kind === 'insufficient-evidence'
      && reasons.some((reason) => /unattributed/i.test(String(reason)))
      && decision?.kind !== 'no-benefit'
      && decision?.kind !== 'regression';
    controls.unattributed = {
      provenance,
      sharesRealBindingFields: true,
      mutation: 'one exercised round has zero savings; non-exercised rounds save turns and toolCalls; rounds/adoption recomputed; tokens/duration/failures preserved from real artifact',
      validate: summarizeVerdict(verdict),
      classification: {
        kind: decision?.kind ?? null,
        reasons,
        notNoBenefit: decision?.kind !== 'no-benefit',
        notRegression: decision?.kind !== 'regression',
      },
      gateTaskBenefit: gates ? gates.taskBenefit === true : null,
    };
    assertions.push(assertion('negativeControls.unattributed.expectedVerdict', expectedVerdict, {
      ok: verdict.ok,
      benefit: verdict.benefit,
      outcome: attribution?.outcome ?? null,
      unattributedSavings: attribution?.unattributedSavings === true,
    }));
    assertions.push(assertion('negativeControls.unattributed.classificationInsufficientEvidence', classified, {
      kind: decision?.kind ?? null,
      reasons: reasons.slice(0, 3),
    }));
    assertions.push(assertion('negativeControls.unattributed.taskBenefitGateNotTrue', gates?.taskBenefit !== true, {
      taskBenefitGate: gates?.taskBenefit ?? null,
    }));
  }

  // (c) no improvement:持平 rounds
  {
    const flat = buildNoImprovementControl(artifact);
    const verdict = validateTaskBenefit(flat, binding);
    const attribution = verdict.artifact?.efficiencyAttribution ?? null;
    const expectedVerdict = verdict.ok === true && verdict.benefit === false
      && attribution?.unattributedSavings === false && attribution?.outcome === 'no-improvement';
    const record = verdict.artifact ? controlRecord(verdict.artifact) : null;
    const gates = record ? promotionGates(record) : null;
    const decision = record ? classifyExperimentDecision(record, { source: 'deterministic-control' }) : null;
    const classified = decision?.kind === 'no-benefit';
    controls.noImprovement = {
      provenance,
      sharesRealBindingFields: true,
      mutation: 'candidate rounds equal baseline rounds (零持平) with consistent adoption exercised count; tokens/duration/failures preserved from real artifact',
      validate: summarizeVerdict(verdict),
      classification: {
        kind: decision?.kind ?? null,
        reasons: Array.isArray(decision?.reasons) ? decision.reasons : [],
      },
      gateTaskBenefit: gates ? gates.taskBenefit === true : null,
    };
    assertions.push(assertion('negativeControls.noImprovement.expectedVerdict', expectedVerdict, {
      ok: verdict.ok,
      benefit: verdict.benefit,
      outcome: attribution?.outcome ?? null,
      unattributedSavings: attribution?.unattributedSavings === true,
    }));
    assertions.push(assertion('negativeControls.noImprovement.classificationNoBenefit', classified, {
      kind: decision?.kind ?? null,
    }));
    assertions.push(assertion('negativeControls.noImprovement.taskBenefitGateNotTrue', gates?.taskBenefit !== true, {
      taskBenefitGate: gates?.taskBenefit ?? null,
    }));
  }

  // (d) record negative conclusion summary without marking unverified items true
  const allGatesBlocked = controls.wrongAnswer?.gateTaskBenefit !== true
    && controls.unattributed?.gateTaskBenefit !== true
    && controls.noImprovement?.gateTaskBenefit !== true;
  controls.conclusion = {
    allVariantsBlockedByTaskBenefitGate: allGatesBlocked,
    wrongAnswerRejectedByContract: controls.wrongAnswer?.measureWouldReject === true,
    unattributedClassifiedInsufficient: controls.unattributed?.classification?.kind === 'insufficient-evidence',
    noImprovementClassifiedNoBenefit: controls.noImprovement?.classification?.kind === 'no-benefit',
  };
  assertions.push(assertion('negativeControls.allVariantsBlockedByTaskBenefitGate', allGatesBlocked, {
    wrongAnswer: controls.wrongAnswer?.gateTaskBenefit,
    unattributed: controls.unattributed?.gateTaskBenefit,
    noImprovement: controls.noImprovement?.gateTaskBenefit,
  }));
  return { controls, assertions };
}

// ---------------------------------------------------------------------------
// Scenario runner
// ---------------------------------------------------------------------------
async function runScenario(scenario) {
  const startedAt = new Date().toISOString();
  const hostFileRelative = `scripts/acceptance/fixtures/${scenarioHostFile(scenario)}`;
  const candidateHost = await fs.readFile(path.join(repo, hostFileRelative), 'utf8');
  const hostSha256 = sha(candidateHost);
  const taskId = mintTaskId();

  // Fresh isolated home under the real temporary directory (resolved), never
  // the formal DSH_HOME. The home is created fresh after canonical checks.
  const tmpRoot = await fs.realpath(os.tmpdir());
  const rawRoot = await fs.mkdtemp(path.join(tmpRoot, 'task-benefit-fixtures-'));
  const root = await fs.realpath(rawRoot);
  isolatedPathSecrets.add(root);
  const home = path.join(root, 'home');
  let assertions = [];
  let fixtureRecord = null;
  let runRecord = null;
  let artifact = null;
  let sessions = null;
  let retries = 0;
  let totals = null;
  let deltas = null;
  let validation = null;
  let negativeControls = null;
  let errorRecord = null;
  let hold = false;

  try {
    await fs.mkdir(home, { mode: 0o700 });
    const homeReal = await fs.realpath(home);
    if (homeReal !== home) throw new Error('isolated home resolved to a different path after creation');
    if (!homeReal.startsWith(root + path.sep)) throw new Error('isolated home is not under the fresh work root');
    assertIsolatedHome(home);
    isolatedPathSecrets.add(home);

    const { task, files, answers } = buildTaskAndFiles(scenario, home);
    for (const file of files) sentinelSecrets.add(file.sentinel);
    await materializeFixtures(home, files);

    const taskSummary = {
      id: task.id,
      promptSha256: sha(normalizeTaskText(task.prompt)),
      expectSha256: sha(normalizeTaskText(task.expect)),
      answersSha256: taskAnswersDigest(answers),
    };
    fixtureRecord = {
      name: scenario,
      hostFile: hostFileRelative,
      hostSha256,
      files: files.map((file) => ({
        name: file.name,
        characters: file.text.length,
        ...(file.lines ? { lines: file.lines.length } : {}),
        sentinelSha256: sha(file.sentinel),
        sentinelLength: file.sentinel.length,
      })),
      taskId: task.id,
      channelTaskId: taskId,
      promptSha256: taskSummary.promptSha256,
      expectSha256: taskSummary.expectSha256,
      answersSha256: taskSummary.answersSha256,
      declaredMode: task.mode ?? null,
    };

    let result = null;
    let thrown = null;
    try {
      const maxToolText = scenario === 'capped' ? 72_000 : undefined;
      result = await produceTaskBenefit({
        home,
        taskId,
        task,
        candidateHost,
        improvement: 'context-policy',
        runs,
        model,
        binary,
        cli,
        ...(effectiveSerial ? { serial: true } : {}),
        ...(concurrency === null ? {} : { concurrency }),
        ...(maxToolText ? { maxToolText } : {}),
        log: (line) => console.log(`[${scenario}] ${line}`),
      });
    } catch (error) {
      thrown = error;
      errorRecord = projectError(error, [home, root]);
    }

    if (thrown !== null || result === null) {
      runRecord = {
        reportOk: false,
        artifactComplete: false,
        admission: { ok: false, basis: null, code: null, reason: null },
        error: errorRecord ?? { code: null, stage: 'produce', summary: 'producer returned no result', messageSha256: null },
      };
      sessions = { baseline: [], candidate: [] };
      assertions.push(assertion('producer.completed', false, errorRecord ?? { summary: 'producer returned no result' }));
      assertions.push(assertion('completion.resultOk', false, 'producer threw'));
      assertions.push(assertion('completion.artifactComplete', false, 'artifact unavailable'));
      assertions.push(assertion('completion.admissionOk', false, 'artifact unavailable'));
      assertions.push(assertion('completion.admissionBasisPairedCorrect', false, 'artifact unavailable'));
      assertions.push(assertion('answers.baselineCorrectEqualsRuns', false, 'artifact unavailable'));
      assertions.push(assertion('answers.candidateCorrectEqualsRuns', false, 'artifact unavailable'));
      assertions.push(assertion('answers.allReportSessionsCorrect', false, 'artifact unavailable'));
      assertions.push(assertion('answers.answersSha256Bound', false, 'artifact unavailable'));
      assertions.push(assertion('answers.strictContractVariants', false, 'artifact unavailable'));
      assertions.push(assertion('mechanism.adoptionSessionsExercisedAtLeastOne', false, 'artifact unavailable'));
      assertions.push(assertion('mechanism.adoptionSessionsExercisedEqualsRuns', false, 'artifact unavailable'));
      assertions.push(assertion('mechanism.candidateRowExercised', false, 'artifact unavailable'));
      assertions.push(assertion('mechanism.savingsObserved', false, 'artifact unavailable'));
      assertions.push(assertion('binding.validateProduced', false, 'artifact unavailable'));
      assertions.push(assertion('binding.efficiencyAttribution', false, 'artifact unavailable'));
      assertions.push(assertion('binding.negativeChecksRejected', false, 'artifact unavailable'));
      assertions.push(assertion('binding.taskFields', false, 'artifact unavailable'));
      assertions.push(assertion('binding.taskModeConsistent', false, 'artifact unavailable'));
      assertions.push(assertion('negativeControls.available', false, 'artifact unavailable'));
      negativeControls = {
        provenance: 'deterministic',
        sharesRealBindingFields: false,
        available: false,
        reason: 'artifact unavailable because the producer threw',
      };
    } else {
      artifact = result.artifact;
      const report = result.report ?? {};
      const admission = report.admission ?? {};
      runRecord = {
        reportOk: result.ok === true,
        artifactComplete: artifact?.complete === true,
        admission: {
          ok: admission.ok === true,
          basis: admission.basis ?? null,
          code: admission.code ?? null,
          reason: admission.reason ?? null,
          unread: admission.unread ?? null,
        },
        concurrency: Number.isInteger(report.concurrency) ? report.concurrency : null,
        serial: report.serial === true,
        preflight: report.preflight && typeof report.preflight === 'object'
          ? { ok: report.preflight.ok === true, wallMs: Number.isFinite(report.preflight.wallMs) ? report.preflight.wallMs : null }
          : null,
        attempts: Array.isArray(report.attempts) ? report.attempts.length : null,
        attemptLimits: report.attemptLimits ?? null,
        artifactFileWritten: typeof result.artifactFile === 'string',
      };

      const baselineRows = (report.sessions?.baseline ?? []).map(projectSession).filter(Boolean);
      const candidateRows = (report.sessions?.candidate ?? []).map(projectSession).filter(Boolean);
      sessions = { baseline: baselineRows, candidate: candidateRows };
      retries = Array.isArray(report.retries) ? report.retries.length : 0;
      totals = {
        method: DURATION_METHOD,
        baseline: totalsFor(baselineRows),
        candidate: totalsFor(candidateRows),
      };
      deltas = {
        turnsSaved: (artifact.baseline?.turns ?? 0) - (artifact.candidate?.turns ?? 0),
        toolCallsSaved: (artifact.baseline?.toolCalls ?? 0) - (artifact.candidate?.toolCalls ?? 0),
      };

      const { validation: bindingValidation, producedVerdict } = evaluateBinding({
        artifact, taskId, scenario, hostSha256, task, files, answers,
      });
      validation = bindingValidation;

      // Completion assertions
      assertions.push(assertion('completion.resultOk', result.ok === true));
      assertions.push(assertion('completion.artifactComplete', artifact.complete === true));
      assertions.push(assertion('completion.admissionOk', admission.ok === true, {
        code: admission.code ?? null, reason: admission.reason ?? null,
      }));
      assertions.push(assertion('completion.admissionBasisPairedCorrect', admission.basis === 'paired-correct', {
        basis: admission.basis ?? null,
      }));

      // Strict answer / report assertions
      assertions.push(assertion('answers.baselineCorrectEqualsRuns', artifact.baseline?.correct === runs, {
        correct: artifact.baseline?.correct ?? null, runs,
      }));
      assertions.push(assertion('answers.candidateCorrectEqualsRuns', artifact.candidate?.correct === runs, {
        correct: artifact.candidate?.correct ?? null, runs,
      }));
      const allRowsCorrect = [...baselineRows, ...candidateRows].length > 0
        && [...baselineRows, ...candidateRows].every((row) => row.correct === true);
      assertions.push(assertion('answers.allReportSessionsCorrect', allRowsCorrect, {
        baselineRows: baselineRows.length,
        candidateRows: candidateRows.length,
        baselineCorrect: baselineRows.filter((row) => row.correct).length,
        candidateCorrect: candidateRows.filter((row) => row.correct).length,
      }));
      assertions.push(assertion('answers.answersSha256Bound',
        artifact.task?.answersSha256 === taskAnswersDigest(answers)
          && artifact.task?.answersSha256 === fixtureRecord?.answersSha256,
        {
          artifactAnswersSha256: artifact.task?.answersSha256 ?? null,
          expectedAnswersSha256: taskAnswersDigest(answers),
        }));
      assertions.push(assertion('answers.strictContractVariants', bindingValidation.answerContract.ok, {
        variants: bindingValidation.answerContract.variants,
      }));

      // Mechanism assertions
      const sessionsExercised = Number.isInteger(artifact.adoption?.sessionsExercised) ? artifact.adoption.sessionsExercised : 0;
      const candidateRounds = Array.isArray(artifact.rounds?.candidate) ? artifact.rounds.candidate : [];
      const exercisedRows = candidateRounds.filter((row) => row?.exercised === true).length;
      assertions.push(assertion('mechanism.adoptionSessionsExercisedAtLeastOne', sessionsExercised >= 1, {
        sessionsExercised, runs,
      }));
      assertions.push(assertion('mechanism.adoptionSessionsExercisedEqualsRuns', sessionsExercised === runs, {
        sessionsExercised, runs,
      }));
      assertions.push(assertion('mechanism.candidateRowExercised', exercisedRows >= 1, {
        exercisedRounds: exercisedRows,
        candidateRounds: candidateRounds.length,
      }));
      assertions.push(assertion('mechanism.savingsObserved',
        (artifact.baseline?.turns ?? 0) > (artifact.candidate?.turns ?? 0)
          || (artifact.baseline?.toolCalls ?? 0) > (artifact.candidate?.toolCalls ?? 0),
        {
          turnsSaved: deltas.turnsSaved,
          toolCallsSaved: deltas.toolCallsSaved,
          baselineTurns: artifact.baseline?.turns ?? null,
          candidateTurns: artifact.candidate?.turns ?? null,
          baselineToolCalls: artifact.baseline?.toolCalls ?? null,
          candidateToolCalls: artifact.candidate?.toolCalls ?? null,
        }));

      // Evidence binding assertions
      assertions.push(assertion('binding.validateProduced', producedVerdict.ok === true && producedVerdict.benefit === true, {
        ok: producedVerdict.ok, benefit: producedVerdict.benefit, issues: producedVerdict.issues.slice(0, 6),
      }));
      assertions.push(assertion('binding.efficiencyAttribution',
        bindingValidation.produced.attributed === true && bindingValidation.produced.outcome === 'attributed',
        {
          attributed: bindingValidation.produced.attributed,
          outcome: bindingValidation.produced.outcome,
          unattributedSavings: bindingValidation.produced.unattributedSavings,
        }));
      const negativesOk = Object.values(bindingValidation.bindingNegatives).every((entry) => entry.rejected === true);
      assertions.push(assertion('binding.negativeChecksRejected', negativesOk, {
        wrongCandidateHostSha256: bindingValidation.bindingNegatives.wrongCandidateHostSha256.rejected,
        wrongTaskId: bindingValidation.bindingNegatives.wrongTaskId.rejected,
        wrongHostVersion: bindingValidation.bindingNegatives.wrongHostVersion.rejected,
      }));
      const fields = bindingValidation.bindingFields;
      const taskFieldsOk = fields.candidateHostSha256Matches === true
        && fields.modelMatches === true
        && fields.taskIdMatches === true
        && fields.taskIdValueMatches === true
        && fields.promptSha256 === fields.expectedPromptSha256
        && fields.expectSha256 === fields.expectedExpectSha256
        && fields.answersSha256 === fields.expectedAnswersSha256;
      assertions.push(assertion('binding.taskFields', taskFieldsOk, {
        candidateHostSha256Matches: fields.candidateHostSha256Matches,
        modelMatches: fields.modelMatches,
        taskIdMatches: fields.taskIdMatches,
        taskIdValueMatches: fields.taskIdValueMatches,
        promptSha256Matches: fields.promptSha256 === fields.expectedPromptSha256,
        expectSha256Matches: fields.expectSha256 === fields.expectedExpectSha256,
        answersSha256Matches: fields.answersSha256 === fields.expectedAnswersSha256,
      }));
      assertions.push(assertion('binding.taskModeConsistent', fields.taskModeOk === true, {
        declared: fields.taskModeDeclared,
        expected: fields.taskModeExpected,
        resolved: bindingValidation.produced.taskModeResolved,
      }));

      // Negative controls (deterministic, bound to real artifact fields)
      const negative = evaluateNegativeControls({
        artifact,
        binding: { hostSha256, taskId, improvement: 'context-policy', applicability: artifact.host },
      });
      negativeControls = negative.controls;
      assertions.push(...negative.assertions);

      // Privacy assertions on the raw artifact / projections before output
      const artifactText = JSON.stringify(artifact);
      const sentinelInArtifact = files.some((file) => artifactText.includes(file.sentinel));
      const homeInArtifact = artifactText.includes(home) || artifactText.includes(root);
      assertions.push(assertion('privacy.artifactHasNoSentinelText', sentinelInArtifact === false));
      assertions.push(assertion('privacy.artifactHasNoIsolatedPath', homeInArtifact === false));
    }
  } catch (error) {
    errorRecord = projectError(error, [home, root]);
    assertions.push(assertion('scenario.completed', false, errorRecord));
    negativeControls ??= {
      provenance: 'deterministic',
      sharesRealBindingFields: false,
      available: false,
      reason: 'scenario failed before controls were evaluated',
    };
  } finally {
    if (keep) {
      hold = true;
      keptRoots.push(root);
      console.log(`kept isolated directory: ${root}`);
    } else {
      await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    }
  }

  const scenarioOk = assertions.length > 0 && assertions.every((entry) => entry.ok === true);
  return {
    scenario,
    result: {
      ok: scenarioOk,
      startedAt,
      finishedAt: new Date().toISOString(),
      assertions,
      fixture: fixtureRecord,
      run: runRecord,
      artifact,
      sessions,
      retries,
      totals,
      deltas,
      validation,
      negativeControls,
      ...(errorRecord ? { error: errorRecord } : {}),
      ...(hold ? { kept: true } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
if (cliErrors.length > 0) {
  evidence.cliErrors = cliErrors;
  evidence.ok = false;
  await writeOut().catch((error) => console.error(`could not write evidence: ${sanitizeText(error?.message ?? error)}`));
  const cliErrorRecord = {
    code: null,
    stage: 'cli',
    summary: sanitizeText(cliErrors.join('; ')).slice(0, 240),
    messageSha256: sha(cliErrors.join('; ')),
  };
  await writeSamples(cliErrorRecord).catch((error) => console.error(`could not write samples: ${sanitizeText(error?.message ?? error)}`));
  console.error('Usage: node scripts/acceptance/run-task-benefit-fixtures.mjs --out <evidence.json> [--samples <path.jsonl>] [--scenario line|capped|all] [--runs 3] [--serial] [--concurrency 1-5] [--model <slug>] [--binary <path>] [--cli <path>] [--keep]');
  console.error(cliErrors.join('\n'));
  if (out) console.error(`evidence written: ${out}`);
  if (samples) console.error(`samples written: ${samples}`);
  process.exit(1);
}

try {
  for (const scenario of selectedScenarios) {
    console.log(`[${scenario}] starting isolated fixture run (runs=${runs}, model=${model})`);
    try {
      const { result } = await runScenario(scenario);
      evidence.scenarios[scenario] = result;
      const failed = result.assertions.filter((entry) => !entry.ok).map((entry) => entry.name);
      console.log(`[${scenario}] finished ok=${result.ok}${failed.length > 0 ? ` failed=${failed.join(',')}` : ''}`);
    } catch (error) {
      const errorRecord = projectError(error);
      evidence.scenarios[scenario] = {
        ok: false,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        assertions: [assertion('scenario.completed', false, errorRecord)],
        fixture: null,
        run: null,
        artifact: null,
        sessions: { baseline: [], candidate: [] },
        retries: 0,
        totals: null,
        deltas: null,
        validation: null,
        negativeControls: {
          provenance: 'deterministic',
          sharesRealBindingFields: false,
          available: false,
          reason: 'scenario threw before evaluation',
        },
        error: errorRecord,
      };
      console.error(`[${scenario}] aborted: ${errorRecord.summary}`);
    }
  }
  evidence.ok = selectedScenarios.length > 0
    && selectedScenarios.every((scenario) => evidence.scenarios[scenario]?.ok === true);
} catch (error) {
  evidence.ok = false;
  evidence.error = projectError(error);
  console.error(`fixture validation aborted: ${evidence.error.summary}`);
} finally {
  await writeOut().catch((error) => console.error(`could not write evidence: ${sanitizeText(error?.message ?? error)}`));
  await writeSamples(evidence.error ?? null).catch((error) => console.error(`could not write samples: ${sanitizeText(error?.message ?? error)}`));
}
if (keptRoots.length > 0) console.log(`kept isolated directories: ${keptRoots.join(', ')}`);
if (out) console.log(`evidence written: ${out}`);
if (samples) console.log(`samples written: ${samples}`);
process.exitCode = evidence.ok ? 0 : 1;
