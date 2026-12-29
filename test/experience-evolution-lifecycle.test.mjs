// Propose–Probe–Compose lifecycle regressions.
//
// These tests exercise the orchestrator's real control flow (propose → probe
// baseline → trial → probe candidate → measure → promote/revert) against a fake
// official tool pipeline and a fake Cordis runner, so the evidence gates,
// decisions, conclusions and archive persistence are exercised without a host.
// Synthetic state only: every path lives under a fresh os.tmpdir() directory.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  EvolutionEventBridge,
  EvolutionOrchestrator,
  applicabilityFromVersions,
  applicabilityKnown,
  classifyExperimentDecision,
  compareProbeRuns,
  conclusionKindFor,
  deriveProbeObservation,
  hydrateRecordFromSnapshot,
  mergeEvidenceSources,
  normalizeProbeScenario,
  persistEvidenceSnapshot,
  probeScenarioDigest,
  probeSummary,
  promotionGates,
  renderExperimentArchive,
  snapshotEvidenceFromRecord,
} from '../lib/orchestrator.js';
import { openSharedExperience } from '../lib/shared-experience.js';
import { strategyFingerprint } from '../lib/experience-plan.js';
import { PTC_WRAPPED_VALUE } from '../lib/ptc-transport.js';
import {
  execFor,
  exists,
  orchestratorContext,
  promotionPaths,
  scratchRoot,
  unitPromotionRuntime,
} from './orchestrator-durability-fixtures.mjs';

// The applicability triple an injected runtime proves. `host` maps to `dsh`.
const HOST_VERSIONS = Object.freeze({ host: '1.30.0', cordis: '4.1.0', evolution: '0.3.0' });
const APPLICABILITY = Object.freeze({ dsh: '1.30.0', cordis: '4.1.0', evolution: '0.3.0' });
const TARGET = 'tool:edge-cache';
// The canonical problem identity: the store normalizes the target text.
const PROBLEM_KEY = 'tool edge-cache';
const STRATEGY = 'prewarm the cache before the first read';
const ALTERNATIVE_STRATEGY = 'serialize the cache warm-up and retry the first read';
const ROOT_CAUSE = 'the cache is populated lazily on the second read';
const DIFFERENT_VERSIONS = Object.freeze({ dsh: '9.9.9', cordis: '4.0.0', evolution: '0.2.0' });

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

/** One fixed scenario: a target step that must start failing, a control step
 *  whose returned value must stay identical. */
function probeScenario(overrides = {}) {
  return {
    id: 'edge-cache-first-read',
    repetitions: 2,
    steps: [
      { name: 'probe-target', role: 'target', arguments: { key: 'edge' } },
      { name: 'probe-control', role: 'control', arguments: {} },
    ],
    ...overrides,
  };
}

/** A scenario whose target capability only exists after the Trial is mounted.
 *  `absentInBaseline` is the declaration that makes both phases comparable. */
function dynamicScenario(overrides = {}) {
  return {
    id: 'trial-added-readonly-tool',
    repetitions: 2,
    steps: [
      { name: 'probe-dynamic', role: 'target', arguments: { query: 'edge' }, absentInBaseline: true },
      { name: 'probe-control', role: 'control', arguments: {} },
    ],
    ...overrides,
  };
}

/** Minimal cordis-runner facade: define/run/stop/undefine all succeed and the
 *  snapshot stays empty, so the pre-Trial baseline and the post-dispose runtime
 *  compare equal. */
function fakeRunner() {
  let sequence = 0;
  return {
    define() {
      sequence += 1;
      return { pluginId: `plugin-${sequence}`, packageId: `package-${sequence}` };
    },
    async run() { return { ok: true, status: 'running', pluginRunId: 'run-1' }; },
    async stop() { return { ok: true }; },
    async undefine() { return { ok: true }; },
    snapshot() { return []; },
  };
}

/**
 * One orchestrator over a throw-away promotion root and a real shared store.
 * `state` drives the fake tool pipeline between phases; `calls` records every
 * call the probe made through `ctx.tools.execute`.
 */
async function createHarness(t, name, options = {}) {
  const root = await scratchRoot(`experience-evolution-${name}`);
  const paths = promotionPaths(root);
  const sharePath = path.join(root, 'shared-experience', 'experience.sqlite');
  const store = openSharedExperience(path.dirname(sharePath));
  t.after(() => { try { store.close(); } catch { /* already closed */ } });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const warnings = [];
  const calls = [];
  const state = { targetFails: true, targetWrongValue: false, controlFails: false, controlValue: { ok: true }, dynamicActive: false };
  const runStep = (call) => call.name === 'probe-dynamic'
    ? { isError: false, value: { ok: true } }
    : call.name === 'probe-target'
    ? state.targetWrongValue
      ? { isError: false, value: { ok: false } }
      : state.targetFails
        ? { isError: true, error: { code: 'E_TARGET_FAILED' } }
        : { isError: false, value: { ok: true } }
    : state.controlFails
      ? { isError: true, error: { code: 'E_CONTROL_FAILED' } }
      : { isError: false, value: structuredClone(state.controlValue) };
  // A PTC preset refuses every direct call except run_code and exposes the rest
  // only as SDK bindings inside a program. The fake parses the same wrapper the
  // producer builds and maps a thrown inner call to the program's caught shape.
  const runProgram = async (call, useLogTransport) => {
    const program = JSON.parse(call.arguments).code;
    const binding = /if \(typeof tools\[("(?:[^"\\]|\\.)*")\] !== "function"\)/.exec(program);
    const parsed = /const args = JSON\.parse\(("(?:[^"\\]|\\.)*")\);/.exec(program);
    assert.ok(binding && parsed, 'the probe wrapper prepares the binding and arguments before the tool call');
    const name = JSON.parse(binding[1]);
    const args = JSON.parse(JSON.parse(parsed[1]));
    const inner = runStep({ name, arguments: JSON.stringify(args), id: call.id + ':inner' });
    const wrapped = inner.isError === true
      ? { [PTC_WRAPPED_VALUE]: true, ok: false }
      : { [PTC_WRAPPED_VALUE]: true, ok: true, value: inner.value };
    if (useLogTransport !== true) return { logs: [], result: wrapped };
    // 0.3.0-rc.2 discards the completion and returns only the captured logs;
    // execute the real generated program against the fake SDK binding.
    const logs = [];
    const tools = {
      [name]: async () => {
        if (inner.isError === true) throw new Error('tool failed');
        return inner.value;
      },
    };
    const inspect = (text) => { logs.push(String(text) + '\n'); };
    const run = new Function('tools', 'inspect', '"use strict"; return (async () => {\n' + program + '\n})()');
    await run(tools, inspect);
    return { logs, sandbox: { mode: 'workspace-write', denied: false, enforcement: 'full' } };
  };
  const execute = async ({ calls: batch }) => {
    const call = batch[0];
    calls.push({ name: call.name, arguments: call.arguments, id: call.id });
    if (options.ptc === true && call.name !== 'run_code') {
      if (options.ptcQuotedRefusal === true) {
        return { results: [{ callId: call.id, result: { isError: true, error: {
          code: 'E_QUOTED_POLICY',
          message: 'policy quoted refusal: unknown tool "' + call.name + '"; tools you can call directly: run_code',
        } } }] };
      }
      if (options.ptcOrdinaryFailure === true) {
        return { results: [{ callId: call.id, result: { isError: true, error: {
          code: 'E_TARGET_FAILED',
          message: 'the tool executed and failed',
        } } }] };
      }
      const message = options.ptcWording === 'rc2'
        ? 'unknown tool "' + call.name + '"; tools you can call directly: run_code'
        : 'unknown tool "' + call.name + '": only \u0060run_code\u0060 is callable directly \u2014 call \u0060' + call.name + '\u0060 from inside a \u0060run_code\u0060 program instead';
      return { results: [{ callId: call.id, result: { isError: true, error: {
        message,
        info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
      } } }] };
    }
    if (options.ptc === true && call.name === 'run_code' && options.ptcRunCodeError === true) {
      return { results: [{ callId: call.id, result: { isError: true, error: { message: 'code run failed', info: { name: 'CodeRunFailedError', code: 'CODE_RUN_FAILED' } } } }] };
    }
    const result = options.ptc === true
      ? { isError: false, value: options.ptcBroken === true
        ? { logs: [], result: { unrelated: true } }
        : await runProgram(call, options.ptcLogTransport === true) }
      : runStep(call);
    return { results: [{ callId: call.id, result }] };
  };
  const runner = fakeRunner();
  const ctx = orchestratorContext(warnings);
  // Probe steps must resolve to a definition that opts into the official
  // concurrency-safe contract; the default fixture tools do.
  const probeDefinitions = new Map([
    ['probe-target', { name: 'probe-target', isConcurrencySafe: () => true }],
    ['probe-control', { name: 'probe-control', isConcurrencySafe: () => true }],
  ]);
  ctx.tools = {
    schemas: () => [],
    register() {},
    execute,
    // A capability the Trial adds is resolvable only once the Trial is mounted;
    // the declared-absent baseline path must keep working without it.
    get: (name) => probeDefinitions.get(name)
      ?? (name === 'probe-dynamic' && state.dynamicActive ? { name: 'probe-dynamic', isConcurrencySafe: () => true } : undefined),
  };
  ctx.dynamicCordisRunner = runner;
  const orchestrator = new EvolutionOrchestrator(ctx, {
    ...paths,
    promotionRuntime: options.promotionRuntime ?? unitPromotionRuntime(),
    sharedExperience: store,
    runtimeVersions: options.versions ?? HOST_VERSIONS,
    // A deterministic auxiliary sink: the event bridge is not what this file
    // tests, and the real bridge would only add file I/O under the temp root.
    eventBridge: { emit: () => ({ audit: { at: '2026-01-01T00:00:00.000Z' } }) },
    ...(options.config ?? {}),
  });
  return { root, paths, store, sharePath, warnings, calls, state, runner, ctx, orchestrator, exec: execFor() };
}

/** Seed `count` real failure facts for one target into the shared store. */
function seedFailures(store, target, count = 3) {
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const id = sha256(`failure:${target}:${index}`);
    ids.push(id);
    store.recordFailure({ id, type: 'tool/error', code: 'E_TOOL_FAILED', target });
  }
  return ids;
}

let conclusionSequence = 0;
/** Record one structured conclusion the way a previous lifecycle round would. */
function recordConclusion(store, { target, strategy, decision, applicability = APPLICABILITY, at = '2026-01-05T00:00:00.000Z' }) {
  conclusionSequence += 1;
  return store.recordConclusion({
    experimentId: `exp-conclusion-${process.pid}-${conclusionSequence}`,
    target,
    strategy,
    strategyFingerprint: strategyFingerprint(target, strategy),
    decision,
    applicability,
    occurredAt: at,
    rootCause: 'recorded by the lifecycle regression test',
  }, '/tmp/evolution-lifecycle-origin.jsonl');
}

/** Propose the canonical experiment and return its id (proposal must succeed). */
async function proposeExperiment(h, overrides = {}) {
  const result = h.orchestrator.propose({
    target: TARGET,
    strategy: STRATEGY,
    rootCause: ROOT_CAUSE,
    why: 'the first cache read keeps failing across sessions',
    impactScope: ['test'],
    successMetrics: ['successRate'],
    ...overrides,
  }, h.exec);
  assert.equal(result.ok, true, `proposal failed: ${JSON.stringify(result)}`);
  return result.experimentId;
}

function runBaseline(h, experimentId, scenario = probeScenario()) {
  return h.orchestrator.probe({ experimentId, phase: 'baseline', scenario }, h.exec);
}

function startTrial(h, experimentId) {
  return h.orchestrator.trial({
    experimentId,
    composition: {
      name: 'edge-cache-prewarm',
      purpose: 'probe the first read before and after the change',
      code: { host: 'return { name: "edge-cache-prewarm", apply() {} };' },
    },
  }, h.exec);
}

function runCandidate(h, experimentId, scenario = probeScenario()) {
  return h.orchestrator.probe({ experimentId, phase: 'candidate', scenario }, h.exec);
}

/** The measurement side of an eligible experiment. The caller-authored
 *  benefit fields are deliberately not trusted by `measure()` when a probe ran. */
function measuredObservation(overrides = {}) {
  return {
    solvesProblem: true,
    sideEffects: [],
    orphanResources: [],
    reversible: true,
    cleanupEvidence: 'Cordis stop+undefine proved the Trial was disposed',
    regressionPassed: true,
    ...overrides,
  };
}

/** A paired real-session artifact with explicit per-round attribution rows. */
function perRoundTaskEvidenceFor(h, experimentId, mode) {
  const record = h.orchestrator.requireOwned(experimentId, h.exec.agent);
  assert.equal(typeof record.composition?.hostSha256, 'string', 'the Trial must bind its Host source');
  const baselineRounds = [1, 2, 3].map((round) => ({
    round, turns: 5, toolCalls: 5, correct: true, failures: 0, usedCandidate: false, exercised: false,
  }));
  const candidateRounds = mode === 'unattributed'
    ? [
      { round: 1, turns: 3, toolCalls: 3, correct: true, failures: 0, usedCandidate: false, exercised: false },
      { round: 2, turns: 5, toolCalls: 5, correct: true, failures: 0, usedCandidate: true, exercised: false },
      { round: 3, turns: 5, toolCalls: 5, correct: true, failures: 0, usedCandidate: true, exercised: false },
    ]
    : [
      { round: 1, turns: 5, toolCalls: 5, correct: true, failures: 0, usedCandidate: false, exercised: false },
      { round: 2, turns: 4, toolCalls: 4, correct: true, failures: 0, usedCandidate: true, exercised: false },
      { round: 3, turns: 4, toolCalls: 4, correct: true, failures: 0, usedCandidate: true, exercised: false },
    ];
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: 'task-rounds-neutral',
    task: { id: 'paired-rounds', promptSha256: sha256('prompt'), expectSha256: sha256('expect') },
    candidateHostSha256: record.composition.hostSha256,
    model: 'test-model',
    host: { dsh: HOST_VERSIONS.host, cordis: HOST_VERSIONS.cordis },
    runs: { baseline: 3, candidate: 3 },
    baseline: { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 90000, durationMs: 30000 },
    candidate: { sessions: 3, correct: 3, failures: 0, turns: 13, toolCalls: 13, tokens: 80000, durationMs: 25000 },
    adoption: { sessionsUsingCandidate: 2, sessionsExercised: 0 },
    rounds: { baseline: baselineRounds, candidate: candidateRounds },
  };
}

/** Five-round paired artifact: mechanism effective only on the first two rounds. */
function crossMetricTaskEvidenceFor(h, experimentId, { mode = 'cross-metric' } = {}) {
  const record = h.orchestrator.requireOwned(experimentId, h.exec.agent);
  assert.equal(typeof record.composition?.hostSha256, 'string', 'the Trial must bind its Host source');
  const noImprovement = mode === 'no-improvement';
  const effective = noImprovement ? { turns: 4, toolCalls: 6 } : { turns: 5, toolCalls: 5 };
  const unattended = noImprovement ? { turns: 4, toolCalls: 6 } : { turns: 3, toolCalls: 7 };
  const baselineRounds = Array.from({ length: 5 }, (_, index) => ({
    round: index + 1, turns: 4, toolCalls: 6, correct: true, failures: 0,
    usedCandidate: false, exercised: false,
  }));
  const candidateRounds = Array.from({ length: 5 }, (_, index) => {
    const on = index < 2;
    const values = on ? effective : unattended;
    return {
      round: index + 1, turns: values.turns, toolCalls: values.toolCalls,
      correct: true, failures: 0, usedCandidate: on, exercised: false,
    };
  });
  const total = (rows, key) => rows.reduce((sum, row) => sum + row[key], 0);
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: 'task-rounds-cross-metric',
    task: { id: 'paired-rounds-cross-metric', promptSha256: sha256('prompt'), expectSha256: sha256('expect') },
    candidateHostSha256: record.composition.hostSha256,
    model: 'test-model',
    host: { dsh: HOST_VERSIONS.host, cordis: HOST_VERSIONS.cordis },
    runs: { baseline: 5, candidate: 5 },
    baseline: {
      sessions: 5, correct: 5, failures: 0,
      turns: total(baselineRounds, 'turns'), toolCalls: total(baselineRounds, 'toolCalls'),
      tokens: 100000, durationMs: 60000,
    },
    candidate: {
      sessions: 5, correct: 5, failures: 0,
      turns: total(candidateRounds, 'turns'), toolCalls: total(candidateRounds, 'toolCalls'),
      tokens: 100000, durationMs: 60000,
    },
    adoption: { sessionsUsingCandidate: 2, sessionsExercised: 0 },
    rounds: { baseline: baselineRounds, candidate: candidateRounds },
  };
}

/** A paired real-session artifact bound to this experiment's Trial source. */
function taskEvidenceFor(h, experimentId, overrides = {}) {
  const record = h.orchestrator.requireOwned(experimentId, h.exec.agent);
  assert.equal(typeof record.composition?.hostSha256, 'string', 'the Trial must bind its Host source');
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: 'task-workflow',
    task: { id: 'paired-read-workflow', promptSha256: sha256('prompt'), expectSha256: sha256('expect') },
    candidateHostSha256: record.composition.hostSha256,
    model: 'test-model',
    host: { dsh: HOST_VERSIONS.host, cordis: HOST_VERSIONS.cordis },
    runs: { baseline: 5, candidate: 5 },
    baseline: { sessions: 5, correct: 5, failures: 1, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 },
    candidate: { sessions: 5, correct: 5, failures: 1, turns: 15, toolCalls: 20, tokens: 70000, durationMs: 50000 },
    // The historical form is a tool: the artifact must show the model chose it.
    adoption: { sessionsUsingCandidate: 3, sessionsExercised: 0 },
    rounds: {
      baseline: Array.from({ length: 5 }, (_, index) => ({
        round: index + 1, turns: 4, toolCalls: 6, correct: true,
        failures: index === 0 ? 1 : 0, usedCandidate: false, exercised: false,
      })),
      candidate: Array.from({ length: 5 }, (_, index) => ({
        round: index + 1, turns: 3, toolCalls: 4, correct: true,
        failures: index === 0 ? 1 : 0, usedCandidate: index < 3, exercised: false,
      })),
    },
    ...overrides,
  };
}

async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
    return true;
  });
}

function throwsScenarioError(fn) {
  assert.throws(fn, (error) => {
    assert.equal(error?.code, 'E_EVOLUTION_PROBE_SCENARIO', `expected E_EVOLUTION_PROBE_SCENARIO, got ${error?.code}`);
    return true;
  });
}

/** Build one probe phase's raw sample rows from per-step outcomes. */
function probeRows(spec) {
  const rows = [];
  spec.forEach((entry, index) => {
    entry.results.forEach((outcome, repetition) => {
      const base = { repetition, index, step: entry.step, role: entry.role, durationMs: 1 };
      if (outcome && outcome.error) rows.push({ ...base, isError: true, code: outcome.error, valueDigest: null });
      else rows.push({ ...base, isError: false, code: null, valueDigest: `sha256:${sha256(JSON.stringify(outcome.value))}` });
    });
  });
  return { at: '2026-01-01T00:00:00.000Z', samples: rows, summary: probeSummary({ samples: rows }) };
}

const control = (results) => ({ step: 'probe-control', role: 'control', results });
const target = (results) => ({ step: 'probe-target', role: 'target', results });
const ok = (value) => ({ value });
const failure = (code) => ({ error: code });

// ---------------------------------------------------------------------------
// 1. The benefit loop: failure facts → plan → propose → measured benefit →
//    explicit-confirmation gate → revert records `reverted-unconfirmed`.
// ---------------------------------------------------------------------------

test('benefit loop: plan selects the seeded failure, probe derives the measurement, promote waits for the owner, revert records reverted-unconfirmed', async (t) => {
  const h = await createHarness(t, 'benefit');
  const failureIds = seedFailures(h.store, TARGET, 3);

  // --- plan ---------------------------------------------------------------
  const plan = h.orchestrator.plan({ focus: 'edge-cache' }, h.exec);
  assert.equal(plan.ok, true);
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.none, null);
  const planned = plan.selected;
  assert.equal(planned.problemKey, PROBLEM_KEY);
  assert.equal(planned.occurrences, 3);
  assert.equal(planned.evidenceRefs.length, 3);
  // The knowledge projection cites the recorded events by source-qualified id.
  assert.deepEqual([...planned.evidenceRefs].sort(), failureIds.map((id) => `observations:${id}`).sort());
  assert.equal(planned.requiresNewHypothesis, false);
  assert.equal(planned.applicabilityVerified, true);
  assert.deepEqual(planned.applicability, APPLICABILITY);
  assert.equal(plan.sources.shared, 1);
  assert.equal(plan.sources.failureMemory, 0);

  // --- propose + baseline probe ------------------------------------------
  const experimentId = await proposeExperiment(h);
  assert.equal(h.orchestrator.experiments.get(experimentId).state, 'proposed');

  const scenario = probeScenario();
  const baseline = await runBaseline(h, experimentId, scenario);
  assert.equal(baseline.ok, true);
  assert.equal(baseline.phase, 'baseline');
  assert.equal(baseline.comparison, null);
  assert.equal(baseline.samples.length, 4);
  assert.equal(baseline.baseline.executions, 4);
  assert.equal(baseline.baseline.successes, 2);
  assert.equal(baseline.baseline.errors, 2);
  assert.deepEqual(baseline.baseline.transports, { direct: 4, run_code: 0 });
  assert.deepEqual(baseline.versions, APPLICABILITY);
  assert.match(baseline.scenarioDigest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(h.calls.length, 4);

  // --- trial + candidate probe -------------------------------------------
  const trial = await startTrial(h, experimentId);
  assert.equal(trial.ok, true);
  assert.equal(trial.phase, 'trial');
  assert.equal(h.orchestrator.experiments.get(experimentId).state, 'trial');

  h.state.targetFails = false;
  const candidate = await runCandidate(h, experimentId, scenario);
  assert.equal(candidate.phase, 'candidate');
  assert.equal(candidate.scenarioDigest, baseline.scenarioDigest);
  assert.equal(candidate.baselineSamples.length, 4);
  assert.equal(candidate.samples.length, 4);
  assert.equal(candidate.comparison.benefit, true);
  assert.equal(candidate.comparison.regression, false);
  assert.equal(candidate.comparison.controlStable, true);
  assert.equal(candidate.comparison.repeatable, true);
  assert.equal(candidate.comparison.targetImproved, 1);
  assert.deepEqual(candidate.comparison.beforeMetrics, { successRate: 0.5, errorCount: 2 });
  assert.deepEqual(candidate.comparison.afterMetrics, { successRate: 1, errorCount: 0 });

  // --- measure: the probe is authoritative, the caller is not -------------
  const measurement = h.orchestrator.measure({
    experimentId,
    observation: measuredObservation({
      // Every one of these caller claims contradicts the probe.
      solvesProblem: false,
      repeatable: false,
      beforeMetrics: { successRate: 0, errorCount: 99 },
      afterMetrics: { successRate: 0, errorCount: 99 },
      sampleCount: 1,
      observationWindow: 'caller-declared-window',
      metrics: { callerMetric: 7 },
    }),
  }, h.exec);
  assert.equal(measurement.phase, 'measured');
  const observation = measurement.observation;
  assert.equal(observation.probeDerived, true);
  assert.deepEqual(observation.beforeMetrics, { successRate: 0.5, errorCount: 2 });
  assert.deepEqual(observation.afterMetrics, { successRate: 1, errorCount: 0 });
  assert.equal(observation.sampleCount, 4);
  assert.equal(observation.observationWindow, `probe:${scenario.id}`);
  assert.equal(observation.solvesProblem, true);
  assert.equal(observation.repeatable, true);
  assert.equal(observation.regressionPassed, true);
  // The caller's metric object is unverified input: the derived branch keeps
  // only the probe's own counts, so a forged number cannot reach the gates or
  // the advisory evaluator.
  // The target step really ran and failed in the baseline, but a plain probe
  // pair only replaces one tool call: it is a tool-level before/after, not a
  // workflow. Only a paired workload or task evidence may claim that.
  assert.deepEqual(observation.metrics, { probeBenefit: 1, probeControlStable: 1, probeWorkflowBenefit: 0 });
  assert.equal(observation.probe.comparison.benefitKind, 'tool-improvement');
  assert.equal(observation.metrics.probeBenefit, 1);
  assert.equal(measurement.gates.measuredEvidence, true);
  assert.equal(measurement.gates.realBenefit, true);
  assert.equal(measurement.gates.repeatable, true);
  assert.equal(measurement.gates.regressionTest, true);
  assert.equal(measurement.gates.eligible, true);
  assert.equal(measurement.gates.runtimeRecovered, false);
  assert.equal(measurement.decision.kind, 'benefit');
  assert.equal(measurement.decision.eligible, true);
  assert.equal(measurement.decision.source, 'measure');
  assert.equal(measurement.decision.probe.scenarioId, scenario.id);
  assert.equal(measurement.decision.probe.benefit, true);
  assert.equal(measurement.decision.probe.controlStable, true);
  assert.equal(h.orchestrator.experiments.get(experimentId).state, 'measured');

  // --- promotion without explicit confirmation writes nothing --------------
  const pending = await h.orchestrator.promote({ experimentId }, h.exec);
  assert.equal(pending.ok, false);
  assert.equal(pending.phase, 'awaiting-owner-confirmation');
  assert.equal(pending.reason, 'explicit_user_confirmation_required_for_production_promotion');
  assert.equal(pending.recommendation, 'promote after reviewing the measured evidence and rollback proof');
  assert.equal(pending.gates.runtimeRecovered, false, 'runtimeRecovered:false alone must not block the recommendation');
  assert.equal(pending.gates.eligible, true);
  assert.equal(await exists(h.paths.compositionPath), false);
  assert.equal(await exists(h.paths.pluginRoot), false);
  assert.equal(await exists(h.paths.promotionStateDir), false);
  assert.equal(h.orchestrator.experiments.get(experimentId).state, 'measured');

  // --- revert -------------------------------------------------------------
  const reverted = await h.orchestrator.revert({ experimentId }, h.exec);
  assert.equal(reverted.ok, true);
  assert.equal(reverted.phase, 'reverted');
  assert.equal(reverted.runtimeRecovered, true);
  assert.equal(reverted.decision.kind, 'benefit');

  const fingerprint = strategyFingerprint(TARGET, STRATEGY);
  const found = h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY, strategyFingerprint: fingerprint });
  assert.equal(found.best.decision, 'reverted-unconfirmed');
  assert.equal(found.best.sameApplicability, true);
  assert.equal(found.matches.some((match) => match.decision === 'adopted'), false);

  // The probe evidence and the decision reach the durable archive verbatim.
  const archive = await fs.readFile(reverted.archive, 'utf8');
  assert.match(archive, /## Decision/);
  assert.match(archive, /"kind": "benefit"/);
  assert.match(archive, /"probeDerived": true/);
  assert.match(archive, /"scenarioId": "edge-cache-first-read"/);
});

// ---------------------------------------------------------------------------
// 1b. PTC: the executor refuses a direct step call, so the same step must run
//     through the official run_code transport and still derive the measurement.
// ---------------------------------------------------------------------------

test('a PTC preset carries a measured workflow step through run_code and keeps the benefit', async (t) => {
  const h = await createHarness(t, 'ptc-probe', { ptc: true });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  const scenario = workflowScenario(5);
  // The baseline and reference target calls really run and return a wrong value:
  // the measured outcome is a digest mismatch, not an exception, so it stays
  // comparable under the unmeasured-exception rule.
  h.state.targetWrongValue = true;
  const baseline = await runBaseline(h, experimentId, scenario);
  assert.equal(baseline.baseline.errors, 5);
  assert.deepEqual(baseline.baseline.transports, { direct: 0, run_code: 10 });
  assert.equal(baseline.baseline.transportFailed, false);
  assert.equal(baseline.baseline.unmeasured, false);
  assert.deepEqual([...new Set(baseline.samples.map((row) => row.transport))], ['run_code']);
  const targetCodes = baseline.samples.filter((row) => row.role === 'target').map((row) => row.code);
  assert.ok(targetCodes.every((code) => code === 'E_EVOLUTION_PROBE_INCORRECT'), `unexpected target codes: ${targetCodes.join(', ')}`);
  assert.ok(!targetCodes.includes('UNKNOWN_TOOL'));

  await startTrial(h, experimentId);
  h.state.dynamicActive = true;
  const candidate = await runCandidate(h, experimentId, scenario);
  assert.equal(candidate.comparison.benefit, true);
  assert.equal(candidate.comparison.workflowBenefit, true);
  assert.equal(candidate.comparison.measurementInvalid, false);
  assert.equal(candidate.comparison.controlStable, true);
  assert.equal(candidate.comparison.regression, false);
  assert.deepEqual(candidate.comparison.before.transports, { direct: 0, run_code: 10 });
  assert.deepEqual(candidate.comparison.after.transports, { direct: 0, run_code: 10 });
  assert.ok(candidate.samples.every((row) => row.transport === 'run_code'));

  const measurement = h.orchestrator.measure({ experimentId, observation: measuredObservation({ taskBenefit: taskEvidenceFor(h, experimentId) }) }, h.exec);
  assert.equal(measurement.gates.eligible, true);
  assert.equal(measurement.observation.probeDerived, true);
  assert.equal(measurement.observation.probe.comparison.benefit, true);
  assert.ok(measurement.observation.probe.samples.baseline.every((row) => row.transport === 'run_code'));
  assert.ok(measurement.observation.probe.samples.candidate.every((row) => row.transport === 'run_code'));
});

test('a 0.3.0-rc.2 PTC refusal is re-issued through run_code and measured', async (t) => {
  const h = await createHarness(t, 'ptc-rc2-refusal', { ptc: true, ptcWording: 'rc2', ptcLogTransport: true });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  const scenario = workflowScenario(5);
  h.state.targetWrongValue = true;
  const baseline = await runBaseline(h, experimentId, scenario);
  assert.equal(baseline.baseline.errors, 5);
  assert.deepEqual(baseline.baseline.transports, { direct: 0, run_code: 10 });
  assert.equal(baseline.baseline.transportFailed, false);
  assert.equal(baseline.baseline.unmeasured, false);
  const targetCodes = baseline.samples.filter((row) => row.role === 'target').map((row) => row.code);
  assert.ok(targetCodes.every((code) => code === 'E_EVOLUTION_PROBE_INCORRECT'), `unexpected target codes: ${targetCodes.join(', ')}`);
  assert.ok(!targetCodes.includes('UNKNOWN_TOOL'));
});

test('a non-refusal error quoting the complete refusal sentence for the same tool is not re-issued through run_code', async (t) => {
  const h = await createHarness(t, 'ptc-quoted-refusal', { ptc: true, ptcQuotedRefusal: true });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  const baseline = await runBaseline(h, experimentId, workflowScenario(5));
  assert.equal(h.calls.some((call) => call.name === 'run_code'), false, 'a quoted policy sentence must never trigger run_code');
  assert.ok(baseline.samples.every((row) => row.transport === 'direct'));
  assert.ok(baseline.baseline.errors > 0);
});

test('an ordinary executed tool failure under PTC is never re-issued through run_code', async (t) => {
  const h = await createHarness(t, 'ptc-ordinary-failure', { ptc: true, ptcOrdinaryFailure: true });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  const baseline = await runBaseline(h, experimentId, workflowScenario(5));
  assert.equal(h.calls.some((call) => call.name === 'run_code'), false, 'an executed failure must never be retried');
  assert.ok(baseline.samples.every((row) => row.transport === 'direct'));
  assert.ok(baseline.baseline.errors > 0);
});

test('a malformed PTC wrapper is reported as a transport failure, never as a successful step', async (t) => {
  const h = await createHarness(t, 'ptc-transport-failure', { ptc: true, ptcBroken: true });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  const baseline = await runBaseline(h, experimentId);
  assert.equal(baseline.baseline.successes, 0);
  assert.equal(baseline.baseline.errors, 4);
  assert.equal(baseline.baseline.transportFailed, true);
  assert.ok(baseline.samples.every((row) => row.transport === 'run_code'));
  assert.ok(baseline.samples.every((row) => row.code === 'E_EVOLUTION_PROBE_TRANSPORT'));
  assert.ok(baseline.samples.every((row) => row.transportCode === 'MALFORMED_ENVELOPE'));

  await startTrial(h, experimentId);
  h.state.targetFails = false;
  const candidate = await runCandidate(h, experimentId);
  assert.equal(candidate.comparison.benefit, false);
  assert.equal(candidate.comparison.controlStable, false);
});

test('a structured run_code failure keeps the uniform transport code and the host code', async (t) => {
  const h = await createHarness(t, 'ptc-run-code-error', { ptc: true, ptcRunCodeError: true });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  const baseline = await runBaseline(h, experimentId);
  assert.equal(baseline.baseline.successes, 0);
  assert.ok(baseline.samples.every((row) => row.code === 'E_EVOLUTION_PROBE_TRANSPORT'));
  assert.ok(baseline.samples.every((row) => row.transportCode === 'CODE_RUN_FAILED'));
  // Argument parsing and the SDK binding check are outside the tool-call try, so
  // a pre-dispatch rejection fails the program instead of looking like a tool
  // outcome that was measured.
  const program = JSON.parse(h.calls.find((call) => call.name === 'run_code').arguments).code;
  assert.ok(program.indexOf('const args = JSON.parse') < program.indexOf('try {'));
  assert.ok(program.indexOf('typeof tools[') < program.indexOf('try {'));
});

test('a thrown pipeline failure on the PTC route is classified as a transport failure', async (t) => {
  const h = await createHarness(t, 'ptc-thrown-transport', { ptc: true });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  const original = h.ctx.tools.execute;
  h.ctx.tools.execute = async (args) => {
    if (args.calls[0].name === 'run_code') throw new Error('pipeline exploded');
    return original(args);
  };
  const baseline = await runBaseline(h, experimentId);
  assert.equal(baseline.baseline.successes, 0);
  assert.ok(baseline.samples.every((row) => row.code === 'E_EVOLUTION_PROBE_TRANSPORT'));
  assert.ok(baseline.samples.every((row) => row.transportCode === 'EXECUTION_FAILED'));
});

test('paired workflow: an aborted PTC execution is unmeasured, not a candidate benefit', async (t) => {
  const h = await createHarness(t, 'workflow-ptc-unmeasured', { ptc: true });
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  const scenario = workflowScenario(5);
  const original = h.ctx.tools.execute;
  // The target's run_code execution is aborted before it measures the tool; the
  // control still measures normally. The abort keeps its own error code but must
  // not serve as the baseline failure a later candidate success improves on.
  h.ctx.tools.execute = async (args) => {
    const call = args.calls[0];
    if (call.name === 'run_code') {
      const program = JSON.parse(call.arguments).code;
      if (program.includes('"probe-target"')) {
        return { results: [{ callId: call.id, result: { isError: true, error: { message: 'aborted', info: { code: 'ABORTED_BEFORE_DISPATCH' } } } }] };
      }
    }
    return original(args);
  };
  const baseline = await runBaseline(h, experimentId, scenario);
  assert.equal(baseline.baseline.unmeasured, true);
  assert.equal(baseline.baseline.transportFailed, false);
  h.ctx.tools.execute = original;
  await startTrial(h, experimentId);
  h.state.dynamicActive = true;
  const candidate = await runCandidate(h, experimentId, scenario);
  assert.equal(candidate.comparison.benefit, false);
  assert.equal(candidate.comparison.measurementInvalid, true);
  assert.equal(candidate.comparison.workload.sufficient, false);
  assert.equal(candidate.comparison.workload.unmeasured, true);
  assert.equal(candidate.comparison.unmeasured, true);
  assert.equal(candidate.comparison.transportFailed, false);
  assert.equal(candidate.comparison.regression, false);
  assert.ok(candidate.comparison.reasons.some((reason) => /not measured/.test(reason)));
  const measured = h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
  assert.equal(h.orchestrator.requireOwned(experimentId, h.exec.agent).decision.kind, 'insufficient-evidence');
  await h.orchestrator.revert({ experimentId, reason: 'test completed' }, h.exec);
});

test('a thrown PTC tool error is unmeasured, never a baseline failure a candidate improves on', async (t) => {
  const h = await createHarness(t, 'ptc-tool-error-unmeasured', { ptc: true });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  const scenario = probeScenario();
  // The program-facing ToolCallError cannot prove the tool body ran (argument
  // validation and policy refusal throw the same way), so it is unmeasured.
  const baseline = await runBaseline(h, experimentId, scenario);
  assert.equal(baseline.baseline.unmeasured, true);
  assert.equal(baseline.baseline.transportFailed, false);
  const targetRows = baseline.samples.filter((row) => row.role === 'target');
  assert.ok(targetRows.every((row) => row.code === 'E_EVOLUTION_PROBE_TOOL_ERROR' && row.unmeasured === true));
  await startTrial(h, experimentId);
  h.state.targetFails = false;
  const candidate = await runCandidate(h, experimentId, scenario);
  assert.equal(candidate.comparison.benefit, false);
  assert.equal(candidate.comparison.measurementInvalid, true);
  assert.equal(candidate.comparison.regression, false);
  const measured = h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
  assert.equal(h.orchestrator.requireOwned(experimentId, h.exec.agent).decision.kind, 'insufficient-evidence');
  await h.orchestrator.revert({ experimentId, reason: 'test completed' }, h.exec);
});

test('an invalid probe pair stays insufficient and never writes a strategy failure', async (t) => {
  const evaluations = [];
  const events = [];
  const h = await createHarness(t, 'ptc-promotion-invalid', { ptc: true, config: {
    // A stub that would roll back if it were consulted: the guard is proven by
    // the call count, not by an evaluator that happens to agree.
    domainStorage: { evaluate: (evidence) => { evaluations.push(evidence); return { decision: 'rollback', reason: 'stub regression' }; } },
    eventBridge: { emit: (type, record, payload) => { events.push({ type, learn: payload?.learn }); return { audit: { at: new Date().toISOString() } }; } },
  } });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  const scenario = probeScenario();
  // The baseline succeeds, so the invalid candidate's raw counts would look
  // like a real regression to the evaluator.
  h.state.targetFails = false;
  await runBaseline(h, experimentId, scenario);
  await startTrial(h, experimentId);
  const original = h.ctx.tools.execute;
  h.ctx.tools.execute = async (args) => {
    const call = args.calls[0];
    if (call.name === 'run_code') {
      const program = JSON.parse(call.arguments).code;
      if (program.includes('"probe-target"')) {
        return { results: [{ callId: call.id, result: { isError: false, value: { logs: [], result: { unrelated: true } } } }] };
      }
    }
    return original(args);
  };
  await runCandidate(h, experimentId, scenario);
  h.ctx.tools.execute = original;
  const measured = h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
  assert.equal(measured.decision.kind, 'insufficient-evidence');
  assert.equal(evaluations.length, 0, 'measurement must not consult the advisory evaluator');
  const promotion = await h.orchestrator.promote({ experimentId, confirmation: true }, h.exec);
  assert.equal(promotion.ok, false);
  assert.equal(promotion.reason, 'promotion-gate');
  assert.equal(promotion.decision.kind, 'insufficient-evidence');
  assert.equal(promotion.domainEvaluation, undefined, 'the advisory evaluator must not judge an invalid pair');
  assert.equal(evaluations.length, 0, 'an invalid pair must not reach the advisory evaluator');
  assert.ok(!events.some((event) => event.type === 'failure-learned'), 'an invalid pair must not emit failure-learned');
  const rejected = events.find((event) => event.type === 'experiment-rejected');
  assert.equal(rejected?.learn, false, 'the rejection event must suppress the durable failure fingerprint');
  // The promotion-gate archive keeps the diagnostic failure block but records no
  // memory signature, so the same invalidity cannot become a "do not repeat".
  const archive = await fs.readFile(h.orchestrator.requireOwned(experimentId, h.exec.agent).archivePath, 'utf8');
  assert.match(archive, /not recorded \(environment failure, not a strategy verdict\)/);
  assert.equal(h.orchestrator.memory.data.entries.length, 0, 'the promotion gate must not write local failure memory');
  const reverted = await h.orchestrator.revert({ experimentId, reason: 'test completed' }, h.exec);
  assert.equal(h.orchestrator.memory.data.entries.length, 0, 'a successful revert of an invalid pair must not write failure memory');
  const found = h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY, strategyFingerprint: strategyFingerprint(TARGET, STRATEGY) });
  assert.equal(found.best.decision, 'insufficient-evidence');
  assert.ok(!events.some((event) => event.type === 'failure-learned'), 'revert must not turn the invalid pair into a learned failure');
  // The same pair must not appear as a failed approach in experience recall.
  const recall = h.orchestrator.recallExperience({ target: TARGET, why: 'invalid pair recall' });
  assert.ok(recall, 'experience recall should still answer after an invalid revert');
  assert.equal((recall.records ?? []).filter((entry) => entry.source === 'failure-memory').length, 0);
});

test('new efficiency task evidence without rounds is rejected before any observation or verdict is written', async (t) => {
  const events = [];
  const h = await createHarness(t, 'task-rounds-required', { config: {
    eventBridge: { emit: (type, record, payload) => { events.push({ type, learn: payload?.learn }); return { audit: { at: new Date().toISOString() } }; } },
  } });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  await startTrial(h, experimentId);
  const missingRounds = perRoundTaskEvidenceFor(h, experimentId, 'unattributed');
  delete missingRounds.rounds;
  const before = h.orchestrator.requireOwned(experimentId, h.exec.agent);
  assert.equal(before.state, 'trial');
  assert.throws(() => h.orchestrator.measure({
    experimentId,
    taskId: 'task-rounds-neutral',
    observation: measuredObservation({ orphanResources: ['none'], taskBenefit: missingRounds }),
  }, h.exec), (error) => {
    assert.equal(error.code, 'E_EVOLUTION_TASK_EVIDENCE');
    assert.match(error.message, /taskBenefit\.rounds is required for efficiency evidence/);
    return true;
  });
  const after = h.orchestrator.requireOwned(experimentId, h.exec.agent);
  assert.equal(after.state, 'trial', 'the rejected submission leaves the Trial open for review/re-measurement');
  assert.equal(after.latestObservation, undefined, 'no observation is written for the rejected artifact');
  assert.equal(after.decision, undefined, 'no decision is written for the rejected artifact');
  assert.equal((after.observations ?? []).length, 0);
  assert.equal(h.orchestrator.memory.data.entries.length, 0, 'the rejected artifact is not a failed strategy lesson');
  assert.deepEqual(h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY }).matches, []);
  assert.ok(!events.some((event) => event.type === 'failure-learned'));

  // The same Trial can still be measured with a valid per-round artifact.
  const measured = h.orchestrator.measure({
    experimentId,
    taskId: 'task-rounds-neutral',
    observation: measuredObservation({ orphanResources: ['none'], taskBenefit: perRoundTaskEvidenceFor(h, experimentId, 'attributed') }),
  }, h.exec);
  assert.equal(measured.ok, true);
  assert.equal(measured.observation.taskBenefit.benefit, true);
  assert.equal(measured.decision.kind, 'benefit');
  await h.orchestrator.revert({ experimentId, reason: 'test complete' }, h.exec);
});

test('unattributed per-round savings stay neutral, leave no failure memory, and allow re-propose with later success', async (t) => {
  const events = [];
  const h = await createHarness(t, 'task-rounds-neutral', { config: {
    eventBridge: { emit: (type, record, payload) => { events.push({ type, learn: payload?.learn }); return { audit: { at: new Date().toISOString() } }; } },
  } });
  seedFailures(h.store, TARGET, 3);
  const first = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  await startTrial(h, first);
  const measuredB = h.orchestrator.measure({
    experimentId: first,
    observation: measuredObservation({
      orphanResources: ['none'],
      taskBenefit: perRoundTaskEvidenceFor(h, first, 'unattributed'),
    }),
  }, h.exec);
  assert.equal(measuredB.ok, true);
  assert.equal(measuredB.decision.kind, 'insufficient-evidence');
  assert.equal(measuredB.gates.eligible, false);
  assert.equal(measuredB.gates.taskBenefit, false);
  assert.equal(measuredB.observation.taskBenefit.efficiencyAttribution.unattributedSavings, true);

  const gate = await h.orchestrator.promote({ experimentId: first, confirmation: true }, h.exec);
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, 'promotion-gate');
  assert.equal(gate.decision.kind, 'insufficient-evidence');
  assert.ok(!events.some((event) => event.type === 'failure-learned'), 'unattributed savings must not emit failure-learned');
  assert.equal(h.orchestrator.memory.data.entries.length, 0, 'unattributed savings must not write local failure memory');

  const reverted = await h.orchestrator.revert({ experimentId: first, reason: 're-measure later' }, h.exec);
  assert.equal(reverted.ok, true);
  assert.equal(h.orchestrator.memory.data.entries.length, 0, 'revert must not turn unattributed savings into failure memory');
  const found = h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY, strategyFingerprint: strategyFingerprint(TARGET, STRATEGY) });
  assert.equal(found.best?.decision, 'insufficient-evidence');

  const again = h.orchestrator.propose({
    target: TARGET, strategy: STRATEGY, rootCause: ROOT_CAUSE,
    why: 're-measure the same hypothesis with per-round evidence',
    impactScope: ['test'], successMetrics: ['successRate'],
    benefitModel: { kind: 'workflow' },
  }, h.exec);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.phase, 'proposed');
  await startTrial(h, again.experimentId);
  const measuredA = h.orchestrator.measure({
    experimentId: again.experimentId,
    observation: measuredObservation({
      orphanResources: ['none'],
      taskBenefit: perRoundTaskEvidenceFor(h, again.experimentId, 'attributed'),
    }),
  }, h.exec);
  assert.equal(measuredA.ok, true);
  assert.equal(measuredA.decision.kind, 'benefit');
  assert.equal(measuredA.observation.taskBenefit.efficiencyAttribution.attributed, true);
  assert.equal(measuredA.gates.taskBenefit, true);
  await h.orchestrator.revert({ experimentId: again.experimentId, reason: 'test complete' }, h.exec);
});

test('task evidence whose mechanism never ran stays unlearned on revert and promotion-gate rejection', async (t) => {
  const events = [];
  const h = await createHarness(t, 'task-mechanism-never-ran', { config: {
    eventBridge: { emit: (type, record, payload) => { events.push({ type, learn: payload?.learn }); return { audit: { at: new Date().toISOString() } }; } },
  } });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  await startTrial(h, experimentId);
  const artifact = perRoundTaskEvidenceFor(h, experimentId, 'attributed');
  artifact.adoption = { sessionsUsingCandidate: 0, sessionsExercised: 0 };
  artifact.rounds.candidate = artifact.rounds.baseline.map((row) => ({ ...row, usedCandidate: false }));
  artifact.candidate = { ...artifact.candidate, turns: artifact.baseline.turns, toolCalls: artifact.baseline.toolCalls };
  const measured = h.orchestrator.measure({
    experimentId,
    taskId: artifact.taskId,
    observation: measuredObservation({ orphanResources: ['none'], taskBenefit: artifact }),
  }, h.exec);
  assert.equal(measured.ok, true);
  assert.equal(measured.observation.taskBenefit.mechanismRan, false);
  assert.equal(measured.decision.kind, 'insufficient-evidence');

  const gate = await h.orchestrator.promote({ experimentId, confirmation: true }, h.exec);
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, 'promotion-gate');
  assert.equal(gate.decision.kind, 'insufficient-evidence');
  assert.ok(!events.some((event) => event.type === 'failure-learned'),
    'a task artifact whose mechanism never ran must not emit failure-learned');
  assert.equal(h.orchestrator.memory.data.entries.length, 0,
    'a task artifact whose mechanism never ran must not write failure memory');

  const reverted = await h.orchestrator.revert({ experimentId, reason: 're-measure later' }, h.exec);
  assert.equal(reverted.ok, true);
  assert.equal(h.orchestrator.memory.data.entries.length, 0,
    'revert must not turn unproven task evidence into failure memory');
});

test('a second terminal failure for the same experiment still writes its archive after a gate rejection', async (t) => {
  const h = await createHarness(t, 'archive-second-failure');
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  await startTrial(h, experimentId);
  const measured = h.orchestrator.measure({
    experimentId,
    observation: measuredObservation({
      cleanupEvidence: undefined,
      performanceChange: 1,
      errorChange: 0,
      beforeMetrics: { turns: 10 },
      afterMetrics: { turns: 5 },
      observationWindow: 'w1',
      sampleCount: 3,
      taskBenefit: taskEvidenceFor(h, experimentId),
    }),
  }, h.exec);
  assert.equal(measured.gates.eligible, false);
  const gate = await h.orchestrator.promote({ experimentId, confirmation: true }, h.exec);
  assert.equal(gate.reason, 'promotion-gate');
  const archiveFile = path.join(h.paths.archiveDir, `${experimentId}.md`);
  assert.match(await fs.readFile(archiveFile, 'utf8'), /- terminal reason: promotion-gate/);

  h.runner.stop = async () => ({ ok: false, error: 'stop refused' });
  h.runner.undefine = async () => ({ ok: false, error: 'undefine refused' });
  const reverted = await h.orchestrator.revert({ experimentId, reason: 'second failure' }, h.exec);
  assert.equal(reverted.ok, false);
  assert.equal(reverted.phase, 'revert-failed');
  const record = h.orchestrator.requireOwned(experimentId, h.exec.agent);
  assert.equal(record.archivePath, archiveFile,
    'the second failure archive must keep the experiment Markdown path, not the memory path');
  const archived = await fs.readFile(archiveFile, 'utf8');
  assert.match(archived, /- state: revert-failed/);
  assert.match(archived, /- terminal reason: revert/);
  assert.equal(h.orchestrator.memory.data.entries.length, 2,
    'the distinct second failure is learned under its own signature');
});

test('cross-metric per-round savings stay insufficient, fail the gate, leave no failure memory, and allow re-propose', async (t) => {
  const events = [];
  const h = await createHarness(t, 'task-rounds-cross-metric', { config: {
    eventBridge: { emit: (type, record, payload) => { events.push({ type, learn: payload?.learn }); return { audit: { at: new Date().toISOString() } }; } },
  } });
  seedFailures(h.store, TARGET, 3);
  const first = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  await startTrial(h, first);
  const measured = h.orchestrator.measure({
    experimentId: first,
    taskId: 'task-rounds-cross-metric',
    observation: measuredObservation({
      orphanResources: ['none'],
      taskBenefit: crossMetricTaskEvidenceFor(h, first),
    }),
  }, h.exec);
  assert.equal(measured.ok, true);
  assert.equal(measured.decision.kind, 'insufficient-evidence');
  assert.match(measured.decision.reasons.join(' '), /same-metric|unattributed/);
  assert.equal(measured.gates.taskBenefit, false);
  assert.equal(measured.gates.eligible, false);
  const attribution = measured.observation.taskBenefit.efficiencyAttribution;
  assert.equal(attribution.outcome, 'unattributed');
  assert.equal(attribution.attributed, false);
  assert.equal(attribution.unattributedSavings, true);
  assert.deepEqual(attribution.aggregateSavings, { turns: 1, toolCalls: -1 });
  assert.deepEqual(attribution.effectiveSavings, { turns: -2, toolCalls: 2 });
  assert.deepEqual(attribution.qualifyingMetrics, []);
  assert.match(measured.observation.benefitEvidence, /efficiency attribution outcome=unattributed/);
  assert.match(measured.observation.benefitEvidence, /aggregateSavings turns=1 toolCalls=-1/);
  assert.match(measured.observation.benefitEvidence, /effectiveSavings turns=-2 toolCalls=2/);
  assert.match(measured.observation.benefitEvidence, /effectiveRounds=1,2/);
  assert.ok(measured.observation.benefitEvidence.length <= 900);

  const gate = await h.orchestrator.promote({ experimentId: first, confirmation: true }, h.exec);
  assert.equal(gate.ok, false);
  assert.equal(gate.reason, 'promotion-gate');
  assert.equal(gate.decision.kind, 'insufficient-evidence');
  assert.ok(!events.some((event) => event.type === 'failure-learned'), 'cross-metric savings must not emit failure-learned');
  assert.equal(h.orchestrator.memory.data.entries.length, 0, 'cross-metric savings must not write local failure memory');

  const reverted = await h.orchestrator.revert({ experimentId: first, reason: 're-measure with same-metric evidence' }, h.exec);
  assert.equal(reverted.ok, true);
  assert.equal(h.orchestrator.memory.data.entries.length, 0, 'revert must not turn cross-metric savings into failure memory');
  const found = h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY, strategyFingerprint: strategyFingerprint(TARGET, STRATEGY) });
  assert.equal(found.best?.decision, 'insufficient-evidence');

  const again = h.orchestrator.propose({
    target: TARGET, strategy: STRATEGY, rootCause: ROOT_CAUSE,
    why: 're-measure the same hypothesis with same-metric evidence',
    impactScope: ['test'], successMetrics: ['successRate'],
    benefitModel: { kind: 'workflow' },
  }, h.exec);
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.phase, 'proposed');
  await startTrial(h, again.experimentId);
  const measuredAgain = h.orchestrator.measure({
    experimentId: again.experimentId,
    observation: measuredObservation({
      orphanResources: ['none'],
      taskBenefit: perRoundTaskEvidenceFor(h, again.experimentId, 'attributed'),
    }),
  }, h.exec);
  assert.equal(measuredAgain.ok, true);
  assert.equal(measuredAgain.decision.kind, 'benefit');
  assert.equal(measuredAgain.observation.taskBenefit.efficiencyAttribution.outcome, 'attributed');
  assert.equal(measuredAgain.gates.taskBenefit, true);
  await h.orchestrator.revert({ experimentId: again.experimentId, reason: 'test complete' }, h.exec);
});

test('paired task evidence with no efficiency improvement stays no-benefit', async (t) => {
  const h = await createHarness(t, 'task-rounds-no-improvement');
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  await startTrial(h, experimentId);
  const measured = h.orchestrator.measure({
    experimentId,
    taskId: 'task-rounds-cross-metric',
    observation: measuredObservation({
      orphanResources: ['none'],
      taskBenefit: crossMetricTaskEvidenceFor(h, experimentId, { mode: 'no-improvement' }),
    }),
  }, h.exec);
  assert.equal(measured.ok, true);
  assert.equal(measured.decision.kind, 'no-benefit');
  assert.match(measured.decision.reasons.join(' '), /no-improvement/);
  assert.equal(measured.gates.taskBenefit, false);
  const attribution = measured.observation.taskBenefit.efficiencyAttribution;
  assert.equal(attribution.outcome, 'no-improvement');
  assert.equal(attribution.attributed, false);
  assert.equal(attribution.unattributedSavings, false);
  assert.deepEqual(attribution.aggregateSavings, { turns: 0, toolCalls: 0 });
  assert.deepEqual(attribution.effectiveSavings, { turns: 0, toolCalls: 0 });
  assert.deepEqual(attribution.qualifyingMetrics, []);
  assert.match(measured.observation.taskBenefit.issues.join(' '), /did not reduce turns or tool calls/);
  assert.match(measured.observation.benefitEvidence, /efficiency attribution outcome=no-improvement/);
  await h.orchestrator.revert({ experimentId, reason: 'test complete' }, h.exec);
});

test('inconsistent effective rounds are rejected before any observation or decision is written', async (t) => {
  const events = [];
  const h = await createHarness(t, 'task-rounds-inconsistent', { config: {
    eventBridge: { emit: (type, record, payload) => { events.push({ type, learn: payload?.learn }); return { audit: { at: new Date().toISOString() } }; } },
  } });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  await startTrial(h, experimentId);
  const malformed = crossMetricTaskEvidenceFor(h, experimentId);
  malformed.rounds.candidate[1].round = 1;
  assert.throws(() => h.orchestrator.measure({
    experimentId,
    taskId: 'task-rounds-cross-metric',
    observation: measuredObservation({
      orphanResources: ['none'],
      taskBenefit: malformed,
    }),
  }, h.exec), (error) => {
    assert.equal(error.code, 'E_EVOLUTION_TASK_EVIDENCE');
    assert.match(error.message, /duplicate round 1/);
    return true;
  });
  const after = h.orchestrator.requireOwned(experimentId, h.exec.agent);
  assert.equal(after.state, 'trial');
  assert.equal(after.latestObservation, undefined, 'no observation is written for invalid evidence');
  assert.equal(after.decision, undefined, 'no decision is written for invalid evidence');
  assert.equal((after.observations ?? []).length, 0);
  assert.equal(h.orchestrator.memory.data.entries.length, 0);
  assert.deepEqual(h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY }).matches, []);
  assert.ok(!events.some((event) => event.type === 'failure-learned'));
  await h.orchestrator.revert({ experimentId, reason: 'test complete' }, h.exec);
});

test('proposal lossKinds propagate to adopted conclusions and canary-passed events', async (t) => {
  const h = await createHarness(t, 'loss-kind-propagation');
  seedFailures(h.store, TARGET, 3);
  const proposed = h.orchestrator.propose({
    why: 'fix the truncated read line', target: TARGET, strategy: STRATEGY, rootCause: ROOT_CAUSE,
    impactScope: ['test'], successMetrics: ['successRate'], lossKinds: ['line-truncated'],
  }, h.exec);
  assert.equal(proposed.ok, true);
  const record = h.orchestrator.experiments.get(proposed.experimentId);
  assert.deepEqual(record.proposal.lossKinds, ['line-truncated']);
  assert.throws(() => h.orchestrator.propose({
    why: 'bad scope', target: TARGET, impactScope: ['test'], successMetrics: ['successRate'],
    lossKinds: ['Not A Kind'],
  }, h.exec), /lossKinds must contain 1 through 8 bounded degradation kinds/);
  assert.throws(() => h.orchestrator.propose({
    why: 'empty scope', target: TARGET, impactScope: ['test'], successMetrics: ['successRate'],
    lossKinds: [],
  }, h.exec), /lossKinds must contain 1 through 8 bounded degradation kinds/);

  h.orchestrator.publishConclusion(record, 'adopted', 'canary-passed');
  const conclusion = h.store.discover({ window: 500 }).records.find((row) => row.issueType === 'experiment-conclusion');
  assert.ok(conclusion);
  assert.deepEqual(conclusion.verifiedLossKinds, ['line-truncated']);
  assert.deepEqual(conclusion.verifiedLossScopes[0].applicability, APPLICABILITY);

  const bridge = new EvolutionEventBridge({ key: 'k'.repeat(64) });
  const event = bridge.project('canary-passed', record, {
    status: 'stable', applicability: APPLICABILITY, verifiedLossKinds: ['line-truncated'],
  });
  assert.deepEqual(event.verifiedLossKinds, ['line-truncated']);
  assert.deepEqual(event.applicability, APPLICABILITY);
  const legacyEvent = bridge.project('canary-passed', { id: 'exp-legacy', proposal: { target: 'tool:x' } }, {});
  assert.equal(Object.hasOwn(legacyEvent, 'verifiedLossKinds'), false);
  assert.equal(Object.hasOwn(legacyEvent, 'applicability'), false);
});

test('an advisory veto cannot overwrite a real measured regression verdict', async (t) => {
  const h = await createHarness(t, 'advisory-veto-real-regression', { config: {
    domainStorage: { evaluate: () => ({ decision: 'rollback', reason: 'advisory cost regression' }) },
  } });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  await startTrial(h, experimentId);
  // A genuine measured regression: a validated paired artifact whose candidate
  // exceeded the cost budget.
  const regressionEvidence = taskEvidenceFor(h, experimentId, {
    candidate: { sessions: 5, correct: 5, failures: 1, turns: 15, toolCalls: 20, tokens: 500000, durationMs: 50000 },
  });
  const measured = h.orchestrator.measure({
    experimentId,
    observation: measuredObservation({ solvesProblem: false, regressionPassed: false, taskBenefit: regressionEvidence }),
  }, h.exec);
  assert.equal(measured.decision.kind, 'regression');
  const promoted = await h.orchestrator.promote({ experimentId, confirmation: true }, h.exec);
  assert.equal(promoted.ok, false);
  assert.equal(promoted.reason, 'domain-evaluator-rollback');
  const record = h.orchestrator.requireOwned(experimentId, h.exec.agent);
  assert.equal(record.decision.kind, 'regression', 'the measured verdict survives the advisory veto');
  assert.equal(conclusionKindFor(record), 'regression');
  await h.orchestrator.revert({ experimentId, reason: 'measured regression' }, h.exec);
  const found = h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY, strategyFingerprint: strategyFingerprint(TARGET, STRATEGY) });
  assert.equal(found.best?.decision, 'regression', 'the real regression remains a durable lesson');
});

test('an advisory veto never becomes a durable regression conclusion', async (t) => {
  const h = await createHarness(t, 'advisory-veto-not-durable', { config: {
    domainStorage: { evaluate: () => ({ decision: 'rollback', reason: 'advisory cost regression' }) },
  } });
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  await startTrial(h, experimentId);
  h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
  const promoted = await h.orchestrator.promote({ experimentId, confirmation: true }, h.exec);
  assert.equal(promoted.ok, false);
  assert.equal(promoted.reason, 'domain-evaluator-rollback');

  const record = h.orchestrator.requireOwned(experimentId, h.exec.agent);
  assert.equal(record.decision.kind, 'insufficient-evidence', 'an advisory veto is not a measured verdict');
  assert.equal(record.decision.source, 'domain-evaluator');
  assert.equal(record.decision.advisoryRegression, true, 'the veto is still visible on the decision');
  assert.equal(conclusionKindFor(record), 'insufficient-evidence');

  // The owner reverts the mounted trial. The promotion itself deliberately did
  // not publish a conclusion; the revert used to turn the advisory decision
  // into a permanent `regression` lesson that blocked every later attempt.
  const reverted = await h.orchestrator.revert({ experimentId, reason: 'advisory veto' }, h.exec);
  assert.equal(reverted.ok, true);
  const found = h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY, strategyFingerprint: strategyFingerprint(TARGET, STRATEGY) });
  assert.notEqual(found.best?.decision, 'regression', 'the advisory veto must not become a durable regression verdict');
  const next = h.orchestrator.propose({
    target: TARGET, strategy: STRATEGY, rootCause: ROOT_CAUSE, why: 're-propose after the advisory veto',
    impactScope: ['test'], successMetrics: ['successRate'],
  }, h.exec);
  assert.notEqual(next.reason, 'strategy-already-proven-ineffective', 'the same hypothesis remains proposable');
});

test('a plain probe with a candidate transport failure stays insufficient, not a regression', async (t) => {
  const h = await createHarness(t, 'plain-ptc-candidate-invalid', { ptc: true });
  const experimentId = await proposeExperiment(h);
  const scenario = probeScenario();
  const baseline = await runBaseline(h, experimentId, scenario);
  assert.equal(baseline.baseline.transportFailed, false);
  await startTrial(h, experimentId);
  // The reference target succeeds and the candidate target's transport fails:
  // the raw counts would look like a regression, but the pair did not measure
  // the candidate tool.
  h.state.targetFails = false;
  const original = h.ctx.tools.execute;
  h.ctx.tools.execute = async (args) => {
    const call = args.calls[0];
    if (call.name === 'run_code') {
      const program = JSON.parse(call.arguments).code;
      if (program.includes('"probe-target"')) {
        return { results: [{ callId: call.id, result: { isError: false, value: { logs: [], result: { unrelated: true } } } }] };
      }
    }
    return original(args);
  };
  const candidate = await runCandidate(h, experimentId, scenario);
  assert.equal(candidate.comparison.transportFailed, true);
  assert.equal(candidate.comparison.measurementInvalid, true);
  assert.equal(candidate.comparison.regression, false);
  assert.equal(candidate.comparison.benefit, false);
  h.ctx.tools.execute = original;
  const measured = h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
  assert.equal(h.orchestrator.requireOwned(experimentId, h.exec.agent).decision.kind, 'insufficient-evidence');
  const preview = await h.orchestrator.promote({ experimentId }, h.exec);
  assert.equal(preview.ok, false);
  assert.equal(preview.phase, 'awaiting-owner-confirmation');
  assert.equal(preview.reason, 'explicit_user_confirmation_required_for_production_promotion');
  assert.equal(preview.decision.kind, 'insufficient-evidence');
  assert.equal(preview.gates.eligible, false);
  assert.match(preview.recommendation, /^do not promote yet:/);
  assert.match(preview.recommendation, /revert this trial/);
  assert.doesNotMatch(preview.recommendation, /promote after reviewing/);
  await h.orchestrator.revert({ experimentId, reason: 'test completed' }, h.exec);
});

test('a plain probe with a baseline transport failure stays insufficient, not no-benefit', async (t) => {
  const h = await createHarness(t, 'plain-ptc-baseline-invalid', { ptc: true });
  const experimentId = await proposeExperiment(h);
  const scenario = probeScenario();
  const original = h.ctx.tools.execute;
  h.ctx.tools.execute = async (args) => {
    const call = args.calls[0];
    if (call.name === 'run_code') {
      const program = JSON.parse(call.arguments).code;
      if (program.includes('"probe-target"')) {
        return { results: [{ callId: call.id, result: { isError: false, value: { logs: [], result: { unrelated: true } } } }] };
      }
    }
    return original(args);
  };
  await runBaseline(h, experimentId, scenario);
  h.ctx.tools.execute = original;
  await startTrial(h, experimentId);
  // Without the guard the baseline transport failure plus a candidate success
  // would be a benefit; with it the pair is unmeasured and insufficient.
  h.state.targetFails = false;
  const candidate = await runCandidate(h, experimentId, scenario);
  assert.equal(candidate.comparison.benefit, false);
  assert.equal(candidate.comparison.measurementInvalid, true);
  const measured = h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
  assert.equal(h.orchestrator.requireOwned(experimentId, h.exec.agent).decision.kind, 'insufficient-evidence');
  await h.orchestrator.revert({ experimentId, reason: 'test completed' }, h.exec);
});

test('paired workflow: a PTC transport failure is insufficient evidence, not a candidate benefit', async (t) => {
  const h = await createHarness(t, 'workflow-ptc-transport', { ptc: true });
  const experimentId = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  const scenario = workflowScenario(5);
  const original = h.ctx.tools.execute;
  // Only the target step's transport fails during the pre-Trial baseline. The
  // control still measures normally, so without the transport guard the later
  // candidate success would look like a correctness benefit.
  h.ctx.tools.execute = async (args) => {
    const call = args.calls[0];
    if (call.name === 'probe-target') {
      return { results: [{ callId: call.id, result: { isError: true, error: {
        message: 'unknown tool "probe-target": only \u0060run_code\u0060 is callable directly \u2014 call \u0060probe-target\u0060 from inside a \u0060run_code\u0060 program instead',
        info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
      } } }] };
    }
    if (call.name === 'run_code') {
      const program = JSON.parse(call.arguments).code;
      if (program.includes('"probe-target"')) {
        return { results: [{ callId: call.id, result: { isError: false, value: { logs: [], result: { unrelated: true } } } }] };
      }
    }
    return original(args);
  };
  const baseline = await runBaseline(h, experimentId, scenario);
  assert.equal(baseline.baseline.transportFailed, true);
  assert.equal(baseline.baseline.transports.run_code, scenario.repetitions * 2);
  h.ctx.tools.execute = original;
  await startTrial(h, experimentId);
  h.state.dynamicActive = true;
  const candidate = await runCandidate(h, experimentId, scenario);
  assert.equal(candidate.comparison.benefit, false);
  assert.equal(candidate.comparison.workflowBenefit, false);
  assert.equal(candidate.comparison.workload.sufficient, false);
  assert.equal(candidate.comparison.workload.transportFailed, true);
  assert.equal(candidate.comparison.measurementInvalid, true);
  assert.equal(candidate.comparison.regression, false);
  assert.ok(candidate.comparison.reasons.some((reason) => /PTC transport/.test(reason)));
  const measured = h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
  assert.equal(measured.gates.eligible, false);
  assert.equal(h.orchestrator.requireOwned(experimentId, h.exec.agent).decision.kind, 'insufficient-evidence');
  await h.orchestrator.revert({ experimentId, reason: 'test completed' }, h.exec);
});

// ---------------------------------------------------------------------------
// 2. An ineffective candidate: no benefit, gate rejection, conclusion, and the
//    same strategy is refused on the next propose while a new one is allowed.
// ---------------------------------------------------------------------------

test('ineffective candidate: no-benefit decision rejects promotion, records the conclusion, and blocks only the same strategy', async (t) => {
  const h = await createHarness(t, 'no-benefit');
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  await runBaseline(h, experimentId);
  await startTrial(h, experimentId);

  // The candidate leaves the target step failing.
  const candidate = await runCandidate(h, experimentId);
  assert.equal(candidate.comparison.benefit, false);
  assert.equal(candidate.comparison.regression, false);
  assert.equal(candidate.comparison.targetImproved, 0);

  const measurement = h.orchestrator.measure({
    experimentId,
    observation: measuredObservation({ solvesProblem: true }),
  }, h.exec);
  assert.equal(measurement.observation.solvesProblem, false, 'the caller claim is replaced by the probe result');
  assert.equal(measurement.gates.measuredEvidence, false);
  assert.equal(measurement.gates.realBenefit, false);
  assert.equal(measurement.gates.eligible, false);
  assert.equal(measurement.decision.kind, 'no-benefit');

  const preview = await h.orchestrator.promote({ experimentId }, h.exec);
  assert.equal(preview.ok, false);
  assert.equal(preview.phase, 'awaiting-owner-confirmation');
  assert.equal(preview.reason, 'explicit_user_confirmation_required_for_production_promotion');
  assert.equal(preview.decision.kind, 'no-benefit');
  assert.equal(preview.gates.eligible, false);
  assert.deepEqual(preview.gates, measurement.gates);
  assert.match(preview.recommendation, /^do not promote yet:/);
  assert.match(preview.recommendation, /realBenefit/);
  assert.match(preview.recommendation, /revert this trial/);
  assert.doesNotMatch(preview.recommendation, /promote after reviewing/);
  assert.equal(h.orchestrator.experiments.get(experimentId).state, 'measured', 'the preview must not mutate the trial');

  const promotion = await h.orchestrator.promote({ experimentId, confirmation: true }, h.exec);
  assert.equal(promotion.ok, false);
  assert.equal(promotion.reason, 'promotion-gate');
  assert.equal(promotion.phase, 'measured');
  assert.equal(promotion.decision.kind, 'no-benefit');
  assert.equal(h.orchestrator.experiments.get(experimentId).state, 'measured');

  const reverted = await h.orchestrator.revert({ experimentId }, h.exec);
  assert.equal(reverted.ok, true);
  assert.equal(reverted.runtimeRecovered, true);

  const found = h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY, strategyFingerprint: strategyFingerprint(TARGET, STRATEGY) });
  assert.equal(found.best.decision, 'no-benefit');
  assert.equal(found.best.sameApplicability, true);

  const repeated = h.orchestrator.propose({
    target: TARGET, strategy: STRATEGY, rootCause: ROOT_CAUSE, why: 'try the same thing again',
    impactScope: ['test'], successMetrics: ['successRate'],
  }, h.exec);
  assert.equal(repeated.ok, false);
  assert.equal(repeated.phase, 'rejected');
  assert.equal(repeated.reason, 'strategy-already-proven-ineffective');
  assert.equal(repeated.prior.decision, 'no-benefit');
  assert.deepEqual(repeated.applicability, APPLICABILITY);
  assert.match(repeated.advice, /Change the hypothesis/);

  const differentHypothesis = h.orchestrator.propose({
    target: TARGET, strategy: ALTERNATIVE_STRATEGY, rootCause: 'concurrent warmers race', why: 'a different hypothesis',
    impactScope: ['test'], successMetrics: ['successRate'],
  }, h.exec);
  assert.equal(differentHypothesis.ok, true, 'a different strategy is a new hypothesis, not a repeat');
});

// ---------------------------------------------------------------------------
// 3. Regression: a correctness control that fails or returns a different value
//    is a regression even when the target step improved.
// ---------------------------------------------------------------------------

for (const [label, mutate] of [
  ['a failing correctness control', (state) => { state.controlFails = true; }],
  ['a changed control value', (state) => { state.controlValue = { ok: true, revision: 2 }; }],
]) {
  test(`regression: ${label} blocks the benefit claim and promotion`, async (t) => {
    const h = await createHarness(t, label.includes('failing') ? 'regression-fail' : 'regression-value');
    seedFailures(h.store, TARGET, 3);
    const experimentId = await proposeExperiment(h);
    await runBaseline(h, experimentId);
    await startTrial(h, experimentId);

    h.state.targetFails = false; // the target step itself improved
    mutate(h.state);
    const candidate = await runCandidate(h, experimentId);
    assert.equal(candidate.comparison.regression, true);
    assert.equal(candidate.comparison.benefit, false);
    assert.equal(candidate.comparison.targetImproved, 1);
    assert.ok(candidate.comparison.reasons.length > 0);

    const measurement = h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
    assert.equal(measurement.observation.regressionPassed, false);
    assert.equal(measurement.observation.probe.comparison.regression, true);
    assert.equal(measurement.gates.regressionTest, false);
    assert.equal(measurement.gates.eligible, false);
    assert.equal(measurement.decision.kind, 'regression');

    const preview = await h.orchestrator.promote({ experimentId }, h.exec);
    assert.equal(preview.ok, false);
    assert.equal(preview.phase, 'awaiting-owner-confirmation');
    assert.equal(preview.reason, 'explicit_user_confirmation_required_for_production_promotion');
    assert.equal(preview.decision.kind, 'regression');
    assert.equal(preview.gates.regressionTest, false);
    assert.equal(preview.gates.eligible, false);
    assert.match(preview.recommendation, /^do not promote yet:/);
    assert.match(preview.recommendation, /regressionTest/);
    assert.match(preview.recommendation, /revert this trial/);
    assert.doesNotMatch(preview.recommendation, /promote after reviewing/);

    const promotion = await h.orchestrator.promote({ experimentId, confirmation: true }, h.exec);
    assert.equal(promotion.ok, false);
    assert.equal(promotion.reason, 'promotion-gate');
    assert.equal(promotion.phase, 'measured');

    const reverted = await h.orchestrator.revert({ experimentId }, h.exec);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.runtimeRecovered, true);

    const found = h.store.findConclusions({ target: TARGET, applicability: APPLICABILITY, strategyFingerprint: strategyFingerprint(TARGET, STRATEGY) });
    assert.equal(found.best.decision, 'regression');
    assert.equal(found.best.sameApplicability, true);
  });
}

test('a promotion-gate rejection records a regression conclusion without a later revert', async (t) => {
  const h = await createHarness(t, 'regression-conclusion-without-revert');
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  await runBaseline(h, experimentId);
  await startTrial(h, experimentId);

  h.state.targetFails = false; // the target improved, but the control regressed
  h.state.controlFails = true;
  const candidate = await runCandidate(h, experimentId);
  assert.equal(candidate.comparison.regression, true);

  const measurement = h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
  assert.equal(measurement.decision.kind, 'regression');

  // The owner does not revert (or the process ends here). The gate rejection
  // itself is the terminal event, so it must publish the regression verdict.
  const promotion = await h.orchestrator.promote({ experimentId, confirmation: true }, h.exec);
  assert.equal(promotion.ok, false);
  assert.equal(promotion.reason, 'promotion-gate');

  const found = h.store.findConclusions({
    target: TARGET,
    applicability: APPLICABILITY,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
  });
  assert.equal(found.best.decision, 'regression');
});

test('a truncated discovery window is reported, not hidden by an empty plan', async (t) => {
  const h = await createHarness(t, 'truncated-discovery');
  const realStore = h.orchestrator.sharedExperience;
  h.orchestrator.sharedExperience = {
    ...realStore,
    discover: () => ({ records: [], truncated: true }),
  };
  try {
    const planned = h.orchestrator.plan({}, h.exec);
    assert.equal(planned.ok, true);
    assert.equal(planned.sources.truncated, true);

    const reviewed = await h.orchestrator.reviewSelfEvolution({}, h.exec);
    assert.equal(reviewed.selfEvolution.incomplete, true,
      'a bounded discovery window must not be presented as a complete review');
  } finally {
    h.orchestrator.sharedExperience = realStore;
  }
});

// ---------------------------------------------------------------------------
// 4. Insufficient evidence: a baseline without a candidate is explicitly
//    unproven, while the legacy no-probe path keeps its old behaviour.
// ---------------------------------------------------------------------------

test('insufficient evidence: a baseline without a candidate is recorded as incomplete and never eligible', async (t) => {
  const h = await createHarness(t, 'incomplete');
  seedFailures(h.store, TARGET, 3);
  const experimentId = await proposeExperiment(h);
  await runBaseline(h, experimentId);
  await startTrial(h, experimentId);

  const measurement = h.orchestrator.measure({
    experimentId,
    observation: measuredObservation({ beforeMetrics: { successRate: 0.1 }, afterMetrics: { successRate: 0.9 }, sampleCount: 5, observationWindow: 'forged' }),
  }, h.exec);
  assert.equal(measurement.observation.probe.incomplete, true);
  assert.equal(measurement.observation.probe.scenarioId, probeScenario().id);
  assert.equal(measurement.observation.probeDerived, undefined);
  assert.equal(measurement.observation.solvesProblem, false);
  assert.equal(measurement.observation.repeatable, false);
  assert.equal(measurement.observation.regressionPassed, false);
  // The caller's before/after metrics survive the incomplete branch, but the
  // missing correctness/repeatability evidence keeps every gate combination
  // ineligible.
  assert.equal(measurement.gates.eligible, false);
  assert.equal(measurement.decision.kind, 'insufficient-evidence');

  const reverted = await h.orchestrator.revert({ experimentId }, h.exec);
  assert.equal(reverted.ok, true);
});

test('insufficient evidence: a legacy caller-only measurement is archived but never promoted', async (t) => {
  const h = await createHarness(t, 'legacy-measure');
  const experimentId = await proposeExperiment(h, { strategy: 'legacy measurement hypothesis' });
  await startTrial(h, experimentId);

  // No probe ran and no task artifact was supplied: `measure()` keeps the
  // caller fields for diagnosis and labels them caller-measurement, but they
  // are not verification evidence and cannot satisfy any promotion gate.
  const forgedBefore = { successRate: 0.25, errorCount: 4 };
  const forgedAfter = { successRate: 0.9, errorCount: 1 };
  const measurement = h.orchestrator.measure({
    experimentId,
    observation: measuredObservation({
      beforeMetrics: forgedBefore,
      afterMetrics: forgedAfter,
      sampleCount: 6,
      observationWindow: 'legacy-window',
      metrics: { successRate: 0.9 },
      repeatable: true,
    }),
  }, h.exec);
  assert.equal(measurement.observation.probe, undefined);
  assert.equal(measurement.observation.probeDerived, undefined);
  assert.equal(measurement.observation.evidenceKind, 'caller-measurement');
  assert.deepEqual(measurement.observation.beforeMetrics, forgedBefore);
  assert.deepEqual(measurement.observation.afterMetrics, forgedAfter);
  assert.equal(measurement.observation.sampleCount, 6);
  assert.equal(measurement.observation.observationWindow, 'legacy-window');
  assert.equal(measurement.observation.solvesProblem, true);
  assert.equal(measurement.gates.measuredEvidence, false);
  assert.equal(measurement.gates.realBenefit, false);
  assert.equal(measurement.gates.regressionTest, false);
  assert.equal(measurement.gates.eligible, false);
  assert.equal(measurement.decision.kind, 'insufficient-evidence');
});

// ---------------------------------------------------------------------------
// 5. Probe contract: phase order, scenario identity, declarative limits and
//    same-phase idempotency.
// ---------------------------------------------------------------------------

test('probe contract: wrong phase and missing baseline are rejected with the probe error codes', async (t) => {
  const h = await createHarness(t, 'probe-phase');
  const first = await proposeExperiment(h);
  await runBaseline(h, first);
  await startTrial(h, first);
  await rejectsWithCode(runBaseline(h, first), 'E_EVOLUTION_PROBE_PHASE');
  const reverted = await h.orchestrator.revert({ experimentId: first }, h.exec);
  assert.equal(reverted.ok, true);

  const second = await proposeExperiment(h, { strategy: ALTERNATIVE_STRATEGY });
  await startTrial(h, second);
  await rejectsWithCode(runCandidate(h, second), 'E_EVOLUTION_PROBE_BASELINE');
  // A candidate probe in `proposed` state is a phase violation, not a missing
  // baseline: the state machine rejects it before it can look for evidence.
  const third = await proposeExperiment(h, { strategy: 'third probe hypothesis' });
  await rejectsWithCode(runCandidate(h, third), 'E_EVOLUTION_PROBE_PHASE');
});

test('probe contract: the candidate must reproduce the baseline scenario digest', async (t) => {
  const h = await createHarness(t, 'probe-scenario');
  const experimentId = await proposeExperiment(h);
  const baseline = await runBaseline(h, experimentId);
  await startTrial(h, experimentId);
  h.state.targetFails = false;
  await rejectsWithCode(
    runCandidate(h, experimentId, probeScenario({ id: 'edge-cache-second-read' })),
    'E_EVOLUTION_PROBE_SCENARIO',
  );
  // The identical scenario is accepted and produces a comparison anchored to
  // the original digest.
  const candidate = await runCandidate(h, experimentId);
  assert.equal(candidate.scenarioDigest, baseline.scenarioDigest);
  assert.equal(candidate.comparison.benefit, true);
});

test('declared-absent capability: baseline measures its absence and the mounted Trial turns it into derived benefit', async (t) => {
  const h = await createHarness(t, 'probe-absent');
  const experimentId = await proposeExperiment(h);
  const baseline = await runBaseline(h, experimentId, dynamicScenario());
  const baselineTarget = baseline.baseline.perStep.find((step) => step.step === 'probe-dynamic');
  assert.equal(baselineTarget.executions, 2);
  assert.equal(baselineTarget.successes, 0);
  assert.equal(baselineTarget.errors, 2);
  assert.deepEqual(baselineTarget.codes, ['E_EVOLUTION_PROBE_CAPABILITY_ABSENT']);
  assert.equal(h.calls.length, 2, 'the absent step never reached the tool pipeline; only the control did');

  await startTrial(h, experimentId);
  // The candidate keeps the same safety preflight: a declared capability the
  // Trial never registers is refused instead of being counted as a benefit.
  await rejectsWithCode(runCandidate(h, experimentId, dynamicScenario()), 'E_EVOLUTION_PROBE_UNSAFE_STEP');

  h.state.dynamicActive = true;
  const candidate = await runCandidate(h, experimentId, dynamicScenario());
  assert.equal(candidate.scenarioDigest, baseline.scenarioDigest);
  assert.equal(candidate.comparison.benefit, true);
  assert.equal(candidate.comparison.regression, false);
  assert.equal(candidate.comparison.controlStable, true);
  assert.deepEqual(candidate.comparison.beforeMetrics, { successRate: 0.5, errorCount: 2 });
  assert.deepEqual(candidate.comparison.afterMetrics, { successRate: 1, errorCount: 0 });

  const measured = h.orchestrator.measure({ experimentId, observation: measuredObservation() }, h.exec);
  assert.equal(measured.gates.measuredEvidence, true);
  assert.equal(measured.gates.realBenefit, true);
  assert.equal(measured.observation.probeDerived, true);
  assert.match(measured.observation.benefitEvidence, /benefit=true/);

  // The flag is part of the paired-experiment identity, and only a declared
  // step may be absent: an undeclared unknown tool is still refused.
  const flagged = normalizeProbeScenario(dynamicScenario());
  const unflagged = normalizeProbeScenario({
    ...dynamicScenario(),
    steps: dynamicScenario().steps.map((step) => ({ ...step, absentInBaseline: false })),
  });
  assert.equal(flagged.steps[0].absentInBaseline, true);
  assert.equal(Object.hasOwn(unflagged.steps[0], 'absentInBaseline'), false);
  assert.notEqual(probeScenarioDigest(flagged, APPLICABILITY), probeScenarioDigest(unflagged, APPLICABILITY));

  const undeclaredHarness = await createHarness(t, 'probe-absent-undeclared');
  const undeclaredId = await proposeExperiment(undeclaredHarness);
  await rejectsWithCode(runBaseline(undeclaredHarness, undeclaredId, dynamicScenario({
    id: 'undeclared-capability',
    steps: [{ name: 'probe-dynamic', role: 'target', arguments: { query: 'edge' } }],
  })), 'E_EVOLUTION_PROBE_UNSAFE_STEP');
});

test('declared absence is never inferred from a failed registry lookup', async (t) => {
  const h = await createHarness(t, 'probe-lookup-error');
  const experimentId = await proposeExperiment(h);
  h.ctx.tools.get = () => { throw new Error('registry unavailable'); };
  await rejectsWithCode(runBaseline(h, experimentId, dynamicScenario({
    id: 'registry-lookup-failure',
    steps: [{ name: 'probe-dynamic', role: 'target', arguments: { query: 'edge' }, absentInBaseline: true }],
  })), 'E_EVOLUTION_PROBE_SAFETY');
  // A thrown `null` is a valid rejection value and must not be confused with
  // "no error" by a sentinel comparison.
  h.ctx.tools.get = () => { throw null; };
  await rejectsWithCode(runBaseline(h, experimentId, dynamicScenario({
    id: 'registry-lookup-null',
    steps: [{ name: 'probe-dynamic', role: 'target', arguments: { query: 'edge' }, absentInBaseline: true }],
  })), 'E_EVOLUTION_PROBE_SAFETY');
});

test('probe contract: declarative scenario limits reject invalid scenarios with E_EVOLUTION_PROBE_SCENARIO', () => {
  // The declared-absence flag is a boolean on a step and never a free-form value.
  throwsScenarioError(() => normalizeProbeScenario({
    id: 'non-boolean-absence',
    steps: [{ name: 'probe-target', role: 'target', absentInBaseline: 'yes' }],
  }));
  throwsScenarioError(() => normalizeProbeScenario({
    id: 'too-many-steps',
    steps: Array.from({ length: 9 }, (_, index) => ({ name: `probe-step-${index}`, role: 'target' })),
  }));
  throwsScenarioError(() => normalizeProbeScenario({
    id: 'non-object-arguments',
    steps: [{ name: 'probe-target', role: 'target', arguments: 'not-an-object' }],
  }));
  throwsScenarioError(() => normalizeProbeScenario({ id: 'zero-repetitions', repetitions: 0, steps: [{ name: 'probe-target' }] }));
  throwsScenarioError(() => normalizeProbeScenario({ id: 'too-many-repetitions', repetitions: 6, steps: [{ name: 'probe-target' }] }));
  throwsScenarioError(() => normalizeProbeScenario({ id: 'empty-steps', steps: [] }));
  throwsScenarioError(() => normalizeProbeScenario({ id: 'bad-role', steps: [{ name: 'probe-target', role: 'observer' }] }));
  throwsScenarioError(() => normalizeProbeScenario({ id: 'bad-name', steps: [{ name: 'not a tool name' }] }));
  throwsScenarioError(() => normalizeProbeScenario({ id: 'oversized-arguments', steps: [{ name: 'probe-target', arguments: { blob: 'x'.repeat(4096) } }] }));

  // The normalized shape defaults the role and stringifies arguments deterministically.
  const normalized = normalizeProbeScenario(probeScenario());
  assert.equal(normalized.repetitions, 2);
  assert.deepEqual(normalized.steps[0], { name: 'probe-target', role: 'target', arguments: '{"key":"edge"}' });
  assert.deepEqual(normalized.steps[1], { name: 'probe-control', role: 'control', arguments: '{}' });
  assert.equal(normalizeProbeScenario({ id: 'single', steps: [{ name: 'probe-target' }] }).repetitions, 2);
});

test('probe contract: repeating the same phase is idempotent and does not re-execute the pipeline', async (t) => {
  const h = await createHarness(t, 'probe-idempotent');
  const experimentId = await proposeExperiment(h);
  const firstBaseline = await runBaseline(h, experimentId);
  const callsAfterBaseline = h.calls.length;
  assert.equal(callsAfterBaseline, 4);
  const secondBaseline = await runBaseline(h, experimentId);
  assert.equal(h.calls.length, callsAfterBaseline, 'the recorded baseline is reused instead of re-executed');
  assert.deepEqual(secondBaseline.samples, firstBaseline.samples);

  await startTrial(h, experimentId);
  h.state.targetFails = false;
  const firstCandidate = await runCandidate(h, experimentId);
  const callsAfterCandidate = h.calls.length;
  assert.equal(callsAfterCandidate, callsAfterBaseline + 4);
  const secondCandidate = await runCandidate(h, experimentId);
  assert.equal(h.calls.length, callsAfterCandidate, 'the recorded candidate is reused instead of re-executed');
  assert.deepEqual(secondCandidate.samples, firstCandidate.samples);
  assert.deepEqual(secondCandidate.comparison, firstCandidate.comparison);
});

// ---------------------------------------------------------------------------
// 6. Pure functions: comparison, decision classification, conclusion mapping
//    and applicability.
// ---------------------------------------------------------------------------

test('compareProbeRuns: benefit, regression, control stability, repeatability and derived metrics', () => {
  const baseline = probeRows([
    target([failure('E_TARGET_FAILED'), failure('E_TARGET_FAILED')]),
    control([ok({ ok: true }), ok({ ok: true })]),
  ]);
  const improved = probeRows([
    target([ok({ ok: true }), ok({ ok: true })]),
    control([ok({ ok: true }), ok({ ok: true })]),
  ]);
  const benefit = compareProbeRuns(baseline, improved);
  assert.equal(benefit.benefit, true);
  assert.equal(benefit.regression, false);
  assert.equal(benefit.controlStable, true);
  assert.equal(benefit.repeatable, true);
  assert.equal(benefit.targetImproved, 1);
  assert.deepEqual(benefit.beforeMetrics, { successRate: 0.5, errorCount: 2 });
  assert.deepEqual(benefit.afterMetrics, { successRate: 1, errorCount: 0 });
  assert.match(benefit.sampleDigest.baseline, /^sha256:[a-f0-9]{64}$/);
  assert.match(benefit.sampleDigest.candidate, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(benefit.sampleDigest.baseline, benefit.sampleDigest.candidate);

  // The correctness control that now fails is a regression even though the
  // target step improved.
  const brokenControl = probeRows([
    target([ok({ ok: true }), ok({ ok: true })]),
    control([failure('E_CONTROL_FAILED'), failure('E_CONTROL_FAILED')]),
  ]);
  const controlRegression = compareProbeRuns(baseline, brokenControl);
  assert.equal(controlRegression.benefit, false);
  assert.equal(controlRegression.regression, true);
  assert.equal(controlRegression.controlStable, false);
  assert.ok(controlRegression.reasons.some((reason) => /no longer succeeds/.test(reason)));

  // A control that succeeds but returns a different value is also a regression:
  // the candidate changed unrelated behaviour to make the target "pass".
  const changedControl = probeRows([
    target([ok({ ok: true }), ok({ ok: true })]),
    control([ok({ ok: true, extra: 1 }), ok({ ok: true, extra: 1 })]),
  ]);
  const valueRegression = compareProbeRuns(baseline, changedControl);
  assert.equal(valueRegression.regression, true);
  assert.equal(valueRegression.benefit, false);
  assert.equal(valueRegression.controlStable, true, 'success counts stayed equal; the value digest is what caught it');
  assert.ok(valueRegression.reasons.some((reason) => /result changed/.test(reason)));

  // A step that is inconsistent between repetitions makes the result unproven.
  const mixedBaseline = probeRows([
    target([failure('E_TARGET_FAILED'), ok({ ok: true })]),
    control([ok({ ok: true }), ok({ ok: true })]),
  ]);
  const mixed = compareProbeRuns(mixedBaseline, improved);
  assert.equal(mixed.repeatable, false);
  assert.equal(mixed.benefit, true, 'the improvement itself is still observed; only repeatability is missing');
});

test('classifyExperimentDecision: the four kinds and the eligibility downgrade', () => {
  const noMeasurement = classifyExperimentDecision({});
  assert.equal(noMeasurement.kind, 'insufficient-evidence');
  assert.equal(noMeasurement.eligible, false);
  assert.equal(noMeasurement.gates, null);
  assert.equal(noMeasurement.probe, null);
  assert.ok(noMeasurement.reasons.some((reason) => /no measurement/.test(reason)));

  const probeComparison = {
    benefit: true,
    regression: false,
    controlStable: true,
    repeatable: true,
    targetImproved: 1,
    before: { executions: 4, successes: 2, errors: 2 },
    after: { executions: 4, successes: 4, errors: 0 },
    beforeMetrics: { successRate: 0.5, errorCount: 2 },
    afterMetrics: { successRate: 1, errorCount: 0 },
    sampleDigest: { baseline: 'sha256:a', candidate: 'sha256:b' },
    reasons: [],
    steps: [],
  };
  const benefited = {
    runtimeRecovered: false,
    latestObservation: {
      at: '2026-01-02T00:00:00.000Z',
      solvesProblem: true,
      beforeMetrics: { successRate: 0.5, errorCount: 2 },
      afterMetrics: { successRate: 1, errorCount: 0 },
      observationWindow: 'probe:edge-cache-first-read',
      sampleCount: 4,
      metrics: { probeBenefit: 1 },
      repeatable: true,
      regressionPassed: true,
      reversible: true,
      cleanupEvidence: 'stop+undefine proved disposal',
      orphanResources: [],
      probeDerived: true,
      probe: { comparison: probeComparison },
    },
    probe: { comparison: probeComparison, scenario: { id: 'edge-cache-first-read' }, scenarioDigest: 'sha256:scenario' },
  };
  const benefitDecision = classifyExperimentDecision(benefited);
  assert.equal(benefitDecision.kind, 'benefit');
  assert.equal(benefitDecision.eligible, true);
  assert.equal(benefitDecision.gates.measuredEvidence, true);
  assert.equal(benefitDecision.gates.runtimeRecovered, false);
  assert.equal(benefitDecision.probe.scenarioId, 'edge-cache-first-read');
  assert.equal(benefitDecision.probe.sampleDigest.baseline, 'sha256:a');

  const noBenefitComparison = { ...probeComparison, benefit: false, targetImproved: 0, reasons: ['probe-target: no improvement'] };
  const noBenefit = classifyExperimentDecision({
    ...benefited,
    latestObservation: {
      ...benefited.latestObservation,
      solvesProblem: false,
      afterMetrics: { successRate: 0.5, errorCount: 2 },
      probe: { comparison: noBenefitComparison },
    },
    probe: {
      ...benefited.probe,
      comparison: noBenefitComparison,
    },
  });
  assert.equal(noBenefit.kind, 'no-benefit');
  assert.ok(noBenefit.reasons.includes('probe-target: no improvement'));

  const regressedComparison = { ...probeComparison, benefit: false, regression: true, reasons: ['probe-control: correctness control result changed'] };
  const regressed = classifyExperimentDecision({
    ...benefited,
    latestObservation: {
      ...benefited.latestObservation,
      regressionPassed: false,
      probe: { comparison: regressedComparison },
    },
    probe: {
      ...benefited.probe,
      comparison: regressedComparison,
    },
  });
  assert.equal(regressed.kind, 'regression');
  assert.ok(regressed.reasons.some((reason) => /correctness control result changed/.test(reason)));

  // Benefit evidence without a passing gate is not a proven benefit.
  const missingCleanup = classifyExperimentDecision({
    ...benefited,
    latestObservation: { ...benefited.latestObservation, cleanupEvidence: '' },
  });
  assert.equal(missingCleanup.kind, 'insufficient-evidence');
  assert.equal(missingCleanup.eligible, false);
  assert.ok(missingCleanup.reasons.some((reason) => /at least one promotion gate/.test(reason)));

  // A caller-reported `regressionPassed:false` is not a regression verdict:
  // without verified evidence it is neutral, and on a real probe only the
  // comparison's own regression flag can produce `regression`.
  const legacyRegression = classifyExperimentDecision({
    runtimeRecovered: false,
    latestObservation: { ...benefited.latestObservation, probeDerived: undefined, probe: undefined, regressionPassed: false, solvesProblem: false },
  });
  assert.equal(legacyRegression.kind, 'insufficient-evidence');
  const probedRegression = classifyExperimentDecision({
    ...benefited,
    latestObservation: { ...benefited.latestObservation, regressionPassed: false, solvesProblem: false },
    probe: { ...benefited.probe, comparison: { ...probeComparison, benefit: false, regression: false } },
  });
  assert.equal(probedRegression.kind, 'no-benefit');
  // An incomplete probe writes `regressionPassed: false` to mean "correctness
  // was not proven"; it is not a regression verdict.
  const incompleteProbe = classifyExperimentDecision({
    runtimeRecovered: false,
    latestObservation: {
      at: '2026-01-02T00:00:00.000Z',
      solvesProblem: false,
      repeatable: false,
      regressionPassed: false,
      probe: { incomplete: true, scenarioId: 'edge-cache-first-read' },
    },
    probe: { scenario: { id: 'edge-cache-first-read' }, scenarioDigest: 'sha256:scenario', baseline: {}, candidate: null, comparison: null },
  });
  assert.equal(incompleteProbe.kind, 'insufficient-evidence');
});

test('classifyExperimentDecision reads the durable probe comparison after a restart', () => {
  // `hydrateRecordFromSnapshot()` rebuilds `latestObservation` but not the
  // in-session `probe`. An invalid pair that set `regressionPassed: false`
  // must still be classified as insufficient evidence, not as a strategy
  // regression written into shared experience.
  const recovered = {
    runtimeRecovered: false,
    latestObservation: {
      at: '2026-01-02T00:00:00.000Z',
      solvesProblem: false,
      repeatable: false,
      regressionPassed: false,
      probe: { scenarioId: 'edge-cache-first-read',
        comparison: { measurementInvalid: true, regression: false, benefit: false,
          reasons: ['the baseline pair did not measure the strategy'] } },
    },
  };
  const decision = classifyExperimentDecision(recovered);
  assert.equal(decision.kind, 'insufficient-evidence');
  assert.ok(decision.reasons.some((reason) => /did not measure/.test(reason)));
  assert.equal(decision.probe.scenarioId, 'edge-cache-first-read', 'the durable probe keeps its scenario identity');
});

test('conclusionKindFor maps the terminal decision onto a stored conclusion', () => {
  const verifiedProbe = { probeDerived: true, probe: { comparison: { regression: true } } };
  assert.equal(conclusionKindFor({ probe: { comparison: { regression: true } } }), 'insufficient-evidence',
    'an unverified probe comparison cannot produce a durable regression verdict');
  assert.equal(conclusionKindFor({ latestObservation: verifiedProbe }), 'regression');
  assert.equal(conclusionKindFor({ decision: { kind: 'regression' } }), 'regression');
  assert.equal(conclusionKindFor({ decision: { kind: 'no-benefit' } }), 'no-benefit');
  assert.equal(conclusionKindFor({ decision: { kind: 'benefit' } }), 'reverted-unconfirmed');
  assert.equal(conclusionKindFor({}), 'insufficient-evidence');
  assert.equal(conclusionKindFor({}, { fallback: 'custom-fallback' }), 'custom-fallback');
  assert.equal(conclusionKindFor({ decision: { kind: 'insufficient-evidence' } }, { fallback: 'fallback' }), 'fallback');
  // A verified regression in the raw comparison wins over a stale decision kind.
  assert.equal(conclusionKindFor({ latestObservation: verifiedProbe, decision: { kind: 'benefit' } }), 'regression');
});

test('applicability: the triple is explicit and an unknown version never counts as known', () => {
  assert.deepEqual(applicabilityFromVersions(HOST_VERSIONS), APPLICABILITY);
  const unknown = applicabilityFromVersions({});
  assert.deepEqual(unknown, { dsh: 'unknown', cordis: 'unknown', evolution: 'unknown' });
  assert.equal(applicabilityKnown(unknown), false);
  assert.equal(applicabilityKnown({ dsh: '1.0.0', cordis: 'unknown', evolution: '0.3.0' }), false);
  assert.equal(applicabilityKnown({ dsh: '1.0.0', cordis: '', evolution: '0.3.0' }), false);
  assert.equal(applicabilityKnown(APPLICABILITY), true);
  assert.deepEqual(probeScenarioDigest(normalizeProbeScenario(probeScenario()), APPLICABILITY), probeScenarioDigest(normalizeProbeScenario(probeScenario()), APPLICABILITY));
  const changed = normalizeProbeScenario(probeScenario({ steps: [{ name: 'probe-target', role: 'target', arguments: { key: 'other' } }] }));
  assert.notEqual(probeScenarioDigest(normalizeProbeScenario(probeScenario()), APPLICABILITY), probeScenarioDigest(changed, APPLICABILITY));
  assert.equal(deriveProbeObservation({ baseline: {}, candidate: null, comparison: null }), null);
});

// ---------------------------------------------------------------------------
// 7. Persistence: the decision round-trips through the evidence snapshot and
//    renders into the archive; a decision-less snapshot keeps the old bytes.
// ---------------------------------------------------------------------------

test('persistence: decision round-trips through snapshot/sidecar/merge/hydrate and renders conditionally', async (t) => {
  const root = await scratchRoot('experience-evolution-persistence');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archiveDir = path.join(root, 'archive');
  const experimentId = 'exp-persisted-decision';
  const proposal = {
    owner: 'durability-owner', why: 'first cache read fails', target: TARGET,
    impactScope: ['test'], successMetrics: ['successRate'], createdAt: '2026-01-01T00:00:00.000Z',
  };
  const observation = {
    at: '2026-01-02T00:00:00.000Z', solvesProblem: true,
    beforeMetrics: { successRate: 0.5, errorCount: 2 }, afterMetrics: { successRate: 1, errorCount: 0 },
    observationWindow: 'probe:edge-cache-first-read', sampleCount: 4,
    metrics: { probeBenefit: 1, probeControlStable: 1 },
    repeatable: true, regressionPassed: true, reversible: true,
    cleanupEvidence: 'stop+undefine proved disposal', orphanResources: [], probeDerived: true,
  };
  const decision = {
    version: 1, kind: 'benefit', source: 'measure', at: '2026-01-02T00:00:00.000Z',
    observationAt: observation.at, eligible: true, reasons: ['measured behavior improved'],
    gates: { measuredEvidence: true, realBenefit: true, repeatable: true, regressionTest: true, reversible: true, cleanupEvidence: true, noOrphans: true, runtimeRecovered: false },
    probe: { benefit: true, regression: false, controlStable: true, repeatable: true, scenarioId: 'edge-cache-first-read', scenarioDigest: 'sha256:scenario', sampleDigest: { baseline: 'sha256:a', candidate: 'sha256:b' } },
  };
  const record = {
    id: experimentId, state: 'measured', ownerId: 'durability-owner', proposal,
    observations: [observation], latestObservation: observation,
    cleanupProof: { stopOk: true, removedOk: true, signatureRecovered: true, errors: [] },
    recoveryProof: { status: 'recovered', runtimeRecovered: true },
    runtimeRecovered: true, decision,
  };

  const snapshot = snapshotEvidenceFromRecord(record);
  assert.deepEqual(snapshot.decision, decision);
  const file = await persistEvidenceSnapshot(archiveDir, experimentId, snapshot);
  assert.match(file, /\.evidence\.json$/);
  const persisted = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.deepEqual(persisted.decision, decision);

  const merged = mergeEvidenceSources([persisted]);
  assert.deepEqual(merged.decision, decision);
  const hydrated = hydrateRecordFromSnapshot({ id: experimentId }, merged);
  assert.deepEqual(hydrated.decision, decision);
  assert.deepEqual(hydrated.latestObservation, observation);

  // A snapshot written before decisions existed must not grow the key.
  const legacySnapshot = snapshotEvidenceFromRecord({ ...record, decision: undefined });
  assert.equal(Object.hasOwn(legacySnapshot, 'decision'), false);
  const legacyMerged = mergeEvidenceSources([legacySnapshot]);
  assert.equal(Object.hasOwn(legacyMerged, 'decision'), false);
  const legacyHydrated = hydrateRecordFromSnapshot({ id: experimentId }, legacyMerged);
  assert.equal(Object.hasOwn(legacyHydrated, 'decision'), false);

  // The renderer: with decision adds `## Decision`; without it, two renders of
  // the same arguments are byte-identical (the pre-decision output).
  const renderArgs = {
    id: experimentId, state: 'measured', reason: 'measure', proposal,
    observations: [observation], latestMeasurement: observation,
    recoveryProof: record.recoveryProof, recovered: true,
  };
  const withDecision = renderExperimentArchive({ ...renderArgs, decision });
  assert.match(withDecision, /## Decision/);
  assert.match(withDecision, /"kind": "benefit"/);
  const withoutDecisionA = renderExperimentArchive({ ...renderArgs });
  const withoutDecisionB = renderExperimentArchive({ ...renderArgs });
  assert.equal(withoutDecisionA, withoutDecisionB);
  assert.doesNotMatch(withoutDecisionA, /## Decision/);
});

// ---------------------------------------------------------------------------
// 8. Plan boundaries: no signal, focus mismatch, already resolved, and prior
//    conclusions split by applicability.
// ---------------------------------------------------------------------------

test('plan boundaries: no failure signal and a non-matching focus return no candidate', async (t) => {
  const empty = await createHarness(t, 'plan-empty');
  const noSignal = empty.orchestrator.plan({}, empty.exec);
  assert.equal(noSignal.ok, true);
  assert.deepEqual(noSignal.candidates, []);
  assert.equal(noSignal.selected, null);
  assert.equal(noSignal.none.reason, 'no-failure-signal');

  const seeded = await createHarness(t, 'plan-focus');
  seedFailures(seeded.store, TARGET, 3);
  const focused = seeded.orchestrator.plan({ focus: 'unrelated-topic' }, seeded.exec);
  assert.equal(focused.ok, true);
  assert.deepEqual(focused.candidates, []);
  assert.equal(focused.selected, null);
  assert.equal(focused.focus, 'unrelated-topic');
  assert.ok(focused.none);
});

test('evolution_plan agrees with store and planner focus semantics across records and recovery', async (t) => {
  const h = await createHarness(t, 'plan-focus-multi-record');
  const t0 = Date.parse('2026-11-02T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    for (const code of ['ALPHA', 'BETA', 'DELTA', 'ZULU']) {
      for (let index = 0; index < 3; index += 1) {
        h.store.recordFailure({
          id: Buffer.from(code + index).toString('hex').padStart(64, '0'),
          type: 'tool/error', code, target: 'tool:read',
        });
      }
    }
    const unfocused = h.orchestrator.plan({}, h.exec);
    assert.equal(unfocused.selected?.problemKey, 'tool read');
    assert.deepEqual(unfocused.selected.failureModes, ['alpha', 'beta', 'delta']);
    assert.equal(unfocused.selected.occurrences, 12);

    for (const focus of ['alpha beta', 'alpha zulu', 'zulu']) {
      const planned = h.orchestrator.plan({ focus }, h.exec);
      assert.equal(planned.ok, true);
      assert.equal(planned.selected?.problemKey, 'tool read', `focus ${focus} must select the target`);
      assert.equal(planned.selected.occurrences, 12);
      assert.equal(planned.sources.shared, 4);
      assert.equal(planned.sources.truncated, false);
    }

    const miss = h.orchestrator.plan({ focus: '写' }, h.exec);
    assert.deepEqual(miss.candidates, []);
    assert.equal(miss.selected, null);
    assert.ok(miss.none);
    assert.match(miss.none.detail, /focus/);

    const punctuation = h.orchestrator.plan({ focus: '!!!' }, h.exec);
    assert.deepEqual(punctuation.candidates, []);
    assert.equal(punctuation.selected, null);
    assert.ok(punctuation.none);
    assert.match(punctuation.none.detail, /focus/);

    const blank = h.orchestrator.plan({ focus: '   ' }, h.exec);
    assert.equal(blank.focus, null);
    assert.equal(blank.selected?.problemKey, 'tool read');

    mock.timers.setTime(t0 + 1000);
    h.store.recordToolRecovery({
      id: Buffer.from('planfocusrecovery').toString('hex').padStart(64, '0'),
      target: 'tool:read',
    });
    const recovered = h.orchestrator.plan({ focus: 'alpha beta' }, h.exec);
    assert.deepEqual(recovered.candidates, []);
    assert.equal(recovered.selected, null);
    assert.equal(recovered.none?.reason, 'already-resolved');
    assert.ok(recovered.rejected.some((row) => row.problemKey === 'tool read' && row.reason === 'already-resolved'));
  } finally {
    mock.timers.reset();
  }
});

test('focused plan and review reach an old target crowded out by 600 newer unrelated facts', async (t) => {
  const h = await createHarness(t, 'plan-focus-old-target');
  seedFailures(h.store, TARGET, 5);
  for (let index = 0; index < 600; index += 1) {
    h.store.recordFailure({
      id: sha256(`noise-focus:${index}`), type: 'tool/error', code: 'E_UNRELATED', target: `tool:unrelated-${index}`,
    });
  }
  const unfocused = h.orchestrator.plan({}, h.exec);
  assert.notEqual(unfocused.selected?.problemKey, PROBLEM_KEY, 'the old target must fall outside the unfocused window');
  assert.equal(unfocused.sources.truncated, true);

  const focused = h.orchestrator.plan({ focus: TARGET }, h.exec);
  assert.equal(focused.ok, true);
  assert.equal(focused.selected?.problemKey, PROBLEM_KEY);
  assert.equal(focused.selected.occurrences, 5);
  assert.equal(focused.sources.truncated, false);
  assert.ok(focused.sources.shared >= 1);

  const reviewed = await h.orchestrator.reviewSelfEvolution({ focus: TARGET }, h.exec);
  assert.equal(reviewed.selected?.problemKey, PROBLEM_KEY);
  assert.ok(reviewed.selfEvolution.nextActions.some((action) => action.action === 'experience-candidate' && action.problemKey === PROBLEM_KEY));
});

test('focused plan and review see a same-version scoped success and reject an already-resolved target', async (t) => {
  const h = await createHarness(t, 'plan-focus-scoped-resolution');
  const at = new Date(Date.now() + 60_000).toISOString();
  for (let index = 0; index < 5; index += 1) {
    h.store.recordDegradation({ id: sha256(`focus-line:${index}`), target: 'tool:read', kind: 'line-truncated', recoveryTool: 'bash', recoveryCalls: 1 });
  }
  for (let index = 0; index < 3; index += 1) {
    h.store.recordDegradation({ id: sha256(`focus-capped:${index}`), target: 'tool:read', kind: 'output-capped', recoveryTool: 'run_code', recoveryCalls: 1 });
  }
  h.store.recordConclusion({
    experimentId: 'exp-focus-line', target: 'tool:read', strategy: 'fix line',
    strategyFingerprint: 'abcdef0123456789', rootCause: '', failureMode: '', decision: 'adopted',
    applicability: APPLICABILITY, verifiedLossKinds: ['line-truncated'], occurredAt: at,
  }, 'focus-origin');
  for (let index = 0; index < 600; index += 1) {
    h.store.recordFailure({ id: sha256(`focus-noise:${index}`), type: 'tool/error', code: 'E_UNRELATED', target: `tool:unrelated-${index}` });
  }
  const partial = h.orchestrator.plan({ focus: 'tool:read' }, h.exec);
  assert.equal(partial.selected?.problemKey, 'tool read');
  assert.deepEqual(partial.selected.loss.kinds, ['output-capped']);
  assert.equal(partial.selected.loss.occurrences, 3);

  h.store.recordConclusion({
    experimentId: 'exp-focus-capped', target: 'tool:read', strategy: 'fix capped',
    strategyFingerprint: 'abcdef0123456790', rootCause: '', failureMode: '', decision: 'adopted',
    applicability: APPLICABILITY, verifiedLossKinds: ['output-capped'], occurredAt: new Date(Date.now() + 120_000).toISOString(),
  }, 'focus-origin');
  const resolvedPlan = h.orchestrator.plan({ focus: 'tool:read' }, h.exec);
  assert.deepEqual(resolvedPlan.candidates, []);
  assert.equal(resolvedPlan.none?.reason, 'already-resolved');
  assert.ok(resolvedPlan.rejected.some((row) => row.problemKey === 'tool read' && row.reason === 'already-resolved'));
  const resolvedReview = await h.orchestrator.reviewSelfEvolution({ focus: 'tool:read' }, h.exec);
  assert.equal(resolvedReview.selected, null);
  assert.ok(resolvedReview.rejected.some((row) => row.problemKey === 'tool read' && row.reason === 'already-resolved'));
});

test('plan boundaries: a resolved target is rejected instead of re-planned', async (t) => {
  const h = await createHarness(t, 'plan-resolved');
  seedFailures(h.store, TARGET, 3);
  // A newer resolution for the same target is a stable canary fact. Entering
  // canary (`promotion-succeeded`) is only a lifecycle milestone and must not
  // close the target while the promotion can still roll back.
  const receipt = h.store.recordEvolution({
    eventType: 'canary-passed',
    target: TARGET,
    eventId: 'promotion-event-1',
  }, '/tmp/evolution-lifecycle-bridge.jsonl', { sequence: 1, writer: 'lifecycle-test' });
  assert.equal(receipt.committed, true);

  const plan = h.orchestrator.plan({}, h.exec);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.candidates, []);
  assert.equal(plan.none.reason, 'already-resolved');
  assert.ok(plan.rejected.some((entry) => entry.problemKey === PROBLEM_KEY && entry.reason === 'already-resolved'));
});

test('plan boundaries: prior conclusions only count as proven-ineffective under the same applicability', async (t) => {
  const same = await createHarness(t, 'plan-same-applicability');
  seedFailures(same.store, TARGET, 3);
  recordConclusion(same.store, { target: TARGET, strategy: STRATEGY, decision: 'no-benefit' });
  const samePlan = same.orchestrator.plan({}, same.exec);
  assert.equal(samePlan.candidates.length, 1);
  const sameCandidate = samePlan.selected;
  assert.equal(sameCandidate.requiresNewHypothesis, true);
  assert.equal(sameCandidate.provenIneffective.length, 1);
  assert.equal(sameCandidate.provenIneffective[0].strategy, STRATEGY);
  assert.equal(sameCandidate.provenIneffective[0].decision, 'no-benefit');
  assert.equal(sameCandidate.priorAttempts.length, 1);
  assert.equal(sameCandidate.priorAttempts[0].sameApplicability, true);
  assert.deepEqual(sameCandidate.priorAttempts[0].applicability, APPLICABILITY);
  assert.equal(sameCandidate.risk, 'medium');

  const different = await createHarness(t, 'plan-different-applicability');
  seedFailures(different.store, TARGET, 3);
  recordConclusion(different.store, { target: TARGET, strategy: STRATEGY, decision: 'no-benefit', applicability: DIFFERENT_VERSIONS });
  const differentPlan = different.orchestrator.plan({}, different.exec);
  assert.equal(differentPlan.candidates.length, 1);
  const differentCandidate = differentPlan.selected;
  assert.deepEqual(differentCandidate.provenIneffective, []);
  assert.equal(differentCandidate.requiresNewHypothesis, false);
  assert.equal(differentCandidate.priorAttempts.length, 1);
  assert.equal(differentCandidate.priorAttempts[0].sameApplicability, false);
  assert.deepEqual(differentCandidate.priorAttempts[0].applicability, DIFFERENT_VERSIONS);
});

// ---------------------------------------------------------------------------
// Independent-review regressions (Sol round 1)
// ---------------------------------------------------------------------------

test('baseline probe is refused while another experiment occupies the runtime', async (t) => {
  const h = await createHarness(t, 'baseline-runtime-busy');
  const first = await proposeExperiment(h, {
    target: 'plugin:busy-first',
    strategy: 'mount a first candidate listener',
  });
  await startTrial(h, first);
  const second = await proposeExperiment(h, {
    target: 'plugin:busy-second',
    strategy: 'mount a second candidate listener',
  });
  // Without the occupancy check this baseline would be captured while the first
  // Trial is mounted, and the later comparison would credit the first Trial's
  // behaviour (or its rollback) to the second experiment.
  await rejectsWithCode(runBaseline(h, second), 'E_EVOLUTION_RUNTIME_BUSY');
  assert.equal(h.orchestrator.experiments.get(second).probe, undefined, 'no baseline may be recorded under another Trial');
  const reverted = await h.orchestrator.revert({ experimentId: first }, h.exec);
  assert.equal(reverted.ok, true);
  const baseline = await runBaseline(h, second);
  assert.equal(baseline.baseline.executions, probeScenario().steps.length * probeScenario().repetitions);
});

test('a timed-out probe step aborts its official call and waits for it to settle', async (t) => {
  const h = await createHarness(t, 'probe-timeout-settles', { config: { probeStepTimeoutMs: 40 } });
  const experimentId = await proposeExperiment(h);
  const pending = [];
  h.ctx.tools.execute = ({ signal }) => {
    const call = new Promise((resolve, reject) => {
      const settle = () => reject(Object.assign(new Error('probe call aborted'), { code: 'E_ABORTED' }));
      if (signal.aborted) settle();
      else signal.addEventListener('abort', settle, { once: true });
    });
    pending.push(call);
    return call;
  };
  const baseline = await runBaseline(h, experimentId);
  const scenario = probeScenario();
  const expectedCalls = scenario.steps.length * scenario.repetitions;
  // Every timed-out step is recorded as a failed sample, and every aborted
  // official call has settled before `probe` returns.
  assert.equal(pending.length, expectedCalls);
  assert.equal(baseline.samples.length, expectedCalls);
  for (const sample of baseline.samples) {
    assert.equal(sample.isError, true);
    assert.equal(sample.code, 'E_EVOLUTION_PROBE_TIMEOUT');
    // A direct timeout never measured the tool, so it must not be read as a
    // real failure a candidate could "fix".
    assert.equal(sample.unmeasured, true);
  }
  // A settled rejection must not surface as an unhandled rejection later.
  await Promise.allSettled(pending);
});

test('a direct probe timeout cannot become a benefit or a regression', () => {
  const timedOut = { samples: Array.from({ length: 2 }, () => ({
    index: 0, step: 'probe-target', role: 'target', isError: true,
    code: 'E_EVOLUTION_PROBE_TIMEOUT', transport: 'direct',
  })) };
  const succeeded = { samples: Array.from({ length: 2 }, () => ({
    index: 0, step: 'probe-target', role: 'target', isError: false,
    valueDigest: `sha256:${'a'.repeat(64)}`, transport: 'direct',
  })) };
  assert.equal(probeSummary(timedOut).unmeasured, true);
  const forward = compareProbeRuns(timedOut, succeeded);
  assert.equal(forward.measurementInvalid, true);
  assert.equal(forward.benefit, false, 'a timed-out baseline is not a measured failure');
  const reverse = compareProbeRuns(succeeded, timedOut);
  assert.equal(reverse.measurementInvalid, true);
  assert.equal(reverse.regression, false, 'a timed-out candidate is not a measured regression');
});

test('an empty official result batch is not a measured success', async (t) => {
  const h = await createHarness(t, 'probe-empty-batch');
  const experimentId = await proposeExperiment(h);
  // No row for this call means the official pipeline never returned a result.
  // The old fallback read the bare update (`{}`) as a successful measurement.
  h.ctx.tools.execute = () => ({ results: [] });
  const baseline = await runBaseline(h, experimentId);
  assert.equal(baseline.samples.length > 0, true);
  for (const sample of baseline.samples) {
    assert.equal(sample.isError, true);
    assert.equal(sample.code, 'PROBE_NO_RESULT');
  }
  assert.equal(probeSummary(baseline).unmeasured, true);
  const comparison = compareProbeRuns(baseline, baseline);
  assert.equal(comparison.measurementInvalid, true);
  assert.equal(comparison.benefit, false);
});

test('plan and review report a truncated discovery window', async (t) => {
  const h = await createHarness(t, 'truncated-discovery');
  const original = h.orchestrator.sharedExperience;
  h.orchestrator.sharedExperience = { ...original, discover: () => ({ records: [], truncated: true }) };
  try {
    const plan = h.orchestrator.plan({}, h.exec);
    assert.equal(plan.sources.truncated, true, 'plan must carry the withheld-window fact');
    assert.equal(plan.none?.reason, 'discovery-window-truncated', 'a withheld window is not the same fact as "no failure signal"');
    assert.doesNotMatch(plan.none?.detail ?? '', /focus/, 'filtering the records already read cannot recover withheld history');
    const review = await h.orchestrator.reviewSelfEvolution({}, h.exec);
    assert.equal(review.selfEvolution.incomplete, true, 'a review over withheld evidence is not complete');
  } finally {
    h.orchestrator.sharedExperience = original;
  }
});

test('the strategy fingerprint uses the canonical problem identity', async (t) => {
  // `tool:edge-cache` (caller spelling) and `tool edge-cache` (plan/store
  // spelling) are the same problem: a verdict recorded through one spelling
  // must block a proposal written with the other.
  assert.equal(strategyFingerprint(TARGET, STRATEGY), strategyFingerprint(PROBLEM_KEY, STRATEGY));
  const h = await createHarness(t, 'canonical-fingerprint');
  recordConclusion(h.store, { target: PROBLEM_KEY, strategy: STRATEGY, decision: 'no-benefit' });
  const refused = h.orchestrator.propose({
    target: TARGET,
    strategy: STRATEGY,
    rootCause: ROOT_CAUSE,
    why: 'the same strategy under the same conditions',
    impactScope: ['test'],
    successMetrics: ['successRate'],
  }, h.exec);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'strategy-already-proven-ineffective');
  assert.equal(refused.prior.decision, 'no-benefit');
});

test('a conclusion published from a restored record keeps the measured delta', async (t) => {
  const h = await createHarness(t, 'conclusion-restored-metrics');
  // A promotion's canary can commit in a later process: `record.probe` is gone,
  // only the persisted `latestObservation.probe` survives the snapshot.
  const restored = {
    id: 'exp-restored-canary',
    ownerId: 'durability-owner',
    state: 'stable',
    proposal: {
      target: TARGET,
      strategy: STRATEGY,
      rootCause: ROOT_CAUSE,
      applicability: APPLICABILITY,
      strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    },
    latestObservation: {
      at: '2026-01-05T00:00:00.000Z',
      probe: {
        comparison: {
          beforeMetrics: { successRate: 0.5, errorCount: 2 },
          afterMetrics: { successRate: 1, errorCount: 0 },
        },
      },
    },
    decision: { version: 1, kind: 'benefit', source: 'canary-passed', at: '2026-01-06T00:00:00.000Z' },
  };
  h.orchestrator.publishConclusion(restored, 'adopted', 'canary-passed');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(h.sharePath);
  try {
    const row = db.prepare("SELECT body FROM knowledge WHERE body LIKE '%experiment-conclusion%' ORDER BY revision DESC LIMIT 1").get();
    assert.ok(row, 'the conclusion row must exist');
    const entry = JSON.parse(row.body);
    assert.equal(entry.scope, PROBLEM_KEY);
    assert.equal(entry.lastStatus, 'adopted');
    assert.equal(entry.effectStats.metrics.successratedelta.last, 0.5);
    assert.equal(entry.effectStats.metrics.errorsdelta.last, -2);
  } finally {
    db.close();
  }
});

test('probe input and tool error codes cross the redaction boundary', async (t) => {
  const h = await createHarness(t, 'probe-redaction');
  const experimentId = await proposeExperiment(h);
  const secret = 'api_key=synthetic-secret';
  const baseline = await h.orchestrator.probe({
    experimentId,
    phase: 'baseline',
    scenario: probeScenario({ id: `probe ${secret}` }),
  }, h.exec);
  assert.equal(JSON.stringify(baseline).includes('synthetic-secret'), false, 'the tool result must not echo the secret');
  assert.equal(String(baseline.scenarioId).includes('synthetic-secret'), false);
  assert.equal(String(h.orchestrator.experiments.get(experimentId).probe.scenario.id).includes('synthetic-secret'), false);

  // A host result whose `error.code` is arbitrary text is classified, not stored.
  const second = await proposeExperiment(h, { target: 'plugin:redaction-second', strategy: 'another candidate' });
  h.ctx.tools.execute = async ({ calls }) => ({
    results: [{ callId: calls[0].id, result: { isError: true, error: { info: { code: secret } } } }],
  });
  const coded = await h.orchestrator.probe({ experimentId: second, phase: 'baseline', scenario: probeScenario({ id: 'redaction-code' }) }, h.exec);
  for (const sample of coded.samples) {
    assert.equal(sample.isError, true);
    assert.equal(sample.code, 'TOOL_ERROR');
  }
  assert.equal(JSON.stringify(coded).includes('synthetic-secret'), false);
});

test('focus is applied before the candidate limit', async (t) => {
  const h = await createHarness(t, 'plan-focus-before-limit');
  const names = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
  for (const [index, name] of names.entries()) {
    // `zeta` is deliberately *not* the top-ranked target: if the plan caps
    // candidates before applying focus, limiting to one result can never reach
    // it. The test first proves the unfocused plan omits it, then focuses it.
    seedFailures(h.store, `tool:${name}`, 10 - index);
  }
  const unfocused = h.orchestrator.plan({ limit: 1 }, h.exec);
  assert.equal(unfocused.ok, true);
  assert.equal(unfocused.selected.problemKey, 'tool alpha');
  assert.equal(unfocused.candidates.some((candidate) => candidate.problemKey === 'tool zeta'), false);
  const planned = h.orchestrator.plan({ focus: 'tool:zeta', limit: 1 }, h.exec);
  assert.equal(planned.ok, true);
  assert.ok(planned.selected, 'the focused target must be reachable even with limit:1');
  assert.equal(planned.selected.problemKey, 'tool zeta');
  assert.equal(planned.candidates.length, 1);
});

test('a Trial cannot start while a baseline probe is in flight', async (t) => {
  const h = await createHarness(t, 'probe-blocks-trial');
  const first = await proposeExperiment(h);
  // Hold the first probe call open so the Trial attempt lands inside it.
  let releaseCall;
  const held = new Promise((resolve) => { releaseCall = resolve; });
  h.ctx.tools.execute = async ({ calls }) => {
    await held;
    return { results: [{ callId: calls[0].id, result: { isError: true, error: { code: 'E_HELD' } } }] };
  };
  const baselineRun = runBaseline(h, first);
  // Same experiment and another experiment must both be refused: the runtime is
  // being measured, so a Trial would change the behaviour under comparison.
  await rejectsWithCode(startTrial(h, first), 'E_EVOLUTION_RUNTIME_BUSY');
  const second = await proposeExperiment(h, { target: 'plugin:trial-during-probe', strategy: 'second hypothesis' });
  await rejectsWithCode(startTrial(h, second), 'E_EVOLUTION_RUNTIME_BUSY');
  releaseCall();
  const baseline = await baselineRun;
  assert.ok(baseline.samples.length > 0);
  // Once the probe settles, the same Trial is allowed again.
  const trial = await startTrial(h, first);
  assert.equal(trial.ok, true);
  await h.orchestrator.revert({ experimentId: first }, h.exec);
});

test('a probe call that ignores abort keeps the claim until it settles', async (t) => {
  const h = await createHarness(t, 'probe-abort-stuck', { config: { probeStepTimeoutMs: 30 } });
  const experimentId = await proposeExperiment(h);
  const pendingCalls = [];
  h.ctx.tools.execute = () => new Promise((resolve) => {
    // Deliberately ignores the abort signal; the probe must not continue next
    // to this live call, and the runtime claim must stay held.
    pendingCalls.push({ resolve, signalIgnored: true });
  });
  const stuck = await runBaseline(h, experimentId).then(() => null, (error) => error);
  assert.ok(stuck, 'the probe must fail instead of continuing next to a live call');
  assert.equal(stuck.code, 'E_EVOLUTION_PROBE_ABORT_STUCK');
  await rejectsWithCode(startTrial(h, experimentId), 'E_EVOLUTION_RUNTIME_BUSY');
  // The stuck call settles: only now is the runtime handed back.
  pendingCalls[0].resolve({ results: [{ callId: 'late', result: { isError: true, error: { code: 'E_LATE' } } }] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const trial = await startTrial(h, experimentId);
  assert.equal(trial.ok, true);
  await h.orchestrator.revert({ experimentId }, h.exec);
});

// ---------------------------------------------------------------------------
// Applicability identity and probe safety boundaries
// ---------------------------------------------------------------------------

test('plan, probe and conclusion lookups share one applicability identity', async (t) => {
  const h = await createHarness(t, 'applicability-identity');
  seedFailures(h.store, TARGET, 3);
  const planned = h.orchestrator.plan({ focus: TARGET }, h.exec);
  assert.equal(planned.ok, true);
  assert.deepEqual(planned.applicability, APPLICABILITY);
  assert.deepEqual(planned.versions, HOST_VERSIONS);
  const experimentId = await proposeExperiment(h);
  const baseline = await runBaseline(h, experimentId);
  assert.deepEqual(baseline.versions, APPLICABILITY, 'the probe records the same triple the plan used');
  assert.equal(baseline.safety?.policy, 'official-concurrency-safe');
  recordConclusion(h.store, { target: PROBLEM_KEY, strategy: STRATEGY, decision: 'no-benefit', applicability: APPLICABILITY });
  const found = h.store.findConclusions({
    target: PROBLEM_KEY,
    applicability: APPLICABILITY,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
  });
  assert.ok(found.best, 'the conclusion lookup must see the recorded verdict');
  assert.equal(found.best.sameApplicability, true);
});

test('a step that does not opt into the concurrency-safe contract is refused before execution', async (t) => {
  const h = await createHarness(t, 'probe-safety-refused');
  const experimentId = await proposeExperiment(h);
  h.ctx.tools.get = (name) => ({ name, isConcurrencySafe: () => name !== 'probe-target' });
  const callsBefore = h.calls.length;
  await rejectsWithCode(runBaseline(h, experimentId), 'E_EVOLUTION_PROBE_UNSAFE_STEP');
  assert.equal(h.calls.length, callsBefore, 'an unsafe step must not reach the official tool pipeline');
  assert.equal(h.orchestrator.experiments.get(experimentId).probe, undefined);
});

test('reserved and unknown tools are refused before execution', async (t) => {
  const h = await createHarness(t, 'probe-safety-reserved');
  const experimentId = await proposeExperiment(h);
  for (const forbidden of ['run_code', 'evolution_measure']) {
    h.ctx.tools.get = (name) => ({ name, isConcurrencySafe: () => true });
    const callsBefore = h.calls.length;
    await rejectsWithCode(
      h.orchestrator.probe({ experimentId, phase: 'baseline', scenario: { id: `reserved-${forbidden}`, repetitions: 1, steps: [{ name: forbidden, arguments: {}, role: 'target' }] } }, h.exec),
      'E_EVOLUTION_PROBE_UNSAFE_STEP',
    );
    assert.equal(h.calls.length, callsBefore);
  }
  h.ctx.tools.get = () => undefined;
  await rejectsWithCode(runBaseline(h, experimentId, probeScenario({ id: 'unknown-step' })), 'E_EVOLUTION_PROBE_UNSAFE_STEP');
  assert.equal(h.orchestrator.experiments.get(experimentId).probe, undefined);
});

test('the candidate phase applies the same safety preflight as the baseline', async (t) => {
  const h = await createHarness(t, 'probe-safety-candidate');
  const experimentId = await proposeExperiment(h);
  await runBaseline(h, experimentId);
  await startTrial(h, experimentId);
  h.ctx.tools.get = (name) => ({ name, isConcurrencySafe: () => name !== 'probe-control' });
  const callsBefore = h.calls.length;
  await rejectsWithCode(runCandidate(h, experimentId), 'E_EVOLUTION_PROBE_UNSAFE_STEP');
  assert.equal(h.calls.length, callsBefore, 'the candidate phase must not execute an unsafe control step');
  assert.equal(h.orchestrator.experiments.get(experimentId).probe.candidate, null);
  await h.orchestrator.revert({ experimentId }, h.exec);
});

test('delegation and background entry points are refused even when they claim concurrency safety', async (t) => {
  const h = await createHarness(t, 'probe-safety-background');
  const experimentId = await proposeExperiment(h);
  // The real Desktop `subagent` definition declares isConcurrencySafe (it is a
  // dispatch-overlap flag, not an "all work finishes inline" promise) while the
  // delegated work keeps running in the background. These actual registered
  // names must be refused before the definition is trusted.
  const backgroundEntryPoints = [
    'subagent', 'subagent_fork', 'workflow', 'send_message', 'interrupt_agent',
    'list_agents', 'list_subagent_models', 'job_output', 'job_list', 'job_kill',
    'schedule_create', 'schedule_edit', 'web_fetch', 'web_search', 'session_trace',
    'plugin_manager', 'present', 'create_goal', 'update_goal', 'working_directory',
  ];
  for (const [index, name] of backgroundEntryPoints.entries()) {
    h.ctx.tools.get = (toolName) => ({ name: toolName, isConcurrencySafe: () => true });
    const callsBefore = h.calls.length;
    await rejectsWithCode(
      h.orchestrator.probe({
        experimentId,
        phase: 'baseline',
        scenario: { id: `background-${index}`, repetitions: 1, steps: [{ name, arguments: {}, role: 'target' }] },
      }, h.exec),
      'E_EVOLUTION_PROBE_UNSAFE_STEP',
    );
    assert.equal(h.calls.length, callsBefore, `${name} must be refused before the official pipeline`);
  }
  assert.equal(h.orchestrator.experiments.get(experimentId).probe, undefined);
});

test('a proven-ineffective strategy stays blocked after unrelated knowledge outgrows the scan window', async (t) => {
  const h = await createHarness(t, 'conclusion-window');
  recordConclusion(h.store, { target: TARGET, strategy: STRATEGY, decision: 'no-benefit' });
  // 505 newer unrelated failures are more than the default 500-row window. They
  // must not hide the conclusion: with a windowed read the same strategy would
  // look new and a second Trial would start under identical conditions.
  for (let index = 0; index < 505; index += 1) {
    h.store.recordFailure({
      id: sha256(`unrelated-failure:${index}`),
      type: 'tool/error',
      code: 'E_UNRELATED',
      target: `tool:unrelated-${index}`,
    });
  }
  const rejection = h.orchestrator.propose(
    { target: TARGET, strategy: STRATEGY, why: 'repeat the same hypothesis', rootCause: 'recorded by the lifecycle regression test' },
    h.exec,
  );
  assert.equal(rejection.ok, false);
  assert.equal(rejection.reason, 'strategy-already-proven-ineffective');
  assert.equal(rejection.prior.decision, 'no-benefit');
});

// ---------------------------------------------------------------------------
// Unified self-evolution review (the evolution_plan entry point)
// ---------------------------------------------------------------------------

test('reviewSelfEvolution composes the read-only stable + experience review without mutating the runtime', async (t) => {
  const empty = await createHarness(t, 'self-evolution-empty');
  const emptyReview = await empty.orchestrator.reviewSelfEvolution({ focus: 'edge-cache' }, empty.exec);
  // The synchronous plan fields survive the async wrapper.
  assert.equal(emptyReview.ok, true);
  assert.equal(emptyReview.phase, 'plan');
  assert.equal(emptyReview.focus, 'edge-cache');
  assert.deepEqual(emptyReview.candidates, []);
  assert.equal(emptyReview.selected, null);
  assert.ok(emptyReview.none);
  assert.deepEqual(emptyReview.versions, HOST_VERSIONS);
  // This synthetic root has no publication index: a normal Desktop-only install.
  assert.equal(emptyReview.stablePlugins.status, 'absent');
  assert.equal(emptyReview.stablePlugins.readOnly, true);
  assert.deepEqual(emptyReview.stablePlugins.nextActions, []);
  // Nothing is wrong and nothing is worth a new experiment: stop explicitly.
  assert.equal(emptyReview.selfEvolution.kind, 'no-action');
  assert.equal(emptyReview.selfEvolution.primary, 'none');
  assert.deepEqual(emptyReview.selfEvolution.nextActions, []);
  assert.equal(emptyReview.selfEvolution.readOnly, true);
  assert.deepEqual(emptyReview.selfEvolution.versions, APPLICABILITY);

  const seeded = await createHarness(t, 'self-evolution-seeded');
  seedFailures(seeded.store, TARGET, 3);
  const experimentsBefore = seeded.orchestrator.experiments.size;
  const review = await seeded.orchestrator.reviewSelfEvolution({}, seeded.exec);
  // The plan still selects the seeded target, and the review exposes it as the
  // single experience-backed next action.
  assert.equal(review.ok, true);
  assert.equal(review.selected.problemKey, PROBLEM_KEY);
  assert.equal(review.candidates.length, 1);
  assert.equal(review.stablePlugins.status, 'absent');
  assert.equal(review.selfEvolution.kind, 'experience-candidate');
  assert.equal(review.selfEvolution.primary, 'experience-candidate');
  assert.equal(review.selfEvolution.hasBlockingStableIssue, false);
  assert.equal(review.selfEvolution.readOnly, true);
  const experienceAction = review.selfEvolution.nextActions[0];
  assert.equal(experienceAction.action, 'experience-candidate');
  assert.equal(experienceAction.problemKey, PROBLEM_KEY);
  assert.equal(experienceAction.blockedBy, undefined);

  // Read-only: no experiment, Trial, composition or plugin directory appears.
  assert.equal(seeded.orchestrator.experiments.size, experimentsBefore);
  assert.equal(seeded.orchestrator.experiments.size, 0);
  assert.equal(await exists(seeded.paths.compositionPath), false);
  assert.equal(await exists(seeded.paths.pluginRoot), false);
  assert.equal(await exists(seeded.paths.promotionStateDir), false);
});

test('reviewSelfEvolution consumes the persisted usage projection instead of scanning sessions', async (t) => {
  const h = await createHarness(t, 'self-evolution-usage');
  const id = 'evolution-promoted-aaaaaaaaaaaa';
  const pluginName = `dsh-${id}`;
  const dataRoot = h.orchestrator.paths.dataRoot ?? h.orchestrator.paths.presetDir;
  const modulePath = path.join(dataRoot, 'promoted', pluginName, 'lib', 'index.js');
  await fs.mkdir(path.dirname(modulePath), { recursive: true });
  const source = 'const tool = harness.defineTool({ name: "widget_tool", description: "widget" });\n';
  await fs.writeFile(modulePath, source);
  await fs.writeFile(path.join(path.dirname(path.dirname(modulePath)), 'package.json'), '{"name":"dsh-fixture","version":"1.0.0"}\n');
  const digests = {
    sourceSha256: crypto.createHash('sha256').update(source).digest('hex'),
    manifestSha256: crypto.createHash('sha256').update('{"name":"dsh-fixture","version":"1.0.0"}\n').digest('hex'),
  };
  await fs.mkdir(path.join(dataRoot, 'shared-plugins'), { recursive: true });
  await fs.writeFile(path.join(dataRoot, 'shared-plugins', 'published.json'), `${JSON.stringify({
    schemaVersion: 1,
    kind: 'dsh-evolution-shared-plugins',
    updatedAt: '2026-11-20T00:00:00.000Z',
    plugins: [{
      schemaVersion: 1,
      id,
      experimentId: 'experiment-usage-fixture',
      pluginName,
      entry: 'lib/index.js',
      moduleUrl: `file://${modulePath}`,
      ...digests,
      publisherProfile: 'desktop',
      approvedProfiles: ['acp'],
      stable: { committedAt: '2026-11-20T00:00:00.000Z', decision: 'benefit', canary: { startupVerified: true, healthObservationWindow: 1, observations: 1 } },
      requiredServices: [],
      serviceMembers: {},
      requiredCapabilities: ['fiberLifecycle', 'fiberAwait', 'include'],
      hostOnly: true,
      host: { dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '2.0.3', node: process.version },
      publishedAt: '2026-11-20T00:00:00.000Z',
    }],
  })}\n`);

  // No projection yet: honest `usage-unknown`, never a guessed zero.
  const before = await h.orchestrator.reviewSelfEvolution({}, h.exec);
  assert.equal(before.stablePlugins.usageEvidence.status, 'absent');
  assert.equal(before.stablePlugins.records[0].value.tier, 'usage-unknown');
  assert.equal(before.stablePlugins.retirementCandidates.length, 0);

  await fs.writeFile(path.join(dataRoot, 'shared-plugins', 'usage.json'), `${JSON.stringify({
    kind: 'dsh-evolution-capability-usage',
    schemaVersion: 1,
    source: 'session-evidence',
    complete: true,
    capturedAt: new Date().toISOString(),
    records: { [id]: { workflowInvocations: 3, verificationInvocations: 1, unattributedInvocations: 0, capabilityAssessment: 'self-contained' } },
  })}\n`);
  const after = await h.orchestrator.reviewSelfEvolution({}, h.exec);
  assert.equal(after.stablePlugins.usageEvidence.status, 'ok');
  assert.equal(after.stablePlugins.usageEvidence.complete, true);
  assert.equal(after.stablePlugins.usageEvidence.stale, false);
  assert.equal(after.stablePlugins.records[0].value.tier, 'in-use');
  assert.equal(after.stablePlugins.records[0].value.workflowInvocations, 3);
  assert.equal(after.stablePlugins.records[0].value.verificationInvocations, 1);
  assert.equal(after.stablePlugins.retirementCandidates.length, 0);

  // A damaged projection must not fail the audit; it reports why it is unused.
  await fs.writeFile(path.join(dataRoot, 'shared-plugins', 'usage.json'), '{not json');
  const damaged = await h.orchestrator.reviewSelfEvolution({}, h.exec);
  assert.equal(damaged.ok, true);
  assert.equal(damaged.stablePlugins.usageEvidence.status, 'invalid');
  assert.equal(damaged.stablePlugins.records[0].value.tier, 'usage-unknown');
});

function workflowScenario(repetitions = 5) {  return { kind: 'workflow', id: 'paired-read-workflow', repetitions, steps: [
    { name: 'probe-target', candidateName: 'probe-dynamic', role: 'target', arguments: { key: 'edge' }, expected: { ok: true } },
    { name: 'probe-control', role: 'control', arguments: {}, expected: { ok: true } },
  ] };
}

for (const variant of ['benefit', 'no-benefit', 'regression', 'insufficient', 'cost-regression', 'unknown-host']) {
  test(`paired workflow: ${variant} uses real paths and authoritative outcomes`, async (t) => {
    const h = await createHarness(t, `workflow-${variant}`, variant === 'unknown-host' ? { versions: {} } : {});
    const id = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
    const scenario = workflowScenario(variant === 'insufficient' ? 1 : 5);
    if (['no-benefit', 'regression'].includes(variant)) h.state.targetFails = false;
    const baseline = await runBaseline(h, id, scenario);
    assert(h.calls.every((call) => call.name !== 'probe-dynamic'));
    assert.equal(baseline.baseline.executions, scenario.repetitions * 2);
    await startTrial(h, id);
    h.state.dynamicActive = true;
    const original = h.ctx.tools.execute;
    h.ctx.tools.execute = async (args) => {
      if (args.calls[0].name === 'probe-dynamic') {
        if (variant === 'cost-regression') await new Promise((resolve) => setTimeout(resolve, 15));
        if (variant === 'regression') return { results: [{ result: { isError: false, value: { ok: false } } }] };
      }
      return original(args);
    };
    const result = await runCandidate(h, id, scenario);
    assert.equal(result.referenceSamples.length, scenario.repetitions * 2);
    assert.equal(result.comparison.workload.pairing.startsWith('alternating AB/BA'), true);
    const targetCalls = h.calls.filter((call) => call.name === 'probe-target' || call.name === 'probe-dynamic');
    assert(targetCalls.every((call) => call.arguments === JSON.stringify({ key: 'edge' })));
    // A workflow claim now also needs the paired real-session artifact; only
    // the benefit variant carries one, so the others stay ineligible.
    const measured = h.orchestrator.measure({ experimentId: id, observation: measuredObservation({
      solvesProblem: true, beforeMetrics: { errors: 100 }, afterMetrics: { errors: 0 },
      ...(variant === 'benefit' ? { taskBenefit: taskEvidenceFor(h, id) } : {}),
    }) }, h.exec);
    const decision = h.orchestrator.requireOwned(id, h.exec.agent).decision;
    const expected = variant === 'benefit' ? 'benefit' : variant === 'no-benefit' ? 'no-benefit'
      : variant === 'regression' || variant === 'cost-regression' ? 'regression' : 'insufficient-evidence';
    assert.equal(decision.kind, expected);
    assert.equal(measured.gates.eligible, variant === 'benefit');
    if (variant !== 'benefit') {
      const gate = await h.orchestrator.promote({ experimentId: id, confirmation: true }, h.exec);
      assert.notEqual(gate.phase, 'canary-observing');
    }
    await h.orchestrator.revert({ experimentId: id, reason: 'test completed' }, h.exec);
  });
}

test('paired workflow identity binds candidate, expected value and shared projection', () => {
  const scenario = workflowScenario();
  const digest = (value) => probeScenarioDigest(normalizeProbeScenario(value), APPLICABILITY);
  for (const patch of [{ candidateName: 'other' }, { expected: { ok: false } }, { resultPath: ['ok'] }]) {
    const changed = structuredClone(scenario);
    Object.assign(changed.steps[0], patch);
    assert.notEqual(digest(changed), digest(scenario));
  }
  const absent = structuredClone(scenario);
  absent.steps[0].absentInBaseline = true;
  assert.throws(() => normalizeProbeScenario(absent), /baseline must execute/);
});

test('paired workflow can prove execution-cost benefit while both paths are correct', async (t) => {
  const h = await createHarness(t, 'workflow-cost-benefit');
  h.state.targetFails = false;
  const original = h.ctx.tools.execute;
  h.ctx.tools.execute = async (args) => {
    if (args.calls[0].name === 'probe-target') await new Promise((resolve) => setTimeout(resolve, 12));
    return original(args);
  };
  const id = await proposeExperiment(h, { benefitModel: { kind: 'workflow' } });
  const scenario = workflowScenario();
  await runBaseline(h, id, scenario);
  await startTrial(h, id);
  h.state.dynamicActive = true;
  const candidate = await runCandidate(h, id, scenario);
  assert.equal(candidate.comparison.workload.quality, false);
  assert.equal(candidate.comparison.workload.efficiency, true);
  assert.equal(candidate.comparison.benefit, true);
  const measured = h.orchestrator.measure({ experimentId: id, observation: measuredObservation({
    taskBenefit: taskEvidenceFor(h, id),
  }) }, h.exec);
  assert.equal(measured.gates.eligible, true);
  await h.orchestrator.revert({ experimentId: id, reason: 'cost test completed' }, h.exec);
});

// ---------------------------------------------------------------------------
// Evidence capture keeps invalid declarations and missing verdicts distinct
// ---------------------------------------------------------------------------

const ordinaryEvidence = (overrides = {}) => ({
  solvesProblem: true,
  sideEffects: [],
  orphanResources: ['none'],
  performanceChange: 'unchanged',
  errorChange: 'decreased',
  metrics: { errCount: 0, okCount: 1 },
  beforeMetrics: { errCount: 1, okCount: 0 },
  afterMetrics: { errCount: 0, okCount: 1 },
  observationWindow: '1h',
  sampleCount: 2,
  benefitEvidence: 'real benefit',
  repeatable: true,
  regressionPassed: true,
  reversible: true,
  cleanupEvidence: 'cleanup done',
  ...overrides,
});

test('measure() rejects invalid orphanResources declarations instead of turning them into a clean list', async (t) => {
  const h = await createHarness(t, 'invalid-orphans');
  const id = await proposeExperiment(h);
  await startTrial(h, id);
  for (const [index, invalid] of [null, false, 0, ''].entries()) {
    assert.throws(
      () => h.orchestrator.measure({ experimentId: id, observation: ordinaryEvidence({ orphanResources: invalid }) }, h.exec),
      /orphanResources/,
      `invalid declaration ${JSON.stringify(invalid)} must be rejected`,
    );
    const record = h.orchestrator.requireOwned(id, h.exec.agent);
    assert.equal(record.state, 'trial', `case ${index}: measure did not record evidence`);
    assert.equal(record.latestObservation, undefined, `case ${index}: no partial observation was captured`);
    const gates = promotionGates(record, { requireRuntimeRecovery: false });
    assert.equal(gates.noOrphans, false, `case ${index}: noOrphans stays false`);
    assert.equal(gates.eligible, false, `case ${index}: cannot become eligible`);
  }
  await h.orchestrator.revert({ experimentId: id, reason: 'invalid declarations rejected' }, h.exec);
  const record = h.orchestrator.requireOwned(id, h.exec.agent);
  assert.equal(record.latestObservation, undefined, 'no invalid declaration was captured');
  assert.equal(record.recoveryProof?.noOrphans, false, 'the recovery proof does not turn a rejected declaration into proof of cleanliness');
});

test('measure() keeps [] and ["none"] as clean declarations through gates and recovery proof', async (t) => {
  for (const [name, declaration] of [['empty', []], ['none', ['none']]]) {
    const h = await createHarness(t, `valid-orphans-${name}`);
    const id = await proposeExperiment(h);
    await startTrial(h, id);
    const measured = h.orchestrator.measure({
      experimentId: id,
      observation: ordinaryEvidence({ orphanResources: declaration, taskBenefit: taskEvidenceFor(h, id) }),
    }, h.exec);
    assert.deepEqual(measured.observation.orphanResources, declaration);
    assert.equal(measured.gates.noOrphans, true, `${name}: gate accepts the declaration`);
    assert.equal(measured.gates.eligible, true, `${name}: full evidence is eligible`);
    const record = h.orchestrator.requireOwned(id, h.exec.agent);
    const hydrated = hydrateRecordFromSnapshot({ id: record.id }, snapshotEvidenceFromRecord(record));
    assert.deepEqual(hydrated.latestObservation.orphanResources, declaration, `${name}: declaration survives reload`);
    assert.equal(promotionGates(hydrated, { requireRuntimeRecovery: false }).noOrphans, true, `${name}: reloaded gate agrees`);
    const reverted = await h.orchestrator.revert({ experimentId: id, reason: 'valid declaration' }, h.exec);
    assert.equal(reverted.runtimeRecovered, true);
    assert.equal(record.recoveryProof?.noOrphans, true, `${name}: recovery proof agrees with the gate`);
  }
});

test('measure() distinguishes missing regression evidence from a proven regression', async (t) => {
  const cases = [
    { label: 'missing', regressionPassed: undefined, expectedKind: 'insufficient-evidence', expectedGate: false, expectedEligible: false },
    { label: 'failed', regressionPassed: false, expectedKind: 'regression', expectedGate: false, expectedEligible: false },
    { label: 'passed', regressionPassed: true, expectedKind: 'benefit', expectedGate: true, expectedEligible: true },
  ];
  for (const entry of cases) {
    const h = await createHarness(t, `regression-${entry.label}`);
    const id = await proposeExperiment(h);
    await startTrial(h, id);
    const input = ordinaryEvidence();
    if (entry.regressionPassed === undefined) delete input.regressionPassed;
    else input.regressionPassed = entry.regressionPassed;
    // The missing case is a legacy self-report (no verified source): it stays
    // diagnostic only. The failed/passed cases use a validated task artifact so
    // the kernel can derive the regression/benefit verdict.
    if (entry.label === 'failed') {
      input.taskBenefit = taskEvidenceFor(h, id, {
        candidate: { sessions: 5, correct: 5, failures: 1, turns: 15, toolCalls: 20, tokens: 500000, durationMs: 50000 },
      });
    } else if (entry.label === 'passed') {
      input.taskBenefit = taskEvidenceFor(h, id);
    }
    const measured = h.orchestrator.measure({ experimentId: id, observation: input }, h.exec);
    const record = h.orchestrator.requireOwned(id, h.exec.agent);
    assert.equal(measured.gates.regressionTest, entry.expectedGate, `${entry.label}: regressionTest gate`);
    assert.equal(measured.gates.eligible, entry.expectedEligible, `${entry.label}: eligibility`);
    assert.equal(record.decision.kind, entry.expectedKind, `${entry.label}: decision kind`);

    if (entry.label === 'missing') {
      assert.equal('regressionPassed' in measured.observation, false, 'missing stays missing on the observation');
      const sidecar = { latestObservation: JSON.parse(JSON.stringify(record.latestObservation)) };
      const hydrated = hydrateRecordFromSnapshot({ id: record.id }, sidecar);
      assert.equal('regressionPassed' in hydrated.latestObservation, false, 'hydrated evidence stays missing');
      assert.equal(classifyExperimentDecision(hydrated).kind, 'insufficient-evidence',
        'reload does not reinterpret missing regression evidence as a proven regression');
    } else {
      assert.equal(measured.observation.regressionPassed, entry.regressionPassed);
    }
    await h.orchestrator.revert({ experimentId: id, reason: 'regression table case' }, h.exec);
  }
});

// ---------------------------------------------------------------------------
// Focused planning keeps same-target state facts
// ---------------------------------------------------------------------------

test('focused plan keeps the recovery fact even when focus only matches the failure word', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const h = await createHarness(t, 'plan-focus-state-facts');
    for (let index = 0; index < 3; index += 1) {
      h.store.recordFailure({
        id: sha256(`focus-fault:${index}`), type: 'tool/error', code: 'E_FOCUS_FAULT', target: TARGET,
      });
    }
    for (let index = 0; index < 5; index += 1) {
      h.store.recordFailure({
        id: sha256(`other-word:${index}`), type: 'tool/error', code: 'E_OTHER_WORD', target: 'tool:other-target',
      });
    }
    const beforeUnfocused = h.orchestrator.plan({}, h.exec);
    assert.ok(beforeUnfocused.candidates.some((row) => row.problemKey === PROBLEM_KEY));
    const beforeFocused = h.orchestrator.plan({ focus: 'focus-fault' }, h.exec);
    assert.equal(beforeFocused.selected?.problemKey, PROBLEM_KEY,
      'before recovery the focused plan finds the target through its failure row');

    mock.timers.setTime(t0 + 1000);
    h.store.recordToolRecovery({ id: sha256('focus-fault-recovery'), target: TARGET });

    const afterUnfocused = h.orchestrator.plan({}, h.exec);
    assert.equal(afterUnfocused.candidates.some((row) => row.problemKey === PROBLEM_KEY), false);
    assert.equal(afterUnfocused.rejected.find((row) => row.problemKey === PROBLEM_KEY)?.reason, 'already-resolved');

    const afterFocused = h.orchestrator.plan({ focus: 'focus-fault' }, h.exec);
    assert.equal(afterFocused.candidates.some((row) => row.problemKey === PROBLEM_KEY), false,
      `the preserved recovery must resolve the focused target: ${JSON.stringify(afterFocused)}`);
    assert.equal(afterFocused.rejected.find((row) => row.problemKey === PROBLEM_KEY)?.reason, 'already-resolved');
    assert.equal(afterFocused.sources.truncated, false);

    // A new failure after recovery reopens the target for both planning modes.
    mock.timers.setTime(t0 + 2000);
    h.store.recordFailure({
      id: sha256('focus-fault-reopen'), type: 'tool/error', code: 'E_FOCUS_FAULT', target: TARGET,
    });
    const reopenedUnfocused = h.orchestrator.plan({}, h.exec);
    assert.ok(reopenedUnfocused.candidates.some((row) => row.problemKey === PROBLEM_KEY));
    const reopenedFocused = h.orchestrator.plan({ focus: 'focus-fault' }, h.exec);
    assert.equal(reopenedFocused.selected?.problemKey, PROBLEM_KEY,
      `a failure after recovery must be planned again: ${JSON.stringify(reopenedFocused)}`);
  } finally {
    mock.timers.reset();
  }
});

test('focused plan keeps an effective loss beside the recovery state fact', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const h = await createHarness(t, 'plan-focus-loss');
    for (let index = 0; index < 3; index += 1) {
      h.store.recordFailure({
        id: sha256(`loss-fault:${index}`), type: 'tool/error', code: 'E_FOCUS_FAULT', target: 'tool:read',
      });
    }
    for (let index = 0; index < 5; index += 1) {
      h.store.recordDegradation({
        id: sha256(`loss-line:${index}`), target: 'tool:read', kind: 'line-truncated', recoveryTool: 'bash', recoveryCalls: 1,
      });
    }
    mock.timers.setTime(t0 + 1000);
    h.store.recordToolRecovery({ id: sha256('loss-recovery'), target: 'tool:read' });
    const planned = h.orchestrator.plan({ focus: 'focus-fault' }, h.exec);
    const candidate = planned.candidates.find((row) => row.problemKey === 'tool read');
    assert.ok(candidate, `the effective loss must keep the target actionable: ${JSON.stringify(planned)}`);
    assert.equal(candidate.loss?.occurrences, 5);
    assert.deepEqual(candidate.loss?.kinds, ['line-truncated']);
  } finally {
    mock.timers.reset();
  }
});

test('focused plan keeps the old target state facts when newer unrelated rows crowd the ordinary window', async (t) => {
  const t0 = Date.parse('2026-11-01T00:00:00.000Z');
  mock.timers.enable({ apis: ['Date'], now: t0 });
  try {
    const h = await createHarness(t, 'plan-focus-crowded');
    for (let index = 0; index < 3; index += 1) {
      h.store.recordFailure({
        id: sha256(`crowd-fault:${index}`), type: 'tool/error', code: 'E_FOCUS_FAULT', target: TARGET,
      });
    }
    mock.timers.setTime(t0 + 1000);
    h.store.recordToolRecovery({ id: sha256('crowd-recovery'), target: TARGET });
    mock.timers.setTime(t0 + 2000);
    for (let index = 0; index < 600; index += 1) {
      h.store.recordFailure({
        id: sha256(`crowd-noise:${index}`), type: 'tool/error', code: 'E_NOISE', target: `tool:noise-${index}`,
      });
    }
    const unfocused = h.orchestrator.plan({}, h.exec);
    assert.equal(unfocused.sources.truncated, true);
    assert.equal(unfocused.candidates.some((row) => row.problemKey === PROBLEM_KEY), false,
      'the old target falls outside the ordinary window');
    const focused = h.orchestrator.plan({ focus: 'focus-fault' }, h.exec);
    assert.equal(focused.candidates.some((row) => row.problemKey === PROBLEM_KEY), false,
      `the focused read must keep the recovery fact of the old target: ${JSON.stringify(focused)}`);
    assert.equal(focused.rejected.find((row) => row.problemKey === PROBLEM_KEY)?.reason, 'already-resolved');
    assert.equal(focused.sources.truncated, false);
    assert.ok(focused.sources.shared >= 2, 'both the failure and the recovery state fact were read for the target');
  } finally {
    mock.timers.reset();
  }
});
