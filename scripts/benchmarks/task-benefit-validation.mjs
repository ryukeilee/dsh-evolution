#!/usr/bin/env node
/**
 * Reproducible task-benefit validation benchmark.
 *
 * What this script does
 * ---------------------
 * 1. Replays the fixed deterministic fixture
 *    `scripts/benchmarks/fixtures/task-benefit-validation.cases.json` with two
 *    executors in alternating A/B order each round:
 *      - baseline: baseline commit's planSessionWaves / retryableSession /
 *        admitTaskSessions, executing every planned wave (historical full run);
 *      - candidate: current work tree's planSessionWaves /
 *        executeTaskBenefitSessions / admitTaskSessions (early-stop run).
 *    Rounds alternate A->B (odd) and B->A (even); both see identical fixture
 *    input and the same concurrency configuration. Results are checked for
 *    determinism and against independent fixture expected labels.
 * 2. Reports a weighted normal mixed workload (fixed fixture weights summing
 *    to 100) and whether a 10x / 90% reduction is actually reached.
 * 3. Runs the fixed attribution control sets for tool and context-policy forms
 *    through both baseline and candidate `validateTaskBenefit`, reporting TP /
 *    FP / TN / FN, precision and recall, and checking that candidate
 *    cross-metric false positives are zero.
 * 4. Exhaustively runs candidate `executeTaskBenefitSessions` over fixed
 *    efficiency/repair outcome sequences (runs=3, serial and concurrent-2) and
 *    compares every early stop with baseline `admitTaskSessions` over the same
 *    complete sequence.
 * 5. Separately reads optional real-model evidence (`--real-line`,
 *    `--real-capped`, or the default path
 *    `docs/performance/task-benefit-validation-real-20261220.json`). Missing
 *    or incomplete real evidence is marked `unverified`; it is never replaced
 *    by synthetic numbers. When `artifact.attempts.perSession` is present,
 *    real-evidence usage totals include every attempt (including voided retry
 *    attempts) and report `basis: "attempt-inclusive"`; otherwise retained
 *    session rows are used and labeled accordingly.
 *
 * Synthetic vs real boundary
 * --------------------------
 * Everything under `replay` and `mixedWorkload` is syntheticFixture: turns,
 * toolCalls, tokens and durationMs come from the fixed fixture rows, so real
 * provider latency and real model token usage remain unverified there. Only
 * the separate `real` section may report measured real-model numbers, and only
 * when the evidence file actually contains them.
 *
 * Usage
 * -----
 *   node scripts/benchmarks/task-benefit-validation.mjs \
 *     --baseline 1e1f33d0486d18e6639ab46d4bedba059d7ee863 \
 *     --out docs/performance/task-benefit-validation-synthetic-20261220.json \
 *     [--samples <path.jsonl>] [--rounds 5] [--baseline-tree <dir>] \
 *     [--real-line <path>] [--real-capped <path>]
 *
 * Optional `--samples <path.jsonl>` writes one JSON sample per line: every
 * replay case/round/executor side, every accuracy case/form/side, plus one
 * summary sample each for mixedWorkload, differential and real evidence.
 * Omitting --samples leaves the --out behavior unchanged.
 *
 * The default baseline tree is extracted from git archive into os.tmpdir() and
 * removed on exit. The script does not touch the work tree, network or any
 * formal DSH_HOME; it only reads git/repo files and writes --out, optional
 * --samples, plus its own temporary baseline extraction.
 *
 * Exit code: 0 only when replay, mixedWorkload, accuracy and differential
 * assertions all pass, and (when real evidence is provided) the real evidence
 * itself reports ok === true; otherwise 1. The output JSON is written either
 * way.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const SCRIPT_PATH = 'scripts/benchmarks/task-benefit-validation.mjs';
const DEFAULT_BASELINE = '1e1f33d0486d18e6639ab46d4bedba059d7ee863';
const DEFAULT_REAL_RELATIVE = 'docs/performance/task-benefit-validation-real-20261220.json';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixtureDir = path.join(repoRoot, 'scripts/benchmarks/fixtures');
const defaultRealPath = path.join(repoRoot, DEFAULT_REAL_RELATIVE);

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const clone = (value) => JSON.parse(JSON.stringify(value));
const round4 = (value) => Math.round(value * 10000) / 10000;
const percent = (saved, total) => (total > 0 ? round4((saved / total) * 100) : 0);

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const cliErrors = [];
const options = {
  baseline: DEFAULT_BASELINE,
  out: null,
  rounds: 5,
  baselineTree: null,
  realLine: null,
  realCapped: null,
  samples: null,
};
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
  if (arg === '--baseline') {
    const [value, next] = takeValue(index, '--baseline');
    if (value !== null) options.baseline = value;
    index = next;
  } else if (arg === '--out') {
    const [value, next] = takeValue(index, '--out');
    if (value !== null) options.out = value;
    index = next;
  } else if (arg === '--rounds') {
    const [value, next] = takeValue(index, '--rounds');
    if (value !== null) options.rounds = Number(value);
    index = next;
  } else if (arg === '--baseline-tree') {
    const [value, next] = takeValue(index, '--baseline-tree');
    if (value !== null) options.baselineTree = value;
    index = next;
  } else if (arg === '--real-line') {
    const [value, next] = takeValue(index, '--real-line');
    if (value !== null) options.realLine = value;
    index = next;
  } else if (arg === '--real-capped') {
    const [value, next] = takeValue(index, '--real-capped');
    if (value !== null) options.realCapped = value;
    index = next;
  } else if (arg === '--samples') {
    const [value, next] = takeValue(index, '--samples');
    if (value !== null) options.samples = value;
    index = next;
  } else {
    cliErrors.push(`unknown argument: ${arg}`);
  }
}
if (!options.out) cliErrors.push('--out <raw.json> is required');
if (!Number.isInteger(options.rounds) || options.rounds < 1 || options.rounds > 100) {
  cliErrors.push('--rounds must be an integer from 1 through 100');
}
if (typeof options.baseline !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(options.baseline)) {
  cliErrors.push('--baseline must be a git revision');
}
if (cliErrors.length > 0) {
  console.error('Usage: node scripts/benchmarks/task-benefit-validation.mjs --baseline <commit> --out <raw.json> [--samples <path.jsonl>] [--rounds 5] [--baseline-tree <dir>] [--real-line <path>] [--real-capped <path>]');
  for (const error of cliErrors) console.error(`error: ${error}`);
  process.exit(1);
}
const outPath = path.resolve(options.out);
const samplesPath = options.samples ? path.resolve(options.samples) : null;

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------
const assertion = (name, ok, detail) => ({ name, ok: ok === true, ...(detail === undefined ? {} : { detail }) });

function percentileSummary(values) {
  const sorted = (Array.isArray(values) ? values : [])
    .filter((value) => Number.isFinite(value))
    .map((value) => Math.round(value))
    .sort((left, right) => left - right);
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

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
}

function displayPath(filePath) {
  if (!filePath) return null;
  const resolved = path.resolve(filePath);
  const relative = path.relative(repoRoot, resolved);
  if (relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative;
  try {
    const homeRelative = path.relative(os.homedir(), resolved);
    if (homeRelative === '') return '<home>';
    if (!homeRelative.startsWith('..') && !path.isAbsolute(homeRelative)) return `<home>/${homeRelative}`;
  } catch { /* ignore */ }
  return `<external>/${path.basename(resolved)}`;
}

function sanitizeSummary(value, limit = 240) {
  let text;
  if (typeof value === 'string') text = value;
  else {
    try { text = JSON.stringify(value); } catch { text = String(value); }
  }
  if (typeof text !== 'string') text = String(text ?? '');
  text = text.replace(/\s+/gu, ' ').trim();
  if (text.includes(repoRoot)) text = text.split(repoRoot).join('<repo>');
  try {
    if (os.homedir()) text = text.split(os.homedir()).join('<home>');
  } catch { /* ignore */ }
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

async function readJsonIfExists(filePath) {
  try {
    const text = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(text);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Replay stats / fixture runner
// ---------------------------------------------------------------------------
function normalizeExecution(execution) {
  return {
    plannedSessions: execution.plannedSessions,
    executedSessions: execution.executedSessions,
    skippedSessions: execution.skippedSessions,
    sessionAttempts: execution.sessionAttempts,
    retriedSessions: execution.retriedSessions,
    retryAttempts: execution.retryAttempts,
    executedBySide: execution.executedBySide,
    skippedBySide: execution.skippedBySide,
    bySide: execution.bySide,
    state: execution.state,
    stopReason: execution.stopReason ?? null,
    stopDetail: execution.stopDetail ?? null,
    stopBatch: execution.stopBatch ?? null,
  };
}

function summarizeExecutorResult(result, { runs, mode, wallMs, kind }) {
  const retained = {
    baseline: Array.isArray(result.sessions?.baseline) ? result.sessions.baseline : [],
    candidate: Array.isArray(result.sessions?.candidate) ? result.sessions.candidate : [],
  };
  const attemptLog = Array.isArray(result.attemptLog) ? result.attemptLog : [];
  const sessionRetries = Array.isArray(result.sessionRetries) ? result.sessionRetries : [];
  const allRows = [...retained.baseline, ...retained.candidate];
  const sumAttempts = (key) => attemptLog.reduce((total, entry) => total + (Number.isFinite(entry?.[key]) ? entry[key] : 0), 0);
  const executedSessions = allRows.length;
  const plannedSessions = runs * 2;
  const skippedSessions = Math.max(0, plannedSessions - executedSessions);
  const sessionAttempts = attemptLog.length;
  const retriedSessions = sessionRetries.length;
  const retryAttempts = Math.max(0, sessionAttempts - executedSessions);
  const execution = result.execution
    ? normalizeExecution(result.execution)
    : {
      plannedSessions,
      executedSessions,
      skippedSessions,
      sessionAttempts,
      retriedSessions,
      retryAttempts,
      executedBySide: { baseline: retained.baseline.length, candidate: retained.candidate.length },
      skippedBySide: { baseline: runs - retained.baseline.length, candidate: runs - retained.candidate.length },
      state: skippedSessions > 0 ? 'failed' : 'complete',
      stopReason: null,
      stopDetail: null,
      stopBatch: null,
    };
  const admission = result.admission ?? null;
  const voidReasons = {
    pilot_transport_failure: attemptLog.filter((entry) => entry?.voidReason === 'pilot-transport-failure').length,
    answered_without_task_reads: attemptLog.filter((entry) => entry?.voidReason === 'answered-without-task-reads').length,
  };
  const cohortSummary = (side) => {
    const rows = retained[side];
    const attempts = attemptLog.filter((entry) => entry?.side === side);
    return {
      executedSessions: rows.length,
      skippedSessions: Math.max(0, runs - rows.length),
      sessionAttempts: attempts.length,
      retriedSessions: sessionRetries.filter((entry) => entry.side === side).length,
      retryAttempts: Math.max(0, attempts.length - rows.length),
      modelCalls: attempts.reduce((total, entry) => total + (Number.isFinite(entry?.turns) ? entry.turns : 0), 0),
      toolCalls: attempts.reduce((total, entry) => total + (Number.isFinite(entry?.toolCalls) ? entry.toolCalls : 0), 0),
      tokens: attempts.reduce((total, entry) => total + (Number.isFinite(entry?.tokens) ? entry.tokens : 0), 0),
      durationMs: {
        source: 'syntheticFixture',
        retainedSessions: percentileSummary(rows.map((row) => row?.durationMs)),
        attempts: percentileSummary(attempts.map((entry) => entry?.durationMs)),
      },
      retainedLabels: rows.map((row) => row?.label ?? null),
    };
  };
  return {
    kind,
    mode,
    plannedSessions,
    executedSessions,
    skippedSessions,
    sessionAttempts,
    retriedSessions,
    retryAttempts,
    modelCalls: sumAttempts('turns'),
    toolCalls: sumAttempts('toolCalls'),
    tokens: sumAttempts('tokens'),
    tokenBasis: {
      source: 'syntheticFixture',
      realModelTokens: 'unverified',
    },
    executedBySessionSide: { baseline: retained.baseline.length, candidate: retained.candidate.length },
    execution,
    admission: admission ? {
      ok: admission.ok === true,
      code: admission.code ?? null,
      reason: admission.reason ?? null,
      basis: admission.basis ?? null,
      unread: admission.unread ?? null,
    } : { ok: false, code: null, reason: null, basis: null, unread: null },
    voidReasons,
    durationMs: {
      source: 'syntheticFixture',
      realProviderLatency: 'unverified',
      retainedSessions: percentileSummary(allRows.map((row) => row?.durationMs)),
      attempts: percentileSummary(attemptLog.map((entry) => entry?.durationMs)),
    },
    cohorts: { baseline: cohortSummary('baseline'), candidate: cohortSummary('candidate') },
    schedulerHarnessWallMs: {
      source: 'non-model harness elapsed',
      medianMs: Math.round(wallMs * 1000) / 1000,
      p95Ms: Math.round(wallMs * 1000) / 1000,
      samples: 1,
    },
    rawSamples: {
      retainedLabels: {
        baseline: retained.baseline.map((row) => row?.label ?? null),
        candidate: retained.candidate.map((row) => row?.label ?? null),
      },
      attemptLog: attemptLog.map((entry) => clone(entry)),
      sessionRetries: clone(sessionRetries),
    },
  };
}

function makeReplayRunner(caseSpec, outcomeCatalog) {
  const used = new Map();
  return async (side, label) => {
    if (side !== 'baseline' && side !== 'candidate') throw new Error(`unexpected fixture side: ${String(side)}`);
    const match = new RegExp(`^${side}-(\\d+)`).exec(label);
    if (!match) throw new Error(`unexpected fixture attempt label: ${label}`);
    const repetition = Number(match[1]) - 1;
    if (repetition < 0 || repetition >= caseSpec.runs) throw new Error(`fixture repetition out of range: ${label}`);
    const key = `${side}:${repetition}`;
    const index = used.get(key) ?? 0;
    const listed = caseSpec.attempts?.[side]?.[repetition];
    if (!Array.isArray(listed) || listed.length === 0) throw new Error(`fixture slot missing: ${key}`);
    if (index >= listed.length) throw new Error(`fixture attempt exhausted for ${key}: ${label}`);
    const outcomeName = listed[index];
    const template = outcomeCatalog?.[outcomeName];
    if (!template || typeof template !== 'object') throw new Error(`unknown fixture outcome: ${String(outcomeName)}`);
    used.set(key, index + 1);
    return { ...clone(template), label, side };
  };
}

async function runBaselineExecutor({ baselineTB, caseSpec, outcomeCatalog }) {
  const runs = caseSpec.runs;
  const runAttempt = makeReplayRunner(caseSpec, outcomeCatalog);
  const waves = baselineTB.planSessionWaves({ runs, concurrency: caseSpec.concurrency ?? 2, serial: caseSpec.serial === true });
  const sessions = { baseline: new Array(runs), candidate: new Array(runs) };
  const sessionRetries = [];
  const attemptLog = [];
  const started = performance.now();

  const runOne = async (side, repetition) => {
    const label = `${side}-${repetition + 1}`;
    const attempts = [];
    const record = async (attemptLabel) => {
      const row = await runAttempt(side, attemptLabel);
      attempts.push({ row, attemptLabel, voided: false, voidReason: null });
      return row;
    };
    let row = await record(label);
    if (baselineTB.retryableSession(row)) {
      attempts[0].voided = true;
      attempts[0].voidReason = 'pilot-transport-failure';
      row = await record(label + '-retry');
    }
    if (row.ok === true && row.answeredWithoutTaskReads === true) {
      const prior = attempts.at(-1);
      prior.voided = true;
      prior.voidReason = 'answered-without-task-reads';
      row = await record(label + '-unread-retry-1');
    }
    sessions[side][repetition] = row;
    attempts.forEach((attempt, index) => {
      attemptLog.push({
        side,
        repetition: repetition + 1,
        attempt: index + 1,
        label: attempt.row?.label ?? attempt.attemptLabel,
        voided: attempt.voided,
        voidReason: attempt.voidReason,
        ok: attempt.row?.ok,
        correct: attempt.row?.correct,
        taskReadsComplete: attempt.row?.taskReadsComplete,
        taskReadsStarted: attempt.row?.taskReadsStarted,
        turns: attempt.row?.turns,
        toolCalls: attempt.row?.toolCalls,
        tokens: attempt.row?.tokens,
        durationMs: attempt.row?.durationMs,
      });
    });
    if (attempts.length > 1) {
      sessionRetries.push({
        side,
        repetition: repetition + 1,
        attempts: attempts.map(({ row: attemptRow, attemptLabel, voidReason }) => ({
          label: attemptRow?.label ?? attemptLabel,
          ok: attemptRow?.ok,
          failedTurns: attemptRow?.failedTurns,
          toolFailures: attemptRow?.toolFailures,
          ...(attemptRow?.failureReasons ? { failureReasons: attemptRow.failureReasons } : {}),
          tokens: attemptRow?.tokens,
          durationMs: attemptRow?.durationMs,
          voidReason,
        })),
      });
    }
    return row;
  };

  for (const wave of waves) {
    for (const side of wave.order) {
      const settled = await Promise.allSettled(wave.repetitions.map((repetition) => runOne(side, repetition)));
      const rejected = settled.find((entry) => entry.status === 'rejected');
      if (rejected) throw rejected.reason;
    }
  }
  const wallMs = performance.now() - started;
  const baseline = sessions.baseline.filter(Boolean);
  const candidate = sessions.candidate.filter(Boolean);
  sessionRetries.sort((left, right) => left.repetition - right.repetition
    || (left.side === right.side ? 0 : left.side === 'candidate' ? -1 : 1));
  attemptLog.sort((left, right) => left.repetition - right.repetition
    || (left.side === right.side ? 0 : left.side === 'candidate' ? -1 : 1)
    || left.attempt - right.attempt);
  const admission = baselineTB.admitTaskSessions({
    mode: caseSpec.mode,
    baseline,
    candidate,
    attemptLog,
  });
  const executedSessions = baseline.length + candidate.length;
  const plannedSessions = runs * 2;
  const execution = {
    plannedSessions,
    executedSessions,
    sessionAttempts: attemptLog.length,
    retriedSessions: sessionRetries.length,
    retryAttempts: Math.max(0, attemptLog.length - executedSessions),
    skippedSessions: Math.max(0, plannedSessions - executedSessions),
    executedBySide: { baseline: baseline.length, candidate: candidate.length },
    skippedBySide: { baseline: runs - baseline.length, candidate: runs - candidate.length },
    bySide: {
      baseline: {
        plannedSessions: runs,
        executedSessions: baseline.length,
        skippedSessions: runs - baseline.length,
        sessionAttempts: attemptLog.filter((entry) => entry.side === 'baseline').length,
        retriedSessions: sessionRetries.filter((entry) => entry.side === 'baseline').length,
        retryAttempts: Math.max(0, attemptLog.filter((entry) => entry.side === 'baseline').length - baseline.length),
      },
      candidate: {
        plannedSessions: runs,
        executedSessions: candidate.length,
        skippedSessions: runs - candidate.length,
        sessionAttempts: attemptLog.filter((entry) => entry.side === 'candidate').length,
        retriedSessions: sessionRetries.filter((entry) => entry.side === 'candidate').length,
        retryAttempts: Math.max(0, attemptLog.filter((entry) => entry.side === 'candidate').length - candidate.length),
      },
    },
    state: 'complete',
    stopReason: null,
    stopDetail: null,
    stopBatch: null,
  };
  return {
    sessions: { baseline, candidate },
    baseline,
    candidate,
    sessionRetries,
    attemptLog,
    execution,
    admission,
    wallMs,
  };
}

async function runCandidateExecutor({ candidateTB, caseSpec, outcomeCatalog }) {
  const runs = caseSpec.runs;
  const runAttempt = makeReplayRunner(caseSpec, outcomeCatalog);
  const waves = candidateTB.planSessionWaves({ runs, concurrency: caseSpec.concurrency ?? 2, serial: caseSpec.serial === true });
  const started = performance.now();
  const executed = await candidateTB.executeTaskBenefitSessions({
    waves,
    mode: caseSpec.mode,
    runs,
    runAttempt,
  });
  const wallMs = performance.now() - started;
  const admission = candidateTB.admitTaskSessions({
    mode: caseSpec.mode,
    baseline: executed.sessions.baseline,
    candidate: executed.sessions.candidate,
    attemptLog: executed.attemptLog,
  });
  return { ...executed, admission, wallMs };
}

function compareReplaySideExpected(actual, expected, label) {
  const mismatches = [];
  const expectKeys = [
    'executedSessions', 'skippedSessions', 'sessionAttempts', 'retriedSessions', 'retryAttempts',
    'modelCalls', 'toolCalls', 'tokens',
  ];
  for (const key of expectKeys) {
    if (Object.hasOwn(expected, key) && actual[key] !== expected[key]) {
      mismatches.push(`${label}.${key}: expected ${expected[key]}, got ${actual[key]}`);
    }
  }
  if (expected.executedBySessionSide) {
    if (JSON.stringify(actual.executedBySessionSide) !== JSON.stringify(expected.executedBySessionSide)) {
      mismatches.push(`${label}.executedBySessionSide: expected ${JSON.stringify(expected.executedBySessionSide)}, got ${JSON.stringify(actual.executedBySessionSide)}`);
    }
  }
  if (expected.execution) {
    for (const key of ['state', 'stopReason', 'stopBatch']) {
      if (Object.hasOwn(expected.execution, key)
        && JSON.stringify(actual.execution?.[key] ?? null) !== JSON.stringify(expected.execution[key] ?? null)) {
        mismatches.push(`${label}.execution.${key}: expected ${JSON.stringify(expected.execution[key])}, got ${JSON.stringify(actual.execution?.[key] ?? null)}`);
      }
    }
  }
  if (expected.admission) {
    for (const key of ['ok', 'basis', 'code']) {
      if (Object.hasOwn(expected.admission, key) && actual.admission?.[key] !== expected.admission[key]) {
        mismatches.push(`${label}.admission.${key}: expected ${JSON.stringify(expected.admission[key])}, got ${JSON.stringify(actual.admission?.[key])}`);
      }
    }
  }
  if (expected.voidReasons) {
    for (const [key, value] of Object.entries(expected.voidReasons)) {
      if (actual.voidReasons?.[key] !== value) {
        mismatches.push(`${label}.voidReasons.${key}: expected ${value}, got ${actual.voidReasons?.[key]}`);
      }
    }
  }
  return mismatches;
}

async function runReplay({ baselineTB, candidateTB, fixture, rounds }) {
  const outcomeCatalog = fixture.outcomeCatalog ?? {};
  const cases = Array.isArray(fixture.cases) ? fixture.cases : [];
  const roundOrders = Array.from({ length: rounds }, (_, round) => (round % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline']));
  const caseResults = [];
  const replayAssertions = [];
  const replaySamples = [];

  for (const caseSpec of cases) {
    const perRound = [];
    let firstBaseline = null;
    let firstCandidate = null;
    let deterministic = true;
    let signature = null;
    const wallSamples = { baseline: [], candidate: [] };

    for (let round = 0; round < rounds; round += 1) {
      const order = roundOrders[round];
      const roundData = {};
      for (const executorSide of order) {
        if (executorSide === 'baseline') {
          const rawResult = await runBaselineExecutor({ baselineTB, caseSpec, outcomeCatalog });
          const summary = summarizeExecutorResult(rawResult, {
            runs: caseSpec.runs,
            mode: caseSpec.mode,
            wallMs: rawResult.wallMs,
            kind: 'baseline-full-execution',
          });
          roundData.baseline = summary;
          if (firstBaseline === null) firstBaseline = summary;
          wallSamples.baseline.push(rawResult.wallMs);
        } else {
          const rawResult = await runCandidateExecutor({ candidateTB, caseSpec, outcomeCatalog });
          const summary = summarizeExecutorResult(rawResult, {
            runs: caseSpec.runs,
            mode: caseSpec.mode,
            wallMs: rawResult.wallMs,
            kind: 'candidate-early-stop-execution',
          });
          roundData.candidate = summary;
          if (firstCandidate === null) firstCandidate = summary;
          wallSamples.candidate.push(rawResult.wallMs);
        }
        const roundSideSummary = roundData[executorSide];
        replaySamples.push({
          kind: 'replay-sample',
          caseId: caseSpec.id,
          round: round + 1,
          order,
          orderLabel: order.join('->'),
          side: executorSide,
          mode: caseSpec.mode,
          runs: caseSpec.runs,
          concurrency: caseSpec.concurrency ?? 2,
          serial: caseSpec.serial === true,
          executedSessions: roundSideSummary.executedSessions,
          skippedSessions: roundSideSummary.skippedSessions,
          sessionAttempts: roundSideSummary.sessionAttempts,
          retriedSessions: roundSideSummary.retriedSessions,
          retryAttempts: roundSideSummary.retryAttempts,
          modelCalls: roundSideSummary.modelCalls,
          toolCalls: roundSideSummary.toolCalls,
          tokens: roundSideSummary.tokens,
          admission: clone(roundSideSummary.admission),
          execution: clone(roundSideSummary.execution),
          stopReason: roundSideSummary.execution.stopReason,
          stopDetail: roundSideSummary.execution.stopDetail,
          stopBatch: clone(roundSideSummary.execution.stopBatch),
          schedulerHarnessWallMs: roundSideSummary.schedulerHarnessWallMs.medianMs,
          durationMs: clone(roundSideSummary.durationMs),
          voidReasons: clone(roundSideSummary.voidReasons),
        });
      }
      const stripped = {};
      for (const side of ['baseline', 'candidate']) {
        const item = clone(roundData[side]);
        delete item.schedulerHarnessWallMs;
        stripped[side] = item;
      }
      const digest = sha256(JSON.stringify(stripped));
      if (signature === null) signature = digest;
      else if (signature !== digest) deterministic = false;
      perRound.push({ round: round + 1, order, digest });
    }

    for (const side of ['baseline', 'candidate']) {
      const summary = side === 'baseline' ? firstBaseline : firstCandidate;
      summary.schedulerHarnessWallMs = {
        source: 'non-model harness elapsed (across alternating A/B rounds)',
        ...percentileSummary(wallSamples[side]),
        rawMs: wallSamples[side].map((value) => Math.round(value * 1000) / 1000),
      };
    }
    const base = firstBaseline;
    const cand = firstCandidate;
    const savings = {
      sessions: percent(base.executedSessions - cand.executedSessions, base.executedSessions),
      modelCalls: percent(base.modelCalls - cand.modelCalls, base.modelCalls),
      toolCalls: percent(base.toolCalls - cand.toolCalls, base.toolCalls),
      tokens: percent(base.tokens - cand.tokens, base.tokens),
    };
    const mismatches = [
      ...compareReplaySideExpected(base, caseSpec.expected?.baseline ?? {}, 'baseline'),
      ...compareReplaySideExpected(cand, caseSpec.expected?.candidate ?? {}, 'candidate'),
    ];
    if (caseSpec.expected?.savingsPercent) {
      for (const metric of ['sessions', 'modelCalls', 'toolCalls', 'tokens']) {
        if (Object.hasOwn(caseSpec.expected.savingsPercent, metric)
          && Math.abs(savings[metric] - caseSpec.expected.savingsPercent[metric]) > 0.01) {
          mismatches.push(`savingsPercent.${metric}: expected ${caseSpec.expected.savingsPercent[metric]}, got ${savings[metric]}`);
        }
      }
    }
    const expectedMatch = mismatches.length === 0;
    const casePass = deterministic && expectedMatch;
    replayAssertions.push(assertion(`replay.case.${caseSpec.id}.expected`, expectedMatch, { mismatches }));
    replayAssertions.push(assertion(`replay.case.${caseSpec.id}.deterministic`, deterministic, {
      rounds,
      digest: signature,
    }));
    caseResults.push({
      id: caseSpec.id,
      description: caseSpec.description,
      mode: caseSpec.mode,
      improvement: caseSpec.improvement,
      runs: caseSpec.runs,
      concurrency: caseSpec.concurrency ?? 2,
      serial: caseSpec.serial === true,
      expected: caseSpec.expected,
      results: {
        baseline: base,
        candidate: cand,
      },
      savingsPercent: savings,
      savingsPercentRoundedOneDecimal: {
        sessions: Number(savings.sessions.toFixed(1)),
        modelCalls: Number(savings.modelCalls.toFixed(1)),
        toolCalls: Number(savings.toolCalls.toFixed(1)),
        tokens: Number(savings.tokens.toFixed(1)),
      },
      savings: {
        sessions: base.executedSessions - cand.executedSessions,
        modelCalls: base.modelCalls - cand.modelCalls,
        toolCalls: base.toolCalls - cand.toolCalls,
        tokens: base.tokens - cand.tokens,
      },
      deterministic,
      deterministicDigest: signature,
      roundOrders: perRound,
      expectedMatch,
      mismatches,
      pass: casePass,
    });
  }

  const byId = new Map(caseResults.map((entry) => [entry.id, entry]));
  const get = (id) => byId.get(id) ?? null;

  const r3First = get('eff-r3-dual-first-batch-failure');
  replayAssertions.push(assertion('replay.firstBatchDualR3', Boolean(r3First
    && r3First.results.candidate.executedSessions <= 2
    && r3First.results.candidate.skippedSessions >= 4
    && r3First.savingsPercent.sessions >= 66.66), r3First ? {
    executedSessions: r3First.results.candidate.executedSessions,
    skippedSessions: r3First.results.candidate.skippedSessions,
    sessionSavingsPercent: r3First.savingsPercent.sessions,
  } : null));

  const r5First = get('eff-r5-dual-first-batch-failure');
  replayAssertions.push(assertion('replay.firstBatchDualR5', Boolean(r5First
    && r5First.results.candidate.executedSessions <= 2
    && r5First.results.candidate.skippedSessions >= 8
    && r5First.savingsPercent.sessions >= 80), r5First ? {
    executedSessions: r5First.results.candidate.executedSessions,
    skippedSessions: r5First.results.candidate.skippedSessions,
    sessionSavingsPercent: r5First.savingsPercent.sessions,
  } : null));

  const midDual = get('eff-r5-dual-mid-failure');
  const midSerial = get('eff-r3-serial-mid-failure');
  const midOk = Boolean(midDual && midSerial
    && midDual.results.candidate.executedSessions === 4
    && midDual.results.candidate.execution.stopBatch?.side === 'baseline'
    && JSON.stringify(midDual.results.candidate.execution.stopBatch?.repetitions) === JSON.stringify([1, 3])
    && JSON.stringify(midDual.results.candidate.rawSamples.retainedLabels.candidate) === JSON.stringify(['candidate-1', 'candidate-3'])
    && JSON.stringify(midDual.results.candidate.rawSamples.retainedLabels.baseline) === JSON.stringify(['baseline-1', 'baseline-3'])
    && midSerial.results.candidate.executedSessions === 3
    && JSON.stringify(midSerial.results.candidate.rawSamples.retainedLabels.candidate) === JSON.stringify(['candidate-1'])
    && JSON.stringify(midSerial.results.candidate.rawSamples.retainedLabels.baseline) === JSON.stringify(['baseline-1', 'baseline-2'])
  );
  replayAssertions.push(assertion('replay.midFailureStopsBeforeLaterBatchesAndCompletesStartedBatch', midOk, {
    dual: midDual ? {
      executedSessions: midDual.results.candidate.executedSessions,
      retained: midDual.results.candidate.rawSamples.retainedLabels,
      stopBatch: midDual.results.candidate.execution.stopBatch,
    } : null,
    serial: midSerial ? {
      executedSessions: midSerial.results.candidate.executedSessions,
      retained: midSerial.results.candidate.rawSamples.retainedLabels,
      stopBatch: midSerial.results.candidate.execution.stopBatch,
    } : null,
  }));

  const lastCases = [get('eff-r3-dual-last-batch-failure'), get('eff-r3-serial-last-batch-failure')].filter(Boolean);
  const lastOk = lastCases.length === 2 && lastCases.every((entry) =>
    entry.results.candidate.executedSessions === 6
    && entry.results.candidate.skippedSessions === 0
    && entry.results.candidate.sessionAttempts === 6
    && entry.results.candidate.modelCalls === entry.results.baseline.modelCalls
    && entry.results.candidate.execution.state === 'complete'
    && entry.results.candidate.execution.stopReason === null
    && entry.results.candidate.admission.ok === false);
  replayAssertions.push(assertion('replay.lastBatchFailureKeepsNecessarySamplesWithoutExtraCalls', lastOk, lastCases.map((entry) => ({
    id: entry.id,
    executedSessions: entry.results.candidate.executedSessions,
    sessionAttempts: entry.results.candidate.sessionAttempts,
    modelCalls: entry.results.candidate.modelCalls,
    baselineModelCalls: entry.results.baseline.modelCalls,
    state: entry.results.candidate.execution.state,
    admissionOk: entry.results.candidate.admission.ok,
  }))));

  const successCases = ['eff-r3-dual-all-success', 'eff-r3-serial-all-success', 'eff-r5-dual-all-success', 'eff-r5-serial-all-success']
    .map((id) => get(id)).filter(Boolean);
  const successOk = successCases.length === 4 && successCases.every((entry) =>
    entry.results.candidate.executedSessions === entry.results.baseline.executedSessions
    && entry.results.candidate.sessionAttempts === entry.results.baseline.sessionAttempts
    && entry.results.candidate.modelCalls === entry.results.baseline.modelCalls
    && entry.results.candidate.skippedSessions === 0
    && entry.results.candidate.admission.ok === true
    && entry.results.candidate.admission.basis === 'paired-correct');
  replayAssertions.push(assertion('replay.allSuccessTasksEqualSamplesAndModelCalls', successOk, successCases.map((entry) => ({
    id: entry.id,
    executedSessions: entry.results.candidate.executedSessions,
    baselineExecutedSessions: entry.results.baseline.executedSessions,
    sessionAttempts: entry.results.candidate.sessionAttempts,
    modelCalls: entry.results.candidate.modelCalls,
    baselineModelCalls: entry.results.baseline.modelCalls,
  }))));

  const transport = get('eff-r3-serial-legal-transport-retry');
  const unread = get('eff-r3-dual-legal-unread-retry');
  const retryOk = Boolean(transport && unread
    && transport.results.candidate.sessionAttempts === 7
    && transport.results.candidate.retriedSessions === 1
    && transport.results.candidate.retryAttempts === 1
    && transport.results.candidate.voidReasons.pilot_transport_failure === 1
    && transport.results.candidate.voidReasons.answered_without_task_reads === 0
    && transport.results.candidate.admission.ok === true
    && transport.results.candidate.admission.basis === 'paired-correct'
    && unread.results.candidate.sessionAttempts === 7
    && unread.results.candidate.retriedSessions === 1
    && unread.results.candidate.retryAttempts === 1
    && unread.results.candidate.voidReasons.answered_without_task_reads === 1
    && unread.results.candidate.voidReasons.pilot_transport_failure === 0
    && unread.results.candidate.admission.ok === true
    && unread.results.candidate.admission.basis === 'paired-correct');
  replayAssertions.push(assertion('replay.legalRetryAccounting', retryOk, {
    transport: transport ? {
      sessionAttempts: transport.results.candidate.sessionAttempts,
      retriedSessions: transport.results.candidate.retriedSessions,
      voidReasons: transport.results.candidate.voidReasons,
    } : null,
    unread: unread ? {
      sessionAttempts: unread.results.candidate.sessionAttempts,
      retriedSessions: unread.results.candidate.retriedSessions,
      voidReasons: unread.results.candidate.voidReasons,
    } : null,
  }));

  const recovered = get('repair-r5-dual-baseline-recovered');
  const paired = get('repair-r3-serial-paired-repair');
  const repairOk = Boolean(recovered && paired
    && recovered.results.candidate.executedSessions === 10
    && recovered.results.candidate.skippedSessions === 0
    && recovered.results.candidate.sessionAttempts === 10
    && recovered.results.candidate.modelCalls === recovered.results.baseline.modelCalls
    && recovered.results.candidate.execution.state === 'complete'
    && recovered.results.candidate.execution.stopReason === null
    && recovered.results.candidate.admission.ok === true
    && recovered.results.candidate.admission.basis === 'baseline-recovered'
    && recovered.results.baseline.admission.ok === true
    && recovered.results.baseline.admission.basis === 'baseline-recovered'
    && paired.results.candidate.executedSessions === 6
    && paired.results.candidate.admission.ok === true
    && paired.results.candidate.admission.basis === 'paired-repair');
  replayAssertions.push(assertion('replay.repairBaselineRecoveredFullExecution', repairOk, recovered ? {
    executedSessions: recovered.results.candidate.executedSessions,
    skippedSessions: recovered.results.candidate.skippedSessions,
    admission: recovered.results.candidate.admission,
    baselineAdmission: recovered.results.baseline.admission,
    pairedRepairAdmission: paired?.results?.candidate?.admission ?? null,
  } : null));

  const aggregateTotals = { sessions: 0, modelCalls: 0, toolCalls: 0, tokens: 0 };
  const aggregateSum = { baseline: { executedSessions: 0, modelCalls: 0, toolCalls: 0, tokens: 0 }, candidate: { executedSessions: 0, modelCalls: 0, toolCalls: 0, tokens: 0 } };
  for (const entry of caseResults) {
    for (const side of ['baseline', 'candidate']) {
      aggregateSum[side].executedSessions += entry.results[side].executedSessions;
      aggregateSum[side].modelCalls += entry.results[side].modelCalls;
      aggregateSum[side].toolCalls += entry.results[side].toolCalls;
      aggregateSum[side].tokens += entry.results[side].tokens;
    }
  }
  aggregateTotals.sessions = percent(aggregateSum.baseline.executedSessions - aggregateSum.candidate.executedSessions, aggregateSum.baseline.executedSessions);
  aggregateTotals.modelCalls = percent(aggregateSum.baseline.modelCalls - aggregateSum.candidate.modelCalls, aggregateSum.baseline.modelCalls);
  aggregateTotals.toolCalls = percent(aggregateSum.baseline.toolCalls - aggregateSum.candidate.toolCalls, aggregateSum.baseline.toolCalls);
  aggregateTotals.tokens = percent(aggregateSum.baseline.tokens - aggregateSum.candidate.tokens, aggregateSum.baseline.tokens);

  const pass = replayAssertions.every((entry) => entry.ok === true);
  return {
    syntheticFixture: true,
    rounds,
    schedule: {
      method: 'alternating A/B per case; odd rounds baseline->candidate, even rounds candidate->baseline',
      orders: roundOrders.map((order) => order.join('->')),
    },
    fixturePath: 'scripts/benchmarks/fixtures/task-benefit-validation.cases.json',
    cases: caseResults,
    aggregate: {
      executorTotals: aggregateSum,
      savingsPercent: aggregateTotals,
      note: 'Aggregate sums all replay cases across both executors; it is not a workload model.',
    },
    assertions: replayAssertions,
    metricBasis: {
      durations: 'synthetic fixture durationMs; source syntheticFixture; real provider latency unverified',
      tokens: 'synthetic fixture tokens; real model token usage unverified',
      modelCalls: 'sum of fixture turns across every attempt (including voided retry attempts)',
      schedulerHarnessWallMs: 'non-model harness elapsed time across rounds',
    },
    unverified: ['real-provider-latency', 'real-model-token-usage'],
    samples: replaySamples,
    pass,
  };
}

// ---------------------------------------------------------------------------
// Mixed workload
// ---------------------------------------------------------------------------
function runMixedWorkload({ replay, fixture }) {
  const mixed = fixture.mixedWorkload ?? {};
  const entries = Array.isArray(mixed.entries) ? mixed.entries : [];
  const byId = new Map(replay.cases.map((entry) => [entry.id, entry]));
  const assertions = [];
  const totalWeight = entries.reduce((total, entry) => total + (Number.isFinite(entry?.weight) ? entry.weight : 0), 0);
  assertions.push(assertion('mixedWorkload.weightsTotal', mixed.weightsTotal === 100 && totalWeight === 100, {
    declared: mixed.weightsTotal,
    actualSum: totalWeight,
  }));
  const rows = [];
  const weighted = { sessions: 0, modelCalls: 0, toolCalls: 0, tokens: 0 };
  let allEntriesFound = true;
  for (const entry of entries) {
    const caseResult = byId.get(entry.caseId);
    if (!caseResult) {
      allEntriesFound = false;
      rows.push({ id: entry.id, caseId: entry.caseId, weight: entry.weight, found: false });
      continue;
    }
    const share = (entry.weight / 100);
    const contribution = {};
    for (const metric of ['sessions', 'modelCalls', 'toolCalls', 'tokens']) {
      contribution[metric] = round4(caseResult.savingsPercent[metric] * share);
      weighted[metric] = round4(weighted[metric] + caseResult.savingsPercent[metric] * share);
    }
    rows.push({
      id: entry.id,
      caseId: entry.caseId,
      weight: entry.weight,
      sharePercent: entry.weight,
      mode: caseResult.mode,
      runs: caseResult.runs,
      serial: caseResult.serial,
      baselineExecutedSessions: caseResult.results.baseline.executedSessions,
      candidateExecutedSessions: caseResult.results.candidate.executedSessions,
      savingsPercent: caseResult.savingsPercent,
      weightedContributionPercent: contribution,
    });
  }
  assertions.push(assertion('mixedWorkload.allCasesResolved', allEntriesFound && rows.length === entries.length, { entries: entries.length }));
  const weightOk = mixed.weightsTotal === 100 && totalWeight === 100 && allEntriesFound;
  const byScenario = {};
  for (const row of rows) byScenario[row.id] = { weight: row.weight, sharePercent: row.weight, caseId: row.caseId, savingsPercent: row.savingsPercent };
  const allSuccess = rows.find((row) => row.id === 'all-success');
  const theoreticalDualMax = [
    {
      runs: 3,
      concurrency: 2,
      maxSessionSavingsPercent: percent(4, 6),
      maxSessionSavingsPercentRoundedOneDecimal: Number(percent(4, 6).toFixed(1)),
      explanation: 'The first concurrent candidate batch has 2 of 6 sessions; after it fails, at most the 4 unstarted sessions are skipped.',
    },
    {
      runs: 5,
      concurrency: 2,
      maxSessionSavingsPercent: percent(8, 10),
      maxSessionSavingsPercentRoundedOneDecimal: Number(percent(8, 10).toFixed(1)),
      explanation: 'The first concurrent candidate batch has 2 of 10 sessions; after it fails, at most the 8 unstarted sessions are skipped.',
    },
  ];
  const failedScenarios = rows.filter((row) => row.candidateExecutedSessions < row.baselineExecutedSessions);
  const lastBatch = rows.find((row) => row.id === 'last-batch-failure');
  const midBatch = rows.find((row) => row.id === 'mid-failure');
  const perMetricTarget = {};
  for (const metric of ['sessions', 'modelCalls', 'toolCalls', 'tokens']) {
    perMetricTarget[metric] = {
      weightedSavingsPercent: weighted[metric],
      targetReductionPercent: 90,
      achieved: weighted[metric] >= 90,
      gapToTargetPercentagePoints: round4(90 - weighted[metric]),
    };
  }
  const tenFoldAchieved = Object.values(perMetricTarget).every((entry) => entry.achieved);
  const terminalFailure = rows.filter((row) => ['last-batch-failure'].includes(row.id));
  const earlyStopFailures = rows.filter((row) => ['first-batch-failure-r3', 'first-batch-failure-r5', 'mid-failure'].includes(row.id));
  const legalRetries = rows.filter((row) => row.id === 'legal-retry-transport' || row.id === 'legal-retry-unread');
  const repairRecovered = rows.filter((row) => row.id === 'repair-baseline-recovered');
  const shareOf = (group) => round4(group.reduce((total, row) => total + row.weight, 0));
  const scenarioCategoryShares = {
    allSuccess: allSuccess?.weight ?? 0,
    firstBatchFailure: shareOf(rows.filter((row) => row.id === 'first-batch-failure-r3' || row.id === 'first-batch-failure-r5')),
    midFailure: shareOf(rows.filter((row) => row.id === 'mid-failure')),
    lastBatchFailure: shareOf(terminalFailure),
    legalRetry: shareOf(legalRetries),
    repairBaselineRecovered: shareOf(repairRecovered),
    earlyStopFailure: shareOf(earlyStopFailures),
    anyScenarioFailure: round4(shareOf(earlyStopFailures) + shareOf(terminalFailure)),
  };
  const reasons = [
    `all-success sample saves ${allSuccess?.savingsPercent?.sessions ?? 0}% of sessions (0% session reduction); it still executes every necessary session`,
    `runs=3 concurrent-2 early-stop ceiling is ${theoreticalDualMax[0].maxSessionSavingsPercentRoundedOneDecimal}% (2/6 executed)`,
    `runs=5 concurrent-2 early-stop ceiling is ${theoreticalDualMax[1].maxSessionSavingsPercentRoundedOneDecimal}% (2/10 executed)`,
    `normal mixed weighted average is ${weighted.sessions}% for sessions/modelCalls/toolCalls/tokens, far below 90%`,
    `mid-batch failure saves ${midBatch?.savingsPercent?.sessions ?? 0}% because the started batch completes; last-batch failure saves ${lastBatch?.savingsPercent?.sessions ?? 0}% because every necessary sample already ran`,
    'serial first-session failure can look larger only because it cherry-picks a single-session first batch; it is not the mixed workload and still does not prove 10x across metrics or conditions',
  ];
  return {
    syntheticFixture: true,
    description: mixed.description ?? null,
    weightsTotal: mixed.weightsTotal,
    entries: rows,
    scenarioShares: byScenario,
    scenarioCategoryShares,
    failureScenarioSharePercent: scenarioCategoryShares.anyScenarioFailure,
    earlyStoppedScenarioSharePercent: scenarioCategoryShares.earlyStopFailure,
    scenariosWithSavings: failedScenarios.map((row) => row.id),
    weightedSavingsPercent: weighted,
    theoreticalDualConcurrencyCeiling: theoreticalDualMax,
    tenFoldTarget90: {
      targetReductionPercent: 90,
      achieved: tenFoldAchieved,
      perMetric: perMetricTarget,
      reasonNotAchieved: tenFoldAchieved ? [] : reasons,
      conclusion: tenFoldAchieved
        ? 'arithmetic reaches 90% under the declared weighted conditions'
        : 'not achieved: weighted average and scenario ceilings remain below 90%; do not extrapolate from a single first-batch failure or inflate rounds',
    },
    assertions: [
      ...assertions,
      assertion('mixedWorkload.tenFoldNotClaimedWithoutArithmetic', tenFoldAchieved === Object.values(perMetricTarget).every((entry) => entry.weightedSavingsPercent >= 90), {
        achieved: tenFoldAchieved,
        weighted,
      }),
    ],
    pass: weightOk && assertions.every((entry) => entry.ok === true) && (tenFoldAchieved === Object.values(perMetricTarget).every((entry) => entry.weightedSavingsPercent >= 90)),
  };
}

// ---------------------------------------------------------------------------
// Accuracy controls
// ---------------------------------------------------------------------------
function buildControlArtifact(binding, caseSpec) {
  const artifact = {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: binding.taskId,
    task: {
      id: binding.task.id,
      promptSha256: binding.task.promptSha256,
      expectSha256: binding.task.expectSha256,
      ...(caseSpec.task?.mode ? { mode: caseSpec.task.mode } : {}),
    },
    candidateHostSha256: binding.candidateHostSha256,
    model: binding.model,
    host: clone(binding.host),
    runs: { baseline: caseSpec.baseline.sessions, candidate: caseSpec.candidate.sessions },
    baseline: clone(caseSpec.baseline),
    candidate: clone(caseSpec.candidate),
    adoption: clone(caseSpec.adoption),
  };
  if (caseSpec.rounds !== null && caseSpec.rounds !== undefined) artifact.rounds = clone(caseSpec.rounds);
  return artifact;
}

function summarizeControlVerdict(result) {
  const attribution = result?.artifact?.efficiencyAttribution ?? null;
  const outcome = attribution
    ? (attribution.outcome
      ?? (attribution.unattributedSavings === true ? 'unattributed' : attribution.attributed === true ? 'attributed' : 'no-improvement'))
    : null;
  const artifact = result?.artifact ?? null;
  return {
    ok: result?.ok === true,
    benefit: result?.benefit === true,
    outcome,
    improved: artifact ? artifact.improved === true : null,
    regression: artifact ? artifact.regression === true : null,
    qualityBenefit: artifact && Object.hasOwn(artifact, 'qualityBenefit') ? artifact.qualityBenefit === true : null,
    issues: Array.isArray(result?.issues) ? result.issues.slice(0, 8) : [],
    verdictIssues: Array.isArray(result?.verdictIssues) ? result.verdictIssues.slice(0, 8) : [],
    attribution: attribution ? {
      attributed: attribution.attributed === true,
      unattributedSavings: attribution.unattributedSavings === true,
      aggregateSavings: attribution.aggregateSavings ?? null,
      effectiveSavings: attribution.effectiveSavings ?? null,
      qualifyingMetrics: attribution.qualifyingMetrics ?? [],
      outcome: attribution.outcome ?? outcome,
    } : null,
  };
}

function controlExpectedMismatches(actual, expected) {
  const mismatches = [];
  const keys = ['ok', 'benefit', 'outcome', 'improved', 'regression', 'qualityBenefit'];
  for (const key of keys) {
    if (Object.hasOwn(expected, key) && actual[key] !== expected[key]) {
      mismatches.push(`${key}: expected ${JSON.stringify(expected[key])}, got ${JSON.stringify(actual[key])}`);
    }
  }
  for (const key of ['qualifyingMetrics', 'aggregateSavings', 'effectiveSavings']) {
    if (Object.hasOwn(expected, key)
      && JSON.stringify(actual.attribution?.[key] ?? null) !== JSON.stringify(expected[key])) {
      mismatches.push(`attribution.${key}: expected ${JSON.stringify(expected[key])}, got ${JSON.stringify(actual.attribution?.[key] ?? null)}`);
    }
  }
  if (expected.issueIncludes) {
    const combined = [...actual.issues, ...actual.verdictIssues].join(' ');
    if (!combined.includes(expected.issueIncludes)) {
      mismatches.push(`issues missing substring ${JSON.stringify(expected.issueIncludes)}: ${combined}`);
    }
  }
  return mismatches;
}

function accuracyMetrics(cases) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  let invalidExpected = 0;
  let invalidDetected = 0;
  let legalPositives = 0;
  let missedLegalPositives = 0;
  let crossMetricFp = 0;
  let crossMetricTotal = 0;
  for (const entry of cases) {
    const expectedPositive = entry.expected.benefit === true;
    const actualPositive = entry.actual.benefit === true;
    if (expectedPositive && actualPositive) tp += 1;
    else if (!expectedPositive && actualPositive) fp += 1;
    else if (!expectedPositive && !actualPositive) tn += 1;
    else fn += 1;
    if (entry.expected.ok === false) {
      invalidExpected += 1;
      if (entry.actual.ok === false) invalidDetected += 1;
    }
    if (entry.expected.legalPositive === true) {
      legalPositives += 1;
      if (!actualPositive) missedLegalPositives += 1;
    }
    if (entry.expected.crossMetric === true) {
      crossMetricTotal += 1;
      if (actualPositive) crossMetricFp += 1;
    }
  }
  return {
    tp,
    fp,
    tn,
    fn,
    precision: tp + fp > 0 ? round4(tp / (tp + fp)) : null,
    recall: tp + fn > 0 ? round4(tp / (tp + fn)) : null,
    invalidExpected,
    invalidDetected,
    legalPositives,
    missedLegalPositives,
    crossMetricTotal,
    crossMetricFp,
  };
}

function runAccuracy({ baselineOrch, candidateOrch, fixture }) {
  const formResults = {};
  const allAssertions = [];
  const summary = {
    baseline: { tp: 0, fp: 0, tn: 0, fn: 0, invalidExpected: 0, invalidDetected: 0, legalPositives: 0, missedLegalPositives: 0, crossMetricTotal: 0, crossMetricFp: 0 },
    candidate: { tp: 0, fp: 0, tn: 0, fn: 0, invalidExpected: 0, invalidDetected: 0, legalPositives: 0, missedLegalPositives: 0, crossMetricTotal: 0, crossMetricFp: 0 },
  };
  for (const [formName, form] of Object.entries(fixture.forms ?? {})) {
    const cases = [];
    const baselineCases = [];
    const candidateCases = [];
    let candidateAllMatch = true;
    let baselineBenefitLabelMatch = true;
    for (const caseSpec of form.cases ?? []) {
      const artifact = buildControlArtifact(fixture.binding, caseSpec);
      const binding = {
        hostSha256: fixture.binding.candidateHostSha256,
        taskId: fixture.binding.taskId,
        improvement: caseSpec.improvement,
        applicability: clone(fixture.binding.host),
      };
      const baselineVerdict = baselineOrch.validateTaskBenefit(artifact, binding);
      const candidateVerdict = candidateOrch.validateTaskBenefit(artifact, binding);
      const baselineActual = summarizeControlVerdict(baselineVerdict);
      const candidateActual = summarizeControlVerdict(candidateVerdict);
      const candidateMismatches = controlExpectedMismatches(candidateActual, caseSpec.expected);
      const baselineExpectedMatch = controlExpectedMismatches(baselineActual, caseSpec.expected);
      const baselineBenefitMatches = baselineActual.benefit === caseSpec.expected.baselineBenefit;
      if (candidateMismatches.length > 0) candidateAllMatch = false;
      if (!baselineBenefitMatches) baselineBenefitLabelMatch = false;
      const baseRecord = {
        id: caseSpec.id,
        description: caseSpec.description,
        improvement: caseSpec.improvement,
        expected: caseSpec.expected,
        actual: baselineActual,
        expectedMismatches: baselineExpectedMatch,
        benefitLabelMatches: baselineBenefitMatches,
      };
      const candRecord = {
        id: caseSpec.id,
        description: caseSpec.description,
        improvement: caseSpec.improvement,
        expected: caseSpec.expected,
        actual: candidateActual,
        expectedMismatches: candidateMismatches,
        benefitLabelMatches: candidateActual.benefit === caseSpec.expected.benefit,
      };
      baselineCases.push(baseRecord);
      candidateCases.push(candRecord);
      cases.push({
        id: caseSpec.id,
        description: caseSpec.description,
        expected: caseSpec.expected,
        baseline: baselineActual,
        candidate: candidateActual,
        baselineExpectedMismatches: baselineExpectedMatch,
        baselineBenefitLabelMatches: baselineBenefitMatches,
        candidateExpectedMismatches: candidateMismatches,
      });
    }
    const baselineMetrics = accuracyMetrics(baselineCases);
    const candidateMetrics = accuracyMetrics(candidateCases);
    for (const side of ['baseline', 'candidate']) {
      const metrics = side === 'baseline' ? baselineMetrics : candidateMetrics;
      for (const key of Object.keys(summary[side])) summary[side][key] += metrics[key] ?? 0;
    }
    summary.baseline.precision = summary.baseline.tp + summary.baseline.fp > 0
      ? round4(summary.baseline.tp / (summary.baseline.tp + summary.baseline.fp)) : null;
    summary.baseline.recall = summary.baseline.tp + summary.baseline.fn > 0
      ? round4(summary.baseline.tp / (summary.baseline.tp + summary.baseline.fn)) : null;
    summary.candidate.precision = summary.candidate.tp + summary.candidate.fp > 0
      ? round4(summary.candidate.tp / (summary.candidate.tp + summary.candidate.fp)) : null;
    summary.candidate.recall = summary.candidate.tp + summary.candidate.fn > 0
      ? round4(summary.candidate.tp / (summary.candidate.tp + summary.candidate.fn)) : null;
    formResults[formName] = {
      improvement: form.improvement,
      signal: form.signal,
      adoptionField: form.adoptionField,
      legalPositiveCaseIds: form.legalPositiveCaseIds,
      crossMetricCaseIds: form.crossMetricCaseIds,
      invalidCaseIds: form.invalidCaseIds,
      baseline: baselineMetrics,
      candidate: candidateMetrics,
      candidateAllExpectedMatch: candidateAllMatch,
      baselineBenefitLabelsMatchFixture: baselineBenefitLabelMatch,
      cases,
    };
    allAssertions.push(assertion(`accuracy.${formName}.candidateExpectedMatch`, candidateAllMatch, candidateCases
      .filter((entry) => entry.expectedMismatches.length > 0)
      .map((entry) => ({ id: entry.id, mismatches: entry.expectedMismatches }))));
    allAssertions.push(assertion(`accuracy.${formName}.baselineBenefitLabels`, baselineBenefitLabelMatch, baselineCases
      .filter((entry) => !entry.benefitLabelMatches)
      .map((entry) => ({ id: entry.id, expected: entry.expected.baselineBenefit, actual: entry.actual.benefit }))));
    allAssertions.push(assertion(`accuracy.${formName}.candidateCrossMetricFpZero`, candidateMetrics.crossMetricFp === 0, {
      candidateCrossMetricFp: candidateMetrics.crossMetricFp,
      crossMetricTotal: candidateMetrics.crossMetricTotal,
    }));
    allAssertions.push(assertion(`accuracy.${formName}.baselineCrossMetricFpPositive`, baselineMetrics.crossMetricFp > 0, {
      baselineCrossMetricFp: baselineMetrics.crossMetricFp,
      crossMetricTotal: baselineMetrics.crossMetricTotal,
    }));
    allAssertions.push(assertion(`accuracy.${formName}.candidateNoMissedLegalPositives`, candidateMetrics.missedLegalPositives === 0, {
      legalPositives: candidateMetrics.legalPositives,
      missedLegalPositives: candidateMetrics.missedLegalPositives,
      baselineMissedLegalPositives: baselineMetrics.missedLegalPositives,
    }));
    allAssertions.push(assertion(`accuracy.${formName}.candidateLegalFnNotWorseThanBaseline`, candidateMetrics.fn <= baselineMetrics.fn, {
      candidateFn: candidateMetrics.fn,
      baselineFn: baselineMetrics.fn,
    }));
    allAssertions.push(assertion(`accuracy.${formName}.candidateInvalidDetected`, candidateMetrics.invalidDetected === candidateMetrics.invalidExpected, {
      invalidExpected: candidateMetrics.invalidExpected,
      invalidDetected: candidateMetrics.invalidDetected,
    }));
    allAssertions.push(assertion(`accuracy.${formName}.candidatePerfectPrecisionRecall`, candidateMetrics.precision === 1 && candidateMetrics.recall === 1, {
      precision: candidateMetrics.precision,
      recall: candidateMetrics.recall,
    }));
  }
  allAssertions.push(assertion('accuracy.candidateCrossMetricFpTotalZero', summary.candidate.crossMetricFp === 0, {
    candidateCrossMetricFp: summary.candidate.crossMetricFp,
  }));
  allAssertions.push(assertion('accuracy.baselineCrossMetricFpTotalPositive', summary.baseline.crossMetricFp > 0, {
    baselineCrossMetricFp: summary.baseline.crossMetricFp,
  }));
  return {
    fixturePath: 'scripts/benchmarks/fixtures/task-benefit-attribution-controls.json',
    forms: formResults,
    summary,
    baselineCrossMetricFp: summary.baseline.crossMetricFp,
    candidateCrossMetricFp: summary.candidate.crossMetricFp,
    legalPositives: {
      baseline: summary.baseline.legalPositives,
      candidate: summary.candidate.legalPositives,
    },
    missedLegalPositives: {
      baseline: summary.baseline.missedLegalPositives,
      candidate: summary.candidate.missedLegalPositives,
    },
    assertions: allAssertions,
    pass: allAssertions.every((entry) => entry.ok === true),
  };
}

// ---------------------------------------------------------------------------
// Differential execution over all fixed sequences
// ---------------------------------------------------------------------------
function differentialRow(mode, side, outcome, label) {
  const row = {
    label,
    side,
    ok: true,
    correct: true,
    taskReadsComplete: true,
    taskReadsRequired: 3,
    taskReadsStarted: 3,
    answeredWithoutTaskReads: false,
    attributionComplete: true,
    usageComplete: true,
    toolFailures: 0,
    failures: 0,
    failedTurns: 0,
    failureReasons: [],
    retryableTransportFailure: false,
    turns: 2,
    toolCalls: 1,
    toolNames: ['read'],
    tokens: 100,
    inputTokens: 80,
    outputTokens: 20,
    cacheReadTokens: 0,
    durationMs: 10,
    readResultCount: 1,
    readResultCharacters: 20,
    usedCandidate: side === 'candidate',
    exercised: side === 'candidate',
  };
  if (mode === 'efficiency') {
    if (outcome === 'wrong') {
      row.correct = false;
    } else if (outcome === 'readIncomplete') {
      row.taskReadsComplete = false;
      row.taskReadsStarted = 1;
    } else if (outcome === 'okFalse') {
      row.ok = false;
      row.correct = false;
      row.taskReadsComplete = false;
      row.taskReadsStarted = 1;
      row.failures = 1;
      row.failedTurns = 1;
    }
    return row;
  }
  if (side === 'baseline') {
    if (outcome === 'reproduced') {
      row.correct = false;
    } else if (outcome === 'readIncomplete') {
      row.correct = false;
      row.taskReadsComplete = false;
      row.taskReadsStarted = 1;
    } else if (outcome === 'okFalse') {
      row.ok = false;
      row.correct = false;
      row.taskReadsComplete = false;
      row.taskReadsStarted = 1;
      row.failures = 1;
      row.failedTurns = 1;
    }
    return row;
  }
  if (outcome === 'wrong') {
    row.correct = false;
  } else if (outcome === 'readIncomplete') {
    row.taskReadsComplete = false;
    row.taskReadsStarted = 1;
  }
  return row;
}

function product(lists) {
  return lists.reduce((combined, list) => combined.flatMap((prefix) => list.map((value) => [...prefix, value])), [[]]);
}

function parseDifferentialLabel(side, label) {
  const match = new RegExp(`^${side}-(\\d+)$`).exec(label);
  if (!match) throw new Error(`unexpected differential label: ${label}`);
  return Number(match[1]) - 1;
}

async function runDifferential({ baselineTB, candidateTB, candidateOrch }) {
  const runs = 3;
  const violations = [];
  let violationCount = 0;
  const recordViolation = (type, detail) => {
    violationCount += 1;
    if (violations.length < 20) violations.push({ type, ...detail });
  };
  let checkedSequences = 0;
  let earlyStoppedSequences = 0;
  let completeExecutions = 0;
  let fullAdmissibleSequences = 0;
  let earlyStopOnAdmissibleFull = 0;
  let incompleteArtifactsChecked = 0;
  let incompleteArtifactsRejected = 0;
  let repairBaselineRecoveredAdmissibleSequences = 0;
  let repairBaselineRecoveredEarlyStopped = 0;
  const fullAdmissibleByMode = { efficiency: 0, repair: 0 };
  const earlyStoppedByMode = { efficiency: 0, repair: 0 };
  const checkedByMode = { efficiency: 0, repair: 0 };

  const artifactTask = (mode) => ({
    id: 'differential-task',
    prompt: 'differential control prompt',
    expect: 'sentinel',
    mode,
  });
  const buildIncompleteArtifact = (mode, result, complete) => {
    const artifact = candidateTB.buildTaskBenefitArtifact({
      taskId: 'differential-task',
      task: artifactTask(mode),
      candidateHost: 'return { name: "differential-candidate", apply() {} };',
      model: 'differential-fixture-model',
      host: { dsh: '0.0.0-synthetic', cordis: '0.0.0-synthetic' },
      runs,
      baseline: result.sessions.baseline,
      candidate: result.sessions.candidate,
      adoption: {
        sessionsUsingCandidate: result.sessions.candidate.filter((row) => row?.usedCandidate === true).length,
        sessionsExercised: 0,
      },
    });
    artifact.complete = complete;
    return artifact;
  };
  async function evaluateSequence({ mode, serial, baselineOutcomes, candidateOutcomes, sequenceIndex }) {
    const outcomeFor = (side, repetition) => (side === 'baseline' ? baselineOutcomes[repetition] : candidateOutcomes[repetition]);
    const runAttempt = async (side, label) => {
      const repetition = parseDifferentialLabel(side, label);
      return differentialRow(mode, side, outcomeFor(side, repetition), label);
    };
    const result = await candidateTB.executeTaskBenefitSessions({
      waves: candidateTB.planSessionWaves({ runs, concurrency: 2, serial }),
      mode,
      runs,
      runAttempt,
    });
    const fullBaseline = Array.from({ length: runs }, (_, repetition) =>
      differentialRow(mode, 'baseline', baselineOutcomes[repetition], `baseline-${repetition + 1}`));
    const fullCandidate = Array.from({ length: runs }, (_, repetition) =>
      differentialRow(mode, 'candidate', candidateOutcomes[repetition], `candidate-${repetition + 1}`));
    const fullAdmission = baselineTB.admitTaskSessions({
      mode,
      baseline: fullBaseline,
      candidate: fullCandidate,
      attemptLog: [],
    });
    const partialAdmission = candidateTB.admitTaskSessions({
      mode,
      baseline: result.sessions.baseline,
      candidate: result.sessions.candidate,
      attemptLog: result.attemptLog,
    });
    const earlyStopped = result.execution.skippedSessions > 0 || result.execution.stopReason !== null;
    const detail = {
      mode,
      serial,
      sequenceIndex,
      baselineOutcomes,
      candidateOutcomes,
      executedSessions: result.execution.executedSessions,
      skippedSessions: result.execution.skippedSessions,
      stopReason: result.execution.stopReason,
      stopBatch: result.execution.stopBatch,
      fullAdmission: { ok: fullAdmission.ok, basis: fullAdmission.basis, code: fullAdmission.code },
      partialAdmission: { ok: partialAdmission.ok, basis: partialAdmission.basis, code: partialAdmission.code },
    };

    checkedSequences += 1;
    checkedByMode[mode] += 1;
    if (fullAdmission.ok === true) {
      fullAdmissibleSequences += 1;
      fullAdmissibleByMode[mode] += 1;
    }
    if (fullAdmission.basis === 'baseline-recovered') {
      repairBaselineRecoveredAdmissibleSequences += 1;
      if (earlyStopped) repairBaselineRecoveredEarlyStopped += 1;
    }

    if (earlyStopped) {
      earlyStoppedSequences += 1;
      earlyStoppedByMode[mode] += 1;
      if (fullAdmission.ok === true) {
        earlyStopOnAdmissibleFull += 1;
        recordViolation('early-stop-on-full-admissible', detail);
      }
      if (result.execution.state !== 'failed' || result.execution.skippedSessions <= 0) {
        recordViolation('early-stop-state-not-failed', detail);
      }
      if (partialAdmission.ok === true) {
        recordViolation('early-stop-partial-admission-admissible', detail);
      }
      if (fullAdmission.basis === 'baseline-recovered') {
        recordViolation('baseline-recovered-early-stopped', detail);
      }
      incompleteArtifactsChecked += 1;
      const artifactComplete = partialAdmission.ok === true && result.execution.skippedSessions === 0;
      if (artifactComplete) recordViolation('early-stop-complete-true', detail);
      const artifact = buildIncompleteArtifact(mode, result, artifactComplete);
      const verdict = candidateOrch.validateTaskBenefit(artifact, {});
      const completeIssue = Array.isArray(verdict.issues)
        && verdict.issues.some((issue) => /complete must be true/.test(issue));
      if (verdict.ok === false && verdict.benefit === false && completeIssue) {
        incompleteArtifactsRejected += 1;
      } else {
        recordViolation('incomplete-artifact-not-rejected', { ...detail, verdictOk: verdict.ok, benefit: verdict.benefit, issues: verdict.issues?.slice(0, 4) });
      }
    } else {
      completeExecutions += 1;
      if (result.execution.state !== 'complete'
        || result.execution.skippedSessions !== 0
        || result.execution.stopReason !== null) {
        recordViolation('complete-execution-malformed', detail);
      }
      if (partialAdmission.ok !== fullAdmission.ok
        || partialAdmission.basis !== fullAdmission.basis
        || partialAdmission.code !== fullAdmission.code) {
        recordViolation('admission-drift', detail);
      }
      if (fullAdmission.ok === true && result.execution.executedSessions !== runs * 2) {
        recordViolation('full-admissible-not-fully-executed', detail);
      }
    }
  }

  // Efficiency: each of the 6 slots has 4 fixed outcomes; runs=3 serial/dual.
  const efficiencyOutcomes = ['success', 'wrong', 'readIncomplete', 'okFalse'];
  const efficiencySequences = product(Array.from({ length: runs * 2 }, () => efficiencyOutcomes));
  let sequenceIndex = 0;
  for (const sequence of efficiencySequences) {
    const baselineOutcomes = sequence.slice(0, runs);
    const candidateOutcomes = sequence.slice(runs);
    for (const serial of [true, false]) {
      await evaluateSequence({ mode: 'efficiency', serial, baselineOutcomes, candidateOutcomes, sequenceIndex });
      sequenceIndex += 1;
    }
  }

  // Repair: baseline 4 outcomes, candidate 3 outcomes; runs=3 serial/dual.
  const repairBaselineOutcomesList = ['recovered', 'reproduced', 'readIncomplete', 'okFalse'];
  const repairCandidateOutcomesList = ['compliant', 'wrong', 'readIncomplete'];
  const repairBaselineSequences = product(Array.from({ length: runs }, () => repairBaselineOutcomesList));
  const repairCandidateSequences = product(Array.from({ length: runs }, () => repairCandidateOutcomesList));
  let repairSequenceIndex = 0;
  for (const baselineOutcomes of repairBaselineSequences) {
    for (const candidateOutcomes of repairCandidateSequences) {
      for (const serial of [true, false]) {
        await evaluateSequence({
          mode: 'repair',
          serial,
          baselineOutcomes,
          candidateOutcomes,
          sequenceIndex: repairSequenceIndex,
        });
        repairSequenceIndex += 1;
      }
    }
  }

  const assertions = [
    assertion('differential.noViolations', violationCount === 0, { violationCount, samples: violations }),
    assertion('differential.checkedSequences', checkedSequences > 0, { checkedSequences }),
    assertion('differential.earlyStopOnFullAdmissibleZero', earlyStopOnAdmissibleFull === 0, { earlyStopOnAdmissibleFull }),
    assertion('differential.incompleteArtifactsRejected', incompleteArtifactsChecked > 0
      && incompleteArtifactsRejected === incompleteArtifactsChecked, {
      incompleteArtifactsChecked,
      incompleteArtifactsRejected,
    }),
    assertion('differential.repairBaselineRecoveredNotEarlyStopped', repairBaselineRecoveredAdmissibleSequences > 0
      && repairBaselineRecoveredEarlyStopped === 0, {
      repairBaselineRecoveredAdmissibleSequences,
      repairBaselineRecoveredEarlyStopped,
    }),
  ];
  return {
    runs,
    checkedSequences,
    checkedByMode,
    earlyStoppedSequences,
    earlyStoppedByMode,
    completeExecutions,
    fullAdmissibleSequences,
    fullAdmissibleByMode,
    earlyStopOnFullAdmissible: earlyStopOnAdmissibleFull,
    incompleteArtifactsChecked,
    incompleteArtifactsRejected,
    repairBaselineRecoveredAdmissibleSequences,
    repairBaselineRecoveredEarlyStopped,
    violations: violationCount,
    violationSamples: violations,
    assertions,
    pass: assertions.every((entry) => entry.ok === true),
  };
}

// ---------------------------------------------------------------------------
// Real-model evidence (separate from synthetic replay)
// ---------------------------------------------------------------------------
function summarizeRealSideFromRows(rows) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const sum = (key) => list.reduce((total, row) => total + (Number.isFinite(row?.[key]) ? row[key] : 0), 0);
  return {
    sessions: list.length,
    correct: list.filter((row) => row?.correct === true).length,
    modelCalls: sum('turns'),
    toolCalls: sum('toolCalls'),
    tokens: sum('tokens'),
    durationMs: percentileSummary(list.map((row) => row?.durationMs)),
  };
}

function summarizeRealAttempts(raw, side) {
  const perSession = raw?.artifact?.attempts?.perSession;
  if (!Array.isArray(perSession)) return null;
  const attempts = [];
  let sessionEntries = 0;
  for (const session of perSession) {
    if (!session || session.side !== side) continue;
    sessionEntries += 1;
    const list = Array.isArray(session.attempts) ? session.attempts : [];
    for (const attempt of list) {
      if (attempt && typeof attempt === 'object') attempts.push(attempt);
    }
  }
  const sum = (key) => attempts.reduce((total, attempt) => total + (Number.isFinite(attempt?.[key]) ? attempt[key] : 0), 0);
  return {
    sessionEntries,
    attemptsCount: attempts.length,
    voidedAttempts: attempts.filter((attempt) => attempt?.voided === true).length,
    modelCalls: sum('turns'),
    toolCalls: sum('toolCalls'),
    tokens: sum('tokens'),
    attemptDurationMs: percentileSummary(attempts.map((attempt) => attempt?.durationMs)),
  };
}

function summarizeRealSide({ side, rows, raw }) {
  let base = null;
  let baseSource = 'retained-sessions-only';
  if (rows !== null) {
    base = summarizeRealSideFromRows(rows);
  } else if (raw.totals?.[side] || raw.artifact?.[side]) {
    base = (raw.totals?.[side] ? summarizeRealSideFromTotals(raw.totals[side]) : null)
      ?? summarizeRealSideFromTotals(raw.artifact?.[side]);
    baseSource = 'aggregate-fallback-no-session-rows';
  } else {
    base = {
      sessions: null,
      correct: null,
      modelCalls: null,
      toolCalls: null,
      tokens: null,
      durationMs: percentileSummary([]),
    };
    baseSource = 'unavailable';
  }
  const attemptSummary = summarizeRealAttempts(raw, side);
  if (attemptSummary !== null) {
    const retainedSessions = base.sessions ?? attemptSummary.sessionEntries;
    return {
      ...base,
      sessions: retainedSessions,
      correct: base.correct,
      sessionAttempts: attemptSummary.attemptsCount,
      retryAttempts: Math.max(0, attemptSummary.attemptsCount - (retainedSessions ?? 0)),
      voidedAttempts: attemptSummary.voidedAttempts,
      // Attempt-inclusive actual usage: voided retry attempts also consumed real
      // model turns, tool calls and tokens, so they must stay in the totals.
      modelCalls: attemptSummary.modelCalls,
      toolCalls: attemptSummary.toolCalls,
      tokens: attemptSummary.tokens,
      // Retained session duration stays on executed session rows; voided
      // attempts have their own distribution below.
      durationMs: base.durationMs,
      attemptDurationMs: attemptSummary.attemptDurationMs,
      basis: 'attempt-inclusive',
      attemptLogPresent: true,
    };
  }
  return {
    ...base,
    sessionAttempts: null,
    retryAttempts: null,
    voidedAttempts: null,
    attemptDurationMs: null,
    basis: baseSource,
    attemptLogPresent: false,
  };
}

function summarizeRealSideFromTotals(side) {
  if (!side || typeof side !== 'object') return null;
  const duration = side.durationMs;
  const percentiles = duration && typeof duration === 'object'
    ? {
      medianMs: Number.isFinite(duration.medianMs) ? duration.medianMs : null,
      p95Ms: Number.isFinite(duration.p95Ms) ? duration.p95Ms : null,
      minMs: Number.isFinite(duration.minMs) ? duration.minMs : null,
      maxMs: Number.isFinite(duration.maxMs) ? duration.maxMs : null,
      sumMs: Number.isFinite(duration.sumMs) ? duration.sumMs : null,
      samples: Number.isFinite(duration.samples) ? duration.samples : null,
    }
    : {
      medianMs: Number.isFinite(duration) ? duration : null,
      p95Ms: null,
      minMs: null,
      maxMs: null,
      sumMs: Number.isFinite(duration) ? duration : null,
      samples: null,
    };
  return {
    sessions: Number.isInteger(side.sessions) ? side.sessions : null,
    correct: Number.isInteger(side.correct) ? side.correct : null,
    modelCalls: Number.isFinite(side.turns) ? side.turns : null,
    toolCalls: Number.isFinite(side.toolCalls) ? side.toolCalls : null,
    tokens: Number.isFinite(side.tokens) ? side.tokens : null,
    durationMs: percentiles,
  };
}

function summarizeRealScenario(name, raw, source) {
  if (!raw || typeof raw !== 'object') {
    return {
      scenario: name,
      source,
      measurement: 'real-model-evidence',
      status: 'unverified',
      available: false,
      missing: [`scenarios.${name}`],
      unverifiedItems: [`real-model ${name} scenario missing (sessions, modelCalls, toolCalls, tokens, median/p95 duration, assertions)`],
      basis: 'unavailable',
      attemptLogPresent: false,
      failedAssertions: [],
      assertions: { total: 0, passed: 0, failed: 0 },
      ok: false,
    };
  }
  const assertionsList = Array.isArray(raw.assertions) ? raw.assertions : null;
  const missing = [];
  if (typeof raw.ok !== 'boolean') missing.push('ok');
  if (assertionsList === null) missing.push('assertions');
  const baselineRows = Array.isArray(raw.sessions?.baseline) ? raw.sessions.baseline : null;
  const candidateRows = Array.isArray(raw.sessions?.candidate) ? raw.sessions.candidate : null;
  if ((baselineRows === null || candidateRows === null)
    && !(raw.totals?.baseline && raw.totals?.candidate)
    && !(raw.artifact?.baseline && raw.artifact?.candidate)) {
    missing.push('sessions.baseline/candidate');
  }
  if (missing.length > 0) {
    return {
      scenario: name,
      source,
      measurement: 'real-model-evidence',
      status: 'unverified',
      available: false,
      missing,
      unverifiedItems: missing.map((item) => (item === 'sessions.baseline/candidate'
        ? `real-model ${name}: missing sessions/modelCalls/toolCalls/tokens/median+p95 duration`
        : `real-model ${name}: missing ${item}`)),
      basis: 'unavailable',
      attemptLogPresent: false,
      failedAssertions: [],
      assertions: {
        total: assertionsList?.length ?? 0,
        passed: assertionsList ? assertionsList.filter((entry) => entry?.ok === true).length : 0,
        failed: assertionsList ? assertionsList.filter((entry) => entry?.ok !== true).length : 0,
      },
      ok: false,
    };
  }
  const baseline = summarizeRealSide({ side: 'baseline', rows: baselineRows, raw });
  const candidate = summarizeRealSide({ side: 'candidate', rows: candidateRows, raw });
  const attemptLogPresent = baseline.attemptLogPresent === true || candidate.attemptLogPresent === true;
  const scenarioBasis = attemptLogPresent
    ? 'attempt-inclusive'
    : (baseline.basis === 'retained-sessions-only' && candidate.basis === 'retained-sessions-only'
      ? 'retained-sessions-only'
      : 'aggregate-fallback-no-session-rows');
  const failed = assertionsList ? assertionsList.filter((entry) => entry?.ok !== true) : [];
  const failedAssertions = failed.map((entry) => ({
    scenario: name,
    name: typeof entry?.name === 'string' ? entry.name : 'unnamed',
    ...(entry?.detail !== undefined ? { detail: sanitizeSummary(entry.detail) } : {}),
  }));
  const deltas = {
    modelCallsSaved: baseline.modelCalls !== null && candidate.modelCalls !== null ? baseline.modelCalls - candidate.modelCalls : null,
    toolCallsSaved: baseline.toolCalls !== null && candidate.toolCalls !== null ? baseline.toolCalls - candidate.toolCalls : null,
    tokensSaved: baseline.tokens !== null && candidate.tokens !== null ? baseline.tokens - candidate.tokens : null,
    durationMedianMsDelta: baseline.durationMs?.medianMs !== null && candidate.durationMs?.medianMs !== null
      ? candidate.durationMs.medianMs - baseline.durationMs.medianMs : null,
    durationP95MsDelta: baseline.durationMs?.p95Ms !== null && candidate.durationMs?.p95Ms !== null
      ? candidate.durationMs.p95Ms - baseline.durationMs.p95Ms : null,
  };
  const negativeControlsSource = raw.negativeControls ?? null;
  const negativeControls = negativeControlsSource ? {
    provenance: negativeControlsSource.provenance ?? null,
    available: negativeControlsSource.available ?? null,
    conclusion: negativeControlsSource.conclusion ?? null,
  } : null;
  const status = raw.ok === true && failed.length === 0 ? 'verified' : 'failed';
  return {
    scenario: name,
    source,
    measurement: 'real-model-evidence',
    status,
    available: true,
    ok: raw.ok === true,
    missing: [],
    unverifiedItems: [],
    basis: scenarioBasis,
    attemptLogPresent,
    fixtureName: raw.fixture?.name ?? null,
    run: raw.run ? {
      reportOk: raw.run.reportOk ?? null,
      artifactComplete: raw.run.artifactComplete ?? null,
      admission: raw.run.admission ?? null,
      attempts: raw.run.attempts ?? null,
      concurrency: raw.run.concurrency ?? null,
      serial: raw.run.serial ?? null,
    } : null,
    baseline,
    candidate,
    deltas,
    assertions: {
      total: assertionsList?.length ?? 0,
      passed: assertionsList ? assertionsList.filter((entry) => entry?.ok === true).length : 0,
      failed: failed.length,
    },
    failedAssertions,
    negativeControls,
  };
}

async function collectRealEvidence({ options }) {
  const explicitProvided = Boolean(options.realLine || options.realCapped);
  const defaultExists = fs.existsSync(defaultRealPath);
  let defaultData = null;
  let defaultError = null;
  if (defaultExists) {
    try {
      defaultData = await readJsonIfExists(defaultRealPath);
    } catch (error) {
      defaultError = sanitizeSummary(error?.message ?? String(error));
    }
  }
  const sources = {
    line: null,
    capped: null,
  };
  const explicitErrors = [];
  const readExplicit = async (scenario, filePath) => {
    if (!filePath) return null;
    const resolved = path.resolve(filePath);
    try {
      const data = await readJsonIfExists(resolved);
      if (data === null) {
        explicitErrors.push({ scenario, error: `file missing: ${displayPath(resolved)}` });
        return null;
      }
      if (data.scenarios && typeof data.scenarios === 'object') {
        return { raw: data.scenarios[scenario] ?? null, source: `explicit --real-${scenario} (${displayPath(resolved)})` };
      }
      // Allow a direct scenario result file for the named scenario.
      if (data && typeof data === 'object') {
        return { raw: data, source: `explicit --real-${scenario} (${displayPath(resolved)})` };
      }
      explicitErrors.push({ scenario, error: 'unrecognized real evidence shape' });
      return null;
    } catch (error) {
      explicitErrors.push({ scenario, error: `invalid JSON: ${sanitizeSummary(error?.message ?? String(error))}` });
      return null;
    }
  };
  if (options.realLine) sources.line = await readExplicit('line', options.realLine);
  if (options.realCapped) sources.capped = await readExplicit('capped', options.realCapped);
  if (!sources.line && defaultData?.scenarios?.line) {
    sources.line = { raw: defaultData.scenarios.line, source: `default (${DEFAULT_REAL_RELATIVE})` };
  }
  if (!sources.capped && defaultData?.scenarios?.capped) {
    sources.capped = { raw: defaultData.scenarios.capped, source: `default (${DEFAULT_REAL_RELATIVE})` };
  }
  if ((explicitProvided || defaultExists) && defaultData == null && defaultError) {
    explicitErrors.push({ scenario: 'default', error: `invalid JSON: ${defaultError}` });
  }
  const evidenceProvided = explicitProvided || defaultExists;
  const scenarios = {
    line: summarizeRealScenario('line', sources.line?.raw ?? null, sources.line?.source ?? null),
    capped: summarizeRealScenario('capped', sources.capped?.raw ?? null, sources.capped?.source ?? null),
  };
  const failedAssertions = [
    ...scenarios.line.failedAssertions,
    ...scenarios.capped.failedAssertions,
  ];
  const unverifiedItems = [];
  for (const scenario of ['line', 'capped']) {
    for (const item of scenarios[scenario].unverifiedItems) unverifiedItems.push(item);
  }
  for (const error of explicitErrors) {
    if (!unverifiedItems.some((item) => item.includes(error.scenario))) {
      unverifiedItems.push(`real-model ${error.scenario}: ${error.error}`);
    }
  }
  const bothVerified = scenarios.line.status === 'verified' && scenarios.capped.status === 'verified';
  const anyScenarioFailed = scenarios.line.status === 'failed' || scenarios.capped.status === 'failed' || failedAssertions.length > 0;
  const anyFailed = anyScenarioFailed || explicitErrors.length > 0;
  let status;
  if (!evidenceProvided) status = 'unverified';
  else if (anyScenarioFailed) status = 'failed';
  else if (bothVerified && !anyFailed) status = 'verified';
  else status = 'unverified';
  const ok = status === 'verified';
  return {
    evidenceProvided,
    measurement: 'real-model-evidence',
    sourceDefaultFile: defaultExists ? DEFAULT_REAL_RELATIVE : null,
    sourcePaths: {
      line: options.realLine ? displayPath(options.realLine) : (sources.line ? DEFAULT_REAL_RELATIVE : null),
      capped: options.realCapped ? displayPath(options.realCapped) : (sources.capped ? DEFAULT_REAL_RELATIVE : null),
    },
    status,
    ok,
    scenarios,
    failedAssertions,
    unverifiedItems: unverifiedItems.length > 0 ? unverifiedItems : (evidenceProvided ? [] : [
      'real-model line scenario',
      'real-model capped scenario',
      'real provider latency (synthetic replay uses fixture durationMs)',
      'real model token usage (synthetic replay uses fixture tokens)',
    ]),
    assertions: {
      line: scenarios.line.assertions,
      capped: scenarios.capped.assertions,
    },
    conclusion: status === 'verified'
      ? 'real-model evidence verified both line and capped scenarios with zero failed assertions'
      : (status === 'failed'
        ? 'real-model evidence reported failed assertions or invalid input'
        : 'real-model evidence not provided or incomplete; real performance remains unverified and is not substituted by synthetic replay'),
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const startedAt = new Date().toISOString();
const candidateHead = git(['rev-parse', 'HEAD']);
const statusPorcelain = git(['status', '--porcelain']);
const candidateDirty = statusPorcelain.length > 0;
let baselineCommitResolved = options.baseline;
try {
  baselineCommitResolved = git(['rev-parse', options.baseline]);
} catch {
  baselineCommitResolved = options.baseline;
}

const output = {
  kind: 'dsh-evolution-task-benefit-validation',
  schemaVersion: 1,
  scriptPath: SCRIPT_PATH,
  startedAt,
  finishedAt: null,
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cwdRole: 'repository-root',
  },
  baseline: {
    requested: options.baseline,
    commit: baselineCommitResolved,
    source: options.baselineTree ? 'baseline-tree' : 'git-archive-temp',
    baselineTree: options.baselineTree ? displayPath(options.baselineTree) : null,
  },
  candidate: {
    head: candidateHead,
    worktree: {
      dirty: candidateDirty,
      clean: !candidateDirty,
      statusEntryCount: statusPorcelain ? statusPorcelain.split('\n').filter(Boolean).length : 0,
    },
  },
  options: {
    rounds: options.rounds,
    realLine: options.realLine ? displayPath(options.realLine) : null,
    realCapped: options.realCapped ? displayPath(options.realCapped) : null,
    ...(options.samples ? { samples: displayPath(options.samples) } : {}),
  },
  syntheticFixture: true,
  syntheticVsReal: {
    syntheticSections: ['replay', 'mixedWorkload', 'accuracy', 'differential'],
    realSection: 'real',
    boundary: 'Synthetic replay/mixedWorkload use fixed fixture values for turns, toolCalls, tokens and durationMs. Real-model measurements exist only in the separate real section.',
    syntheticUnverifiedItems: [
      'real provider latency (replay uses fixture durationMs)',
      'real model token usage (replay uses fixture tokens)',
      'closed-loop real-model accuracy beyond deterministic controls',
    ],
  },
};

let baselineTempRoot = null;
let baselineModules = null;
let candidateTB = null;
let candidateOrch = null;
let exitOk = false;
const sampleObjects = [];
try {
  const replayFixture = JSON.parse(await fsp.readFile(path.join(fixtureDir, 'task-benefit-validation.cases.json'), 'utf8'));
  const controlsFixture = JSON.parse(await fsp.readFile(path.join(fixtureDir, 'task-benefit-attribution-controls.json'), 'utf8'));

  candidateTB = await import(pathToFileURL(path.join(repoRoot, 'scripts/acceptance/task-benefit.mjs')).href);
  candidateOrch = await import(pathToFileURL(path.join(repoRoot, 'lib/orchestrator.js')).href);

  let baselineTree = options.baselineTree ? path.resolve(options.baselineTree) : null;
  if (baselineTree === null) {
    baselineTempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-evolution-task-benefit-baseline-'));
    const archivePath = path.join(baselineTempRoot, 'baseline.tar');
    execFileSync('git', ['archive', '--format=tar', '-o', archivePath, baselineCommitResolved], {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    baselineTree = path.join(baselineTempRoot, 'tree');
    await fsp.mkdir(baselineTree, { recursive: true });
    execFileSync('tar', ['-xf', archivePath, '-C', baselineTree], {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  }
  baselineModules = {
    tb: await import(pathToFileURL(path.join(baselineTree, 'scripts/acceptance/task-benefit.mjs')).href),
    orch: await import(pathToFileURL(path.join(baselineTree, 'lib/orchestrator.js')).href),
  };

  const replay = await runReplay({
    baselineTB: baselineModules.tb,
    candidateTB,
    fixture: replayFixture,
    rounds: options.rounds,
  });
  const replaySamples = Array.isArray(replay.samples) ? replay.samples : [];
  const replayReport = { ...replay };
  delete replayReport.samples;
  sampleObjects.push(...replaySamples);
  const mixedWorkload = runMixedWorkload({ replay, fixture: replayFixture });
  const accuracy = runAccuracy({
    baselineOrch: baselineModules.orch,
    candidateOrch,
    fixture: controlsFixture,
  });
  const differential = await runDifferential({
    baselineTB: baselineModules.tb,
    candidateTB,
    candidateOrch,
  });
  const real = await collectRealEvidence({ options });

  for (const [formName, form] of Object.entries(accuracy.forms ?? {})) {
    for (const caseEntry of form.cases ?? []) {
      for (const side of ['baseline', 'candidate']) {
        const actual = caseEntry[side];
        sampleObjects.push({
          kind: 'accuracy-sample',
          form: formName,
          improvement: form.improvement,
          caseId: caseEntry.id,
          side,
          expectedBenefit: caseEntry.expected.benefit === true,
          expectedOk: caseEntry.expected.ok === true,
          actualBenefit: actual?.benefit === true,
          actualOk: actual?.ok === true,
          actualOutcome: actual?.outcome ?? null,
          crossMetric: caseEntry.expected.crossMetric === true,
          legalPositive: caseEntry.expected.legalPositive === true,
          invalid: caseEntry.expected.invalid === true,
          expectedMismatches: side === 'candidate'
            ? caseEntry.candidateExpectedMismatches
            : caseEntry.baselineExpectedMismatches,
        });
      }
    }
  }
  sampleObjects.push({
    kind: 'mixed-workload-summary',
    weightsTotal: mixedWorkload.weightsTotal,
    scenarioShares: mixedWorkload.scenarioShares,
    scenarioCategoryShares: mixedWorkload.scenarioCategoryShares,
    weightedSavingsPercent: mixedWorkload.weightedSavingsPercent,
    theoreticalDualConcurrencyCeiling: mixedWorkload.theoreticalDualConcurrencyCeiling,
    tenFoldTarget90: mixedWorkload.tenFoldTarget90,
    pass: mixedWorkload.pass,
  });
  sampleObjects.push({
    kind: 'differential-summary',
    runs: differential.runs,
    checkedSequences: differential.checkedSequences,
    checkedByMode: differential.checkedByMode,
    earlyStoppedSequences: differential.earlyStoppedSequences,
    earlyStoppedByMode: differential.earlyStoppedByMode,
    completeExecutions: differential.completeExecutions,
    fullAdmissibleSequences: differential.fullAdmissibleSequences,
    fullAdmissibleByMode: differential.fullAdmissibleByMode,
    earlyStopOnFullAdmissible: differential.earlyStopOnFullAdmissible,
    incompleteArtifactsChecked: differential.incompleteArtifactsChecked,
    incompleteArtifactsRejected: differential.incompleteArtifactsRejected,
    repairBaselineRecoveredAdmissibleSequences: differential.repairBaselineRecoveredAdmissibleSequences,
    repairBaselineRecoveredEarlyStopped: differential.repairBaselineRecoveredEarlyStopped,
    violations: differential.violations,
    violationSamples: differential.violationSamples,
    pass: differential.pass,
  });
  const realScenarioSample = (scenario) => ({
    scenario: scenario.scenario,
    source: scenario.source,
    measurement: scenario.measurement,
    status: scenario.status,
    ok: scenario.ok,
    available: scenario.available,
    basis: scenario.basis ?? null,
    attemptLogPresent: scenario.attemptLogPresent ?? false,
    missing: scenario.missing ?? [],
    unverifiedItems: scenario.unverifiedItems ?? [],
    fixtureName: scenario.fixtureName ?? null,
    run: scenario.run ?? null,
    baseline: scenario.baseline ?? null,
    candidate: scenario.candidate ?? null,
    deltas: scenario.deltas ?? null,
    assertions: scenario.assertions,
    failedAssertions: scenario.failedAssertions,
    negativeControls: scenario.negativeControls ?? null,
  });
  sampleObjects.push({
    kind: 'real-summary',
    measurement: real.measurement,
    evidenceProvided: real.evidenceProvided,
    sourceDefaultFile: real.sourceDefaultFile,
    sourcePaths: real.sourcePaths,
    status: real.status,
    ok: real.ok,
    scenarios: {
      line: realScenarioSample(real.scenarios.line),
      capped: realScenarioSample(real.scenarios.capped),
    },
    assertions: real.assertions,
    failedAssertions: real.failedAssertions,
    unverifiedItems: real.unverifiedItems,
    conclusion: real.conclusion,
  });

  output.replay = replayReport;
  output.mixedWorkload = mixedWorkload;
  output.accuracy = accuracy;
  output.differential = differential;
  output.real = real;

  const syntheticPass = replay.pass && mixedWorkload.pass && accuracy.pass && differential.pass;
  const realPass = !real.evidenceProvided || real.ok === true;
  exitOk = syntheticPass && realPass;
  output.exit = {
    ok: exitOk,
    syntheticPass,
    realRequiredWhenProvided: true,
    realPass,
    criteria: {
      replay: replay.pass,
      mixedWorkload: mixedWorkload.pass,
      accuracy: accuracy.pass,
      differential: differential.pass,
      realProvided: real.evidenceProvided,
      realOk: real.ok,
    },
  };
} catch (error) {
  output.error = {
    name: error?.name ?? 'Error',
    message: sanitizeSummary(error?.message ?? String(error), 500),
    stackDigest: sha256(error?.stack ?? String(error)),
  };
  sampleObjects.push({
    kind: 'benchmark-error',
    message: output.error.message,
  });
  output.exit = {
    ok: false,
    syntheticPass: false,
    realPass: false,
    criteria: {
      replay: false,
      mixedWorkload: false,
      accuracy: false,
      differential: false,
      realProvided: false,
      realOk: false,
    },
  };
} finally {
  if (baselineTempRoot !== null) {
    await fsp.rm(baselineTempRoot, { recursive: true, force: true }).catch(() => {});
  }
  output.finishedAt = new Date().toISOString();
  if (samplesPath !== null) {
    try {
      if (sampleObjects.length === 0) {
        sampleObjects.push({ kind: 'benchmark-error', message: output.error?.message ?? 'no samples produced' });
      }
      const lines = sampleObjects.map((sample) => JSON.stringify(sample));
      await fsp.mkdir(path.dirname(samplesPath), { recursive: true });
      await fsp.writeFile(samplesPath, lines.join('\n') + '\n', { mode: 0o600 });
      output.sampleTracking = {
        requested: true,
        path: displayPath(samplesPath),
        lineCount: lines.length,
        kinds: [...new Set(sampleObjects.map((sample) => sample.kind))],
      };
    } catch (error) {
      output.sampleTracking = {
        requested: true,
        path: displayPath(samplesPath),
        lineCount: 0,
        error: sanitizeSummary(error?.message ?? String(error)),
      };
      exitOk = false;
      if (output.exit) output.exit.ok = false;
    }
  }
  await fsp.mkdir(path.dirname(outPath), { recursive: true });
  await fsp.writeFile(outPath, JSON.stringify(output, null, 2) + '\n', { mode: 0o600 });
}

if (output.replay) {
  console.log(`replay: pass=${output.replay.pass} cases=${output.replay.cases.length} rounds=${output.replay.rounds}`);
  console.log(`mixedWorkload: pass=${output.mixedWorkload.pass} weightedSavings=${JSON.stringify(output.mixedWorkload.weightedSavingsPercent)} tenFoldAchieved=${output.mixedWorkload.tenFoldTarget90.achieved}`);
  console.log(`accuracy: pass=${output.accuracy.pass} baselineCrossMetricFp=${output.accuracy.baselineCrossMetricFp} candidateCrossMetricFp=${output.accuracy.candidateCrossMetricFp} candidatePrecision=${JSON.stringify(output.accuracy.summary.candidate.precision)} candidateRecall=${JSON.stringify(output.accuracy.summary.candidate.recall)}`);
  console.log(`differential: pass=${output.differential.pass} checked=${output.differential.checkedSequences} earlyStopped=${output.differential.earlyStoppedSequences} fullAdmissible=${output.differential.fullAdmissibleSequences} violations=${output.differential.violations}`);
  console.log(`real: status=${output.real.status} provided=${output.real.evidenceProvided} ok=${output.real.ok} failedAssertions=${output.real.failedAssertions.length}`);
  if (output.sampleTracking) console.log(`samples: path=${output.sampleTracking.path} lines=${output.sampleTracking.lineCount} kinds=${JSON.stringify(output.sampleTracking.kinds ?? [])}`);
} else if (output.error) {
  console.error(`error: ${output.error.message}`);
}
console.log(`output: ${displayPath(outPath)} exit=${exitOk ? 0 : 1}`);
process.exit(exitOk ? 0 : 1);
