import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { onTeardown, tempDir } from './fixtures/temp-dir.mjs';
import { assertTaskEvidenceModeBinding, createDesktopTaskHost, losslessCanonicalText } from '../lib/desktop-task-host.js';
import { validateTaskBenefit } from '../lib/orchestrator.js';
import { normalizeCanaryVerification } from '../lib/canary-verification.js';
import { taskAnswersDigest } from '../lib/task-answer-contract.js';
import { buildTaskBenefitArtifact, normalizeTask } from '../scripts/acceptance/task-benefit.mjs';
import { isVerificationCall } from '../lib/verification-call.js';
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  candidateSourceDigest,
  createTaskState,
  mintTaskId,
  readJson,
  taskChannelPaths,
  transitionTaskState,
  writeJson,
} from '../lib/desktop-task-protocol.js';

const GATES = Object.freeze({
  benefit: true,
  measured: true,
  repeatable: true,
  regression: true,
  reversibility: true,
  cleanup: true,
  noOrphans: true,
  runtimeRecovery: true,
  eligible: true,
});
const KERNEL_SOURCE_SHA256 = '9'.repeat(64);
const MANIFEST_SHA256 = '8'.repeat(64);
const DEFAULT_RECORD_ID = 'evolution-promoted-abc123abc123';
const RECOVERED_RECORD_ID = 'evolution-promoted-def456def456';

function temporary(t) {
  // The helper keeps root removal after every registered disposer.
  return tempDir(t, 'desktop-task-host-');
}

function stopHost(t, host) {
  onTeardown(t, () => host.dispose());
}

function planFor(taskId) {
  const tool = `stats_${taskId.slice(-8)}`;
  const host = `const tool = harness.defineTool({ name: '${tool}', execute: async ({ text }) => ({ characters: text.length, lines: text.split('\\n').length }) }); return { name: '${tool}', inject: ['tools'], apply(ctx) { harness.registerTool(ctx, tool); } };`;
  return {
    tool,
    host,
    plan: {
      proposal: {
        why: 'Add a deterministic read-only text statistics tool.',
        target: `plugin:${tool}`,
        impactScope: ['test'],
        successMetrics: ['both samples match'],
      },
      composition: { name: tool, purpose: 'Read-only text statistics', code: { host } },
      verification: {
        targetTool: tool,
        observations: 2,
        samples: [
          { label: 'letters', tool, arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } },
          { label: 'lines', tool, arguments: { text: 'a\nb' }, expected: { characters: 3, lines: 2 } },
        ],
      },
      requestedTargetProfiles: ['acp'],
    },
  };
}

function samplesDescriptorInput(verification) {
  return {
    tool: verification.targetTool,
    samples: verification.samples.map(({ label, arguments: args, expected }) => ({
      label, arguments: args ?? {}, expected,
    })),
    observations: verification.observations,
  };
}

function workloadPlanFor() {
  const plan = planFor(mintTaskId());
  plan.plan.verification.workload = { kind: 'workflow', id: 'paired-stats', repetitions: 5, steps: [
    { name: 'official_stats', candidateName: plan.tool, role: 'target', arguments: { text: 'abc' }, resultPath: ['characters'], expected: 3 },
    { name: 'official_stats', role: 'control', arguments: { text: 'a\nb' }, expected: { characters: 3, lines: 2 } },
  ] };
  return plan;
}

function customWorkloadPlan(controlTool) {
  const plan = workloadPlanFor();
  plan.plan.verification.workload.steps = [
    { name: 'official_stats', candidateName: plan.tool, role: 'target', arguments: { text: 'abc' }, resultPath: ['characters'], expected: 3 },
    { name: controlTool, role: 'control', arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } },
  ];
  return plan;
}

function workloadDescriptorInput(verification) {
  return {
    targetTool: verification.targetTool,
    samples: verification.samples.map(({ label, arguments: args, expected }) => ({
      label, arguments: args ?? {}, expected,
    })),
    id: verification.workload.id,
    repetitions: verification.workload.repetitions,
    steps: verification.workload.steps,
  };
}

function publicCanaryObligationFromArgs(args) {
  const normalized = args.canaryVerification ? normalizeCanaryVerification(args.canaryVerification) : null;
  if (!normalized) return {};
  return { canaryVerification: {
    kind: normalized.kind,
    ...(normalized.targetTool ? { targetTool: normalized.targetTool } : {}),
    ...(normalized.tool ? { tool: normalized.tool } : {}),
    ...(Array.isArray(normalized.checks) ? { checks: normalized.checks.map((check) => ({ tool: check.tool, bindingDigest: check.bindingDigest })) } : {}),
    bindingDigest: normalized.bindingDigest,
    requiredObservations: normalized.requiredObservations,
  } };
}

function publicWorkloadObligation(normalized) {
  return {
    kind: normalized.kind,
    targetTool: normalized.targetTool,
    bindingDigest: normalized.bindingDigest,
    requiredObservations: normalized.requiredObservations,
  };
}

function statsTool(calls, name) {
  return {
    isConcurrencySafe: () => true,
    execute: async (args) => {
      if (calls) calls.push({ tool: name, arguments: structuredClone(args) });
      return { characters: args.text.length, lines: args.text.split('\n').length };
    },
  };
}

function expectedWorkloadObservationCalls(planValue) {
  const calls = [];
  for (const sample of planValue.verification.samples) {
    calls.push({ tool: planValue.verification.targetTool, arguments: structuredClone(sample.arguments ?? {}) });
  }
  const { steps, repetitions } = planValue.verification.workload;
  for (let repetition = 0; repetition < repetitions; repetition += 1) {
    for (const step of steps) {
      calls.push({ tool: step.candidateName ?? step.name, arguments: structuredClone(step.arguments) });
    }
  }
  return calls;
}

function candidateCtx(kernel, planValue, toolCalls) {
  const ctx = fakeCtx(kernel, planValue, { official_stats: statsTool(toolCalls, 'official_stats') });
  const originalGet = ctx.tools.get.bind(ctx.tools);
  ctx.tools.get = (name) => {
    if (name === planValue.tool) return kernel.state.candidateVisible ? statsTool(toolCalls, planValue.tool) : null;
    return originalGet(name);
  };
  return ctx;
}

async function writeRecoveryTask(home, taskId, planValue, phase, canaryVerification, experimentId = 'exp-desktop-task-1') {
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, planValue)));
  await fsp.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId, candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId, targetProfiles: ['acp'] },
    ...(canaryVerification ? { canaryVerification } : {}),
  }));
}

function requestFor(taskId, plan) {
  return {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId,
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp', sessionId: 'session-test' },
    plan,
    cwd: os.tmpdir(),
  };
}

function fakeKernel({ behavior = 'stable', facts = null } = {}) {
  const calls = [];
  const state = { candidateVisible: false, observations: 0, workloadObservations: 0, samplesObservations: 0, confirmedPromotions: 0, reverts: 0, workloadObligation: null, samplesObligation: null };
  const tools = new Map();
  const record = (name, args) => calls.push({ name, args });
  tools.set('evolution_runtime_inspect', { execute: async () => { record('evolution_runtime_inspect', {}); return { components: [], services: [], events: [] }; } });
  tools.set('evolution_propose', { execute: async (args) => { record('evolution_propose', args); return { ok: true, experimentId: 'exp-desktop-task-1', phase: 'proposed' }; } });
  tools.set('evolution_trial', { execute: async (args) => { record('evolution_trial', args); state.candidateVisible = true; return { ok: true, experimentId: 'exp-desktop-task-1', phase: 'trial' }; } });
  tools.set('evolution_measure', { execute: async (args) => { record('evolution_measure', args); return { ok: true, experimentId: 'exp-desktop-task-1', phase: 'measured', gates: GATES, decision: { kind: 'benefit', eligible: true } }; } });
  tools.set('evolution_promote', { execute: async (args) => {
    record('evolution_promote', args);
    if (args.confirmation !== true) {
      if (behavior === 'no-gate') return { ok: true, phase: 'measured', reason: 'mocked gate bypass' };
      return { ok: false, experimentId: 'exp-desktop-task-1', phase: 'awaiting-owner-confirmation', gates: GATES, decision: { kind: 'benefit', eligible: true } };
    }
    state.confirmedPromotions += 1;
    if (behavior === 'promotion-failed') {
      // The kernel's package-inspection branch disposes the Trial first, proves
      // runtime recovery, and still refuses the durable commit. Its receipt is a
      // normal (non-isError) tool value with an explicit recovery proof.
      return { ok: false, experimentId: 'exp-desktop-task-1', phase: 'promotion-failed', reason: 'package-inspection-failed', runtimeRecovered: true };
    }
    if (behavior === 'promotion-rollback-failed') {
      // The journaled commit failed and its rollback failed too: the receipt is
      // terminal but explicitly makes no runtime-recovery claim.
      return { ok: false, experimentId: 'exp-desktop-task-1', phase: 'promotion-failed', reason: 'promotion-rollback-failed', runtimeRecovered: false, rollbackFailed: true };
    }
    const obligation = args.canaryVerification ? normalizeCanaryVerification(args.canaryVerification) : null;
    if (obligation?.kind === 'candidate-workload') {
      state.workloadObligation = { bindingDigest: obligation.bindingDigest, requiredObservations: obligation.requiredObservations };
    }
    if (obligation?.kind === 'candidate-samples') {
      state.samplesObligation = { bindingDigest: obligation.bindingDigest, requiredObservations: obligation.requiredObservations };
    }
    return {
      ok: true, experimentId: 'exp-desktop-task-1', phase: 'canary-observing',
      ...(obligation ? { canaryVerification: {
        kind: obligation.kind,
        ...(obligation.targetTool ? { targetTool: obligation.targetTool } : {}),
        ...(obligation.tool ? { tool: obligation.tool } : {}),
        bindingDigest: obligation.bindingDigest,
        requiredObservations: obligation.requiredObservations,
      } } : {}),
    };
  } });
  tools.set('evolution_canary_observe', { execute: async (args) => {
    record('evolution_canary_observe', args);
    state.observations += 1;
    if (args.metricRegression === true) return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
    if (state.workloadObligation) {
      const claim = args.verificationKind === 'workload' && args.evidence?.workloadCheck;
      if (claim?.matched === true && claim.bindingDigest === state.workloadObligation.bindingDigest) state.workloadObservations += 1;
      const stable = state.observations >= 2 && state.workloadObservations >= state.workloadObligation.requiredObservations;
      if (facts && stable) await facts.write('exp-desktop-task-1');
      return { stable };
    }
    if (state.samplesObligation) {
      const claim = args.verificationKind === 'samples' && args.evidence?.samplesCheck;
      if (claim?.matched === true && claim.bindingDigest === state.samplesObligation.bindingDigest) state.samplesObservations += 1;
      const stable = state.observations >= 2 && state.samplesObservations >= state.samplesObligation.requiredObservations;
      if (facts && stable) await facts.write('exp-desktop-task-1');
      return { stable };
    }
    if (facts && state.observations >= 2) await facts.write('exp-desktop-task-1');
    return { stable: state.observations >= 2 };
  } });
  tools.set('evolution_revert', { execute: async (args) => { record('evolution_revert', args); state.reverts += 1; return { ok: true, runtimeRecovered: true, phase: 'reverted' }; } });
  return { calls, state, tools };
}

function fakeCtx(kernel, plan, extraTools = {}) {
  const created = [];
  return {
    created,
    disposers: [],
    logger: { warn() {} },
    effect(fn) { this.disposers.push(fn()); },
    agents: {
      create: async (options) => {
        created.push(options);
        return { agent: { id: options.sessionId }, dispose: async () => {} };
      },
    },
    tools: {
      get(name) {
        if (Object.hasOwn(extraTools, name)) return extraTools[name];
        if (name === plan.tool) return kernel.state.candidateVisible ? { execute: async (args) => ({ characters: args.text.length, lines: args.text.split('\n').length }) } : null;
        return kernel.tools.get(name) ?? null;
      },
    },
  };
}

async function waitForSignalAbort(signal) {
  await new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    let timer = null;
    const cleanup = () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    // Node 22 can resolve the event loop while only an AbortSignal.timeout()
    // timer remains; keep it alive with a bounded referenced fallback that is
    // cleared on abort. The assertion still depends on the real host signal.
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('bounded fallback expired before the host abort signal fired'));
    }, 15_000);
  });
}

async function waitForState(home, taskId, predicate, timeoutMs = 10_000) {
  const file = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (predicate(value)) return value;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (Date.now() >= deadline) {
      const latest = await fsp.readFile(file, 'utf8').catch(() => null);
      throw new Error(`state for ${taskId} did not reach the expected phase${latest ? `; latest: ${latest.slice(0, 1200)}` : ''}`);
    }
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

async function waitForCondition(predicate, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

async function waitForClaimRelease(home, taskId, timeoutMs = 5000) {
  const file = path.join(taskChannelPaths(home).claims, `${taskId}.lock`);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { await fsp.access(file); } catch { return; }
    if (Date.now() >= deadline) throw new Error(`claim for ${taskId} was not released`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

function harness(t, options = {}) {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel(options);
  const ctx = fakeCtx(kernel, plan, options.extraTools ?? {});
  const host = createDesktopTaskHost(ctx, {
    dshHome: home,
    scanIntervalMs: options.scanIntervalMs ?? 10,
    approvalPollMs: 10,
    approvalTimeoutMs: options.approvalTimeoutMs ?? 5000,
    toolTimeoutMs: 1000,
    settlePollMs: 1,
    settleSamples: 4,
    settleMaxPolls: 20,
  });
  stopHost(t, host);
  return { home, plan, kernel, ctx, host, channel: taskChannelPaths(home) };
}

test('teardown removes temp roots after later disposers rebuild them', async (t) => {
  const root = tempDir(t, 'temp-dir-order-');
  onTeardown(t, () => {
    fs.mkdirSync(path.join(root, 'rebuilt-by-disposer'), { recursive: true });
  });
  // The old rm-first/disposer-second order necessarily fails; LIFO teardown
  // necessarily removes the root after the disposer recreates it.
  t.after(async () => {
    assert.equal(fs.existsSync(root), false, 'temp root must be removed after disposers run');
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    assert.equal(fs.existsSync(root), false, 'temp root must stay absent after teardown settles');
  });
});

async function submit(home, plan, taskId = mintTaskId()) {
  const request = requestFor(taskId, plan.plan);
  const dir = taskChannelPaths(home).inbox;
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${taskId}.json`), `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600 });
  return taskId;
}

async function writeStableEvidenceAt(dataRoot, experimentId, overrides = {}) {
  await fsp.mkdir(path.join(dataRoot, 'archive', 'experiments'), { recursive: true });
  const evidence = {
    experimentId,
    runtimeRecovered: true,
    recoveryProof: { status: 'recovered' },
    gateEvidence: { gates: GATES },
    decision: { version: 1, kind: 'benefit', source: 'canary-passed', at: new Date().toISOString(), eligible: true },
    stableCommittedAt: new Date().toISOString(),
    publication: { sourceSha256: KERNEL_SOURCE_SHA256 },
    ...overrides,
  };
  await fsp.writeFile(path.join(dataRoot, 'archive', 'experiments', `${experimentId}.evidence.json`), JSON.stringify(evidence));
  return evidence;
}

async function writeStableEvidence(home, experimentId, overrides = {}) {
  return writeStableEvidenceAt(path.join(home, 'storages', 'evolution'), experimentId, overrides);
}

/** A complete shared publication record that passes validateSharedRecord. */
function sharedRecord(home, overrides = {}) {
  const dataRoot = path.join(home, 'storages', 'evolution');
  const id = overrides.id ?? DEFAULT_RECORD_ID;
  const pluginName = `dsh-${id}`;
  const moduleUrl = pathToFileURL(path.join(dataRoot, 'promoted', pluginName, 'lib', 'index.js')).href;
  return {
    schemaVersion: 1,
    id,
    experimentId: 'exp-desktop-task-1',
    pluginName,
    entry: 'lib/index.js',
    moduleUrl,
    sourceSha256: KERNEL_SOURCE_SHA256,
    manifestSha256: MANIFEST_SHA256,
    publisherProfile: 'desktop',
    approvedProfiles: ['acp'],
    stable: {
      committedAt: '2026-01-01T00:00:00.000Z',
      decision: 'benefit',
      canary: { startupVerified: true, healthObservationWindow: 2, observations: 2 },
    },
    requiredServices: [],
    serviceMembers: {},
    requiredCapabilities: ['fiberLifecycle', 'fiberAwait', 'include'],
    hostOnly: true,
    host: { dsh: '0.3.0', cordis: '4.1.2', include: '2.0.3', node: process.version },
    publishedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function writeSharedIndexAt(dataRoot, plugins, overrides = {}) {
  await fsp.mkdir(path.join(dataRoot, 'shared-plugins'), { recursive: true });
  await fsp.writeFile(path.join(dataRoot, 'shared-plugins', 'published.json'), JSON.stringify({
    schemaVersion: 1,
    kind: 'dsh-evolution-shared-plugins',
    updatedAt: '2026-01-01T00:00:00.000Z',
    plugins,
    ...overrides,
  }));
}

async function writeSharedIndex(home, plugins, overrides = {}) {
  return writeSharedIndexAt(path.join(home, 'storages', 'evolution'), plugins, overrides);
}

function factsWriter(home, options = {}) {
  const sourceSha256 = options.sourceSha256 ?? KERNEL_SOURCE_SHA256;
  const evidenceOverrides = options.evidence ?? {
    publication: { sourceSha256: options.evidenceSourceSha256 ?? sourceSha256 },
  };
  return {
    async write(experimentId) {
      await writeStableEvidence(home, experimentId, evidenceOverrides);
      if (options.index === 'skip') return;
      if (typeof options.indexPlugins === 'function') {
        await writeSharedIndex(home, options.indexPlugins(experimentId));
        return;
      }
      const record = sharedRecord(home, {
        experimentId,
        sourceSha256,
        approvedProfiles: options.approvedProfiles ?? ['acp'],
        ...(options.recordOverrides ?? {}),
      });
      await writeSharedIndex(home, [record]);
    },
  };
}

async function approveWhenWaiting(home, taskId, { sourceSha256 = null, targetProfiles = ['acp'] } = {}) {
  const state = await waitForState(home, taskId, (value) => value.phase === 'awaiting-owner-confirmation');
  const approval = {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId,
    experimentId: sourceSha256 === null ? state.experimentId : 'exp-desktop-task-1',
    sourceSha256: sourceSha256 ?? state.candidateSourceSha256,
    confirmation: true,
    confirmationText: 'Acceptance approval: promote the measured candidate.',
    targetProfiles,
    confirmedAt: new Date().toISOString(),
  };
  const dir = taskChannelPaths(home).approvals;
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${taskId}.json`), `${JSON.stringify(approval, null, 2)}\n`, { mode: 0o600 });
  return { state, approval };
}

test('an approval whose targetProfiles differ from the plan never promotes', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  plan.plan.requestedTargetProfiles = ['web'];
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId, { targetProfiles: ['acp'] }); // client default
  const state = await waitForState(home, taskId, (value) => value.phase === 'rejected' || value.phase === 'interrupted' || value.error !== null);
  assert.match(state.error?.code ?? '', /E_DESKTOP_APPROVAL_MISMATCH/);
  assert.equal(kernel.state.confirmedPromotions, 0);
  const confirmed = kernel.calls.filter((call) => call.name === 'evolution_promote' && call.args.confirmation === true);
  assert.equal(confirmed.length, 0);
  assert.deepEqual(state.requestedTargetProfiles, ['web']);
});

test('a task runs the real kernel sequence and reaches stable after a bound approval', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.experimentId, 'exp-desktop-task-1');
  assert.equal(state.candidateSourceSha256, candidateSourceDigest(plan.host));
  assert.equal(state.kernelSourceSha256, KERNEL_SOURCE_SHA256);
  assert.deepEqual(state.gates, GATES);
  assert.equal(state.publication.id, DEFAULT_RECORD_ID);
  assert.equal(state.publication.pluginName, `dsh-${DEFAULT_RECORD_ID}`);
  assert.equal(state.publication.status, 'published');
  assert.equal(state.publication.reason, null);
  assert.equal(state.publication.sourceSha256, KERNEL_SOURCE_SHA256);
  assert.deepEqual(state.publication.approvedProfiles, ['acp']);
  assert.equal(state.result.stable, true);
  assert.equal(state.result.summary, 'Desktop committed the promotion as stable and published it to ACP.');
  assert.equal(state.error, null);
  assert.equal(kernel.state.confirmedPromotions, 1);
  assert.equal(kernel.state.reverts, 0);
  const names = kernel.calls.map((call) => call.name);
  assert.equal(names[0], 'evolution_runtime_inspect');
  assert.ok(names.indexOf('evolution_propose') < names.indexOf('evolution_trial'));
  assert.ok(names.indexOf('evolution_trial') < names.indexOf('evolution_measure'));
  assert.ok(names.indexOf('evolution_measure') < names.indexOf('evolution_promote'));
  const confirmed = kernel.calls.filter((call) => call.name === 'evolution_promote' && call.args.confirmation === true);
  assert.deepEqual(confirmed[0].args.targetProfiles, ['acp']);
  assert.equal(confirmed[0].args.canaryWindow, plan.plan.verification.observations,
    'the requested observation floor is sent for tool-form tasks too; the kernel only raises it');
  assert.ok(kernel.calls.filter((call) => call.name === 'evolution_canary_observe').every((call) => call.args.startupVerified === true));
  const claimFile = path.join(taskChannelPaths(home).claims, `${taskId}.lock`);
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      await fsp.access(claimFile);
    } catch {
      break;
    }
    assert.ok(Date.now() < deadline, 'claim should be released after the task finished');
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
});

test('canary evidence records bounded sample digests instead of raw tool bodies', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const bodies = [
    'FIRST_SENTINEL_TOOL_BODY_6e21b7',
    'SECOND_SENTINEL_TOOL_BODY_9c04af',
  ];
  plan.plan.verification.samples.forEach((sample, index) => { sample.expected.body = bodies[index]; });
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan);
  const directGet = ctx.tools.get;
  ctx.tools.get = (name, agent) => {
    const tool = directGet(name, agent);
    if (name !== plan.tool || tool === null) return tool;
    const execute = tool.execute;
    return { execute: async (args) => ({ ...(await execute(args)), body: bodies[args.text === 'abc' ? 0 : 1] }) };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.error, null);
  const observations = kernel.calls.filter((call) => call.name === 'evolution_canary_observe');
  assert.ok(observations.length >= 2, 'the stable path still completes the canary window');
  for (const call of observations) {
    const { actualToolOutput } = call.args.evidence;
    assert.ok(Array.isArray(actualToolOutput));
    assert.equal(actualToolOutput.length, 2);
    for (const item of actualToolOutput) {
      assert.deepEqual(Object.keys(item).sort(), ['label', 'resultCharacters', 'resultSha256']);
      assert.match(item.resultSha256, /^[0-9a-f]{64}$/);
      assert.equal(typeof item.resultCharacters, 'number');
      assert.ok(item.resultCharacters > 0);
    }
    assert.notEqual(actualToolOutput[0].resultSha256, actualToolOutput[1].resultSha256, 'different tool results keep different digests');
    const serialized = JSON.stringify(call.args);
    assert.equal(serialized.includes(bodies[0]), false, 'no raw tool body may enter canary evidence');
    assert.equal(serialized.includes(bodies[1]), false, 'no raw tool body may enter canary evidence');
  }
});

test('a trial sample mismatch reports only bounded digests, never the tool body', async (t) => {
  const sentinel = 'S5_TRIAL_SAMPLE_SENTINEL_9a3f21';
  const { home, plan, host, ctx } = harness(t);
  const warnings = [];
  ctx.logger.warn = (message) => { warnings.push(String(message)); };
  plan.plan.verification.samples[0].expected = null;
  const directGet = ctx.tools.get;
  ctx.tools.get = (name, agent) => {
    const tool = directGet(name, agent);
    if (name !== plan.tool || tool === null) return tool;
    return { execute: async () => ({ body: sentinel, nested: { secret: sentinel } }) };
  };
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed' || value.phase === 'awaiting-owner-confirmation');
  assert.equal(state.phase, 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_SAMPLE_MISMATCH');
  assert.equal(JSON.stringify(state.error).includes(sentinel), false, 'the terminal state must not retain the tool body');
  assert.match(state.error.message, /resultSha256=/, 'the error reports a bounded digest');
  assert.match(state.error.message, /resultCharacters=/, 'the error reports a bounded length');
  assert.equal(state.error.message.includes('9a3f21'), false);
  const digest = crypto.createHash('sha256').update(losslessCanonicalText({ body: sentinel, nested: { secret: sentinel } })).digest('hex');
  assert.ok(state.error.message.includes(digest.slice(0, 16)), 'the actual digest is reported without the body');
  // The terminal state is published just before the logger warning is emitted.
  const deadline = Date.now() + 2000;
  while (warnings.length === 0 && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.ok(warnings.length > 0, 'the failure is diagnosed through the logger');
  assert.equal(warnings.some((message) => message.includes(sentinel)), false, 'logger warnings must not carry the tool body');
  assert.ok(warnings.some((message) => message.includes('resultSha256=')), 'the warning carries the bounded evidence');
});

test('the host forwards optional strategy and rootCause to evolution_propose unchanged', async (t) => {
  const { home, plan, kernel, host } = harness(t);
  plan.plan.proposal.strategy = 'fix:timeout-retry';
  plan.plan.proposal.rootCause = 'the retry counter resets before the observation is persisted';
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  await waitForState(home, taskId, (value) => value.phase === 'stable');

  const propose = kernel.calls.find((call) => call.name === 'evolution_propose');
  assert.ok(propose, 'evolution_propose was called');
  assert.equal(propose.args.strategy, 'fix:timeout-retry');
  assert.equal(propose.args.rootCause, 'the retry counter resets before the observation is persisted');
  assert.equal(propose.args.why, plan.plan.proposal.why);
  assert.equal(propose.args.target, plan.plan.proposal.target);
});

test('the host never synthesizes strategy or rootCause when the plan omits them', async (t) => {
  const { home, plan, kernel, host } = harness(t);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  await waitForState(home, taskId, (value) => value.phase === 'stable');

  const propose = kernel.calls.find((call) => call.name === 'evolution_propose');
  assert.ok(propose, 'evolution_propose was called');
  assert.deepEqual(Object.keys(propose.args).sort(), ['impactScope', 'successMetrics', 'target', 'why']);
  assert.equal(Object.hasOwn(propose.args, 'strategy'), false);
  assert.equal(Object.hasOwn(propose.args, 'rootCause'), false);
});

test('a promotion that leaves the owner gate is treated as a failure and reverted', async (t) => {
  const { home, plan, kernel, host } = harness(t, { behavior: 'no-gate' });
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_OWNER_GATE_MISSING');
  assert.equal(kernel.state.confirmedPromotions, 0);
  assert.equal(kernel.state.reverts, 1);
  assert.equal(state.revert.ok, true);
});

test('an approval bound to a different identity is rejected and the trial is reverted', async (t) => {
  const { home, plan, kernel, host } = harness(t);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId, { sourceSha256: 'a'.repeat(64) });
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_APPROVAL_MISMATCH');
  assert.equal(kernel.state.confirmedPromotions, 0);
  assert.equal(kernel.state.reverts, 1);
  // The approval evidence is preserved for inspection instead of being deleted.
  await fsp.access(path.join(taskChannelPaths(home).approvals, `${taskId}.json`));
});

test('a missing approval times out, leaves the trial reverted, and records no promotion', async (t) => {
  const { home, plan, kernel, host } = harness(t, { approvalTimeoutMs: 300 });
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_APPROVAL_TIMEOUT');
  assert.equal(kernel.state.confirmedPromotions, 0);
  assert.equal(kernel.state.reverts, 1);
});

test('the host recovery marks a leftover non-terminal task interrupted and never re-runs it', async (t) => {
  const home = temporary(t);
  const paths = taskChannelPaths(home);
  await fsp.mkdir(paths.state, { recursive: true });
  const taskId = mintTaskId();
  await fsp.writeFile(path.join(paths.state, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId,
    phase: 'awaiting-owner-confirmation',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    experimentId: 'exp-old',
    candidateSourceSha256: 'b'.repeat(64),
  }));
  const plan = planFor(taskId);
  const kernel = fakeKernel();
  const host = createDesktopTaskHost(fakeCtx(kernel, plan), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'interrupted');
  assert.equal(state.error.code, 'E_DESKTOP_HOST_LOST');
  assert.equal(kernel.calls.length, 0, 'recovery must not execute any tool');
  assert.equal(kernel.state.reverts, 0);
});

test('the host recovery adopts a durable stable commit instead of reporting interrupted', async (t) => {
  const home = temporary(t);
  const paths = taskChannelPaths(home);
  await fsp.mkdir(paths.state, { recursive: true });
  const taskId = mintTaskId();
  const experimentId = 'exp-recovered-stable';
  const state = {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId,
    phase: 'canary-observing',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    experimentId,
    candidateSourceSha256: 'c'.repeat(64),
    approval: { experimentId, targetProfiles: ['acp'] },
    host: { instanceId: 'dead-host', pid: 2 ** 30 },
  };
  await fsp.writeFile(path.join(paths.state, `${taskId}.json`), JSON.stringify(state));
  await writeStableEvidence(home, experimentId);
  await writeSharedIndex(home, [sharedRecord(home, { id: RECOVERED_RECORD_ID, experimentId })]);
  const kernel = fakeKernel();
  const host = createDesktopTaskHost(fakeCtx(kernel, planFor(taskId)), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  await host.start();
  const recovered = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(recovered.kernelSourceSha256, KERNEL_SOURCE_SHA256);
  assert.equal(recovered.publication.id, RECOVERED_RECORD_ID);
  assert.equal(recovered.publication.status, 'published');
  assert.equal(recovered.publication.reason, null);
  assert.deepEqual(recovered.publication.approvedProfiles, ['acp']);
  assert.equal(recovered.result.stable, true);
  assert.equal(recovered.result.summary, 'Desktop recovered the stable commit and confirmed publication to ACP.');
  assert.equal(recovered.error, null);
  assert.equal(kernel.calls.length, 0, 'a durable stable commit must not be re-executed');
  assert.equal(kernel.state.confirmedPromotions, 0);
  assert.equal(kernel.state.reverts, 0);
});

test('a canary sample regression uses the kernel rollback and does not call revert again', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  let candidateVisible = false;
  let promoted = false;
  let observations = 0;
  const calls = [];
  const tools = new Map();
  tools.set('evolution_runtime_inspect', { execute: async () => ({ components: [], services: [], events: [] }) });
  tools.set('evolution_propose', { execute: async () => ({ ok: true, experimentId: 'exp-canary-regression', phase: 'proposed' }) });
  tools.set('evolution_trial', { execute: async () => { candidateVisible = true; return { ok: true, phase: 'trial' }; } });
  tools.set('evolution_measure', { execute: async () => ({ ok: true, phase: 'measured', gates: GATES, decision: { kind: 'benefit', eligible: true } }) });
  tools.set('evolution_promote', { execute: async (args) => {
    if (args.confirmation === true) { promoted = true; return { ok: true, phase: 'canary-observing', ...publicCanaryObligationFromArgs(args) }; }
    return { ok: false, phase: 'awaiting-owner-confirmation', gates: GATES, decision: { kind: 'benefit', eligible: true } };
  } });
  tools.set('evolution_canary_observe', { execute: async (args) => {
    calls.push({ name: 'canary', args });
    observations += 1;
    if (args.metricRegression === true) return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
    return { ok: true, phase: 'canary-observing', stable: false };
  } });
  tools.set('evolution_revert', { execute: async () => { calls.push({ name: 'revert' }); return { ok: true, runtimeRecovered: true, phase: 'reverted' }; } });
  const ctx = {
    logger: { warn() {} },
    effect() {},
    agents: { create: async (options) => ({ agent: { id: options.sessionId }, dispose: async () => {} }) },
    tools: {
      get(name) {
        if (name === plan.tool) {
          if (!candidateVisible) return null;
          // The trial samples pass; the promoted plugin then returns a wrong
          // value so the canary observation proves a metric regression.
          return { execute: async (args) => (promoted ? { characters: 0, lines: 0 } : { characters: args.text.length, lines: args.text.split('\n').length }) };
        }
        return tools.get(name) ?? null;
      },
    },
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(failed.error.code, 'E_DESKTOP_CANARY_REGRESSION');
  assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
  assert.equal(calls.filter((call) => call.name === 'revert').length, 0, 'the kernel already rolled back');
  const regression = calls.filter((call) => call.name === 'canary' && call.args.metricRegression === true);
  assert.equal(regression.length, 1);
  assert.equal(regression[0].args.barrier.reached, true, 'the kernel refuses an unreached barrier before it can roll back');
});

test('a plan with one requested observation still waits for the kernel canary window', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  plan.plan.verification.observations = 1;
  const kernel = fakeKernel({ facts: factsWriter(home) });
  // The fake kernel reports stable only on the second observation.
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.result.stable, true);
  assert.equal(kernel.calls.filter((call) => call.name === 'evolution_canary_observe').length, 2);
});

test('disposing the host while awaiting approval attempts a bounded trial cleanup', async (t) => {
  const { home, plan, kernel, host } = harness(t);
  const taskId = await submit(home, plan);
  await host.start();
  await waitForState(home, taskId, (value) => value.phase === 'awaiting-owner-confirmation');
  await host.dispose();
  const state = await waitForState(home, taskId, (value) => value.phase === 'interrupted');
  assert.equal(state.error.code, 'E_DESKTOP_HOST_STOPPED');
  assert.equal(kernel.state.reverts, 1, 'a graceful stop must try to hand the runtime back');
});

test('the host executes tools through the official tools pipeline when the host provides it', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan);
  const pipelineCalls = [];
  // The production Desktop provides ctx.tools.execute; the host must use it so
  // argument validation, pre/post policy and guards run. This stub keeps the
  // same observable contract as the real batch executor.
  ctx.tools.execute = async (input) => {
    pipelineCalls.push(input.calls.map((call) => call.name));
    const results = [];
    for (const call of input.calls) {
      const tool = ctx.tools.get(call.name);
      const value = await tool.execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
      results.push({ callId: call.id, result: { isError: false, value } });
    }
    return { results, additionalContexts: [], concluded: false };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.phase, 'stable');
  assert.ok(pipelineCalls.some((names) => names.includes('evolution_runtime_inspect')), 'runtime inspection used the pipeline');
  assert.ok(pipelineCalls.some((names) => names.includes('evolution_trial')), 'trial used the pipeline');
  assert.ok(pipelineCalls.some((names) => names.includes(plan.tool)), 'candidate samples used the pipeline');
});

test('a PTC preset routes kernel calls through the official run_code transport', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan, {
    // The PTC executor exposes run_code as the only directly callable tool; the
    // host only needs the descriptor to exist, every call goes through the
    // pipeline stub below.
    run_code: { execute: async () => { throw new Error('run_code must be dispatched through the tools pipeline'); } },
  });
  const transportCalls = [];
  ctx.tools.execute = async (input) => {
    const results = [];
    for (const call of input.calls) {
      transportCalls.push(call.name);
      assert.equal(isVerificationCall({ agent: input.agent, callId: call.id }), true);
      if (call.name !== 'run_code') {
        // This is the exact refusal a PTC preset returns for a direct call.
        results.push({ callId: call.id, result: { isError: true, error: {
          message: `unknown tool "${call.name}": only \`run_code\` is callable directly — call \`${call.name}\` from inside a \`run_code\` program instead`,
          info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
        } } });
        continue;
      }
      const parsed = JSON.parse(call.arguments);
      const match = /const args = JSON\.parse\(("(?:[^"\\]|\\.)*")\);[\s\S]*?tools\[("(?:[^"\\]|\\.)*")\]\(args\)/.exec(parsed.code);
      assert.ok(match, 'the wrapper prepares arguments as JSON text and calls through the SDK');
      const name = JSON.parse(match[2]);
      // Parse the program's own JSON text, exactly as the executor does: an
      // object literal would silently drop an own `__proto__` data key.
      const args = JSON.parse(JSON.parse(match[1]));
      const tool = ctx.tools.get(name);
      assert.ok(tool, `the wrapper names a registered tool: ${name}`);
      assert.equal(isVerificationCall({ agent: input.agent, rootCallId: call.id, callId: 'nested' }), true);
      const value = await tool.execute(args, { agent: input.agent, signal: input.signal });
      results.push({ callId: call.id, result: { isError: false, value: { logs: [], result: { __dshEvolutionKernelValue: value } } } });
    }
    return { results, additionalContexts: [], concluded: false };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.phase, 'stable');
  assert.ok(transportCalls.includes('run_code'), 'the PTC transport was used');
  assert.ok(kernel.calls.some((call) => call.name === 'evolution_propose'), 'the kernel received the proposal through the wrapper');
  assert.ok(kernel.calls.some((call) => call.name === 'evolution_trial'), 'the kernel received the trial through the wrapper');
  assert.ok(kernel.calls.some((call) => call.name === 'evolution_measure'), 'the kernel received the measurement through the wrapper');
});

test('a 0.3.0-rc.2 PTC refusal routes kernel calls through the official run_code transport', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan, {
    run_code: { execute: async () => { throw new Error('run_code must be dispatched through the tools pipeline'); } },
  });
  const transportCalls = [];
  ctx.tools.execute = async (input) => {
    const results = [];
    for (const call of input.calls) {
      transportCalls.push(call.name);
      if (call.name !== 'run_code') {
        // Exact refusal projected by the 0.3.0-rc.2 PTC executor.
        results.push({ callId: call.id, result: { isError: true, error: {
          message: `Error: unknown tool "${call.name}"; tools you can call directly: run_code`,
          info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
        } } });
        continue;
      }
      const parsed = JSON.parse(call.arguments);
      const match = /const args = JSON\.parse\(("(?:[^"\\]|\\.)*")\);[\s\S]*?tools\[("(?:[^"\\]|\\.)*")\]\(args\)/.exec(parsed.code);
      assert.ok(match, 'the wrapper prepares arguments as JSON text and calls through the SDK');
      const name = JSON.parse(match[2]);
      const args = JSON.parse(JSON.parse(match[1]));
      const tool = ctx.tools.get(name);
      assert.ok(tool, `the wrapper names a registered tool: ${name}`);
      const logs = [];
      const inspect = (text) => { logs.push(String(text) + '\n'); };
      const tools = {
        [name]: async (callArgs) => {
          assert.equal(isVerificationCall({ agent: input.agent, rootCallId: call.id, callId: 'nested' }), true);
          return tool.execute(callArgs, { agent: input.agent, signal: input.signal });
        },
      };
      const run = new Function('tools', 'inspect', '"use strict"; return (async () => {\n' + parsed.code + '\n})()');
      await run(tools, inspect);
      // 0.3.0-rc.2 discards the completion and returns only { logs, sandbox }.
      results.push({ callId: call.id, result: { isError: false, value: { logs, sandbox: { mode: 'workspace-write', denied: false, enforcement: 'full' } } } });
    }
    return { results, additionalContexts: [], concluded: false };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.phase, 'stable');
  assert.ok(transportCalls.includes('run_code'), 'the PTC transport was used');
  assert.ok(kernel.calls.some((call) => call.name === 'evolution_propose'), 'the kernel received the proposal through the wrapper');
  assert.ok(kernel.calls.some((call) => call.name === 'evolution_trial'), 'the kernel received the trial through the wrapper');
  assert.ok(kernel.calls.some((call) => call.name === 'evolution_measure'), 'the kernel received the measurement through the wrapper');
});

test('a Chat-preset task with restricted plugin tools fails closed and never falls through to run_code', async (t) => {
  // DSH 0.3.0-rc.3 mounts the built-in chat preset with its own native root
  // allowing only web_search/web_fetch. The task host mounts the selected
  // preset on its Agent; when Evolution tools are filtered out there, it must
  // return the unavailable-tool error instead of trying another root or
  // wrapping the call in run_code, which Chat does not offer either.
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  // A workload plan makes the host mount the selected preset on its owner
  // Agent, so this exercises the real Chat preset path.
  plan.plan.verification.workload = {
    kind: 'workflow', id: 'chat-restricted', repetitions: 1,
    steps: [{ name: 'read', role: 'control', arguments: {}, expected: true }],
  };
  const kernel = fakeKernel();
  const ctx = fakeCtx(kernel, plan, {
    run_code: { execute: async () => { throw new Error('run_code must not be reached from a Chat task'); } },
  });
  const scoped = { preset: 'chat' };
  const pipelineCalls = [];
  ctx.tools.get = (name, agent) => {
    if (agent === scoped) return name === 'web_search' || name === 'web_fetch' ? { execute: async () => ({}) } : undefined;
    if (name === plan.tool) return kernel.state.candidateVisible ? { execute: async (args) => ({ characters: args.text.length, lines: args.text.split('\n').length }) } : null;
    return kernel.tools.get(name) ?? null;
  };
  ctx.tools.execute = async (input) => {
    for (const call of input.calls) pipelineCalls.push(call.name);
    return { results: input.calls.map((call) => ({ callId: call.id, result: { isError: true, error: {
      message: `unknown tool "${call.name}"`,
      info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
    } } })), additionalContexts: [], concluded: false };
  };
  ctx.get = (name) => name === 'agentPresets' ? {
    resolve: async () => ({ id: 'chat' }),
    mount: async (agentCtx, id) => { assert.equal(agentCtx, scoped); assert.equal(id, 'chat'); return { id }; },
  } : null;
  ctx.agents.create = async (options) => {
    assert.equal(options.meta.agentPreset, 'chat');
    await options.setup(scoped);
    return { agent: scoped, dispose: async () => {} };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TOOL_UNAVAILABLE');
  assert.deepEqual(pipelineCalls, [], 'the restricted preset is not bypassed through tools.execute or run_code');
  assert.equal(kernel.calls.length, 0);
});

test('a run_code transport failure is surfaced with the kernel error code', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  const ctx = fakeCtx(kernel, plan, { run_code: { execute: async () => ({}) } });
  ctx.tools.execute = async (input) => {
    const call = input.calls[0];
    if (call.name === 'run_code') {
      return { results: [{ callId: call.id, result: { isError: true, error: { code: 'E_EVOLUTION_INNER', message: 'inner kernel failure' } } }] };
    }
    return { results: [{ callId: call.id, result: { isError: true, error: {
      message: 'unknown tool "evolution_runtime_inspect": only `run_code` is callable directly — call `evolution_runtime_inspect` from inside a `run_code` program instead',
      info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
    } } }] };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_EVOLUTION_INNER');
});

test('a logs-only run_code result without a tagged record fails instead of being read as the tool value', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  const ctx = fakeCtx(kernel, plan, { run_code: { execute: async () => ({}) } });
  ctx.tools.execute = async (input) => {
    const call = input.calls[0];
    if (call.name === 'run_code') {
      return { results: [{ callId: call.id, result: { isError: false, value: { logs: ['unrelated output\n'], sandbox: { mode: 'workspace-write' } } } }] };
    }
    return { results: [{ callId: call.id, result: { isError: true, error: {
      message: 'unknown tool "evolution_runtime_inspect"; tools you can call directly: run_code',
      info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
    } } }] };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TOOL_RESULT');
});

test('a run_code result without the sentinel fails instead of being read as the tool value', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  const ctx = fakeCtx(kernel, plan, { run_code: { execute: async () => ({}) } });
  ctx.tools.execute = async (input) => {
    const call = input.calls[0];
    if (call.name === 'run_code') {
      return { results: [{ callId: call.id, result: { isError: false, value: { logs: [], result: { unrelated: true } } } }] };
    }
    return { results: [{ callId: call.id, result: { isError: true, error: {
      message: 'unknown tool "evolution_runtime_inspect": only `run_code` is callable directly — call `evolution_runtime_inspect` from inside a `run_code` program instead',
      info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
    } } }] };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TOOL_RESULT');
});

test('a non-PTC pipeline error keeps the original code and never retries through run_code', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  const ctx = fakeCtx(kernel, plan, { run_code: { execute: async () => ({}) } });
  let runCodeCalls = 0;
  ctx.tools.execute = async (input) => {
    const call = input.calls[0];
    if (call.name === 'run_code') runCodeCalls += 1;
    return { results: [{ callId: call.id, result: { isError: true, error: { code: 'E_DESKTOP_TOOL_FAILED', message: 'ordinary tool failure' } } }] };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TOOL_FAILED');
  assert.equal(runCodeCalls, 0);
});

test('an ordinary tool error that quotes the refusal phrase keeps its own path', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  const ctx = fakeCtx(kernel, plan, { run_code: { execute: async () => ({}) } });
  let runCodeCalls = 0;
  ctx.tools.execute = async (input) => {
    const call = input.calls[0];
    if (call.name === 'run_code') runCodeCalls += 1;
    // Same sentence, wrong tool name and no executor classification: a native
    // tool or policy error must not be mistaken for the PTC direct-call refusal.
    return { results: [{ callId: call.id, result: { isError: true, error: {
      code: 'E_QUOTED_POLICY',
      message: 'policy refused a different tool: only `run_code` is callable directly',
    } } }] };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_QUOTED_POLICY');
  assert.equal(runCodeCalls, 0);
});

test('an ordinary error quoting the complete refusal sentence for the same tool keeps its path', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  const ctx = fakeCtx(kernel, plan, { run_code: { execute: async () => ({}) } });
  let runCodeCalls = 0;
  ctx.tools.execute = async (input) => {
    const call = input.calls[0];
    if (call.name === 'run_code') runCodeCalls += 1;
    return { results: [{ callId: call.id, result: { isError: true, error: {
      code: 'E_QUOTED_POLICY',
      message: `policy quoted refusal: unknown tool "${call.name}"; tools you can call directly: run_code`,
    } } }] };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_QUOTED_POLICY');
  assert.equal(runCodeCalls, 0, 'a quoted sentence is never retried through run_code');
});

test('a proven-recovered promotion failure fails the task without wedging the queue', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ behavior: 'promotion-failed' });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed', 10_000);
  assert.equal(failed.error.code, 'E_DESKTOP_PROMOTION_FAILED');
  assert.equal(kernel.state.reverts, 0, 'revert cannot act on a trial the kernel already disposed');
  assert.notEqual(failed.cleanupPending, true, 'a proven recovery needs no cleanup retry');
  // The next request must still be schedulable: a stuck pendingCleanup silently
  // drops every later task for the lifetime of this host.
  const nextTaskId = await submit(home, plan, mintTaskId());
  const next = await waitForState(home, nextTaskId, (value) => value.phase !== undefined, 10_000);
  assert.notEqual(next.phase, 'promoting', 'the second task must actually start');
});

test('a failed promotion rollback terminalizes without claiming revert recovery or blocking the queue', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ behavior: 'promotion-rollback-failed' });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed', 10_000);
  assert.equal(failed.error.code, 'E_DESKTOP_PROMOTION_ROLLBACK_FAILED');
  assert.match(failed.error.message, /promotion-rollback-failed/);
  assert.equal(failed.revert.ok, false, 'a failed rollback must not be recorded as a successful revert');
  assert.equal(failed.revert.status, 'rollback-failed');
  assert.equal(kernel.state.reverts, 0, 'revert cannot act on a terminal promotion-failed record');
  assert.notEqual(failed.cleanupPending, true, 'no impossible pending cleanup may block the queue');
  const nextTaskId = await submit(home, plan, mintTaskId());
  const next = await waitForState(home, nextTaskId, (value) => value.phase !== undefined, 10_000);
  assert.notEqual(next.phase, 'promoting', 'the next task must actually start');
});

test('a refused pre-canary cleanup reverts instead of replaying the canary', async (t) => {
  // With a functional obligation the confirming task is `promoting` and carries
  // `canaryVerification`. A refused promotion must therefore take the ordinary
  // revert/retry path, not the replayable-canary early return that would leave
  // the target claim occupied for the rest of this host's session.
  const home = temporary(t);
  const plan = contextPlanFor();
  const kernel = fakeKernel();
  const readTool = { execute: async () => ({
    path: '/tmp/long.json', offset: 1,
    lines: [{ number: 1, text: kernel.state.candidateVisible ? 'FULL-LINE' : 'truncated' }], totalLines: 1,
  }) };
  kernel.tools.set('evolution_promote', {
    execute: async (args) => {
      if (args.confirmation !== true) {
        return { ok: false, experimentId: 'exp-desktop-task-1', phase: 'awaiting-owner-confirmation', gates: GATES, decision: { kind: 'benefit', eligible: true } };
      }
      // The ordinary receipt the registered tool publishes for a cleanup that
      // threw before the canary journal was written.
      return { ok: false, experimentId: 'exp-desktop-task-1', phase: 'revert-failed', reason: 'promotion-cleanup-failed', runtimeRecovered: false };
    },
  });
  const ctx = fakeCtx(kernel, plan, { read: readTool });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await writeTaskEvidence(home, taskId, plan.plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  await waitForState(home, taskId, (value) => value.phase === 'failed', 10_000);
  assert.ok(kernel.state.reverts >= 1, 'an unproven pre-canary cleanup must be retried with evolution_revert');
});

test('a transient revert failure keeps the owner and retries cleanup until it is proven', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  let revertAttempts = 0;
  // The first revert returns the kernel's "not proven" receipt; the interval
  // retry then succeeds. An unproven receipt must not release the owner.
  kernel.tools.set('evolution_revert', { execute: async () => {
    revertAttempts += 1;
    kernel.state.reverts += 1;
    if (revertAttempts === 1) return { ok: false, runtimeRecovered: false, phase: 'revert-failed' };
    return { ok: true, runtimeRecovered: true, phase: 'reverted' };
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  // A mismatched approval fails the task after the trial; the revert then fails once.
  await approveWhenWaiting(home, taskId, { sourceSha256: 'd'.repeat(64) });
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed', 10_000);
  assert.equal(failed.error.code, 'E_DESKTOP_APPROVAL_MISMATCH');
  assert.equal(revertAttempts >= 2, true, 'the host retried the failed cleanup');
  assert.equal(failed.revert.ok, true);
  assert.equal(failed.cleanupPending, false);
});

test('a canary sample that throws is routed through the kernel regression rollback', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  let candidateVisible = false;
  let promoted = false;
  const observations = [];
  const tools = new Map();
  tools.set('evolution_runtime_inspect', { execute: async () => ({ components: [], services: [], events: [] }) });
  tools.set('evolution_propose', { execute: async () => ({ ok: true, experimentId: 'exp-canary-throw', phase: 'proposed' }) });
  tools.set('evolution_trial', { execute: async () => { candidateVisible = true; return { ok: true, phase: 'trial' }; } });
  tools.set('evolution_measure', { execute: async () => ({ ok: true, phase: 'measured', gates: GATES, decision: { kind: 'benefit', eligible: true } }) });
  tools.set('evolution_promote', { execute: async (args) => {
    if (args.confirmation === true) { promoted = true; return { ok: true, phase: 'canary-observing', ...publicCanaryObligationFromArgs(args) }; }
    return { ok: false, phase: 'awaiting-owner-confirmation', gates: GATES, decision: { kind: 'benefit', eligible: true } };
  } });
  tools.set('evolution_canary_observe', { execute: async (args) => {
    observations.push(args);
    if (args.metricRegression === true) return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
    return { ok: true, phase: 'canary-observing', stable: false };
  } });
  tools.set('evolution_revert', { execute: async () => { throw new Error('revert must not run for a canary regression'); } });
  const ctx = {
    logger: { warn() {} },
    effect() {},
    agents: { create: async (options) => ({ agent: { id: options.sessionId }, dispose: async () => {} }) },
    tools: {
      get(name) {
        if (name === plan.tool) {
          if (!candidateVisible) return null;
          if (promoted) return { execute: async () => { throw new Error('promoted tool crashed'); } };
          return { execute: async (args) => ({ characters: args.text.length, lines: args.text.split('\n').length }) };
        }
        return tools.get(name) ?? null;
      },
    },
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(failed.error.code, 'E_DESKTOP_CANARY_REGRESSION');
  assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
  assert.equal(observations.filter((args) => args.metricRegression === true).length, 1);
});

test('a failed trial whose kernel record was already discarded does not block later tasks', async (t) => {
  const home = temporary(t);
  const first = planFor(mintTaskId());
  const second = planFor(mintTaskId());
  let candidate = null;
  const tools = new Map();
  tools.set('evolution_runtime_inspect', { execute: async () => ({ components: [], services: [], events: [] }) });
  tools.set('evolution_propose', { execute: async () => ({ ok: true, experimentId: 'exp-bad-candidate', phase: 'proposed' }) });
  tools.set('evolution_trial', { execute: async (args) => {
    if (args.composition?.name === first.plan.composition.name) throw new Error('invalid candidate code');
    candidate = args.composition?.name;
    return { ok: true, phase: 'trial' };
  } });
  tools.set('evolution_measure', { execute: async () => ({ ok: true, phase: 'measured', gates: GATES, decision: { kind: 'benefit', eligible: true } }) });
  tools.set('evolution_promote', { execute: async (args) => args.confirmation === true ? { ok: true, phase: 'canary-observing', ...publicCanaryObligationFromArgs(args) } : { ok: false, phase: 'awaiting-owner-confirmation', gates: GATES, decision: { kind: 'benefit', eligible: true } } });
  tools.set('evolution_canary_observe', { execute: async () => ({ ok: true, stable: true }) });
  tools.set('evolution_revert', { execute: async () => { throw new Error('experiment exp-bad-candidate is not known in this session'); } });
  const ctx = {
    logger: { warn() {} },
    effect() {},
    agents: { create: async (options) => ({ agent: { id: options.sessionId }, dispose: async () => {} }) },
    tools: {
      get(name) {
        if (name === first.tool || name === second.tool) {
          if (candidate !== name) return null;
          return { execute: async (args) => ({ characters: args.text.length, lines: args.text.split('\n').length }) };
        }
        return tools.get(name) ?? null;
      },
    },
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const firstId = await submit(home, first);
  await host.start();
  const firstState = await waitForState(home, firstId, (value) => value.phase === 'failed');
  assert.match(firstState.error.message, /invalid candidate code/);
  assert.deepEqual(firstState.revert, { ok: true, status: 'experiment-discarded' });
  const secondId = await submit(home, second);
  await approveWhenWaiting(home, secondId);
  const secondState = await waitForState(home, secondId, (value) => value.phase === 'stable');
  assert.equal(secondState.phase, 'stable');
});

test('an error after the durable stable commit adopts the stable outcome instead of reverting it', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  // The kernel commits stable and writes the durable sidecar, then the post
  // commit step fails (e.g. archive rendering). The host must treat that as a
  // stable outcome, not as a failed promotion to revert.
  kernel.tools.set('evolution_canary_observe', { execute: async () => {
    await factsWriter(home).write('exp-desktop-task-1');
    throw new Error('post-commit archive rendering failed');
  } });
  kernel.tools.set('evolution_revert', { execute: async () => { throw new Error('revert must not run for a durable stable commit'); } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.kernelSourceSha256, KERNEL_SOURCE_SHA256);
  assert.equal(state.publication.id, DEFAULT_RECORD_ID);
  assert.equal(state.publication.status, 'published');
  assert.equal(state.error, null);
});

test('a durable stable commit is adopted even when a stop signal is already set', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const taskId = mintTaskId();
  const state = {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId,
    phase: 'canary-observing',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    experimentId: 'exp-aborted-stable',
    candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-aborted-stable', targetProfiles: ['acp'] },
  };
  await factsWriter(home).write('exp-aborted-stable');
  const adopted = await host.internals.adoptDurableStable(state);
  assert.ok(adopted, 'durable stable must be adopted regardless of interruption state');
  assert.equal(adopted.phase, 'stable');
  assert.equal(adopted.error, null);
  assert.equal(adopted.publication.id, 'evolution-promoted-abc123abc123');
  assert.equal(adopted.publication.status, 'published');
  assert.equal(adopted.publication.reason, null);
});

test('a restarted host replays the functional check instead of stranding a canary', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const check = { tool: 'read', arguments: { path: '/tmp/replay-fixture' }, resultPath: ['value'], expected: { transformed: true } };
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:replay', impactScope: ['runtime'], successMetrics: ['m'], improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    composition: { name: 'replay', purpose: 'replay', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1, task: { id: 'replay-task', prompt: 'replay task', expect: 'ok', runs: 3 } },
    requestedTargetProfiles: ['acp'],
  };
  const observed = [];
  const kernel = fakeKernel();
  kernel.tools.set('evolution_canary_observe', {
    execute: async (args) => {
      observed.push(args);
      await factsWriter(home).write('exp-replay');
      return { stable: true };
    },
  });
  const ctx = fakeCtx(kernel, plan, {
    read: { execute: async () => ({ value: { transformed: true } }) },
  });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const kernelObligation = normalizeCanaryVerification({ ...check, observations: 1 });
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
  await fsp.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-replay', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-replay', targetProfiles: ['acp'] },
    canaryVerification: {
      kernel: kernelObligation,
      check, observations: 1,
    },
  }));

  const recovered = await host.internals.recoverPreviousTasks();
  assert.deepEqual(recovered, [taskId]);
  assert.equal(observed.length, 1, 'the replay sends one functional canary observation');
  assert.equal(observed[0].verificationKind, 'functional');
  assert.equal(observed[0].evidence.functionalCheck.bindingDigest, kernelObligation.bindingDigest);
  // The kernel binds canary observations to the promotion owner, so the replay
  // must reuse the ORIGINAL task-owner Agent identity.
  assert.ok(ctx.created.some((options) => options.sessionId === `desktop-task-${taskId}`),
    `replay must resume the owner agent, got ${JSON.stringify(ctx.created.map((o) => o.sessionId))}`);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.error, null);
});

test('a crash after the kernel write but before the canary state write is replayable', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const check = { tool: 'read', arguments: { path: '/tmp/crash-window' }, resultPath: ['value'], expected: { ok: true } };
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:crash', impactScope: ['runtime'], successMetrics: ['m'], improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    composition: { name: 'crash', purpose: 'crash', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1, task: { id: 'replay-task', prompt: 'replay task', expect: 'ok', runs: 3 } },
    requestedTargetProfiles: ['acp'],
  };
  const observed = [];
  const kernel = fakeKernel();
  kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
    observed.push(args);
    await factsWriter(home).write('exp-crash-window');
    return { stable: true };
  } });
  const ctx = fakeCtx(kernel, plan, { read: { execute: async () => ({ value: { ok: true } }) } });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
  await fsp.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'promoting', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-crash-window', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-crash-window', targetProfiles: ['acp'] },
    canaryVerification: {
      kernel: normalizeCanaryVerification({ ...check, observations: 1 }),
      check, observations: 1,
    },
  }));

  assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
  assert.equal(observed.length, 1, 'the persisted descriptor survives the crash window');
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.error, null);
});

test('a failed canary replay is submitted as a kernel regression before the task ends', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const check = { tool: 'read', arguments: { path: '/tmp/replay-fail' }, resultPath: ['value'], expected: { ok: true } };
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:replay-fail', impactScope: ['runtime'], successMetrics: ['m'], improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    composition: { name: 'replay-fail', purpose: 'replay-fail', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1, task: { id: 'replay-task', prompt: 'replay task', expect: 'ok', runs: 3 } },
    requestedTargetProfiles: ['acp'],
  };
  const observed = [];
  const kernel = fakeKernel();
  kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
    observed.push(args);
    return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
  } });
  const ctx = fakeCtx(kernel, plan, { read: { execute: async () => ({ value: { ok: false } }) } });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
  await fsp.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-replay-fail', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-replay-fail' },
    canaryVerification: { kernel: normalizeCanaryVerification({ ...check, observations: 1 }), check, observations: 1 },
  }));

  await host.internals.recoverPreviousTasks();
  assert.equal(observed.length, 1, 'the failed check is committed through the kernel, not dropped locally');
  assert.equal(observed[0].metricRegression, true);
  assert.equal(observed[0].startupVerified, false);
  assert.equal(observed[0].verificationKind, 'functional');
  const state = await waitForState(home, taskId, (value) => value.phase === 'interrupted');
  assert.equal(state.error?.code, 'E_DESKTOP_HOST_LOST', 'the terminal task state is still the recovery boundary');
});

test('an unproven canary rollback keeps the task replayable for the next start', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const check = { tool: 'read', arguments: { path: '/tmp/replay-timeout' }, resultPath: ['value'], expected: { ok: true } };
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:replay-timeout', impactScope: ['runtime'], successMetrics: ['m'], improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    composition: { name: 'replay-timeout', purpose: 'replay-timeout', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1, task: { id: 'replay-task', prompt: 'replay task', expect: 'ok', runs: 3 } },
    requestedTargetProfiles: ['acp'],
  };
  const kernel = fakeKernel();
  // The submission itself fails: no kernel receipt proves a rollback.
  kernel.tools.set('evolution_canary_observe', { execute: async () => { throw new Error('submission timed out'); } });
  const ctx = fakeCtx(kernel, plan, { read: { execute: async () => ({ value: { ok: false } }) } });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
  const stateFile = path.join(channel.state, `${taskId}.json`);
  await fsp.writeFile(stateFile, JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-replay-timeout', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-replay-timeout' },
    canaryVerification: { kernel: normalizeCanaryVerification({ ...check, observations: 1 }), check, observations: 1 },
  }));

  await host.internals.recoverPreviousTasks();
  const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
  assert.equal(state.phase, 'canary-observing', 'an unproven rollback must not close the reusable replay state');
});

test('a definitively missing canary journal does not loop on every restart', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const check = { tool: 'read', arguments: { path: '/tmp/no-journal' }, resultPath: ['value'], expected: { ok: true } };
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:no-journal', impactScope: ['runtime'], successMetrics: ['m'], improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    composition: { name: 'no-journal', purpose: 'no-journal', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1, task: { id: 'replay-task', prompt: 'replay task', expect: 'ok', runs: 3 } },
    requestedTargetProfiles: ['acp'],
  };
  const kernel = fakeKernel();
  kernel.tools.set('evolution_canary_observe', {
    execute: async () => { throw new Error('experiment exp no journal has no live promotion journal; refusing to resume'); },
  });
  const ctx = fakeCtx(kernel, plan, { read: { execute: async () => ({ value: { ok: true } }) } });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
  const stateFile = path.join(channel.state, `${taskId}.json`);
  await fsp.writeFile(stateFile, JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'promoting', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-no-journal', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-no-journal' },
    canaryVerification: { kernel: normalizeCanaryVerification({ ...check, observations: 1 }), check, observations: 1 },
  }));

  await host.internals.recoverPreviousTasks();
  const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
  assert.equal(state.phase, 'interrupted', 'a missing journal is definitive: retrying forever would wedge the queue');
});

test('a failed functional replay with a missing journal does not loop', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const check = { tool: 'read', arguments: { path: '/tmp/no-journal-failed-check' }, resultPath: ['value'], expected: { ok: true } };
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:no-journal-failed', impactScope: ['runtime'], successMetrics: ['m'], improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    composition: { name: 'no-journal-failed', purpose: 'no-journal-failed', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1, task: { id: 'replay-task', prompt: 'replay task', expect: 'ok', runs: 3 } },
    requestedTargetProfiles: ['acp'],
  };
  const kernel = fakeKernel();
  kernel.tools.set('evolution_canary_observe', {
    execute: async () => { throw new Error('canary journal is missing for exp; refusing to advance the canary state machine'); },
  });
  const ctx = fakeCtx(kernel, plan, { read: { execute: async () => ({ value: { ok: false } }) } });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
  const stateFile = path.join(channel.state, `${taskId}.json`);
  await fsp.writeFile(stateFile, JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'promoting', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-no-journal-failed', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-no-journal-failed' },
    canaryVerification: { kernel: normalizeCanaryVerification({ ...check, observations: 1 }), check, observations: 1 },
  }));

  await host.internals.recoverPreviousTasks();
  const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
  assert.equal(state.phase, 'interrupted', 'the failed-check branch must also honor a definitive missing-journal receipt');
});

test('a matching replay whose observation submission times out stays replayable', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const check = { tool: 'read', arguments: { path: '/tmp/replay-timeout-after-match' }, resultPath: ['value'], expected: { ok: true } };
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:replay-timeout-match', impactScope: ['runtime'], successMetrics: ['m'], improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    composition: { name: 'replay-timeout-match', purpose: 'replay-timeout-match', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1, task: { id: 'replay-task', prompt: 'replay task', expect: 'ok', runs: 3 } },
    requestedTargetProfiles: ['acp'],
  };
  const kernel = fakeKernel();
  kernel.tools.set('evolution_canary_observe', { execute: async () => { throw new Error('submission timed out'); } });
  const ctx = fakeCtx(kernel, plan, { read: { execute: async () => ({ value: { ok: true } }) } });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
  const stateFile = path.join(channel.state, `${taskId}.json`);
  await fsp.writeFile(stateFile, JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-replay-timeout-match', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-replay-timeout-match' },
    canaryVerification: { kernel: normalizeCanaryVerification({ ...check, observations: 1 }), check, observations: 1 },
  }));

  await host.internals.recoverPreviousTasks();
  const state = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
  assert.equal(state.phase, 'canary-observing',
    'the kernel never confirmed the observation, so the next start must be able to retry');
});

test('unverifiable or incomplete restarted canary obligations stay replayable instead of interrupted', async (t) => {
  for (const mode of ['missing-binding', 'missing-approval', 'corrupt-descriptor', 'observations-mismatch', 'replay-incomplete']) {
    for (const phase of ['canary-observing', 'promoting']) {
      const home = temporary(t);
      const plan = planFor(mintTaskId());
      const taskId = mintTaskId();
      const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
      assert.ok(normalized && normalized.kind === 'candidate-samples');
      const kernel = fakeKernel();
      kernel.state.candidateVisible = true;
      if (mode === 'replay-incomplete') {
        kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
          kernel.calls.push({ name: 'evolution_canary_observe', args });
          return { ok: true, phase: 'canary-observing', stable: false };
        } });
      }
      const ctx = candidateCtx(kernel, plan, []);
      const warnings = [];
      ctx.logger.warn = (message) => { warnings.push(String(message)); };
      const channel = taskChannelPaths(home);
      await fsp.mkdir(channel.inbox, { recursive: true });
      await fsp.mkdir(channel.state, { recursive: true });
      await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan.plan)));
      const canaryVerification = {
        kernel: { kind: 'candidate-samples', targetTool: normalized.targetTool, bindingDigest: normalized.bindingDigest, requiredObservations: 2 },
        samples: normalized.descriptor,
        observations: 2,
      };
      if (mode === 'missing-binding') delete canaryVerification.kernel.bindingDigest;
      if (mode === 'corrupt-descriptor') canaryVerification.samples = { ...normalized.descriptor, samples: normalized.descriptor.samples.slice(0, 1) };
      if (mode === 'observations-mismatch') canaryVerification.observations = 1;
      const stateFile = path.join(channel.state, `${taskId}.json`);
      await fsp.writeFile(stateFile, JSON.stringify({
        schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
        phase, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        experimentId: 'exp-unverifiable', candidateSourceSha256: 'e'.repeat(64),
        ...(mode === 'missing-approval' ? {} : { approval: { experimentId: 'exp-unverifiable', targetProfiles: ['acp'] } }),
        canaryVerification,
      }));
      const before = await fsp.readFile(stateFile);
      const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
      stopHost(t, host);
      assert.deepEqual(await host.internals.recoverPreviousTasks(), [], `${mode}/${phase}: the task is not finalized`);
      const after = await fsp.readFile(stateFile);
      const state = JSON.parse(after.toString('utf8'));
      assert.equal(state.phase, phase, `${mode}/${phase}: the replayable phase is preserved`);
      assert.equal(state.error ?? null, null, `${mode}/${phase}: no terminal host-lost error is written`);
      assert.notEqual(state.error?.code, 'E_DESKTOP_HOST_LOST', `${mode}/${phase}: no host-lost taxonomy is written`);
      const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
      if (mode === 'replay-incomplete') {
        assert.ok(observations.length > 0, `${phase}: the replay attempts observations up to its ceiling`);
      } else {
        assert.deepEqual(after, before, `${mode}/${phase}: the blocked state file is left unchanged`);
        assert.equal(observations.length, 0, `${mode}/${phase}: no observation is submitted from unverified evidence`);
      }
      assert.ok(warnings.some((message) => message.includes('could not replay the canary verification')),
        `${mode}/${phase}: the blocking reason is reported through the logger`);
    }
  }
});

test('a runtime-busy trial refusal finalizes the task and releases the queue', async (t) => {
  const home = temporary(t);
  const first = planFor(mintTaskId());
  const second = planFor(mintTaskId());
  let candidate = null;
  const tools = new Map();
  tools.set('evolution_runtime_inspect', { execute: async () => ({ components: [], services: [], events: [] }) });
  tools.set('evolution_propose', { execute: async () => ({ ok: true, experimentId: 'exp-runtime-busy', phase: 'proposed' }) });
  tools.set('evolution_trial', { execute: async (args) => {
    if (args.composition?.name === first.plan.composition.name) {
      const error = new Error('Evolution runtime is busy with another trial');
      error.code = 'E_EVOLUTION_RUNTIME_BUSY';
      throw error;
    }
    candidate = args.composition?.name;
    return { ok: true, phase: 'trial' };
  } });
  tools.set('evolution_measure', { execute: async () => ({ ok: true, phase: 'measured', gates: GATES, decision: { kind: 'benefit', eligible: true } }) });
  tools.set('evolution_promote', { execute: async (args) => args.confirmation === true ? { ok: true, phase: 'canary-observing', ...publicCanaryObligationFromArgs(args) } : { ok: false, phase: 'awaiting-owner-confirmation', gates: GATES, decision: { kind: 'benefit', eligible: true } } });
  tools.set('evolution_canary_observe', { execute: async () => ({ ok: true, stable: true }) });
  tools.set('evolution_revert', { execute: async () => { throw new Error('experiment exp-runtime-busy is proposed; Revert requires a Trial'); } });
  const ctx = {
    logger: { warn() {} },
    effect() {},
    agents: { create: async (options) => ({ agent: { id: options.sessionId }, dispose: async () => {} }) },
    tools: {
      get(name) {
        if (name === first.tool || name === second.tool) {
          if (candidate !== name) return null;
          return { execute: async (args) => ({ characters: args.text.length, lines: args.text.split('\n').length }) };
        }
        return tools.get(name) ?? null;
      },
    },
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const firstId = await submit(home, first);
  await host.start();
  const failed = await waitForState(home, firstId, (value) => value.phase === 'failed');
  assert.equal(failed.error.code, 'E_EVOLUTION_RUNTIME_BUSY');
  assert.deepEqual(failed.revert, { ok: true, status: 'experiment-discarded' });
  const secondId = await submit(home, second);
  await approveWhenWaiting(home, secondId);
  const stable = await waitForState(home, secondId, (value) => value.phase === 'stable');
  assert.equal(stable.phase, 'stable');
});

test('a canary-observing observation failure stays replayable and never retries generic revert', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  let canaryCalls = 0;
  let failedOnce = false;
  const baseObserve = kernel.tools.get('evolution_canary_observe').execute;
  kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
    canaryCalls += 1;
    if (canaryCalls === 1) {
      failedOnce = true;
      throw new Error('canary observation storage failed');
    }
    return baseObserve(args);
  } });
  const revertCalls = [];
  kernel.tools.set('evolution_revert', { execute: async (args) => {
    revertCalls.push(args);
    kernel.state.reverts += 1;
    throw new Error('experiment exp-desktop-task-1 is canary-observing; Revert requires a Trial');
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  await waitForCondition(() => failedOnce, 'the first canary observation was never attempted');
  await waitForClaimRelease(home, taskId);
  const state = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
  assert.equal(state.phase, 'canary-observing');
  assert.notEqual(state.cleanupPending, true);
  assert.equal(revertCalls.length, 0, 'a canary-observing task must not enter generic revert retry');
  assert.equal(kernel.state.reverts, 0);
});

test('dispose() must wait for an interval cleanup retry that is still in flight', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  let revertCalls = 0;
  let releaseRetry;
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  t.after(() => releaseRetry());
  kernel.tools.set('evolution_revert', { execute: async () => {
    revertCalls += 1;
    kernel.state.reverts += 1;
    if (revertCalls === 1) return { ok: false, runtimeRecovered: false, phase: 'revert-failed' };
    if (revertCalls === 2) {
      await retryGate;
      return { ok: true, runtimeRecovered: true, phase: 'reverted' };
    }
    return { ok: true, runtimeRecovered: true, phase: 'reverted' };
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId, { sourceSha256: 'd'.repeat(64) });
  await waitForState(home, taskId, (value) => value.phase === 'awaiting-owner-confirmation' && value.cleanupPending === true);
  await waitForCondition(() => revertCalls >= 2, 'the interval cleanup retry must reach the gated revert');
  assert.equal(revertCalls >= 2, true, 'the interval cleanup retry must reach the gated revert');

  const revertsBeforeDispose = kernel.state.reverts;
  const disposing = host.dispose();
  let settled = false;
  disposing.then(() => { settled = true; });
  let waitFailure = null;
  try {
    await new Promise((resolve) => { setTimeout(resolve, 250); });
    assert.equal(settled, false, 'dispose() must not return while the cleanup retry is in flight');
  } catch (error) {
    waitFailure = error;
  } finally {
    releaseRetry();
  }
  await disposing;
  if (waitFailure !== null) throw waitFailure;

  const statePath = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  const bytes = fs.readFileSync(statePath, 'utf8');
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.equal(fs.readFileSync(statePath, 'utf8'), bytes, 'no channel write may happen after dispose() returned');
  assert.equal(revertCalls >= 2, true, 'the retry must have run — otherwise the test proves nothing');
  // Waiting is only half the contract: the proof the retry obtained has to
  // land. A host that refuses the in-flight write instead (by closing earlier)
  // leaves the bytes unchanged above too, and throws the recovery proof away.
  const durable = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(durable.cleanupPending, false, 'the settled retry must clear the durable cleanup marker');
  assert.deepEqual(durable.revert, { ok: true, status: 'reverted' }, 'the settled retry must persist the recovery it proved');
  // Settling first is what lets the single shutdown cleanup be skipped. Running
  // that cleanup before the wait instead spends a second revert on the same
  // experiment and can overwrite the proof the retry just recorded.
  assert.equal(kernel.state.reverts, revertsBeforeDispose,
    'a settled retry must let the single shutdown cleanup be skipped');
});

test('a cleanup retry that outlives the shutdown bound cannot write after the host closed', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  let revertCalls = 0;
  let releaseRetry;
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  t.after(() => releaseRetry());
  // The retry never settles within the bound, so shutdown has to give up on it.
  kernel.tools.set('evolution_revert', { execute: async () => {
    revertCalls += 1;
    kernel.state.reverts += 1;
    if (revertCalls === 1) return { ok: false, runtimeRecovered: false, phase: 'revert-failed' };
    if (revertCalls === 2) {
      await retryGate;
      return { ok: true, runtimeRecovered: true, phase: 'reverted' };
    }
    throw new Error('revert unavailable during shutdown');
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, {
    dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000,
    settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20, shutdownCleanupWaitMs: 50,
  });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId, { sourceSha256: 'd'.repeat(64) });
  await waitForState(home, taskId, (value) => value.phase === 'awaiting-owner-confirmation' && value.cleanupPending === true);
  await waitForCondition(() => revertCalls >= 2, 'the interval cleanup retry must reach the gated revert');
  assert.equal(revertCalls >= 2, true, 'the interval cleanup retry must reach the gated revert');

  // The bound must actually bound: shutdown returns on its own, without waiting
  // for the stuck retry and without waiting for its 15s tool timeout.
  const startedAt = Date.now();
  await host.dispose();
  assert.ok(Date.now() - startedAt < 5000, 'dispose() must return once the shutdown bound expires');

  const statePath = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  const settledBytes = fs.readFileSync(statePath, 'utf8');
  const settled = JSON.parse(settledBytes);
  // Giving up on the retry is not a recovery: the phase stays non-terminal and
  // the single shutdown attempt is recorded as failed. Never report the task as
  // cleaned up here.
  assert.equal(settled.phase, 'awaiting-owner-confirmation', 'an unsettled retry must not be recorded as a finished cleanup');
  assert.equal(settled.cleanupPending, false);
  assert.deepEqual(settled.revert, { ok: false, status: 'shutdown-cleanup-failed' });

  // The late retry keeps running; every write it attempts must be refused, so
  // the durable state cannot change after dispose() returned.
  releaseRetry();
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  assert.equal(fs.readFileSync(statePath, 'utf8'), settledBytes, 'a late retry must not write after the host closed');
});

test('a host that shut down refuses writes from a start() that resumed after disposal', async (t) => {
  const home = temporary(t);
  const channel = taskChannelPaths(home);
  const taskId = mintTaskId();
  const timestamp = new Date().toISOString();
  const leftover = transitionTaskState(createTaskState({
    taskId,
    now: timestamp,
    host: { instanceId: 'previous-host', pid: 2 ** 30 },
  }), 'running', { startedAt: timestamp }, timestamp);
  await fsp.mkdir(channel.state, { recursive: true });
  const statePath = path.join(channel.state, `${taskId}.json`);
  const originalBytes = `${JSON.stringify(leftover, null, 2)}\n`;
  await fsp.writeFile(statePath, originalBytes);

  let releaseLoader;
  let markLoaderEntered;
  const loaderGate = new Promise((resolve) => { releaseLoader = resolve; });
  const loaderEntered = new Promise((resolve) => { markLoaderEntered = resolve; });
  t.after(() => releaseLoader());
  const ctx = fakeCtx(fakeKernel(), planFor(taskId));
  ctx.get = (name) => name === 'loader' ? {
    await: async () => {
      markLoaderEntered();
      await loaderGate;
    },
  } : null;
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);

  const starting = host.start();
  await loaderEntered;
  await host.dispose();
  releaseLoader();
  await starting;

  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).phase, 'running',
    'a start resumed after disposal must not mark the leftover task interrupted');
  assert.equal(fs.readFileSync(statePath, 'utf8'), originalBytes);
  await fsp.rm(channel.claims, { recursive: true, force: true });
  await assert.rejects(
    host.internals.claim(taskId, path.join(channel.inbox, `${taskId}.json`)),
    { code: 'E_DESKTOP_HOST_CLOSED' },
  );
  assert.equal(fs.existsSync(channel.claims), false, 'a refused claim must not recreate the claims directory');
});

test('a rolled-back revert refusal on a pre-canary failure is treated as proven cleanup', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  let revertCalls = 0;
  // The kernel already committed the rollback, then its archive write threw.
  // The record is `rolled-back`; revert refuses that terminal state. That
  // refusal proves the runtime is free.
  kernel.tools.set('evolution_revert', { execute: async () => {
    revertCalls += 1;
    kernel.state.reverts += 1;
    throw new Error('experiment exp-desktop-task-1 is rolled-back; Revert requires a Trial');
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId, { sourceSha256: 'd'.repeat(64) });
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed', 10_000);
  assert.equal(failed.error.code, 'E_DESKTOP_APPROVAL_MISMATCH');
  assert.equal(revertCalls, 1);
  assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
  assert.notEqual(failed.cleanupPending, true);
});

test('a kernel rollback whose archive write failed is treated as proven cleanup', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  let canaryCalls = 0;
  // The kernel committed the canary regression rollback, then its archive write
  // threw during the live observation. A later recovery observation sees the
  // rolled-back record and refuses to advance it; that refusal is proof the
  // runtime is free and the task must close instead of replaying forever.
  kernel.tools.set('evolution_canary_observe', { execute: async () => {
    canaryCalls += 1;
    if (canaryCalls === 1) throw new Error('promotion archive write failed');
    throw new Error('experiment exp-desktop-task-1 is rolled-back; canary observation requires canary-observing state');
  } });
  const revertCalls = [];
  kernel.tools.set('evolution_revert', { execute: async (args) => {
    revertCalls.push(args);
    kernel.state.reverts += 1;
    throw new Error('revert must not run for a rolled-back canary');
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  await waitForCondition(() => canaryCalls >= 1, 'the live canary observation was never attempted');
  await waitForClaimRelease(home, taskId);
  const pending = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
  assert.equal(pending.phase, 'canary-observing', 'an unproven archive failure stays replayable');
  assert.notEqual(pending.cleanupPending, true);
  assert.equal(revertCalls.length, 0);
  await host.dispose();

  const restarted = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, restarted);
  assert.deepEqual(await restarted.internals.recoverPreviousTasks(), [taskId]);
  const settled = await waitForState(home, taskId, (value) => value.phase === 'interrupted');
  assert.equal(settled.error.code, 'E_DESKTOP_HOST_LOST');
  assert.deepEqual(settled.revert, { ok: true, status: 'last-known-good' });
  assert.equal(canaryCalls, 2, 'the rolled-back refusal ends recovery instead of looping');
  assert.equal(revertCalls.length, 0);
  assert.equal(kernel.state.reverts, 0);
});

test('a trial candidate error containing is rolled-back is not a kernel rollback proof', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  const ctx = fakeCtx(kernel, plan);
  const originalGet = ctx.tools.get.bind(ctx.tools);
  ctx.tools.get = (name) => {
    if (name !== plan.tool) return originalGet(name);
    if (!kernel.state.candidateVisible) return null;
    return { execute: async () => { throw new Error('candidate cache is rolled-back'); } };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.match(failed.error.message, /candidate cache is rolled-back/);
  assert.equal(kernel.state.reverts, 1, 'the ordinary Trial failure path still reverts');
  assert.deepEqual(failed.revert, { ok: true, status: 'reverted' });
  assert.notEqual(failed.cleanupPending, true);
  assert.equal(kernel.calls.filter((row) => row.name === 'evolution_canary_observe').length, 0,
    'the Trial failure never reaches canary observation');
});

test('a restarted canary observation refusal with a revert-failed state stays replayable without a rollback proof', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const taskId = mintTaskId();
  const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
  assert.ok(normalized && normalized.kind === 'candidate-samples');
  const kernel = fakeKernel();
  kernel.state.candidateVisible = true;
  kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
    kernel.calls.push({ name: 'evolution_canary_observe', args });
    throw new Error('experiment exp-desktop-task-1 is revert-failed; canary observation requires canary-observing state');
  } });
  const ctx = fakeCtx(kernel, plan);
  await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
    kernel: { kind: 'candidate-samples', targetTool: normalized.targetTool, bindingDigest: normalized.bindingDigest, requiredObservations: 2 },
    samples: normalized.descriptor,
    observations: 2,
  });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  assert.deepEqual(await host.internals.recoverPreviousTasks(), []);
  const state = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
  assert.equal(state.phase, 'canary-observing');
  assert.equal(state.error ?? null, null);
  assert.equal(state.revert ?? null, null, 'a non-rolled-back kernel state must not record last-known-good');
  assert.notEqual(state.cleanupPending, true);
  assert.equal(kernel.calls.filter((row) => row.name === 'evolution_revert').length, 0);
});

test('a restarted canary observation stable refusal adopts durable stable evidence or stays replayable', async (t) => {
  for (const withEvidence of [true, false]) {
    const home = temporary(t);
    const plan = planFor(mintTaskId());
    const taskId = mintTaskId();
    const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
    assert.ok(normalized && normalized.kind === 'candidate-samples');
    const kernel = fakeKernel();
    kernel.state.candidateVisible = true;
    kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
      kernel.calls.push({ name: 'evolution_canary_observe', args });
      if (withEvidence) {
        await writeStableEvidence(home, 'exp-desktop-task-1');
        await writeSharedIndex(home, [sharedRecord(home)]);
      }
      throw new Error('experiment exp-desktop-task-1 is stable; canary observation requires canary-observing state');
    } });
    const ctx = fakeCtx(kernel, plan);
    await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
      kernel: { kind: 'candidate-samples', targetTool: normalized.targetTool, bindingDigest: normalized.bindingDigest, requiredObservations: 2 },
      samples: normalized.descriptor,
      observations: 2,
    });
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    if (withEvidence) {
      assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
      const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
      assert.equal(stable.error, null);
      assert.equal(stable.publication.status, 'published');
    } else {
      assert.deepEqual(await host.internals.recoverPreviousTasks(), []);
      const state = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
      assert.equal(state.phase, 'canary-observing', 'without durable evidence the stable refusal stays replayable');
      assert.equal(state.error ?? null, null);
      assert.equal(state.revert ?? null, null);
    }
  }
});

test('a restarted canary observation with a journal awaiting cleanup records the proved rollback', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const taskId = mintTaskId();
  const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
  assert.ok(normalized && normalized.kind === 'candidate-samples');
  const kernel = fakeKernel();
  kernel.state.candidateVisible = true;
  kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
    kernel.calls.push({ name: 'evolution_canary_observe', args });
    throw new Error('Evolution canary exp-desktop-task-1 already rolled back; its journal is awaiting cleanup after a crash; restart the entry');
  } });
  const ctx = fakeCtx(kernel, plan);
  await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
    kernel: { kind: 'candidate-samples', targetTool: normalized.targetTool, bindingDigest: normalized.bindingDigest, requiredObservations: 2 },
    samples: normalized.descriptor,
    observations: 2,
  });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
  const state = await waitForState(home, taskId, (value) => value.phase === 'interrupted');
  assert.equal(state.error.code, 'E_DESKTOP_HOST_LOST');
  assert.deepEqual(state.revert, { ok: true, status: 'last-known-good' });
  assert.equal(kernel.calls.filter((row) => row.name === 'evolution_canary_observe').length, 1,
    'the awaiting-cleanup rollback refusal ends replay on the first observation');
  assert.equal(kernel.state.reverts, 0);
});

test('a restarted functional or workload canary observation that is already rolled back closes with revert proof', async (t) => {
  for (const kind of ['functional', 'workload']) {
    for (const mode of ['receipt', 'refusal']) {
      const home = temporary(t);
      const taskId = mintTaskId();
      const kernel = fakeKernel();
      let planValue;
      let canaryVerification;
      let ctx;
      if (kind === 'functional') {
        const fixture = contextPlanFor();
        planValue = fixture.plan;
        const check = planValue.verification.functionalCheck;
        const normalized = normalizeCanaryVerification({ ...check, observations: 1 });
        assert.ok(normalized && normalized.kind === 'functional-check');
        canaryVerification = { kernel: normalized, check, observations: 1 };
        const readTool = { execute: async () => ({
          path: '/tmp/long.json', offset: 1,
          lines: [{ number: 1, text: 'FULL-LINE' }], totalLines: 1,
        }) };
        ctx = fakeCtx(kernel, planValue, { read: readTool });
      } else {
        const plan = workloadPlanFor();
        planValue = plan.plan;
        kernel.state.candidateVisible = true;
        const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(planValue.verification), observations: 2 });
        assert.ok(normalized && normalized.kind === 'candidate-workload');
        canaryVerification = { kernel: publicWorkloadObligation(normalized), workload: normalized.descriptor, observations: 2 };
        ctx = candidateCtx(kernel, plan, []);
      }
      kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
        kernel.calls.push({ name: 'evolution_canary_observe', args });
        if (mode === 'refusal') {
          throw new Error('experiment exp-desktop-task-1 is rolled-back; canary observation requires canary-observing state');
        }
        return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
      } });
      await writeRecoveryTask(home, taskId, planValue, 'canary-observing', canaryVerification);
      const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
      stopHost(t, host);
      assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId],
        `${kind}/${mode}: recovery closes at the rollback proof`);
      const state = await waitForState(home, taskId, (value) => value.phase === 'interrupted');
      assert.equal(state.error.code, 'E_DESKTOP_HOST_LOST');
      assert.deepEqual(state.revert, { ok: true, status: 'last-known-good' });
      const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
      assert.equal(observations.length, 1, `${kind}/${mode}: rolled-back outcome stops the replay loop`);
      assert.equal(observations[0].args.verificationKind, kind);
      assert.equal(kernel.state.reverts, 0);
    }
  }
});

test('two requests are executed one at a time in created order', async (t) => {
  const home = temporary(t);
  const planA = planFor(mintTaskId());
  const planB = planFor(mintTaskId());
  let candidate = null;
  const kernelA = fakeKernel({ facts: factsWriter(home) });
  const kernelB = fakeKernel({ facts: factsWriter(home) });
  const calls = [];
  const ctx = {
    logger: { warn() {} },
    effect() {},
    agents: { create: async (options) => ({ agent: { id: options.sessionId }, dispose: async () => {} }) },
    tools: {
      get(name) {
        if (name === planA.tool || name === planB.tool) {
          return candidate === name ? { execute: async (args) => ({ characters: args.text.length, lines: args.text.split('\n').length }) } : null;
        }
        const tool = kernelA.tools.get(name) ?? kernelB.tools.get(name);
        if (!tool) return null;
        return { execute: async (args, exec) => {
          calls.push({ name, args, active: candidate });
          if (name === 'evolution_trial') candidate = args.composition.name === planA.plan.composition.name ? planA.tool : planB.tool;
          return tool.execute(args, exec);
        } };
      },
    },
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const first = await submit(home, planA);
  await new Promise((resolve) => { setTimeout(resolve, 10); });
  const second = await submit(home, planB);
  await host.start();
  await approveWhenWaiting(home, first);
  await approveWhenWaiting(home, second);
  const firstState = await waitForState(home, first, (value) => value.phase === 'stable');
  const secondState = await waitForState(home, second, (value) => value.phase === 'stable');
  assert.equal(firstState.phase, 'stable');
  assert.equal(secondState.phase, 'stable');
  // The second trial starts only after the first task's canary finished. Each
  // recorded call names the trial it belonged to through the fake candidate
  // visibility: canary observations keep the task's tool as the active one.
  const firstStableAt = calls.findLastIndex((call) => call.name === 'evolution_canary_observe' && call.active === planA.tool);
  const secondTrialAt = calls.findIndex((call) => call.name === 'evolution_trial' && call.args.composition?.name === planB.plan.composition.name);
  assert.ok(firstStableAt >= 0 && secondTrialAt >= 0, 'both tasks must have run their trial and canary');
  assert.ok(secondTrialAt > firstStableAt, 'the second task started before the first reached its canary barrier');
});

test('a claim owned by a live foreign process keeps the task queued and unexecuted', async (t) => {
  const { home, plan, kernel, host, channel } = harness(t);
  const taskId = mintTaskId();
  await fsp.mkdir(channel.claims, { recursive: true });
  // PID 1 is alive on this machine and is not this process.
  await fsp.writeFile(path.join(channel.claims, `${taskId}.lock`), JSON.stringify({ pid: 1, instanceId: 'foreign', at: new Date().toISOString() }));
  await submit(home, plan, taskId);
  await host.start();
  // The live owner keeps the request pending instead of failing it: a later
  // scan (here, after the owner disappears) may still execute it.
  await new Promise((resolve) => { setTimeout(resolve, 120); });
  let state = null;
  try { state = JSON.parse(await fsp.readFile(path.join(channel.state, `${taskId}.json`), 'utf8')); } catch {}
  assert.equal(state, null, 'a live claim must not produce a state document');
  assert.equal(kernel.calls.length, 0);
  await fsp.unlink(path.join(channel.claims, `${taskId}.lock`));
  await approveWhenWaiting(home, taskId);
  const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(stable.phase, 'stable');
});

test('concurrent stale-claim reclaimers in one process elect one owner and keep its claim', async (t) => {
  const home = temporary(t);
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.claims, { recursive: true });
  const taskId = mintTaskId();
  const claimFile = path.join(channel.claims, `${taskId}.lock`);
  const staleBytes = `${JSON.stringify({
    pid: 2 ** 30, instanceId: 'stale-owner', at: new Date().toISOString(), request: `${taskId}.json`,
  })}\n`;
  await fsp.writeFile(claimFile, staleBytes, { mode: 0o600 });
  const plan = planFor(taskId);
  const firstHost = createDesktopTaskHost(fakeCtx(fakeKernel(), plan), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  const secondHost = createDesktopTaskHost(fakeCtx(fakeKernel(), plan), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, firstHost);
  stopHost(t, secondHost);
  const requestPath = path.join(channel.inbox, `${taskId}.json`);
  const originalUnlink = fsp.unlink;
  let markPaused;
  const paused = new Promise((resolve) => { markPaused = resolve; });
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let claimUnlinks = 0;
  fsp.unlink = async function observedUnlink(file, ...args) {
    if (path.resolve(String(file)) === claimFile) {
      claimUnlinks += 1;
      if (claimUnlinks === 1) {
        // The first reclaimer holds the stale claim path between its stale
        // read and its unlink while the second reclaimer tries the same task.
        markPaused();
        await gate;
      }
    }
    return originalUnlink.call(this, file, ...args);
  };
  try {
    const firstClaim = firstHost.internals.claim(taskId, requestPath);
    await paused;
    const secondClaimed = await secondHost.internals.claim(taskId, requestPath);
    assert.equal(secondClaimed, false, 'the second reclaimer must lose while the reclaim guard is held');
    releaseGate();
    assert.equal(await firstClaim, true);
  } finally {
    releaseGate();
    fsp.unlink = originalUnlink;
  }
  assert.equal(claimUnlinks, 1, 'the losing reclaimer must not unlink the claim path');
  const owner = JSON.parse(await fsp.readFile(claimFile, 'utf8'));
  assert.equal(owner.instanceId, firstHost.instanceId, 'the winner claim must survive the concurrent reclaim attempt');
  assert.equal(typeof owner.token, 'string');
  assert.equal(fs.existsSync(`${claimFile}.reclaim`), false, 'the reclaim guard is removed after use');
});

test('releaseClaim deletes only a claim carrying its own token', async (t) => {
  const { host, channel } = harness(t);
  const taskId = mintTaskId();
  const requestPath = path.join(channel.inbox, `${taskId}.json`);
  const claimFile = path.join(channel.claims, `${taskId}.lock`);

  assert.equal(await host.internals.claim(taskId, requestPath), true);
  const own = JSON.parse(await fsp.readFile(claimFile, 'utf8'));
  assert.equal(typeof own.token, 'string');
  await host.internals.releaseClaim(taskId);
  await assert.rejects(fsp.readFile(claimFile), { code: 'ENOENT' });

  assert.equal(await host.internals.claim(taskId, requestPath), true);
  const successorTokenBytes = `${JSON.stringify({
    pid: process.pid, instanceId: host.instanceId, token: 'successor-token', at: new Date().toISOString(), request: `${taskId}.json`,
  })}\n`;
  await fsp.writeFile(claimFile, successorTokenBytes, { mode: 0o600 });
  await host.internals.releaseClaim(taskId);
  assert.equal(await fsp.readFile(claimFile, 'utf8'), successorTokenBytes,
    'release must not delete a same-instance claim carrying another token');

  const otherTaskId = mintTaskId();
  const otherClaimFile = path.join(channel.claims, `${otherTaskId}.lock`);
  assert.equal(await host.internals.claim(otherTaskId, path.join(channel.inbox, `${otherTaskId}.json`)), true);
  const successorBytes = `${JSON.stringify({
    pid: process.pid, instanceId: 'successor-instance', token: 'foreign-token', at: new Date().toISOString(), request: `${otherTaskId}.json`,
  })}\n`;
  await fsp.writeFile(otherClaimFile, successorBytes, { mode: 0o600 });
  await host.internals.releaseClaim(otherTaskId);
  assert.equal(await fsp.readFile(otherClaimFile, 'utf8'), successorBytes,
    'release must not delete a successor instance claim');
});

test('concurrent stale-claim reclaimers in different processes elect exactly one owner', async (t) => {
  const home = temporary(t);
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.claims, { recursive: true });
  const taskId = mintTaskId();
  const claimFile = path.join(channel.claims, `${taskId}.lock`);
  await fsp.writeFile(claimFile, `${JSON.stringify({
    pid: 2 ** 30, instanceId: 'stale-owner', at: new Date().toISOString(), request: `${taskId}.json`,
  })}\n`, { mode: 0o600 });
  const moduleUrl = new URL('../lib/desktop-task-host.js', import.meta.url).href;
  const script = `
    import fsp from 'node:fs/promises';
    import path from 'node:path';
    const [hostUrl, home, taskId, claimFile] = process.argv.slice(1);
    const { createDesktopTaskHost } = await import(hostUrl);
    const originalUnlink = fsp.unlink;
    let paused = false;
    const go = new Promise((resolve) => { process.once('message', resolve); });
    fsp.unlink = async function observedUnlink(file, ...args) {
      if (!paused && path.resolve(String(file)) === claimFile) {
        paused = true;
        process.send('ready-unlink');
        await go;
      }
      return originalUnlink.call(this, file, ...args);
    };
    const host = createDesktopTaskHost({}, { dshHome: home, scanIntervalMs: 0 });
    const claimed = await host.internals.claim(taskId, path.join(home, 'request.json'));
    process.send({ claimed, instanceId: host.instanceId });
    process.disconnect();
  `;
  const launch = () => {
    const child = spawn(process.execPath,
      ['--max-old-space-size=4096', '--input-type=module', '-e', script, moduleUrl, home, taskId, claimFile],
      { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    t.after(() => { try { child.kill(); } catch {} });
    const state = { child, messages: [], exit: null, stderr: '' };
    child.stderr.on('data', (chunk) => { state.stderr += chunk; });
    child.on('message', (message) => { state.messages.push(message); });
    child.on('exit', (code, signal) => { state.exit = { code, signal }; });
    return state;
  };
  const first = launch();
  const second = launch();
  const hasResult = (child) => child.messages.some((message) => message !== null && typeof message === 'object');
  const resultOf = (child) => child.messages.find((message) => message !== null && typeof message === 'object');
  await waitForCondition(
    () => [first, second].some((child) => child.messages.includes('ready-unlink')),
    `no process reached the stale unlink: first=${JSON.stringify(first.messages)} second=${JSON.stringify(second.messages)} ${first.stderr} ${second.stderr}`,
    10_000,
  );
  const pausedChild = first.messages.includes('ready-unlink') ? first : second;
  const otherChild = pausedChild === first ? second : first;
  await waitForCondition(
    () => otherChild.messages.includes('ready-unlink') || hasResult(otherChild),
    `the second reclaimer neither paused nor finished: ${JSON.stringify(otherChild.messages)} ${otherChild.stderr}`,
    10_000,
  );
  const results = [];
  if (otherChild.messages.includes('ready-unlink')) {
    pausedChild.child.send('go');
    await waitForCondition(() => hasResult(pausedChild),
      `the first reclaimer did not finish: ${JSON.stringify(pausedChild.messages)} ${pausedChild.stderr}`, 10_000);
    results.push(resultOf(pausedChild));
    otherChild.child.send('go');
    await waitForCondition(() => hasResult(otherChild),
      `the second reclaimer did not finish: ${JSON.stringify(otherChild.messages)} ${otherChild.stderr}`, 10_000);
    results.push(resultOf(otherChild));
  } else {
    results.push(resultOf(otherChild));
    pausedChild.child.send('go');
    await waitForCondition(() => hasResult(pausedChild),
      `the first reclaimer did not finish: ${JSON.stringify(pausedChild.messages)} ${pausedChild.stderr}`, 10_000);
    results.push(resultOf(pausedChild));
  }
  await waitForCondition(() => first.exit !== null && second.exit !== null,
    'the reclaiming child processes did not exit', 10_000);
  assert.equal(first.exit.code, 0, first.stderr);
  assert.equal(second.exit.code, 0, second.stderr);
  const winners = results.filter((result) => result.claimed === true);
  assert.equal(winners.length, 1, `exactly one process must win the stale claim: ${JSON.stringify(results)}`);
  const owner = JSON.parse(await fsp.readFile(claimFile, 'utf8'));
  assert.equal(owner.instanceId, winners[0].instanceId, 'the losing process must not delete the winner claim');
  assert.equal(typeof owner.token, 'string');
});

test('a live foreign host readiness document prevents this process from draining the queue', async (t) => {
  const { home, plan, kernel, host, channel } = harness(t);
  await fsp.mkdir(channel.root, { recursive: true });
  const ready = {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    instanceId: 'foreign-live-host',
    pid: 1,
    startedAt: new Date().toISOString(),
    profile: 'desktop',
  };
  await fsp.writeFile(path.join(channel.ready), JSON.stringify(ready));
  const taskId = await submit(home, plan);
  await host.start();
  assert.equal(host.foreignHost()?.instanceId, 'foreign-live-host');
  await new Promise((resolve) => { setTimeout(resolve, 120); });
  assert.equal(kernel.calls.length, 0);
  let state = null;
  try { state = JSON.parse(await fsp.readFile(path.join(channel.state, `${taskId}.json`), 'utf8')); } catch {}
  assert.equal(state, null);
  // Disposing the second process must leave the first host's readiness file in place.
  await host.dispose();
  const preserved = JSON.parse(await fsp.readFile(path.join(channel.ready), 'utf8'));
  assert.equal(preserved.instanceId, 'foreign-live-host');
});

test('a malformed request becomes a durable failed state without executing tools', async (t) => {
  const { home, kernel, host, channel } = harness(t);
  const taskId = mintTaskId();
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify({ schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId, createdAt: new Date().toISOString(), requester: { profile: 'acp' }, plan: {} }));
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TASK_INVALID');
  assert.equal(kernel.calls.length, 0);
});

test('a malformed state document is skipped without blocking other pending tasks or rewriting it', async (t) => {
  const { home, plan, host, channel } = harness(t);
  const malformedId = 'desktop-task-malformed-state-1';
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  const inbox = path.join(channel.inbox, `${malformedId}.json`);
  const stateFile = path.join(channel.state, `${malformedId}.json`);
  await fsp.writeFile(inbox, `${JSON.stringify(requestFor(malformedId, plan.plan), null, 2)}\n`, { mode: 0o600 });
  await fsp.writeFile(stateFile, '{not json', { mode: 0o600 });
  const validId = await submit(home, plan);
  const pending = await host.internals.pendingRequests();
  assert.deepEqual(pending.map((entry) => entry.taskId), [validId]);
  assert.equal(await fsp.readFile(stateFile, 'utf8'), '{not json');
});

test('a state document with an unknown schema, protocol or identity is preserved and never re-run', async (t) => {
  for (const [label, patch] of [
    ['protocol', { protocol: PROTOCOL_VERSION + 1 }],
    ['schema', { schemaVersion: SCHEMA_VERSION + 1 }],
    ['identity', { taskId: 'desktop-task-someone-else' }],
  ]) {
    const { home, plan, host, channel } = harness(t);
    const taskId = mintTaskId();
    await fsp.mkdir(channel.inbox, { recursive: true });
    await fsp.mkdir(channel.state, { recursive: true });
    await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), `${JSON.stringify(requestFor(taskId, plan.plan), null, 2)}\n`, { mode: 0o600 });
    const original = {
      schemaVersion: SCHEMA_VERSION,
      protocol: PROTOCOL_VERSION,
      taskId,
      phase: 'running',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...patch,
    };
    const stateFile = path.join(channel.state, `${taskId}.json`);
    await fsp.writeFile(stateFile, `${JSON.stringify(original, null, 2)}\n`, { mode: 0o600 });
    assert.deepEqual(await host.internals.pendingRequests(), [], `${label}: unknown state must not be pending`);
    assert.deepEqual(await host.internals.recoverPreviousTasks(), [], `${label}: recovery must not touch unknown state`);
    assert.deepEqual(JSON.parse(await fsp.readFile(stateFile, 'utf8')), original, `${label}: state must stay byte-identical`);
  }
});

test('a samples-only tool canary binds its sample obligation and keeps the normal observation count', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
  assert.ok(normalized && normalized.kind === 'candidate-samples');
  const confirmed = kernel.calls.find((call) => call.name === 'evolution_promote' && call.args.confirmation === true);
  assert.equal(confirmed.args.canaryVerification.tool, plan.tool);
  assert.equal(confirmed.args.canaryVerification.samples.length, 2);
  assert.equal(confirmed.args.canaryVerification.observations, 2);
  assert.equal(state.canaryVerification.kernel.kind, 'candidate-samples');
  assert.equal(state.canaryVerification.samples.samples.length, 2);
  const observations = kernel.calls.filter((call) => call.name === 'evolution_canary_observe');
  assert.equal(observations.length, 2, 'the normal successful window keeps the same two observations');
  assert.ok(observations.every((row) => row.args.verificationKind === 'samples'
    && row.args.evidence.samplesCheck.matched === true
    && row.args.evidence.samplesCheck.bindingDigest === normalized.bindingDigest));
});

test('a restarted samples-only canary replays every declared sample in either crash window', async (t) => {
  for (const phase of ['promoting', 'canary-observing']) {
    const home = temporary(t);
    const plan = planFor(mintTaskId());
    const taskId = mintTaskId();
    const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
    assert.ok(normalized && normalized.kind === 'candidate-samples');
    const kernel = fakeKernel({ facts: factsWriter(home) });
    kernel.state.candidateVisible = true;
    kernel.state.samplesObligation = { bindingDigest: normalized.bindingDigest, requiredObservations: 2 };
    const toolCalls = [];
    const ctx = candidateCtx(kernel, plan, toolCalls);
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    await writeRecoveryTask(home, taskId, plan.plan, phase, {
      kernel: { kind: 'candidate-samples', targetTool: normalized.targetTool, bindingDigest: normalized.bindingDigest, requiredObservations: 2 },
      samples: normalized.descriptor,
      observations: 2,
    });
    assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
    const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
    assert.equal(state.error, null);
    const expected = [
      { tool: plan.tool, arguments: { text: 'abc' } },
      { tool: plan.tool, arguments: { text: 'a\nb' } },
    ];
    assert.deepEqual(toolCalls.slice(0, 2), expected, 'the first replay observation runs the declared samples in order');
    assert.equal(toolCalls.length % expected.length, 0, 'every replay observation runs the complete sample set');
    const observations = kernel.calls.filter((call) => call.name === 'evolution_canary_observe');
    assert.ok(observations.length >= 1);
    assert.ok(observations.every((row) => row.args.verificationKind === 'samples'
      && row.args.evidence.samplesCheck.matched === true
      && row.args.evidence.samplesCheck.bindingDigest === normalized.bindingDigest));
  }
});

test('a samples-only live canary observation failure stays replayable and recovers on the next host', async (t) => {
  for (const mode of ['throw-timeout', 'no-result']) {
    const home = temporary(t);
    const plan = planFor(mintTaskId());
    const kernel = fakeKernel({ facts: factsWriter(home) });
    const toolCalls = [];
    const ctx = candidateCtx(kernel, plan, toolCalls);
    let failObserve = true;
    let firstAttempted = false;
    const baseObserve = kernel.tools.get('evolution_canary_observe').execute;
    if (mode === 'throw-timeout') {
      kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
        if (failObserve && args.metricRegression !== true) {
          failObserve = false;
          firstAttempted = true;
          throw new Error('canary observation timed out');
        }
        return baseObserve(args);
      } });
    } else {
      ctx.tools.execute = async (input) => {
        const call = input.calls[0];
        if (failObserve && call.name === 'evolution_canary_observe') {
          failObserve = false;
          firstAttempted = true;
          return { results: [], additionalContexts: [], concluded: false };
        }
        const tool = ctx.tools.get(call.name);
        const value = await tool.execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
        return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
      };
    }
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, toolTimeoutMs: 1000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
    stopHost(t, host);
    const taskId = await submit(home, plan);
    await host.start();
    await approveWhenWaiting(home, taskId);
    await waitForCondition(() => firstAttempted, `${mode}: the first canary observation was never attempted`);
    await waitForClaimRelease(home, taskId);
    const pending = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
    assert.equal(pending.phase, 'canary-observing', `${mode}: an unproven observation failure stays canary-observing`);
    assert.notEqual(pending.cleanupPending, true, `${mode}: no pending cleanup may block the queue`);
    assert.equal(kernel.state.reverts, 0, `${mode}: generic revert must not run for canary-observing`);
    assert.equal(kernel.calls.filter((row) => row.name === 'evolution_revert').length, 0);
    await host.dispose();

    const restarted = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, restarted);
    assert.deepEqual(await restarted.internals.recoverPreviousTasks(), [taskId]);
    const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
    assert.equal(stable.error, null);
    const expected = [
      { tool: plan.tool, arguments: { text: 'abc' } },
      { tool: plan.tool, arguments: { text: 'a\nb' } },
    ];
    assert.deepEqual(toolCalls.slice(0, 2), expected, `${mode}: trial samples run in declared order`);
    assert.deepEqual(toolCalls.slice(2, 4), expected, `${mode}: the failed live observation ran its samples in declared order`);
    assert.deepEqual(toolCalls.slice(4, 6), expected, `${mode}: the first replay observation runs the declared samples in order`);
    const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
    assert.ok(normalized && normalized.kind === 'candidate-samples');
    const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
    assert.equal(observations.length, 2, `${mode}: the two real samples observations complete the window`);
    assert.ok(observations.every((row) => row.args.verificationKind === 'samples'
      && row.args.evidence.samplesCheck.matched === true
      && row.args.evidence.samplesCheck.bindingDigest === normalized.bindingDigest));
  }
});

test('a samples-only canary observation interrupted by host shutdown stays replayable across restart', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const toolCalls = [];
  const ctx = candidateCtx(kernel, plan, toolCalls);
  let markInterrupted;
  const interrupted = new Promise((resolve) => { markInterrupted = resolve; });
  let interruptOnce = true;
  ctx.tools.execute = async (input) => {
    const call = input.calls[0];
    if (interruptOnce && call.name === 'evolution_canary_observe') {
      interruptOnce = false;
      markInterrupted();
      await waitForSignalAbort(input.signal);
    }
    const tool = ctx.tools.get(call.name);
    const value = await tool.execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
    return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  await interrupted;
  await host.dispose();
  const pending = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
  assert.equal(pending.phase, 'canary-observing', 'a stop during the observation must not terminalize the task as interrupted');
  assert.equal(pending.error, null);
  assert.notEqual(pending.cleanupPending, true);
  assert.equal(kernel.state.reverts, 0);

  const restarted = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, restarted);
  assert.deepEqual(await restarted.internals.recoverPreviousTasks(), [taskId]);
  const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(stable.error, null);
  const expected = [
    { tool: plan.tool, arguments: { text: 'abc' } },
    { tool: plan.tool, arguments: { text: 'a\nb' } },
  ];
  assert.deepEqual(toolCalls.slice(2, 4), expected, 'the interrupted live observation ran its samples in declared order');
  assert.deepEqual(toolCalls.slice(4, 6), expected, 'the restarted host replays the declared samples in order');
});

test('a restarted samples-only canary replay submits the kernel regression when a sample no longer matches', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const taskId = mintTaskId();
  const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
  assert.ok(normalized && normalized.kind === 'candidate-samples');
  const kernel = fakeKernel();
  kernel.state.candidateVisible = true;
  const ctx = fakeCtx(kernel, plan);
  const toolCalls = [];
  const originalGet = ctx.tools.get.bind(ctx.tools);
  ctx.tools.get = (name) => {
    if (name !== plan.tool) return originalGet(name);
    return { execute: async (args) => { toolCalls.push(structuredClone(args)); return { characters: 99, lines: 1 }; } };
  };
  await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
    kernel: { kind: 'candidate-samples', targetTool: normalized.targetTool, bindingDigest: normalized.bindingDigest, requiredObservations: 2 },
    samples: normalized.descriptor,
    observations: 2,
  });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
  const state = await waitForState(home, taskId, (value) => value.phase === 'interrupted');
  assert.equal(state.error.code, 'E_DESKTOP_HOST_LOST');
  assert.deepEqual(toolCalls, [{ text: 'abc' }], 'the replay runs samples in declared order and stops at the mismatch');
  const regressions = kernel.calls.filter((row) => row.name === 'evolution_canary_observe' && row.args.metricRegression === true);
  assert.equal(regressions.length, 1);
  assert.equal(regressions[0].args.verificationKind, 'samples');
  assert.equal(regressions[0].args.evidence.samplesCheck.matched, false);
  assert.equal(regressions[0].args.evidence.samplesCheck.bindingDigest, normalized.bindingDigest);
  assert.equal(regressions[0].args.evidence.actualToolOutput.length, 1);
  assert.equal(kernel.state.reverts, 0);
});

test('a post-promotion canary binding mismatch submits the kernel regression rollback before failing', async (t) => {
  for (const variant of ['different-binding', 'missing-obligation']) {
    const home = temporary(t);
    const plan = planFor(mintTaskId());
    const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
    assert.ok(normalized && normalized.kind === 'candidate-samples');
    const kernel = fakeKernel();
    const basePromote = kernel.tools.get('evolution_promote').execute;
    kernel.tools.set('evolution_promote', { execute: async (args) => {
      const result = await basePromote(args);
      if (args.confirmation !== true) return result;
      if (variant === 'missing-obligation') {
        return { ok: true, experimentId: result.experimentId, phase: result.phase };
      }
      return { ...result, canaryVerification: { ...result.canaryVerification, bindingDigest: 'f'.repeat(64) } };
    } });
    const ctx = fakeCtx(kernel, plan);
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
    stopHost(t, host);
    const taskId = await submit(home, plan);
    await host.start();
    await approveWhenWaiting(home, taskId);
    const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
    assert.equal(failed.error.code, 'E_DESKTOP_CANARY_BINDING_MISMATCH');
    assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
    assert.equal(kernel.state.reverts, 0);
    const regressions = kernel.calls.filter((row) => row.name === 'evolution_canary_observe' && row.args.metricRegression === true);
    assert.equal(regressions.length, 1, `${variant}: the mismatch is rolled back through the kernel observation`);
    const regression = regressions[0].args;
    assert.equal(regression.startupVerified, false);
    assert.equal(regression.componentHealth, 'failed');
    assert.equal(regression.dependenciesPresent, true);
    assert.equal(regression.metricRegression, true);
    assert.equal(regression.barrier.reached, true);
    assert.match(regression.barrier.id, new RegExp(`^${taskId}-`));
    assert.equal(regression.verificationKind, 'samples');
    assert.equal(regression.evidence.samplesCheck.matched, false);
    assert.equal(regression.evidence.samplesCheck.bindingDigest, normalized.bindingDigest);
  }
});

test('a workload binding mismatch submits a failed workload claim with the declared digest', async (t) => {
  const home = temporary(t);
  const plan = workloadPlanFor();
  const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(plan.plan.verification), observations: 2 });
  assert.ok(normalized && normalized.kind === 'candidate-workload');
  const kernel = fakeKernel();
  kernel.tools.set('evolution_probe', { execute: async (args) => {
    kernel.calls.push({ name: 'evolution_probe', args });
    return { scenarioId: 'paired-stats', scenarioDigest: 'sha256:paired', comparison: { benefit: true, workload: { sufficient: true } } };
  } });
  const basePromote = kernel.tools.get('evolution_promote').execute;
  kernel.tools.set('evolution_promote', { execute: async (args) => {
    const result = await basePromote(args);
    if (args.confirmation !== true) return result;
    return { ...result, canaryVerification: { ...result.canaryVerification, bindingDigest: 'f'.repeat(64) } };
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(failed.error.code, 'E_DESKTOP_CANARY_BINDING_MISMATCH');
  assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
  const regressions = kernel.calls.filter((row) => row.name === 'evolution_canary_observe' && row.args.metricRegression === true);
  assert.equal(regressions.length, 1);
  const regression = regressions[0].args;
  assert.equal(regression.startupVerified, false);
  assert.equal(regression.componentHealth, 'failed');
  assert.equal(regression.dependenciesPresent, true);
  assert.equal(regression.barrier.reached, true);
  assert.equal(regression.verificationKind, 'workload');
  assert.equal(regression.evidence.workloadCheck.matched, false);
  assert.equal(regression.evidence.workloadCheck.bindingDigest, normalized.bindingDigest);
  assert.equal(kernel.state.reverts, 0);
});

test('a functional binding mismatch submits failed functional claims bound to the declared digest', async (t) => {
  const home = temporary(t);
  const fixture = contextPlanFor();
  const plan = fixture.plan;
  const kernel = fakeKernel();
  const beforeDigest = kernel.tools.get('evolution_promote');
  assert.ok(beforeDigest);
  const readTool = { execute: async () => ({
    path: '/tmp/long.json',
    offset: 1,
    lines: [{ number: 1, text: kernel.state.candidateVisible ? 'FULL-LINE' : 'truncated' }],
    totalLines: 1,
  }) };
  const basePromote = kernel.tools.get('evolution_promote').execute;
  kernel.tools.set('evolution_promote', { execute: async (args) => {
    const result = await basePromote(args);
    if (args.confirmation !== true) return result;
    return { ...result, canaryVerification: { ...result.canaryVerification, bindingDigest: 'f'.repeat(64) } };
  } });
  const ctx = fakeCtx(kernel, plan, { read: readTool });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, fixture);
  await writeTaskEvidence(home, taskId, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(failed.error.code, 'E_DESKTOP_CANARY_BINDING_MISMATCH');
  assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
  const confirmed = kernel.calls.find((row) => row.name === 'evolution_promote' && row.args.confirmation === true);
  const declared = normalizeCanaryVerification(confirmed.args.canaryVerification);
  assert.ok(declared && declared.kind === 'functional-check');
  const regressions = kernel.calls.filter((row) => row.name === 'evolution_canary_observe' && row.args.metricRegression === true);
  assert.equal(regressions.length, 1);
  const regression = regressions[0].args;
  assert.equal(regression.startupVerified, false);
  assert.equal(regression.componentHealth, 'failed');
  assert.equal(regression.dependenciesPresent, true);
  assert.equal(regression.barrier.reached, true);
  assert.equal(regression.verificationKind, 'functional');
  assert.equal(regression.evidence.functionalCheck.tool, 'read');
  assert.equal(regression.evidence.functionalCheck.label, 'binding-mismatch');
  assert.equal(regression.evidence.functionalCheck.present, false);
  assert.equal(regression.evidence.functionalCheck.matched, false);
  assert.equal(regression.evidence.functionalCheck.bindingDigest, declared.bindingDigest);
  assert.equal(typeof regression.evidence.functionalCheck.error, 'string');
  assert.equal(kernel.state.reverts, 0);
});

test('an unproven post-promotion canary binding mismatch recovers the kernel rollback instead of stabilizing', async (t) => {
  for (const mode of ['throw', 'no-proof']) {
    const home = temporary(t);
    const plan = planFor(mintTaskId());
    const normalized = normalizeCanaryVerification(samplesDescriptorInput(plan.plan.verification));
    assert.ok(normalized && normalized.kind === 'candidate-samples');
    const kernel = fakeKernel();
    const basePromote = kernel.tools.get('evolution_promote').execute;
    kernel.tools.set('evolution_promote', { execute: async (args) => {
      const result = await basePromote(args);
      if (args.confirmation !== true) return result;
      // The kernel journal actually bound a different obligation, not merely a
      // different receipt field: ordinary observations now disagree with it.
      kernel.state.samplesObligation = { bindingDigest: 'f'.repeat(64), requiredObservations: 2 };
      return { ...result, canaryVerification: { ...result.canaryVerification, bindingDigest: 'f'.repeat(64) } };
    } });
    let regressionAttempts = 0;
    let regressionObserved = false;
    let rolledBack = false;
    kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
      kernel.calls.push({ name: 'evolution_canary_observe', args });
      if (rolledBack) {
        throw new Error('experiment exp-desktop-task-1 is rolled-back; canary observation requires canary-observing state');
      }
      if (args.metricRegression === true) {
        regressionAttempts += 1;
        regressionObserved = true;
        if (mode === 'throw') throw new Error('canary regression submission timed out');
        return { ok: true, phase: 'canary-observing', stable: false };
      }
      const claim = args.verificationKind === 'samples' && args.evidence?.samplesCheck;
      if (claim?.matched === true && claim.bindingDigest !== kernel.state.samplesObligation.bindingDigest) {
        rolledBack = true;
        return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
      }
      return { stable: false };
    } });
    const ctx = fakeCtx(kernel, plan);
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
    stopHost(t, host);
    const taskId = await submit(home, plan);
    await host.start();
    await approveWhenWaiting(home, taskId);
    await waitForCondition(() => regressionObserved, `${mode}: the binding mismatch regression was never attempted`);
    await waitForClaimRelease(home, taskId);
    const pending = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
    assert.equal(pending.phase, 'canary-observing', `${mode}: an unproven mismatch rollback stays replayable`);
    assert.notEqual(pending.cleanupPending, true);
    assert.equal(pending.revert ?? null, null);
    assert.equal(regressionAttempts, 1);
    assert.equal(kernel.state.reverts, 0);
    assert.equal(kernel.calls.filter((row) => row.name === 'evolution_revert').length, 0);
    await host.dispose();

    const restarted = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, restarted);
    assert.deepEqual(await restarted.internals.recoverPreviousTasks(), [taskId]);
    const settled = await waitForState(home, taskId, (value) => value.phase === 'interrupted');
    assert.equal(settled.error.code, 'E_DESKTOP_HOST_LOST');
    assert.deepEqual(settled.revert, { ok: true, status: 'last-known-good' });
    assert.notEqual(settled.cleanupPending, true);
    assert.equal(kernel.state.reverts, 0);
    assert.equal(rolledBack, true, `${mode}: the mismatched normal observation made the kernel roll back`);
    const normalObservations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe' && row.args.metricRegression !== true);
    assert.equal(normalObservations.length, 1, `${mode}: recovery stops at the rolled-back receipt instead of looping`);
    assert.equal(normalObservations[0].args.evidence.samplesCheck.bindingDigest, normalized.bindingDigest);
  }
});

test('Desktop workload mounts the official preset, executes baseline before Trial, and replays acceptance in Canary', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  plan.plan.verification.workload = { kind: 'workflow', id: 'paired-stats', repetitions: 5, steps: [
    { name: 'official_stats', candidateName: plan.tool, role: 'target', arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } },
    { name: 'official_stats', role: 'control', arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } },
  ] };
  // A caller may declare a capability model alongside a real workload. The
  // workload must win: otherwise the proposal omits workflowBenefit from the
  // promotion gate and a workflow experiment is judged by a capability self-test.
  plan.plan.proposal.benefitModel = { kind: 'capability' };
  const kernel = fakeKernel({ facts: factsWriter(home) });
  kernel.tools.set('evolution_probe', { execute: async (args) => {
    kernel.calls.push({ name: 'evolution_probe', args });
    return { scenarioId: 'paired-stats', scenarioDigest: 'sha256:paired', comparison: { benefit: true, workload: { sufficient: true } } };
  } });
  let mounted = false;
  const toolCalls = [];
  kernel.tools.set('official_stats', {
    isConcurrencySafe: () => true,
    execute: async (args) => {
      toolCalls.push({ tool: 'official_stats', arguments: structuredClone(args) });
      return { characters: args.text.length, lines: args.text.split('\n').length };
    },
  });
  const ctx = fakeCtx(kernel, plan);
  const originalGet = ctx.tools.get.bind(ctx.tools);
  ctx.tools.get = (name) => {
    const tool = originalGet(name);
    if (!tool) return tool;
    const wrapped = { execute: async (args, exec) => {
      if (name === plan.tool) toolCalls.push({ tool: name, arguments: structuredClone(args) });
      return tool.execute(args, exec);
    } };
    if (typeof tool.isConcurrencySafe === 'function') {
      wrapped.isConcurrencySafe = (args) => tool.isConcurrencySafe(args);
    }
    return wrapped;
  };
  const scoped = {};
  ctx.get = (name) => name === 'agentPresets' ? {
    resolve: async () => ({ id: 'official-default' }),
    mount: async (agentCtx, id) => { assert.equal(agentCtx, scoped); assert.equal(id, 'official-default'); mounted = true; return { id }; },
  } : null;
  ctx.agents.create = async (options) => {
    assert.equal(options.meta.agentPreset, 'official-default');
    assert.equal(await options.setup(scoped), undefined, 'setup must not return preset metadata as a setup commit');
    assert(mounted);
    return { agent: { id: options.sessionId }, dispose: async () => {} };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (row) => row.phase === 'stable');
  const sequence = kernel.calls.filter((row) => ['evolution_propose', 'evolution_probe', 'evolution_trial', 'evolution_measure'].includes(row.name));
  assert.deepEqual(sequence.map((row) => [row.name, row.args.phase ?? null]), [
    ['evolution_propose', null], ['evolution_probe', 'baseline'], ['evolution_trial', null], ['evolution_probe', 'candidate'], ['evolution_measure', null],
  ]);
  assert.deepEqual(sequence[0].args.benefitModel, { kind: 'workflow' }, 'a workload cannot be downgraded by a caller-declared capability model');
  assert.equal(sequence[4].args.observation.evidenceKind, 'comparative-workload');
  assert.equal(state.workload.scenarioDigest, 'sha256:paired');
  const confirmed = kernel.calls.find((row) => row.name === 'evolution_promote' && row.args.confirmation === true);
  assert.ok(confirmed.args.canaryVerification?.workload, 'a tool workload must send its durable canary obligation');
  assert.equal(confirmed.args.canaryVerification.workload.targetTool, plan.tool);
  assert.equal(confirmed.args.canaryVerification.workload.samples.length, 2);
  assert.equal(confirmed.args.canaryVerification.workload.steps.length, 2);
  assert.equal(state.canaryVerification.kernel.kind, 'candidate-workload');
  assert.equal(state.canaryVerification.workload.repetitions, 5);
  const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
  assert.ok(observations.length >= 2);
  assert.ok(observations.every((row) => row.args.verificationKind === 'workload'));
  assert.ok(observations.every((row) => row.args.evidence.workloadCheck?.matched === true
    && /^[a-f0-9]{64}$/.test(row.args.evidence.workloadCheck.bindingDigest)));
  assert.equal(JSON.stringify(observations).includes('"text"'), false, 'the claim never persists raw workload arguments or outputs');
  const trialCalls = expectedWorkloadObservationCalls(plan.plan).slice(0, plan.plan.verification.samples.length);
  const observationCalls = expectedWorkloadObservationCalls(plan.plan);
  assert.deepEqual(toolCalls, [
    ...trialCalls,
    ...observationCalls,
    ...observationCalls,
  ], 'the live canary executes samples once and every workload repetition in order for each observation');
  assert.equal(observationCalls.length, plan.plan.verification.samples.length + 5 * plan.plan.verification.workload.steps.length);
});

test('a restarted workload canary replays the complete candidate verification in either crash window', async (t) => {
  for (const phase of ['promoting', 'canary-observing']) {
    const home = temporary(t);
    const plan = workloadPlanFor();
    const taskId = mintTaskId();
    const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(plan.plan.verification), observations: 2 });
    assert.ok(normalized && normalized.kind === 'candidate-workload', 'a workload obligation must normalize');
    const kernel = fakeKernel({ facts: factsWriter(home) });
    kernel.state.candidateVisible = true;
    kernel.state.workloadObligation = { bindingDigest: normalized.bindingDigest, requiredObservations: 2 };
    const toolCalls = [];
    const ctx = candidateCtx(kernel, plan, toolCalls);
    let presetMounts = 0;
    const presets = { resolve: async () => ({ id: 'official-default' }), mount: async () => { presetMounts += 1; } };
    ctx.get = (name) => name === 'agentPresets' ? presets : null;
    let createCalls = 0;
    let resumeCalls = 0;
    ctx.agents.create = async () => {
      createCalls += 1;
      const error = new Error(`session "desktop-task-${taskId}" already exists`);
      error.name = 'SessionAlreadyExistsError';
      throw error;
    };
    ctx.agents.resume = async (options) => {
      resumeCalls += 1;
      assert.equal(options.resumeSessionId, `desktop-task-${taskId}`);
      assert.equal(typeof options.setup, 'function', 'resume keeps the same preset composition');
      await options.setup({}, {});
      return { agent: { id: options.resumeSessionId }, dispose: async () => {} };
    };
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    await writeRecoveryTask(home, taskId, plan.plan, phase, {
      kernel: publicWorkloadObligation(normalized),
      workload: normalized.descriptor,
      observations: 2,
    });
    assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
    const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
    assert.equal(state.error, null);
    assert.equal(state.verificationPending ?? null, null);
    assert.equal(createCalls, 1, 'replay tries the official owner-session create first');
    assert.equal(resumeCalls, 1, 'an already persisted owner session is resumed instead of minting another identity');
    assert.equal(presetMounts, 1, 'the resumed owner session mounts the official preset');
    assert.equal(kernel.calls.filter((row) => row.name === 'evolution_probe').length, 0, 'replay never re-runs the baseline probe');
    const expectedObservationCalls = expectedWorkloadObservationCalls(plan.plan);
    assert.equal(expectedObservationCalls.length, 12, 'samples plus five repetitions of both workload steps');
    assert.deepEqual(toolCalls.slice(0, expectedObservationCalls.length), expectedObservationCalls,
      'each observation replays samples once then every workload repetition in plan order');
    assert.deepEqual(toolCalls.slice(expectedObservationCalls.length), expectedObservationCalls,
      'the second observation repeats the complete rounds with the same tools and arguments');
    assert.equal(toolCalls.length, expectedObservationCalls.length * 2,
      'two required observations replay the full candidate verification twice');
    const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
    assert.equal(observations.length, 2);
    assert.ok(observations.every((row) => row.args.verificationKind === 'workload'));
    assert.ok(observations.every((row) => row.args.evidence.workloadCheck.bindingDigest === normalized.bindingDigest));
    assert.equal(JSON.stringify(observations).includes('"text"'), false, 'replayed evidence stays body-free');
  }
});

test('a restarted workload replay does not swallow an unrelated owner-session creation error', async (t) => {
  const home = temporary(t);
  const plan = workloadPlanFor();
  const taskId = mintTaskId();
  const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(plan.plan.verification), observations: 2 });
  const kernel = fakeKernel();
  kernel.state.candidateVisible = true;
  kernel.state.workloadObligation = { bindingDigest: normalized.bindingDigest, requiredObservations: 2 };
  const toolCalls = [];
  const ctx = candidateCtx(kernel, plan, toolCalls);
  let resumeCalls = 0;
  ctx.agents.create = async () => {
    const error = new Error('persistence unavailable');
    error.name = 'SessionPersistenceCorruptionError';
    throw error;
  };
  ctx.agents.resume = async () => { resumeCalls += 1; return { agent: { id: `desktop-task-${taskId}` }, dispose: async () => {} }; };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
    kernel: publicWorkloadObligation(normalized),
    workload: normalized.descriptor,
    observations: 2,
  });
  assert.deepEqual(await host.internals.recoverPreviousTasks(), []);
  const state = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
  assert.equal(state.phase, 'canary-observing', 'an unproven owner-agent failure keeps the canary replayable');
  assert.equal(state.error ?? null, null);
  assert.equal(resumeCalls, 0, 'only the official occupied-session error permits resume');
  assert.equal(toolCalls.length, 0);
});

test('a tampered or incomplete restarted workload obligation is refused without executing tools', async (t) => {
  for (const variant of ['missing-sample', 'changed-expected', 'missing-steps']) {
    const home = temporary(t);
    const plan = workloadPlanFor();
    const taskId = mintTaskId();
    const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(plan.plan.verification), observations: 2 });
    assert.ok(normalized && normalized.kind === 'candidate-workload');
    const kernel = fakeKernel();
    kernel.state.candidateVisible = true;
    kernel.state.workloadObligation = { bindingDigest: normalized.bindingDigest, requiredObservations: 2 };
    const toolCalls = [];
    const ctx = candidateCtx(kernel, plan, toolCalls);
    ctx.get = (name) => name === 'agentPresets' ? { resolve: async () => ({ id: 'official-default' }), mount: async () => {} } : null;
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    const descriptor = structuredClone(normalized.descriptor);
    if (variant === 'missing-sample') descriptor.samples = descriptor.samples.slice(0, 1);
    if (variant === 'changed-expected') descriptor.steps[1].expected = { characters: 999, lines: 999 };
    if (variant === 'missing-steps') descriptor.steps = descriptor.steps.slice(0, 1);
    await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
      kernel: publicWorkloadObligation(normalized),
      workload: descriptor,
      observations: 2,
    });
    assert.deepEqual(await host.internals.recoverPreviousTasks(), []);
    const state = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
    assert.equal(state.phase, 'canary-observing', `${variant}: an unproven obligation stays replayable`);
    assert.equal(state.error ?? null, null, `${variant}: no terminal host-lost error is written`);
    assert.equal(toolCalls.length, 0, 'an unproven obligation is never executed');
    assert.equal(kernel.calls.filter((row) => row.name === 'evolution_canary_observe').length, 0);
  }
});

test('live workload verification pipeline no-result and timeout stay canary-observing and recover', async (t) => {
  for (const mode of ['no-result', 'timeout']) {
    const home = temporary(t);
    const plan = workloadPlanFor();
    let promoted = false;
    let failMode = mode;
    const kernel = fakeKernel({ facts: factsWriter(home) });
    kernel.tools.set('evolution_probe', { execute: async (args) => {
      kernel.calls.push({ name: 'evolution_probe', args });
      return { scenarioId: 'paired-stats', scenarioDigest: 'sha256:paired', comparison: { benefit: true, workflowBenefit: true, regression: false, repeatable: true, workload: { sufficient: true } } };
    } });
    const basePromote = kernel.tools.get('evolution_promote').execute;
    kernel.tools.set('evolution_promote', { execute: async (args) => {
      const result = await basePromote(args);
      if (args.confirmation === true) promoted = true;
      return result;
    } });
    const toolCalls = [];
    const ctx = candidateCtx(kernel, plan, toolCalls);
    ctx.tools.execute = async (input) => {
      const call = input.calls[0];
      const tool = ctx.tools.get(call.name);
      if (promoted && call.name === plan.tool && failMode !== null) {
        if (failMode === 'no-result') return { results: [], additionalContexts: [], concluded: false };
        await waitForSignalAbort(input.signal);
      }
      const value = await tool.execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
      return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
    };
    const host = createDesktopTaskHost(ctx, {
      dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000,
      toolTimeoutMs: mode === 'timeout' ? 40 : 1000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20,
    });
    stopHost(t, host);
    const taskId = await submit(home, plan);
    await host.start();
    await approveWhenWaiting(home, taskId);
    const pending = await waitForState(home, taskId, (value) => value.phase === 'canary-observing' && value.verificationPending);
    assert.equal(pending.error, null);
    assert.equal(pending.verificationPending.status, 'unavailable');
    assert.equal(pending.verificationPending.reason, mode);
    assert.equal(kernel.calls.filter((row) => row.name === 'evolution_canary_observe').length, 0,
      'an unavailable verification is never submitted as an observation');
    assert.equal(kernel.state.observations, 0);
    assert.equal(kernel.state.reverts, 0);
    await host.dispose();
    failMode = null;
    const restarted = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, restarted);
    await restarted.start();
    const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
    assert.equal(stable.verificationPending ?? null, null);
    assert.equal(stable.error, null);
    assert.equal(kernel.state.reverts, 0);
    const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
    assert.equal(observations.length, 2, 'only the two real successful observations count');
    assert.ok(observations.every((row) => row.args.verificationKind === 'workload'));
    assert.equal(kernel.state.workloadObservations, 2);
    const expectedObservationCalls = expectedWorkloadObservationCalls(plan.plan);
    const trialCalls = expectedObservationCalls.slice(0, plan.plan.verification.samples.length);
    assert.deepEqual(toolCalls, [...trialCalls, ...expectedObservationCalls, ...expectedObservationCalls],
      'the restarted canary repeats every declared workload repetition after the unavailable attempt');
  }
});

test('restart workload pipeline no-result and timeout keep the pending obligation and resume after success', async (t) => {
  for (const mode of ['no-result', 'timeout']) {
    const home = temporary(t);
    const plan = workloadPlanFor();
    const taskId = mintTaskId();
    const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(plan.plan.verification), observations: 2 });
    assert.ok(normalized && normalized.kind === 'candidate-workload');
    const kernel = fakeKernel({ facts: factsWriter(home) });
    kernel.state.candidateVisible = true;
    kernel.state.workloadObligation = { bindingDigest: normalized.bindingDigest, requiredObservations: 2 };
    let failMode = mode;
    const toolCalls = [];
    const ctx = candidateCtx(kernel, plan, toolCalls);
    ctx.get = (name) => name === 'agentPresets' ? { resolve: async () => ({ id: 'official-default' }), mount: async () => {} } : null;
    ctx.tools.execute = async (input) => {
      const call = input.calls[0];
      const tool = ctx.tools.get(call.name);
      if (failMode !== null) {
        if (failMode === 'no-result') return { results: [], additionalContexts: [], concluded: false };
        await waitForSignalAbort(input.signal);
      }
      const value = await tool.execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
      return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
    };
    await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
      kernel: publicWorkloadObligation(normalized),
      workload: normalized.descriptor,
      observations: 2,
    });
    const first = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1, toolTimeoutMs: mode === 'timeout' ? 40 : 1000 });
    stopHost(t, first);
    await first.internals.recoverPreviousTasks();
    const pending = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
    assert.equal(pending.phase, 'canary-observing');
    assert.equal(pending.verificationPending.status, 'unavailable');
    assert.equal(pending.verificationPending.reason, mode);
    assert.equal(kernel.calls.filter((row) => row.name === 'evolution_canary_observe').length, 0);
    assert.equal(kernel.state.observations, 0);
    await first.dispose();
    failMode = null;
    const second = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, second);
    await second.internals.recoverPreviousTasks();
    const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
    assert.equal(stable.verificationPending ?? null, null);
    const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
    assert.equal(observations.length, 2);
    assert.ok(observations.every((row) => row.args.verificationKind === 'workload'));
    assert.equal(kernel.state.workloadObservations, 2);
    const expectedObservationCalls = expectedWorkloadObservationCalls(plan.plan);
    assert.deepEqual(toolCalls, [...expectedObservationCalls, ...expectedObservationCalls],
      'the eventual success replays every workload repetition for each observation');
    assert.equal(toolCalls.length, 24);
  }
});

test('restart functional verification pipeline no-result and timeout stay pending instead of rolling back', async (t) => {
  for (const mode of ['no-result', 'timeout']) {
    const home = temporary(t);
    const taskId = mintTaskId();
    const check = { tool: 'read', arguments: { path: '/tmp/replay-unavailable' }, resultPath: ['value'], expected: { ok: true } };
    const plan = {
      proposal: { why: 'context policy', target: 'plugin:replay-unavailable', impactScope: ['runtime'], successMetrics: ['m'], improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
      composition: { name: 'replay-unavailable', purpose: 'replay-unavailable', code: { host: 'return {};' } },
      verification: { functionalCheck: check, observations: 1, task: { id: 'replay-task', prompt: 'replay task', expect: 'ok', runs: 3 } },
      requestedTargetProfiles: ['acp'],
    };
    const kernel = fakeKernel();
    kernel.tools.set('evolution_canary_observe', {
      execute: async (args) => {
        kernel.calls.push({ name: 'evolution_canary_observe', args });
        if (args.metricRegression === true) return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
        await factsWriter(home).write('exp-replay-unavailable');
        return { stable: true };
      },
    });
    let failMode = mode;
    const readTool = { execute: async () => ({ value: { ok: true } }) };
    const ctx = fakeCtx(kernel, plan, { read: readTool });
    ctx.tools.execute = async (input) => {
      const call = input.calls[0];
      if (failMode === 'no-result') return { results: [], additionalContexts: [], concluded: false };
      if (failMode === 'timeout') {
        await waitForSignalAbort(input.signal);
      }
      const value = await ctx.tools.get(call.name).execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
      return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
    };
    await writeRecoveryTask(home, taskId, plan, 'canary-observing', {
      kernel: normalizeCanaryVerification({ ...check, observations: 1 }),
      check, observations: 1,
    }, 'exp-replay-unavailable');
    const first = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1, toolTimeoutMs: mode === 'timeout' ? 40 : 1000 });
    stopHost(t, first);
    await first.internals.recoverPreviousTasks();
    const pending = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
    assert.equal(pending.phase, 'canary-observing');
    assert.equal(pending.verificationPending.status, 'unavailable');
    assert.equal(pending.verificationPending.reason, mode);
    assert.equal(kernel.calls.filter((row) => row.name === 'evolution_canary_observe').length, 0);
    await first.dispose();
    failMode = null;
    const second = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, second);
    await second.internals.recoverPreviousTasks();
    const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
    assert.equal(stable.error, null);
    const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
    assert.equal(observations.length, 1);
    assert.equal(observations[0].args.verificationKind, 'functional');
  }
});

test('a wrong value in a later live workload repetition rolls back with bound failure evidence', async (t) => {
  const home = temporary(t);
  const plan = workloadPlanFor();
  let promoted = false;
  let canaryCandidateCalls = 0;
  const kernel = fakeKernel();
  kernel.tools.set('evolution_probe', { execute: async (args) => {
    kernel.calls.push({ name: 'evolution_probe', args });
    return { scenarioId: 'paired-stats', scenarioDigest: 'sha256:paired', comparison: { benefit: true, workload: { sufficient: true } } };
  } });
  const basePromote = kernel.tools.get('evolution_promote').execute;
  kernel.tools.set('evolution_promote', { execute: async (args) => {
    const result = await basePromote(args);
    if (args.confirmation === true) promoted = true;
    return result;
  } });
  const toolCalls = [];
  const ctx = fakeCtx(kernel, plan, { official_stats: statsTool(toolCalls, 'official_stats') });
  const originalGet = ctx.tools.get.bind(ctx.tools);
  ctx.tools.get = (name) => {
    if (name === plan.tool) {
      if (!kernel.state.candidateVisible) return null;
      return { execute: async (args) => {
        toolCalls.push({ tool: plan.tool, arguments: structuredClone(args) });
        if (promoted) {
          canaryCandidateCalls += 1;
          if (canaryCandidateCalls === 4) return { characters: 99, lines: 1 };
        }
        return { characters: args.text.length, lines: args.text.split('\n').length };
      } };
    }
    return originalGet(name);
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, toolTimeoutMs: 1000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(failed.error.code, 'E_DESKTOP_CANARY_REGRESSION');
  assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
  assert.equal(canaryCandidateCalls, 4, 'two canary samples and one target step in the first repetition precede the second repetition mismatch');
  assert.deepEqual(toolCalls.map((entry) => entry.tool), [
    plan.tool, plan.tool, // trial samples
    plan.tool, plan.tool, // canary samples
    plan.tool, 'official_stats', // first repetition
    plan.tool, // second repetition target mismatches before its control
  ]);
  const regression = kernel.calls.filter((row) => row.name === 'evolution_canary_observe' && row.args.metricRegression === true);
  assert.equal(regression.length, 1);
  assert.equal(regression[0].args.verificationKind, 'workload');
  assert.equal(regression[0].args.evidence.workloadCheck.matched, false);
  assert.match(regression[0].args.evidence.workloadCheck.bindingDigest, /^[a-f0-9]{64}$/);
});

test('a missing candidate tool during canary stays a measured regression, not unavailable', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  let promoted = false;
  const kernel = fakeKernel();
  const basePromote = kernel.tools.get('evolution_promote').execute;
  kernel.tools.set('evolution_promote', { execute: async (args) => {
    const result = await basePromote(args);
    if (args.confirmation === true) promoted = true;
    return result;
  } });
  const ctx = fakeCtx(kernel, plan);
  ctx.tools.execute = async (input) => {
    const call = input.calls[0];
    const tool = ctx.tools.get(call.name);
    if (tool === null) return { results: [{ callId: call.id, result: { isError: true, error: { message: 'missing', info: { code: 'UNKNOWN_TOOL' } } } }], additionalContexts: [], concluded: false };
    const value = await tool.execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
    return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
  };
  const originalGet = ctx.tools.get;
  ctx.tools.get = (name) => (promoted && name === plan.tool ? null : originalGet(name));
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, toolTimeoutMs: 1000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(failed.error.code, 'E_DESKTOP_CANARY_REGRESSION');
  assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
  const regression = kernel.calls.filter((row) => row.name === 'evolution_canary_observe' && row.args.metricRegression === true);
  assert.equal(regression.length, 1);
});

test('candidate errors carrying timeout or no-result codes are still measured regressions', async (t) => {
  for (const code of ['TOOL_TIMEOUT', 'E_DESKTOP_TOOL_NO_RESULT']) {
    const home = temporary(t);
    const plan = planFor(mintTaskId());
    let promoted = false;
    const kernel = fakeKernel();
    const basePromote = kernel.tools.get('evolution_promote').execute;
    kernel.tools.set('evolution_promote', { execute: async (args) => {
      const result = await basePromote(args);
      if (args.confirmation === true) promoted = true;
      return result;
    } });
    const ctx = fakeCtx(kernel, plan);
    ctx.tools.execute = async (input) => {
      const call = input.calls[0];
      if (promoted && call.name === plan.tool) {
        return { results: [{ callId: call.id, result: { isError: true, error: { message: 'candidate threw', info: { code } } } }], additionalContexts: [], concluded: false };
      }
      const value = await ctx.tools.get(call.name).execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
      return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
    };
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, toolTimeoutMs: 1000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
    stopHost(t, host);
    const taskId = await submit(home, plan);
    await host.start();
    await approveWhenWaiting(home, taskId);
    const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
    assert.equal(failed.error.code, 'E_DESKTOP_CANARY_REGRESSION');
    assert.equal(failed.verificationPending ?? null, null);
    const regression = kernel.calls.filter((row) => row.name === 'evolution_canary_observe' && row.args.metricRegression === true);
    assert.equal(regression.length, 1, `a candidate-thrown ${code} error is never treated as pipeline unavailability`);
  }
});

test('a restarted workload observation submission with no result stays replayable without unavailable evidence', async (t) => {
  const home = temporary(t);
  const plan = workloadPlanFor();
  const taskId = mintTaskId();
  const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(plan.plan.verification), observations: 2 });
  assert.ok(normalized && normalized.kind === 'candidate-workload');
  const kernel = fakeKernel({ facts: factsWriter(home) });
  kernel.state.candidateVisible = true;
  kernel.state.workloadObligation = { bindingDigest: normalized.bindingDigest, requiredObservations: 2 };
  const toolCalls = [];
  let submitFail = true;
  const ctx = candidateCtx(kernel, plan, toolCalls);
  ctx.get = (name) => name === 'agentPresets' ? { resolve: async () => ({ id: 'official-default' }), mount: async () => {} } : null;
  ctx.tools.execute = async (input) => {
    const call = input.calls[0];
    if (submitFail && call.name === 'evolution_canary_observe') return { results: [], additionalContexts: [], concluded: false };
    const tool = ctx.tools.get(call.name);
    const value = await tool.execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
    return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
  };
  await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
    kernel: publicWorkloadObligation(normalized),
    workload: normalized.descriptor,
    observations: 2,
  });
  const first = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, first);
  await first.internals.recoverPreviousTasks();
  const pending = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
  assert.equal(pending.phase, 'canary-observing');
  assert.equal(pending.error ?? null, null);
  assert.equal(pending.verificationPending ?? null, null, 'observation submission failure is not verification unavailability');
  assert.equal(kernel.calls.filter((row) => row.name === 'evolution_canary_observe').length, 0);
  assert.equal(kernel.state.reverts, 0);
  await first.dispose();
  submitFail = false;
  const second = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, second);
  await second.internals.recoverPreviousTasks();
  const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(stable.error, null);
  const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
  assert.equal(observations.length, 2);
  assert.ok(observations.every((row) => row.args.verificationKind === 'workload' && row.args.metricRegression === false));
  assert.equal(kernel.state.reverts, 0);
});

test('a request whose body taskId differs from its filename is rejected before execution', async (t) => {
  const { home, kernel, host, channel } = harness(t);
  const filenameId = mintTaskId();
  const bodyId = mintTaskId();
  const request = requestFor(bodyId, planFor(bodyId).plan);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${filenameId}.json`), `${JSON.stringify(request, null, 2)}\n`, { mode: 0o600 });
  await host.start();
  const state = await waitForState(home, filenameId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TASK_ID_MISMATCH');
  assert.equal(kernel.calls.length, 0, 'a mismatched request must not reach the kernel');
  // A later scan must not rewrite the terminal state: the pending check comes
  // before every branch that writes a failed state.
  const file = path.join(channel.state, `${filenameId}.json`);
  const bytes = await fsp.readFile(file, 'utf8');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(await fsp.readFile(file, 'utf8'), bytes);
});

test('another live instance in the same process keeps its claim and gets no failed state', async (t) => {
  const { home, host, channel } = harness(t);
  const taskId = mintTaskId();
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.claims, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), '{"broken":');
  const claimFile = path.join(channel.claims, `${taskId}.lock`);
  const claimBytes = `${JSON.stringify({ pid: process.pid, instanceId: 'other-live-instance', at: new Date().toISOString(), request: `${taskId}.json` })}\n`;
  await fsp.writeFile(claimFile, claimBytes, { mode: 0o600 });
  await host.start();
  await new Promise((resolve) => setTimeout(resolve, 200));
  // The contending scan must not reclaim a claim held by a live same-pid
  // instance, and must not write a failed state for the malformed request.
  assert.equal(await fsp.readFile(claimFile, 'utf8'), claimBytes);
  await assert.rejects(fsp.readFile(path.join(channel.state, `${taskId}.json`)));
});

test('startup recovery leaves a task owned by another live same-process instance alone', async (t) => {
  const { home, host, channel } = harness(t);
  const taskId = mintTaskId();
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.mkdir(channel.claims, { recursive: true });
  let state = createTaskState({ taskId, host: { pid: process.pid, instanceId: 'other-live-instance' } });
  state = transitionTaskState(state, 'running', {}, new Date().toISOString());
  await fsp.writeFile(path.join(channel.state, `${taskId}.json`), `${JSON.stringify(state)}\n`);
  await fsp.writeFile(path.join(channel.claims, `${taskId}.lock`), `${JSON.stringify({
    pid: process.pid, instanceId: 'other-live-instance', at: new Date().toISOString(), request: `${taskId}.json`,
  })}\n`, { mode: 0o600 });
  await host.start();
  const after = JSON.parse(await fsp.readFile(path.join(channel.state, `${taskId}.json`), 'utf8'));
  assert.equal(after.phase, 'running', 'another live instance still owns the running task');
});

test('startup recovery backs off when another live instance holds the task claim', async (t) => {
  const { home, host, channel } = harness(t);
  const taskId = mintTaskId();
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.mkdir(channel.claims, { recursive: true });
  // The state names a dead owner, so the pid check cannot protect the task;
  // only the live claim (a different instance in this same process) can.
  let state = createTaskState({ taskId, host: { pid: 999999, instanceId: 'dead-owner' } });
  state = transitionTaskState(state, 'running', {}, new Date().toISOString());
  await fsp.writeFile(path.join(channel.state, `${taskId}.json`), `${JSON.stringify(state)}\n`);
  await fsp.writeFile(path.join(channel.claims, `${taskId}.lock`), `${JSON.stringify({
    pid: process.pid, instanceId: 'other-live-instance', at: new Date().toISOString(), request: `${taskId}.json`,
  })}\n`, { mode: 0o600 });
  await host.start();
  const after = JSON.parse(await fsp.readFile(path.join(channel.state, `${taskId}.json`), 'utf8'));
  assert.equal(after.phase, 'running', 'recovery must not mark a claimed task interrupted');
});
function contextPlanFor() {
  const host = "return { name: 'complete-read-line', inject: ['tools'], apply(ctx) {} };";
  return {
    host,
    plan: {
      proposal: {
        why: 'the model recovers from a truncated read line with a shell fallback',
        target: 'plugin:complete-read-line',
        impactScope: ['test'],
        successMetrics: ['fewer tool calls on the same task'],
        improvement: 'context-policy',
        benefitModel: { kind: 'workflow' },
      },
      composition: { name: 'complete-read-line', purpose: 'Complete a truncated read line before the next step', code: { host } },
      verification: {
        observations: 2,
        task: { id: 'read-long-line', prompt: 'read the long config', expect: 'FULL-LINE', runs: 3 },
        functionalCheck: {
          tool: 'read',
          arguments: { file_path: 'long.json', offset: 1, limit: 1 },
          resultPath: ['lines', '0', 'text'],
          expected: 'FULL-LINE',
        },
      },
      requestedTargetProfiles: ['acp'],
    },
  };
}

async function writeTaskEvidence(home, taskId, plan) {
  const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
  const task = plan.verification.task;
  const side = { sessions: 3, correct: 3, failures: 0, turns: 6, toolCalls: 3, tokens: 1000, durationMs: 1000 };
  const artifact = {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId,
    task: {
      id: task.id,
      promptSha256: sha(task.prompt),
      expectSha256: sha(task.expect),
      ...(task.answers === undefined ? {} : { answersSha256: taskAnswersDigest(task.answers) }),
    },
    candidateHostSha256: sha(plan.composition.code.host),
    model: 'test/model',
    host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs: { baseline: 3, candidate: 3 },
    baseline: { ...side, turns: 9, toolCalls: 6 },
    candidate: side,
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 3 },
    rounds: {
      baseline: [1, 2, 3].map((round) => ({
        round, turns: 3, toolCalls: 2, correct: true, failures: 0, usedCandidate: false, exercised: false,
      })),
      candidate: [1, 2, 3].map((round) => ({
        round, turns: 2, toolCalls: 1, correct: true, failures: 0, usedCandidate: false, exercised: true,
      })),
    },
  };
  const directory = taskChannelPaths(home).taskEvidence;
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, `${taskId}.json`), `${JSON.stringify(artifact)}\n`, { mode: 0o600 });
}

test('Desktop task host submits new efficiency evidence without rounds to the real measure validator', async (t) => {
  let readCalls = 0;
  const readTool = { execute: async () => {
    readCalls += 1;
    return { path: '/tmp/long.json', offset: 1, lines: [{ number: 1, text: kernel.state.candidateVisible ? 'FULL-LINE' : 'truncated' }], totalLines: 1 };
  } };
  const { home, kernel, host } = harness(t, { extraTools: { read: readTool } });
  const plan = contextPlanFor();
  kernel.tools.set('evolution_measure', {
    execute: async (args) => {
      kernel.calls.push({ name: 'evolution_measure', args });
      const verdict = validateTaskBenefit(args.observation.taskBenefit, {
        hostSha256: candidateSourceDigest(plan.plan.composition.code.host),
        taskId: args.taskId,
        improvement: 'context-policy',
        applicability: artifactHost,
      });
      if (!verdict.ok) {
        const error = new Error('E_EVOLUTION_TASK_EVIDENCE');
        error.code = 'E_EVOLUTION_TASK_EVIDENCE';
        error.message = `task benefit evidence rejected: ${verdict.issues.join('; ')}`;
        throw error;
      }
      return { ok: true, experimentId: 'exp-desktop-task-1', phase: 'measured', gates: GATES, decision: { kind: 'benefit', eligible: true } };
    },
  });
  const taskId = await submit(home, plan);
  await writeTaskEvidence(home, taskId, plan.plan);
  const file = path.join(taskChannelPaths(home).taskEvidence, `${taskId}.json`);
  const artifact = JSON.parse(await fsp.readFile(file, 'utf8'));
  delete artifact.rounds;
  await fsp.writeFile(file, `${JSON.stringify(artifact)}\n`, { mode: 0o600 });
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_EVOLUTION_TASK_EVIDENCE');
  assert.match(state.error.message, /taskBenefit\.rounds is required for efficiency evidence/);
  assert.ok(readCalls >= 2, 'the baseline and Trial functional checks ran before measurement');
  assert.ok(kernel.calls.some((call) => call.name === 'evolution_measure'));
  assert.equal(kernel.calls.some((call) => call.name === 'evolution_promote'), false);
  assert.equal(kernel.state.confirmedPromotions, 0);
});
const artifactHost = { dsh: '0.2.2-rc.3', cordis: '4.1.0' };

test('a context policy is functionally verified after the Trial mount and on every canary observation', async (t) => {
  let readCalls = 0;
  const readTool = { execute: async () => {
    readCalls += 1;
    // Before the Trial the official read still truncates; after the mount the
    // candidate must replace the line, or the functional check proves nothing.
    return { path: '/tmp/long.json', offset: 1, lines: [{ number: 1, text: kernel.state.candidateVisible ? 'FULL-LINE' : 'truncated' }], totalLines: 1 };
  } };
  const { home, kernel, host } = harness(t, { extraTools: { read: readTool } });
  const plan = contextPlanFor();
  const taskId = await submit(home, plan);
  await writeTaskEvidence(home, taskId, plan.plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.functionalCheck.baseline.present, true);
  assert.equal(state.functionalCheck.baseline.matched, false);
  assert.equal(state.functionalCheck.trial.matched, true);
  assert.ok(state.functionalCheck.canary.length >= 2, 'each canary observation must replay the functional check');
  assert.ok(state.functionalCheck.canary.every((check) => check.matched === true));
  const observations = kernel.calls.filter((call) => call.name === 'evolution_canary_observe');
  assert.ok(observations.length >= 2);
  assert.ok(observations.every((call) => call.args.evidence.functionalCheck?.matched === true));
  assert.equal(readCalls, 2 + observations.length, 'one baseline, one Trial and one check per canary observation');
});

test('a functional check whose baseline already matches is rejected before the Trial', async (t) => {
  const readTool = { execute: async () => ({ path: '/tmp/long.json', offset: 1, lines: [{ number: 1, text: 'FULL-LINE' }], totalLines: 1 }) };
  const { home, kernel, host } = harness(t, { extraTools: { read: readTool } });
  const plan = contextPlanFor();
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_FUNCTIONAL_CHECK');
  assert.equal(kernel.calls.some((call) => call.name === 'evolution_trial'), false, 'the Trial must not start when the baseline already satisfies the check');
  assert.ok(kernel.state.reverts >= 1);
});

test('a functional check cannot pass by deleting the expected field', async (t) => {
  const readTool = { execute: async () => ({ path: '/tmp/long.json', offset: 1, lines: [], totalLines: 0 }) };
  const { home, kernel, host } = harness(t, { extraTools: { read: readTool } });
  const plan = contextPlanFor();
  plan.plan.verification.functionalCheck.expected = null;
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_FUNCTIONAL_CHECK');
  assert.ok(kernel.calls.some((call) => call.name === 'evolution_trial'), 'the Trial ran, but the missing field must fail the check');
  assert.ok(kernel.state.reverts >= 1);
});

test('a mounted context policy whose declared effect never happens fails the Trial and is reverted', async (t) => {
  const readTool = { execute: async () => ({ path: '/tmp/long.json', offset: 1, lines: [{ number: 1, text: 'truncated' }], totalLines: 1 }) };
  const { home, kernel, host } = harness(t, { extraTools: { read: readTool } });
  const plan = contextPlanFor();
  const taskId = await submit(home, plan);
  await writeTaskEvidence(home, taskId, plan.plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_FUNCTIONAL_CHECK');
  assert.equal(kernel.state.confirmedPromotions, 0);
  assert.ok(kernel.state.reverts >= 1, 'an inactive candidate must be disposed before the task fails');
});

test('a context policy that stops taking effect during canary rolls the promotion back', async (t) => {
  let readCalls = 0;
  const readTool = { execute: async () => {
    readCalls += 1;
    // baseline -> truncated, Trial -> complete, canary -> truncated.
    return { path: '/tmp/long.json', offset: 1, lines: [{ number: 1, text: readCalls === 2 ? 'FULL-LINE' : 'truncated' }], totalLines: 1 };
  } };
  const { home, kernel, host } = harness(t, { extraTools: { read: readTool } });
  const plan = contextPlanFor();
  const taskId = await submit(home, plan);
  await writeTaskEvidence(home, taskId, plan.plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_CANARY_REGRESSION');
  assert.equal(kernel.state.reverts, 0, 'the kernel rollback owns a canary regression; a second revert must not run');
  const failedObservation = kernel.calls.filter((call) => call.name === 'evolution_canary_observe').at(-1);
  assert.equal(failedObservation.args.metricRegression, true);
});

function multiCheckPlan() {
  const host = "return { name: 'complete-three-reads', inject: ['tools'], apply(ctx) {} };";
  const values = { 'a.txt': 'VALUE-A', 'b.txt': 'VALUE-B', 'c.txt': 'VALUE-C' };
  return {
    host,
    values,
    plan: {
      proposal: {
        why: 'The model must complete three truncated reads and report a filename-to-value JSON mapping.',
        target: 'plugin:complete-three-reads',
        impactScope: ['test'],
        successMetrics: ['all three files answer correctly'],
        improvement: 'context-policy',
        benefitModel: { kind: 'workflow' },
      },
      composition: { name: 'complete-three-reads', purpose: 'Complete three truncated read results', code: { host } },
      verification: {
        observations: 2,
        task: {
          id: 'read-three-lines',
          prompt: 'Read a.txt b.txt c.txt and output one JSON object mapping each filename to its exact value.',
          expect: JSON.stringify(Object.values(values)),
          runs: 3,
          answers: values,
        },
        functionalChecks: Object.entries(values).map(([file, value]) => ({
          tool: 'read',
          arguments: { file_path: file, offset: 1, limit: 1 },
          resultPath: ['lines', '0', 'text'],
          expected: value,
        })),
      },
      requestedTargetProfiles: ['acp'],
    },
  };
}

function multiReadTool(values, isDegraded) {
  const reads = [];
  return {
    reads,
    execute: async (args) => {
      const file = args.file_path;
      reads.push(file);
      const value = isDegraded(file) ? 'truncated' : values[file];
      return { path: file, offset: 1, lines: [{ number: 1, text: value }], totalLines: 1 };
    },
  };
}

test('a multi-check context policy verifies every file after the Trial mount and on every canary observation', async (t) => {
  const home = temporary(t);
  const fixture = multiCheckPlan();
  const { plan, values } = fixture;
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const readTool = multiReadTool(values, () => !kernel.state.candidateVisible);
  const ctx = fakeCtx(kernel, plan, { read: readTool });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, fixture);
  await writeTaskEvidence(home, taskId, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.error, null);
  assert.equal(state.functionalCheck.baseline.length, 3);
  assert.ok(state.functionalCheck.baseline.every((entry) => entry.matched === false));
  assert.equal(state.functionalCheck.trial.length, 3);
  assert.ok(state.functionalCheck.trial.every((entry) => entry.matched === true));
  assert.ok(state.functionalCheck.canary.length >= 2);
  for (const observation of state.functionalCheck.canary) {
    assert.equal(observation.length, 3, 'each canary observation must replay all three checks');
    assert.ok(observation.every((entry) => entry.matched === true));
  }
  const observations = kernel.calls.filter((call) => call.name === 'evolution_canary_observe');
  assert.ok(observations.length >= 2);
  for (const call of observations) {
    assert.equal(call.args.verificationKind, 'functional');
    assert.equal(call.args.evidence.functionalChecks.length, 3);
    assert.ok(call.args.evidence.functionalChecks.every((entry) => entry.matched === true && /^[a-f0-9]{64}$/.test(entry.bindingDigest)));
    assert.equal(call.args.evidence.functionalCheck, undefined, 'a check set must not be flattened to one legacy check');
  }
  const confirmed = kernel.calls.find((call) => call.name === 'evolution_promote' && call.args.confirmation === true);
  assert.equal(confirmed.args.canaryVerification.checks.length, 3);
  assert.equal(confirmed.args.canaryVerification.observations, 2);
  assert.equal(readTool.reads.filter((file) => file === 'b.txt').length >= 3, true, 'b.txt is checked at baseline, Trial and canary');
});

function taskEvidenceArtifact({ taskId, candidateHost, task }) {
  const baseline = [1, 2, 3].map((round) => ({
    label: `baseline-${round}`, side: 'baseline', correct: true, exercised: true, usedCandidate: false,
    turns: 9, toolCalls: 6, failures: 0, tokens: 1000, durationMs: 1000,
  }));
  const candidate = [1, 2, 3].map((round) => ({
    label: `candidate-${round}`, side: 'candidate', correct: true, exercised: true, usedCandidate: false,
    turns: 6, toolCalls: 3, failures: 0, tokens: 1000, durationMs: 1000,
  }));
  return buildTaskBenefitArtifact({
    taskId,
    task,
    candidateHost,
    model: 'test/model',
    host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs: 3,
    baseline,
    candidate,
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 3 },
  });
}

test('task evidence matches the plan after shared task text normalization', async (t) => {
  for (const [label, prompt, expect] of [
    ['plain', 'Count letters.', '3'],
    ['trailing newline', 'Count letters.\n', '3'],
    ['surrounding spaces', '  Count letters.  ', ' 3 '],
    ['CRLF', '\r\nCount letters.\r\n', '\t3\r\n'],
  ]) {
    const home = temporary(t);
    const fixture = contextPlanFor();
    const declared = fixture.plan.verification.task;
    declared.prompt = prompt;
    declared.expect = expect;
    const kernel = fakeKernel({ facts: factsWriter(home) });
    const readTool = { execute: async () => ({
      path: '/tmp/long.json', offset: 1,
      lines: [{ number: 1, text: kernel.state.candidateVisible ? 'FULL-LINE' : 'truncated' }],
      totalLines: 1,
    }) };
    const ctx = fakeCtx(kernel, fixture.plan, { read: readTool });
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
    stopHost(t, host);
    const taskId = await submit(home, fixture);
    const task = normalizeTask({ id: declared.id, prompt, expect });
    const artifact = taskEvidenceArtifact({ taskId, candidateHost: fixture.host, task });
    const directory = taskChannelPaths(home).taskEvidence;
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(path.join(directory, `${taskId}.json`), `${JSON.stringify(artifact)}\n`, { mode: 0o600 });
    await host.start();
    const state = await waitForState(home, taskId, (value) => value.phase === 'awaiting-owner-confirmation' || value.phase === 'failed' || value.phase === 'interrupted');
    assert.equal(state.error ?? null, null, `${label}: ${state.error?.code ?? ''} ${state.error?.message ?? ''}`);
    assert.equal(state.phase, 'awaiting-owner-confirmation', label);
    assert.equal(kernel.calls.some((call) => call.name === 'evolution_measure'), true, `${label} must enter measurement`);
  }
});

test('task evidence for a changed prompt or expect body is still rejected', async (t) => {
  for (const [field, changedPrompt, changedExpect] of [
    ['prompt', 'Count letters!', '3'],
    ['expect', 'Count letters.', '4'],
  ]) {
    const home = temporary(t);
    const fixture = contextPlanFor();
    const declared = fixture.plan.verification.task;
    declared.prompt = 'Count letters.\n';
    declared.expect = '3';
    const kernel = fakeKernel({ facts: factsWriter(home) });
    const readTool = { execute: async () => ({
      path: '/tmp/long.json', offset: 1,
      lines: [{ number: 1, text: kernel.state.candidateVisible ? 'FULL-LINE' : 'truncated' }],
      totalLines: 1,
    }) };
    const ctx = fakeCtx(kernel, fixture.plan, { read: readTool });
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
    stopHost(t, host);
    const taskId = await submit(home, fixture);
    const task = normalizeTask({ id: declared.id, prompt: changedPrompt, expect: changedExpect });
    const artifact = taskEvidenceArtifact({ taskId, candidateHost: fixture.host, task });
    const directory = taskChannelPaths(home).taskEvidence;
    await fsp.mkdir(directory, { recursive: true });
    await fsp.writeFile(path.join(directory, `${taskId}.json`), `${JSON.stringify(artifact)}\n`, { mode: 0o600 });
    await host.start();
    const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
    assert.equal(state.error.code, 'E_DESKTOP_TASK_EVIDENCE_MISMATCH', field);
    assert.match(state.error.message, new RegExp(field), field);
    assert.equal(kernel.calls.some((call) => call.name === 'evolution_measure'), false);
  }
});

test('task evidence must carry the structured answer contract digest the plan declared', async (t) => {
  const home = temporary(t);
  const fixture = multiCheckPlan();
  const { plan, values } = fixture;
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const readTool = multiReadTool(values, () => !kernel.state.candidateVisible);
  const ctx = fakeCtx(kernel, plan, { read: readTool });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, fixture);
  await writeTaskEvidence(home, taskId, plan);
  const file = path.join(taskChannelPaths(home).taskEvidence, `${taskId}.json`);
  const artifact = JSON.parse(await fsp.readFile(file, 'utf8'));
  delete artifact.task.answersSha256;
  await fsp.writeFile(file, `${JSON.stringify(artifact)}\n`, { mode: 0o600 });
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TASK_EVIDENCE_MISMATCH');
  assert.match(state.error.message, /answer contract/);
  assert.equal(kernel.calls.some((call) => call.name === 'evolution_measure'), false);
  assert.ok(kernel.state.reverts >= 1);
});

test('an incomplete task benefit artifact is refused before measure or promote', async (t) => {
  const readTool = { execute: async () => ({
    path: '/tmp/long.json',
    offset: 1,
    lines: [{ number: 1, text: kernel.state.candidateVisible ? 'FULL-LINE' : 'truncated' }],
    totalLines: 1,
  }) };
  const { home, kernel, host } = harness(t, { extraTools: { read: readTool } });
  const plan = contextPlanFor();
  const taskId = await submit(home, plan);
  await writeTaskEvidence(home, taskId, plan.plan);
  const file = path.join(taskChannelPaths(home).taskEvidence, `${taskId}.json`);
  const artifact = JSON.parse(await fsp.readFile(file, 'utf8'));
  artifact.complete = false;
  await fsp.writeFile(file, `${JSON.stringify(artifact)}\n`, { mode: 0o600 });
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TASK_EVIDENCE_INCOMPLETE');
  assert.match(state.error.message, /incomplete/i);
  assert.equal(kernel.calls.some((call) => call.name === 'evolution_measure'), false);
  assert.equal(kernel.calls.some((call) => call.name === 'evolution_promote'), false);
  assert.equal(kernel.state.confirmedPromotions, 0);
});

test('a Trial with one failing deterministic file check stops before the owner gate', async (t) => {
  const home = temporary(t);
  const fixture = multiCheckPlan();
  const { plan, values } = fixture;
  const kernel = fakeKernel({ facts: factsWriter(home) });
  // A is completed by the candidate; B and C remain truncated after the Trial mount.
  const readTool = multiReadTool(values, (file) => !kernel.state.candidateVisible || file !== 'a.txt');
  const ctx = fakeCtx(kernel, plan, { read: readTool });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, fixture);
  await writeTaskEvidence(home, taskId, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_FUNCTIONAL_CHECK');
  assert.equal(kernel.calls.some((call) => call.name === 'evolution_measure'), false, 'no measurement may be submitted when Trial verification fails');
  assert.equal(kernel.calls.some((call) => call.name === 'evolution_promote'), false, 'a failing Trial check must not reach the owner gate');
  assert.equal(kernel.state.confirmedPromotions, 0);
  assert.ok(kernel.state.reverts >= 1);
  assert.equal(readTool.reads.filter((file) => file === 'b.txt').length, 2, 'baseline and Trial both checked b.txt');
  assert.equal(readTool.reads.filter((file) => file === 'c.txt').length, 2, 'baseline and Trial both checked c.txt');
});

test('a canary observing B/C degradation after owner confirmation rolls the promotion back', async (t) => {
  const home = temporary(t);
  const fixture = multiCheckPlan();
  const { plan, values } = fixture;
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const basePromote = kernel.tools.get('evolution_promote').execute;
  let degraded = false;
  kernel.tools.set('evolution_promote', { execute: async (args) => {
    const result = await basePromote(args);
    if (args.confirmation === true) degraded = true;
    return result;
  } });
  const readTool = multiReadTool(values, (file) => {
    if (!kernel.state.candidateVisible) return true;
    if (!degraded) return false;
    return file !== 'a.txt';
  });
  const ctx = fakeCtx(kernel, plan, { read: readTool });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, fixture);
  await writeTaskEvidence(home, taskId, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_CANARY_REGRESSION');
  assert.equal(kernel.state.reverts, 0, 'the kernel rollback owns the canary regression');
  const observation = kernel.calls.filter((call) => call.name === 'evolution_canary_observe').at(-1);
  assert.equal(observation.args.metricRegression, true);
  assert.equal(observation.args.evidence.functionalChecks.length, 3);
  assert.deepEqual(observation.args.evidence.functionalChecks.map((entry) => entry.matched), [true, false, false]);
  const serialized = JSON.stringify(observation.args);
  assert.equal(serialized.includes('VALUE-A') || serialized.includes('VALUE-B') || serialized.includes('VALUE-C'), false,
    'canary evidence carries only digests/lengths, never the transformed file values');
  assert.equal(state.functionalCheck.trial.length, 3);
  assert.ok(state.functionalCheck.trial.every((entry) => entry.matched === true));
  const canary = state.functionalCheck.canary.at(-1);
  assert.equal(canary.length, 3);
  assert.deepEqual(canary.map((entry) => entry.matched), [true, false, false]);
});

test('a restarted host replays the complete multi-check canary obligation', async (t) => {
  for (const degrade of [false, true]) {
    const home = temporary(t);
    const fixture = multiCheckPlan();
  const { plan, values } = fixture;
    const taskId = mintTaskId();
    const rawChecks = plan.verification.functionalChecks;
    const kernelObligation = normalizeCanaryVerification({ checks: rawChecks, observations: 1 });
    const observed = [];
    const kernel = fakeKernel();
    kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
      observed.push(args);
      if (args.metricRegression === true) return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
      await factsWriter(home).write('exp-replay-multi');
      return { stable: true };
    } });
    const readTool = multiReadTool(values, (file) => degrade && file !== 'a.txt');
    const ctx = fakeCtx(kernel, plan, { read: readTool });
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    const channel = taskChannelPaths(home);
    await fsp.mkdir(channel.inbox, { recursive: true });
    await fsp.mkdir(channel.state, { recursive: true });
    await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
    await fsp.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
      schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
      phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      experimentId: 'exp-replay-multi', candidateSourceSha256: 'e'.repeat(64),
      approval: { experimentId: 'exp-replay-multi', targetProfiles: ['acp'] },
      canaryVerification: { kernel: kernelObligation, checks: rawChecks, observations: 1 },
    }));
    await host.internals.recoverPreviousTasks();
    assert.deepEqual(new Set(readTool.reads), new Set(['a.txt', 'b.txt', 'c.txt']),
      'a restart must replay every declared check, not only the first one');
    assert.equal(observed.length, 1);
    assert.equal(observed[0].verificationKind, 'functional');
    assert.equal(observed[0].evidence.functionalChecks.length, 3);
    if (degrade) {
      assert.equal(observed[0].metricRegression, true);
      assert.deepEqual(observed[0].evidence.functionalChecks.map((entry) => entry.matched), [true, false, false]);
      const state = JSON.parse(await fsp.readFile(path.join(channel.state, `${taskId}.json`), 'utf8'));
      assert.equal(state.phase, 'interrupted');
    } else {
      assert.equal(observed[0].metricRegression, false);
      assert.ok(observed[0].evidence.functionalChecks.every((entry) => entry.matched === true));
      const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
      assert.equal(state.error, null);
    }
  }
});

test('a tampered restart obligation with partial checks is refused instead of replayed', async (t) => {
  const home = temporary(t);
  const fixture = multiCheckPlan();
  const { plan, values } = fixture;
  const taskId = mintTaskId();
  const rawChecks = plan.verification.functionalChecks;
  const kernelObligation = normalizeCanaryVerification({ checks: rawChecks, observations: 1 });
  const observed = [];
  const kernel = fakeKernel();
  kernel.tools.set('evolution_canary_observe', { execute: async (args) => { observed.push(args); return { stable: true }; } });
  const readTool = multiReadTool(values, () => false);
  const ctx = fakeCtx(kernel, plan, { read: readTool });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
  await fsp.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-replay-tampered', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-replay-tampered' },
    canaryVerification: { kernel: kernelObligation, checks: [rawChecks[0]], observations: 1 },
  }));
  assert.deepEqual(await host.internals.recoverPreviousTasks(), []);
  assert.equal(observed.length, 0, 'a partial descriptor set that does not match the kernel binding is not replayed');
  assert.equal(readTool.reads.length, 0);
  const state = JSON.parse(await fsp.readFile(path.join(channel.state, `${taskId}.json`), 'utf8'));
  assert.equal(state.phase, 'canary-observing', 'a partial descriptor set stays replayable until the kernel proves a terminal state');
  assert.equal(state.error ?? null, null);
});

test('E9: task evidence mode binding rejects repair/efficiency mismatches and accepts matching repair', () => {
  const repairDeclared = { mode: 'repair' };

  // A repair plan cannot be substantiated by an efficiency artifact.
  assert.throws(
    () => assertTaskEvidenceModeBinding(repairDeclared, { task: { mode: 'efficiency' } }),
    (error) => error?.code === 'E_DESKTOP_TASK_EVIDENCE_MISMATCH' && /mode/.test(error.message),
  );

  // An artifact without a mode describes the default efficiency contract.
  assert.throws(
    () => assertTaskEvidenceModeBinding(repairDeclared, { task: {} }),
    (error) => error?.code === 'E_DESKTOP_TASK_EVIDENCE_MISMATCH' && /mode/.test(error.message),
  );

  // Matching repair evidence passes the mode binding.
  assert.doesNotThrow(
    () => assertTaskEvidenceModeBinding(repairDeclared, { task: { mode: 'repair' } }),
  );
});

test('an ineligible measurement names qualityControl, not runtimeRecovered, and never promotes', async (t) => {
  const { home, plan, kernel, host } = harness(t);
  const gates = {
    realBenefit: true,
    measuredEvidence: true,
    repeatable: true,
    regressionTest: true,
    reversible: true,
    cleanupEvidence: true,
    noOrphans: true,
    runtimeRecovered: false,
    workflowBenefit: true,
    taskBenefit: true,
    qualityControl: false,
    eligible: false,
  };
  kernel.tools.set('evolution_measure', {
    execute: async (args) => {
      kernel.calls.push({ name: 'evolution_measure', args });
      return {
        ok: true,
        experimentId: 'exp-desktop-task-1',
        phase: 'measured',
        gates,
        decision: { kind: 'insufficient-evidence', eligible: false, gates },
      };
    },
  });
  const taskId = await submit(home, plan);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_BENEFIT_UNPROVEN');
  assert.match(state.error.message, /qualityControl/);
  assert.equal(state.error.message.includes('runtimeRecovered'), false);
  assert.equal(kernel.calls.some((call) => call.name === 'evolution_promote'), false);
});

test('dispose during a paused ready publication leaves no ready document, watcher or interval', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 37, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const channel = taskChannelPaths(home);

  let releaseRename;
  const renameGate = new Promise((resolve) => { releaseRename = resolve; });
  let markEntered;
  const renameEntered = new Promise((resolve) => { markEntered = resolve; });
  const originalRename = fsp.rename;
  const originalWatch = fs.watch;
  const originalSetInterval = globalThis.setInterval;
  let paused = false;
  let watchCalls = 0;
  let intervalCalls = 0;
  fsp.rename = async function observedRename(from, to) {
    if (!paused && to === channel.ready) {
      paused = true;
      markEntered();
      await renameGate;
    }
    return originalRename.call(fsp, from, to);
  };
  fs.watch = (...args) => {
    watchCalls += 1;
    return originalWatch(...args);
  };
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === 37) intervalCalls += 1;
    return originalSetInterval(fn, ms, ...rest);
  };
  try {
    const starting = host.start();
    await renameEntered;
    await host.dispose();
    releaseRename();
    await starting;
  } finally {
    fsp.rename = originalRename;
    fs.watch = originalWatch;
    globalThis.setInterval = originalSetInterval;
    if (!paused) releaseRename();
  }

  await assert.rejects(fsp.readFile(channel.ready), { code: 'ENOENT' });
  assert.equal(watchCalls, 0, 'a stopped start must not create an inbox watcher');
  assert.equal(intervalCalls, 0, 'a stopped start must not create a scan interval');

  const taskId = await submit(home, plan);
  const successorKernel = fakeKernel({ facts: factsWriter(home) });
  const successorCtx = fakeCtx(successorKernel, plan);
  const successor = createDesktopTaskHost(successorCtx, { dshHome: home, scanIntervalMs: 0, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, successor);
  await successor.start();
  await approveWhenWaiting(home, taskId);
  const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(stable.phase, 'stable');
});

test('concurrent starts elect one ready owner and a non-owner dispose preserves that ready', async (t) => {
  const home = temporary(t);
  const channel = taskChannelPaths(home);
  let entered = 0;
  let markBoth;
  const bothEntered = new Promise((resolve) => { markBoth = resolve; });
  let releaseLoader;
  const loaderGate = new Promise((resolve) => { releaseLoader = resolve; });
  const loaderCtx = (plan) => {
    const ctx = fakeCtx(fakeKernel(), plan);
    ctx.get = (name) => name === 'loader' ? {
      await: async () => {
        entered += 1;
        if (entered === 2) markBoth();
        await loaderGate;
      },
    } : null;
    return ctx;
  };
  const planA = planFor(mintTaskId());
  const planB = planFor(mintTaskId());
  const hostA = createDesktopTaskHost(loaderCtx(planA), { dshHome: home, scanIntervalMs: 37, settlePollMs: 1 });
  const hostB = createDesktopTaskHost(loaderCtx(planB), { dshHome: home, scanIntervalMs: 37, settlePollMs: 1 });
  stopHost(t, hostA);
  stopHost(t, hostB);

  const originalWatch = fs.watch;
  const originalSetInterval = globalThis.setInterval;
  let watchCalls = 0;
  let intervalCalls = 0;
  fs.watch = (...args) => {
    watchCalls += 1;
    return originalWatch(...args);
  };
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === 37) intervalCalls += 1;
    return originalSetInterval(fn, ms, ...rest);
  };
  try {
    const startingA = hostA.start();
    const startingB = hostB.start();
    await bothEntered;
    releaseLoader();
    await Promise.all([startingA, startingB]);
  } finally {
    fs.watch = originalWatch;
    globalThis.setInterval = originalSetInterval;
  }

  const ready = JSON.parse(await fsp.readFile(channel.ready, 'utf8'));
  assert.equal([hostA, hostB].filter((host) => host.instanceId === ready.instanceId).length, 1,
    'the ready document must belong to exactly one started instance');
  assert.equal(watchCalls, 1, 'only the ready owner creates an inbox watcher');
  assert.equal(intervalCalls, 1, 'only the ready owner creates a scan interval');
  const owner = hostA.instanceId === ready.instanceId ? hostA : hostB;
  const nonOwner = owner === hostA ? hostB : hostA;
  assert.equal(nonOwner.foreignHost()?.instanceId, ready.instanceId);
  assert.equal(owner.foreignHost(), null);

  await nonOwner.dispose();
  assert.deepEqual(JSON.parse(await fsp.readFile(channel.ready, 'utf8')), ready,
    'disposing the non-owner must leave the live ready document untouched');
  await owner.dispose();
  await assert.rejects(fsp.readFile(channel.ready), { code: 'ENOENT' });
});

test('dispose removes only a ready document owned by the disposing instance', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const channel = taskChannelPaths(home);
  const host = createDesktopTaskHost(fakeCtx(fakeKernel(), plan), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  await host.start();
  const ready = JSON.parse(await fsp.readFile(channel.ready, 'utf8'));
  assert.equal(ready.instanceId, host.instanceId);
  const foreign = { ...ready, instanceId: 'another-live-owner', pid: process.pid };
  await writeJson(channel.ready, foreign);
  await host.dispose();
  assert.deepEqual(JSON.parse(await fsp.readFile(channel.ready, 'utf8')), foreign,
    'a stale ownsReady flag must not delete another live owner\'s ready');
});

test('a stop request before a queued task runs leaves it pending for the successor', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const originalWatch = fs.watch;
  fs.watch = () => ({ on() {}, close() {} });
  try { await host.start(); } finally { fs.watch = originalWatch; }
  await host.kick();

  const taskId = await submit(home, plan);
  const channel = taskChannelPaths(home);
  const queued = host.kick();
  const disposing = host.dispose();
  await Promise.all([queued, disposing]);

  await assert.rejects(fsp.readFile(path.join(channel.state, `${taskId}.json`)), { code: 'ENOENT' });
  await assert.rejects(fsp.readFile(path.join(channel.claims, `${taskId}.lock`)), { code: 'ENOENT' });
  assert.equal(ctx.created.length, 0, 'a stopped host must not create an agent for a queued task');
  assert.equal(kernel.calls.length, 0);

  const successorKernel = fakeKernel({ facts: factsWriter(home) });
  const successorCtx = fakeCtx(successorKernel, plan);
  const successor = createDesktopTaskHost(successorCtx, { dshHome: home, scanIntervalMs: 0, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, successor);
  await successor.start();
  await approveWhenWaiting(home, taskId);
  const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(stable.phase, 'stable');
});

test('a stop request during the pending scan does not claim the task', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const originalWatch = fs.watch;
  fs.watch = () => ({ on() {}, close() {} });
  try { await host.start(); } finally { fs.watch = originalWatch; }
  await host.kick();

  const taskId = await submit(home, plan);
  const channel = taskChannelPaths(home);
  const inboxFile = path.join(channel.inbox, `${taskId}.json`);
  const originalReadFile = fsp.readFile;
  let releaseRead;
  const readGate = new Promise((resolve) => { releaseRead = resolve; });
  let markReadEntered;
  const readEntered = new Promise((resolve) => { markReadEntered = resolve; });
  let paused = false;
  fsp.readFile = async function observedReadFile(file, ...args) {
    if (!paused && file === inboxFile) {
      paused = true;
      markReadEntered();
      await readGate;
    }
    return originalReadFile.call(this, file, ...args);
  };
  try {
    const pumping = host.kick();
    await readEntered;
    const disposing = host.dispose();
    releaseRead();
    await Promise.all([pumping, disposing]);
  } finally {
    fsp.readFile = originalReadFile;
    if (!paused) releaseRead();
  }

  await assert.rejects(fsp.readFile(path.join(channel.state, `${taskId}.json`)), { code: 'ENOENT' });
  await assert.rejects(fsp.readFile(path.join(channel.claims, `${taskId}.lock`)), { code: 'ENOENT' });
  assert.equal(ctx.created.length, 0, 'a stopped scan must not create an agent for the pending task');
  assert.equal(kernel.calls.length, 0);

  const successorKernel = fakeKernel({ facts: factsWriter(home) });
  const successorCtx = fakeCtx(successorKernel, plan);
  const successor = createDesktopTaskHost(successorCtx, { dshHome: home, scanIntervalMs: 0, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, successor);
  await successor.start();
  await approveWhenWaiting(home, taskId);
  const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(stable.phase, 'stable');
});

test('a stop request while the previous task finishes does not start the queued task', async (t) => {
  const home = temporary(t);
  const planA = planFor(mintTaskId());
  const planB = planFor(mintTaskId());
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, planA);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const originalWatch = fs.watch;
  fs.watch = () => ({ on() {}, close() {} });
  try { await host.start(); } finally { fs.watch = originalWatch; }

  const taskA = await submit(home, planA);
  void host.kick();
  await waitForState(home, taskA, (value) => value.phase === 'awaiting-owner-confirmation');
  const taskB = await submit(home, planB);
  const channel = taskChannelPaths(home);
  const queuedKick = host.kick();
  const disposing = host.dispose();
  await Promise.all([queuedKick, disposing]);

  const interruptedA = await waitForState(home, taskA, (value) => value.phase === 'interrupted');
  assert.equal(interruptedA.error.code, 'E_DESKTOP_HOST_STOPPED');
  assert.equal(kernel.state.reverts, 1, 'the accepted task keeps its bounded shutdown revert cleanup');
  assert.deepEqual(ctx.created.map((entry) => entry.sessionId), [`desktop-task-${taskA}`],
    'only the accepted task gets an agent identity');
  await assert.rejects(fsp.readFile(path.join(channel.claims, `${taskA}.lock`)), { code: 'ENOENT' });
  await assert.rejects(fsp.readFile(path.join(channel.state, `${taskB}.json`)), { code: 'ENOENT' });
  await assert.rejects(fsp.readFile(path.join(channel.claims, `${taskB}.lock`)), { code: 'ENOENT' });

  const successorKernel = fakeKernel({ facts: factsWriter(home) });
  const successorCtx = fakeCtx(successorKernel, planB);
  const successor = createDesktopTaskHost(successorCtx, { dshHome: home, scanIntervalMs: 0, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, successor);
  await successor.start();
  await approveWhenWaiting(home, taskB);
  const stableB = await waitForState(home, taskB, (value) => value.phase === 'stable');
  assert.equal(stableB.phase, 'stable');
});

test('a successor starting during the previous owner ready cleanup becomes the sole owner', async (t) => {
  const home = temporary(t);
  const channel = taskChannelPaths(home);
  const publishLockPath = path.join(channel.root, '.host-publish.lock');
  const oldPlan = planFor(mintTaskId());
  const successorPlan = planFor(mintTaskId());
  const oldCtx = fakeCtx(fakeKernel(), oldPlan);
  const oldHost = createDesktopTaskHost(oldCtx, { dshHome: home, scanIntervalMs: 37, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, oldHost);

  let releaseRename;
  const renameGate = new Promise((resolve) => { releaseRename = resolve; });
  let markRenameEntered;
  const renameEntered = new Promise((resolve) => { markRenameEntered = resolve; });
  let releaseOldRead;
  const oldReadGate = new Promise((resolve) => { releaseOldRead = resolve; });
  let markOldReadEntered;
  const oldReadEntered = new Promise((resolve) => { markOldReadEntered = resolve; });
  let markSuccessorRead;
  const successorRead = new Promise((resolve) => { markSuccessorRead = resolve; });
  let markSuccessorLockAttempt;
  const successorLockAttempt = new Promise((resolve) => { markSuccessorLockAttempt = resolve; });

  const originalRename = fsp.rename;
  const originalReadFile = fsp.readFile;
  const originalLink = fsp.link;
  const originalWatch = fs.watch;
  const originalSetInterval = globalThis.setInterval;
  let renamed = false;
  let armed = false;
  let oldReadPaused = false;
  let watchCalls = 0;
  let intervalCalls = 0;

  const restore = () => {
    releaseRename();
    releaseOldRead();
    fsp.rename = originalRename;
    fsp.readFile = originalReadFile;
    fsp.link = originalLink;
    fs.watch = originalWatch;
    globalThis.setInterval = originalSetInterval;
  };
  onTeardown(t, restore);

  fsp.rename = async function observedRename(from, to) {
    if (!renamed && to === channel.ready) {
      renamed = true;
      markRenameEntered();
      await renameGate;
    }
    return originalRename.call(fsp, from, to);
  };
  fsp.readFile = async function observedReadyRead(file, ...args) {
    if (file === channel.ready && armed) {
      if (!oldReadPaused) {
        oldReadPaused = true;
        markOldReadEntered();
        await oldReadGate;
      } else {
        markSuccessorRead();
      }
    }
    return originalReadFile.call(this, file, ...args);
  };
  fsp.link = async function observedLink(from, to) {
    if (armed && to === publishLockPath) markSuccessorLockAttempt();
    return originalLink.call(fsp, from, to);
  };
  fs.watch = (...args) => {
    watchCalls += 1;
    return originalWatch(...args);
  };
  globalThis.setInterval = (fn, ms, ...rest) => {
    if (ms === 37) intervalCalls += 1;
    return originalSetInterval(fn, ms, ...rest);
  };

  let successor;
  let successorKernel;
  try {
    const startingOld = oldHost.start();
    await renameEntered;
    await oldHost.dispose();
    armed = true;
    releaseRename();
    await oldReadEntered;
    assert.equal(fs.existsSync(channel.ready), true, 'the old ready exists while its cleanup read is paused');

    successorKernel = fakeKernel({ facts: factsWriter(home) });
    const successorCtx = fakeCtx(successorKernel, successorPlan);
    successor = createDesktopTaskHost(successorCtx, { dshHome: home, scanIntervalMs: 37, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
    stopHost(t, successor);
    const startingSuccessor = successor.start();
    await Promise.race([successorRead, successorLockAttempt, startingSuccessor]);
    releaseOldRead();
    await startingOld;
    await startingSuccessor;
  } finally {
    restore();
  }

  const ready = JSON.parse(await fsp.readFile(channel.ready, 'utf8'));
  assert.equal(ready.instanceId, successor.instanceId, 'the successor must become the sole ready owner after old cleanup');
  assert.equal(successor.foreignHost(), null);
  assert.equal(oldHost.foreignHost(), null);
  assert.equal(watchCalls, 1, 'only the successor creates an inbox watcher');
  assert.equal(intervalCalls, 1, 'only the successor creates a scan interval');

  const bystander = createDesktopTaskHost(fakeCtx(fakeKernel(), planFor(mintTaskId())), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, bystander);
  await bystander.start();
  assert.equal(bystander.foreignHost()?.instanceId, successor.instanceId);
  await bystander.dispose();
  assert.deepEqual(JSON.parse(await fsp.readFile(channel.ready, 'utf8')), ready,
    'a non-owner dispose must preserve the successor ready');

  const taskId = await submit(home, successorPlan);
  await approveWhenWaiting(home, taskId);
  const stable = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(stable.phase, 'stable');
});

// ---------------------------------------------------------------------------
// Publication facts: normal completion and durable-stable recovery share one
// classification so an unreadable index is never reported as Desktop-only.
// ---------------------------------------------------------------------------

async function completeStableTask(t, { requestedProfiles = ['acp'], approvalProfiles = requestedProfiles, facts }) {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  plan.plan.requestedTargetProfiles = [...requestedProfiles];
  const kernel = fakeKernel({ facts: facts(home) });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, {
    dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000,
    settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20,
  });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId, { targetProfiles: approvalProfiles });
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  return { home, plan, kernel, host, taskId, state };
}

function recoveryState(taskId, experimentId, approval = null) {
  return {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId,
    phase: 'canary-observing',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    experimentId,
    candidateSourceSha256: 'c'.repeat(64),
    host: { instanceId: 'dead-host', pid: 2 ** 30 },
    ...(approval === null ? {} : { approval }),
  };
}

async function corruptSharedIndex(home) {
  const dir = path.join(home, 'storages', 'evolution', 'shared-plugins');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'published.json'), '{ this is not valid json');
}

test('a web-only task reports the Web publication without guessing ACP', async (t) => {
  const { state, kernel } = await completeStableTask(t, {
    requestedProfiles: ['web'],
    facts: (home) => factsWriter(home, { approvedProfiles: ['web'] }),
  });
  assert.equal(state.phase, 'stable');
  assert.equal(state.error, null);
  assert.equal(state.result.stable, true);
  assert.equal(state.result.summary, 'Desktop committed the promotion as stable and published it to Web.');
  assert.equal(state.publication.status, 'published');
  assert.equal(state.publication.reason, null);
  assert.equal(state.publication.id, DEFAULT_RECORD_ID);
  assert.equal(state.publication.pluginName, `dsh-${DEFAULT_RECORD_ID}`);
  assert.equal(state.publication.sourceSha256, KERNEL_SOURCE_SHA256);
  assert.deepEqual(state.publication.approvedProfiles, ['web']);
  assert.equal(kernel.state.reverts, 0);
  assert.equal(kernel.state.confirmedPromotions, 1);
});

test('a dual-profile task canonicalizes the summary and copies the record profiles', async (t) => {
  const { state, kernel } = await completeStableTask(t, {
    requestedProfiles: ['web', 'acp'],
    facts: (home) => factsWriter(home, { approvedProfiles: ['web', 'acp'] }),
  });
  assert.equal(state.phase, 'stable');
  assert.equal(state.result.summary, 'Desktop committed the promotion as stable and published it to ACP and Web.');
  assert.equal(state.publication.status, 'published');
  assert.equal(state.publication.reason, null);
  assert.deepEqual(state.publication.approvedProfiles, ['web', 'acp']);
  assert.equal(kernel.state.reverts, 0);
  assert.equal(kernel.state.confirmedPromotions, 1);
});

test('a healthy shared index without the target record reports not-published', async (t) => {
  const { state, kernel } = await completeStableTask(t, {
    facts: (home) => factsWriter(home, { indexPlugins: () => [] }),
  });
  assert.equal(state.phase, 'stable');
  assert.equal(state.error, null);
  assert.equal(state.result.stable, true);
  assert.equal(state.result.summary, 'Desktop committed the promotion as stable, but the approved shared publication was not found.');
  assert.equal(state.publication.status, 'not-published');
  assert.equal(state.publication.reason, 'no-publication-record');
  assert.equal(state.publication.id, null);
  assert.equal(state.publication.pluginName, null);
  assert.equal(state.publication.sourceSha256, null);
  assert.deepEqual(state.publication.approvedProfiles, []);
  assert.equal(kernel.state.reverts, 0);
  assert.equal(kernel.state.confirmedPromotions, 1);
});

test('an unreadable, malformed or absent shared index keeps stable and reports unknown', async (t) => {
  const scenarios = [
    {
      name: 'corrupt JSON',
      reason: 'index-invalid',
      facts: (home) => ({
        async write(experimentId) {
          await writeStableEvidence(home, experimentId);
          await corruptSharedIndex(home);
        },
      }),
    },
    {
      name: 'invalid index shape',
      reason: 'index-invalid',
      facts: (home) => ({
        async write(experimentId) {
          await writeStableEvidence(home, experimentId);
          const dir = path.join(home, 'storages', 'evolution', 'shared-plugins');
          await fsp.mkdir(dir, { recursive: true });
          await fsp.writeFile(path.join(dir, 'published.json'), JSON.stringify({ schemaVersion: 1, plugins: [] }));
        },
      }),
    },
    {
      name: 'unreadable index directory',
      reason: 'index-unreadable',
      facts: (home) => ({
        async write(experimentId) {
          await writeStableEvidence(home, experimentId);
          const file = path.join(home, 'storages', 'evolution', 'shared-plugins', 'published.json');
          await fsp.mkdir(file, { recursive: true });
        },
      }),
    },
    {
      name: 'missing index with an approved shared scope',
      reason: 'index-missing',
      facts: (home) => factsWriter(home, { index: 'skip' }),
    },
  ];
  for (const scenario of scenarios) {
    const { state, kernel } = await completeStableTask(t, { facts: scenario.facts });
    assert.equal(state.phase, 'stable', scenario.name);
    assert.equal(state.error, null, scenario.name);
    assert.equal(state.result.stable, true, scenario.name);
    assert.equal(state.result.summary, 'Desktop committed the promotion as stable, but its publication scope could not be verified.', scenario.name);
    assert.equal(state.publication.status, 'unknown', scenario.name);
    assert.equal(state.publication.reason, scenario.reason, scenario.name);
    assert.equal(state.publication.id, null, scenario.name);
    assert.equal(state.publication.pluginName, null, scenario.name);
    assert.equal(state.publication.sourceSha256, null, scenario.name);
    assert.deepEqual(state.publication.approvedProfiles, [], scenario.name);
    assert.equal(kernel.state.reverts, 0, `${scenario.name}: unknown publication must not roll back`);
    assert.equal(kernel.state.confirmedPromotions, 1, `${scenario.name}: no duplicate promotion`);
  }
});

test('target-related invalid, mismatched or duplicate publication facts report unknown', async (t) => {
  const scenarios = [
    {
      name: 'invalid target record',
      reason: 'record-invalid',
      facts: (home) => ({
        async write(experimentId) {
          await writeStableEvidence(home, experimentId);
          await writeSharedIndex(home, [sharedRecord(home, { experimentId, sourceSha256: 'not-a-valid-digest' })]);
        },
      }),
    },
    {
      name: 'evidence digest mismatch',
      reason: 'record-mismatch',
      facts: (home) => factsWriter(home, { evidenceSourceSha256: 'b'.repeat(64) }),
    },
    {
      name: 'approval scope conflict',
      reason: 'record-mismatch',
      facts: (home) => factsWriter(home, { approvedProfiles: ['web'] }),
    },
    {
      name: 'two verified records for the same experiment',
      reason: 'record-conflict',
      facts: (home) => ({
        async write(experimentId) {
          await writeStableEvidence(home, experimentId);
          await writeSharedIndex(home, [
            sharedRecord(home, { experimentId }),
            sharedRecord(home, { id: 'evolution-promoted-000000000000', experimentId }),
          ]);
        },
      }),
    },
    {
      name: 'duplicate record identity',
      reason: 'record-conflict',
      facts: (home) => ({
        async write(experimentId) {
          await writeStableEvidence(home, experimentId);
          const record = sharedRecord(home, { experimentId });
          await writeSharedIndex(home, [record, record]);
        },
      }),
    },
  ];
  for (const scenario of scenarios) {
    const { state, kernel } = await completeStableTask(t, { facts: scenario.facts });
    assert.equal(state.phase, 'stable', scenario.name);
    assert.equal(state.error, null, scenario.name);
    assert.equal(state.result.stable, true, scenario.name);
    assert.equal(state.result.summary, 'Desktop committed the promotion as stable, but its publication scope could not be verified.', scenario.name);
    assert.equal(state.publication.status, 'unknown', scenario.name);
    assert.equal(state.publication.reason, scenario.reason, scenario.name);
    assert.equal(state.publication.id, null, scenario.name);
    assert.equal(state.publication.sourceSha256, null, scenario.name);
    assert.deepEqual(state.publication.approvedProfiles, [], scenario.name);
    assert.deepEqual(state.approval.targetProfiles, ['acp'], `${scenario.name}: approval must not be rewritten`);
    assert.equal(kernel.state.reverts, 0, `${scenario.name}: unknown publication must not roll back`);
    assert.equal(kernel.state.confirmedPromotions, 1, `${scenario.name}: no duplicate promotion`);
  }
});

test('an unrelated invalid publication record does not hide the verified target record', async (t) => {
  const { state, kernel } = await completeStableTask(t, {
    facts: (home) => ({
      async write(experimentId) {
        await writeStableEvidence(home, experimentId);
        await writeSharedIndex(home, [
          sharedRecord(home, { id: 'evolution-promoted-000000000000', experimentId: 'exp-unrelated', sourceSha256: 'bad' }),
          sharedRecord(home, { experimentId }),
        ]);
      },
    }),
  });
  assert.equal(state.phase, 'stable');
  assert.equal(state.error, null);
  assert.equal(state.result.summary, 'Desktop committed the promotion as stable and published it to ACP.');
  assert.equal(state.publication.status, 'published');
  assert.equal(state.publication.reason, null);
  assert.equal(state.publication.id, DEFAULT_RECORD_ID);
  assert.deepEqual(state.publication.approvedProfiles, ['acp']);
  assert.equal(state.kernelSourceSha256, KERNEL_SOURCE_SHA256);
  assert.equal(kernel.state.reverts, 0);
  assert.equal(kernel.state.confirmedPromotions, 1);
});

test('durable stable adoption with an empty approval scope and no index is desktop-only', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const experimentId = 'exp-recovered-desktop-only';
  const state = recoveryState(taskId, experimentId, { experimentId, targetProfiles: [] });
  await writeStableEvidence(home, experimentId);
  const kernel = fakeKernel();
  const host = createDesktopTaskHost(fakeCtx(kernel, planFor(taskId)), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const adopted = await host.internals.adoptDurableStable(state);
  assert.ok(adopted);
  assert.equal(adopted.phase, 'stable');
  assert.equal(adopted.error, null);
  assert.equal(adopted.result.stable, true);
  assert.equal(adopted.result.observations, 0);
  assert.equal(adopted.result.summary, 'Desktop recovered the stable commit as a Desktop-only plugin.');
  assert.equal(adopted.publication.status, 'desktop-only');
  assert.equal(adopted.publication.reason, 'desktop-only');
  assert.equal(adopted.publication.id, null);
  assert.equal(adopted.publication.pluginName, null);
  assert.equal(adopted.publication.sourceSha256, null);
  assert.deepEqual(adopted.publication.approvedProfiles, []);
  assert.deepEqual(adopted.approval, { experimentId, targetProfiles: [] });
  assert.equal(kernel.calls.length, 0);
  assert.equal(kernel.state.confirmedPromotions, 0);
  assert.equal(kernel.state.reverts, 0);
});

test('the Desktop task host reads stable facts and adopts durable stable evidence from a configured dataRoot', async (t) => {
  const home = temporary(t);
  const customRoot = path.join(home, 'operator-data-root');
  const taskId = mintTaskId();
  const experimentId = 'exp-custom-data-root';
  const state = recoveryState(taskId, experimentId, { experimentId, targetProfiles: ['acp'] });
  await writeStableEvidenceAt(customRoot, experimentId);
  const record = sharedRecord(home, {
    id: RECOVERED_RECORD_ID,
    experimentId,
    moduleUrl: pathToFileURL(path.join(customRoot, 'promoted', `dsh-${RECOVERED_RECORD_ID}`, 'lib', 'index.js')).href,
  });
  await writeSharedIndexAt(customRoot, [record]);
  const kernel = fakeKernel();
  const host = createDesktopTaskHost(fakeCtx(kernel, planFor(taskId)), {
    dshHome: home, dataRoot: customRoot, scanIntervalMs: 0, settlePollMs: 1,
  });
  stopHost(t, host);

  const facts = await host.internals.readStableFacts(experimentId, state);
  assert.equal(facts.evidence?.experimentId, experimentId);
  assert.equal(facts.record?.id, RECOVERED_RECORD_ID);
  assert.equal(facts.kernelSourceSha256, KERNEL_SOURCE_SHA256);
  assert.equal(facts.publication.status, 'published');
  assert.equal(facts.publication.reason, null);
  assert.equal(facts.publication.id, RECOVERED_RECORD_ID);
  assert.deepEqual(facts.publication.approvedProfiles, ['acp']);

  const adopted = await host.internals.adoptDurableStable(state);
  assert.ok(adopted);
  assert.equal(adopted.phase, 'stable');
  assert.equal(adopted.error, null);
  assert.equal(adopted.kernelSourceSha256, KERNEL_SOURCE_SHA256);
  assert.equal(adopted.publication.status, 'published');
  assert.equal(adopted.publication.id, RECOVERED_RECORD_ID);
  assert.equal(kernel.calls.length, 0);

  const defaultHost = createDesktopTaskHost(fakeCtx(kernel, planFor(taskId)), {
    dshHome: home, scanIntervalMs: 0, settlePollMs: 1,
  });
  stopHost(t, defaultHost);
  const defaultFacts = await defaultHost.internals.readStableFacts(experimentId, state);
  assert.equal(defaultFacts.evidence, null);
  assert.equal(defaultFacts.record, null);
  assert.equal(defaultFacts.kernelSourceSha256, null);
  assert.equal(defaultFacts.publication.status, 'unknown');
  assert.equal(defaultFacts.publication.reason, 'index-missing');
  assert.equal(defaultFacts.publication.id, null);
  assert.deepEqual(defaultFacts.publication.approvedProfiles, []);
  assert.equal(await defaultHost.internals.adoptDurableStable(state), null,
    'omitting dataRoot keeps the default DSH_HOME/storages/evolution behavior');
});

test('durable stable adoption classifies Web publication, unknown and not-published without side effects', async (t) => {
  const scenarios = [
    {
      name: 'published Web',
      approval: { experimentId: 'exp-recovered-web', targetProfiles: ['web'] },
      experimentId: 'exp-recovered-web',
      setup: async (home, experimentId) => {
        await writeSharedIndex(home, [sharedRecord(home, { id: RECOVERED_RECORD_ID, experimentId, approvedProfiles: ['web'] })]);
      },
      status: 'published',
      reason: null,
      profiles: ['web'],
      summary: 'Desktop recovered the stable commit and confirmed publication to Web.',
      id: RECOVERED_RECORD_ID,
    },
    {
      name: 'unknown index',
      approval: { experimentId: 'exp-recovered-unknown', targetProfiles: ['acp'] },
      experimentId: 'exp-recovered-unknown',
      setup: async (home) => { await corruptSharedIndex(home); },
      status: 'unknown',
      reason: 'index-invalid',
      profiles: [],
      summary: 'Desktop recovered the stable commit, but its publication scope could not be verified.',
      id: null,
    },
    {
      name: 'not published',
      approval: { experimentId: 'exp-recovered-missing', targetProfiles: ['acp'] },
      experimentId: 'exp-recovered-missing',
      setup: async (home) => { await writeSharedIndex(home, []); },
      status: 'not-published',
      reason: 'no-publication-record',
      profiles: [],
      summary: 'Desktop recovered the stable commit, but the approved shared publication was not found.',
      id: null,
    },
    {
      name: 'missing approval scope and missing index',
      approval: null,
      experimentId: 'exp-recovered-no-scope',
      setup: async () => {},
      status: 'unknown',
      reason: 'approval-missing',
      profiles: [],
      summary: 'Desktop recovered the stable commit, but its publication scope could not be verified.',
      id: null,
    },
    {
      name: 'missing approval scope with a healthy empty index',
      approval: null,
      experimentId: 'exp-recovered-no-scope-healthy',
      setup: async (home) => { await writeSharedIndex(home, []); },
      status: 'unknown',
      reason: 'approval-missing',
      profiles: [],
      summary: 'Desktop recovered the stable commit, but its publication scope could not be verified.',
      id: null,
    },
  ];
  for (const scenario of scenarios) {
    const home = temporary(t);
    const taskId = mintTaskId();
    const state = recoveryState(taskId, scenario.experimentId, scenario.approval);
    await writeStableEvidence(home, scenario.experimentId);
    await scenario.setup(home, scenario.experimentId);
    const kernel = fakeKernel();
    const host = createDesktopTaskHost(fakeCtx(kernel, planFor(taskId)), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    const adopted = await host.internals.adoptDurableStable(state);
    assert.ok(adopted, scenario.name);
    assert.equal(adopted.phase, 'stable', scenario.name);
    assert.equal(adopted.error, null, scenario.name);
    assert.equal(adopted.result.stable, true, scenario.name);
    assert.equal(adopted.result.summary, scenario.summary, scenario.name);
    assert.equal(adopted.publication.status, scenario.status, scenario.name);
    assert.equal(adopted.publication.reason, scenario.reason, scenario.name);
    assert.equal(adopted.publication.id, scenario.id, scenario.name);
    assert.deepEqual(adopted.publication.approvedProfiles, scenario.profiles, scenario.name);
    if (scenario.status !== 'published') {
      assert.equal(adopted.publication.pluginName, null, scenario.name);
      assert.equal(adopted.publication.sourceSha256, null, scenario.name);
    }
    if (scenario.approval === null) {
      assert.equal(adopted.approval, undefined, `${scenario.name}: no approval is synthesized`);
    } else {
      assert.deepEqual(adopted.approval, scenario.approval, `${scenario.name}: approval must stay unchanged`);
    }
    assert.equal(kernel.calls.length, 0, `${scenario.name}: recovery must not re-run the kernel`);
    assert.equal(kernel.state.confirmedPromotions, 0, scenario.name);
    assert.equal(kernel.state.reverts, 0, scenario.name);
  }
});

test('host.start recovery applies the same publication classification without re-running or rolling back', async (t) => {
  const scenarios = [
    {
      name: 'published Web',
      taskId: mintTaskId(),
      experimentId: 'exp-start-web',
      approval: { experimentId: 'exp-start-web', targetProfiles: ['web'] },
      setup: async (home, experimentId) => {
        await writeSharedIndex(home, [sharedRecord(home, { id: RECOVERED_RECORD_ID, experimentId, approvedProfiles: ['web'] })]);
      },
      status: 'published',
      reason: null,
      profiles: ['web'],
      summary: 'Desktop recovered the stable commit and confirmed publication to Web.',
      id: RECOVERED_RECORD_ID,
    },
    {
      name: 'unknown index',
      taskId: mintTaskId(),
      experimentId: 'exp-start-unknown',
      approval: { experimentId: 'exp-start-unknown', targetProfiles: ['acp'] },
      setup: async (home) => { await corruptSharedIndex(home); },
      status: 'unknown',
      reason: 'index-invalid',
      profiles: [],
      summary: 'Desktop recovered the stable commit, but its publication scope could not be verified.',
      id: null,
    },
    {
      name: 'desktop-only',
      taskId: mintTaskId(),
      experimentId: 'exp-start-desktop-only',
      approval: { experimentId: 'exp-start-desktop-only', targetProfiles: [] },
      setup: async () => {},
      status: 'desktop-only',
      reason: 'desktop-only',
      profiles: [],
      summary: 'Desktop recovered the stable commit as a Desktop-only plugin.',
      id: null,
    },
    {
      name: 'not published',
      taskId: mintTaskId(),
      experimentId: 'exp-start-not-published',
      approval: { experimentId: 'exp-start-not-published', targetProfiles: ['acp'] },
      setup: async (home) => { await writeSharedIndex(home, []); },
      status: 'not-published',
      reason: 'no-publication-record',
      profiles: [],
      summary: 'Desktop recovered the stable commit, but the approved shared publication was not found.',
      id: null,
    },
    {
      name: 'missing approval scope with a verified record',
      taskId: mintTaskId(),
      experimentId: 'exp-start-approval-missing',
      approval: null,
      setup: async (home, experimentId) => {
        await writeSharedIndex(home, [sharedRecord(home, { id: RECOVERED_RECORD_ID, experimentId, approvedProfiles: ['acp'] })]);
      },
      status: 'unknown',
      reason: 'approval-missing',
      profiles: [],
      summary: 'Desktop recovered the stable commit, but its publication scope could not be verified.',
      id: null,
    },
  ];
  for (const scenario of scenarios) {
    const home = temporary(t);
    const paths = taskChannelPaths(home);
    await fsp.mkdir(paths.state, { recursive: true });
    const state = recoveryState(scenario.taskId, scenario.experimentId, scenario.approval);
    await fsp.writeFile(path.join(paths.state, `${scenario.taskId}.json`), JSON.stringify(state));
    await writeStableEvidence(home, scenario.experimentId);
    await scenario.setup(home, scenario.experimentId);
    const kernel = fakeKernel();
    const host = createDesktopTaskHost(fakeCtx(kernel, planFor(scenario.taskId)), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    await host.start();
    const recovered = await waitForState(home, scenario.taskId, (value) => value.phase === 'stable');
    assert.equal(recovered.error, null, scenario.name);
    assert.equal(recovered.result.stable, true, scenario.name);
    assert.equal(recovered.result.summary, scenario.summary, scenario.name);
    assert.equal(recovered.publication.status, scenario.status, scenario.name);
    assert.equal(recovered.publication.reason, scenario.reason, scenario.name);
    assert.equal(recovered.publication.id, scenario.id, scenario.name);
    assert.deepEqual(recovered.publication.approvedProfiles, scenario.profiles, scenario.name);
    if (scenario.approval === null) {
      assert.equal(recovered.approval, undefined, `${scenario.name}: no approval is synthesized`);
    } else {
      assert.deepEqual(recovered.approval, scenario.approval, `${scenario.name}: approval must stay unchanged`);
    }
    assert.equal(kernel.calls.length, 0, `${scenario.name}: recovery must not re-run the kernel`);
    assert.equal(kernel.state.confirmedPromotions, 0, scenario.name);
    assert.equal(kernel.state.reverts, 0, scenario.name);
  }
});

test('a legacy stable state without a publication object still projects as null', async (t) => {
  const { projectTaskState } = await import('../lib/desktop-task-protocol.js');
  const state = {
    ...createTaskState({ taskId: mintTaskId() }),
    phase: 'stable',
    publication: null,
    result: { summary: 'old stable state', stable: true, observations: 2 },
  };
  const projected = projectTaskState(state);
  assert.equal(projected.publication, null);
  assert.equal(projected.phase, 'stable');
});

test('a verified publication record with a missing, invalid or duplicate approval scope stays unknown', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const experimentId = 'exp-normal-approval-scope';
  const host = createDesktopTaskHost(fakeCtx(fakeKernel(), planFor(taskId)), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  await writeStableEvidence(home, experimentId);
  await writeSharedIndex(home, [sharedRecord(home, { experimentId, approvedProfiles: ['acp'] })]);

  const cases = [
    ['missing approval', {}],
    ['missing targetProfiles', { approval: { experimentId } }],
    ['non-array targetProfiles', { approval: { experimentId, targetProfiles: 'acp' } }],
    ['invalid target profile', { approval: { experimentId, targetProfiles: ['desktop'] } }],
    ['duplicate target profiles', { approval: { experimentId, targetProfiles: ['acp', 'acp'] } }],
  ];
  for (const [label, state] of cases) {
    const facts = await host.internals.readStableFacts(experimentId, state);
    assert.equal(facts.publication.status, 'unknown', label);
    assert.equal(facts.publication.reason, 'approval-missing', label);
    assert.equal(facts.publication.id, null, label);
    assert.equal(facts.publication.pluginName, null, label);
    assert.equal(facts.publication.sourceSha256, null, label);
    assert.deepEqual(facts.publication.approvedProfiles, [], label);
  }

  // A known but empty approval scope still disagrees with a verified record.
  const emptyMismatch = await host.internals.readStableFacts(experimentId, { approval: { experimentId, targetProfiles: [] } });
  assert.equal(emptyMismatch.publication.status, 'unknown');
  assert.equal(emptyMismatch.publication.reason, 'record-mismatch');
  assert.equal(emptyMismatch.publication.id, null);
  assert.deepEqual(emptyMismatch.publication.approvedProfiles, []);

  // Healthy index without a matching record and an unknown approval scope is
  // neither desktop-only nor not-published.
  await writeSharedIndex(home, []);
  const noRecord = await host.internals.readStableFacts(experimentId, {});
  assert.equal(noRecord.publication.status, 'unknown');
  assert.equal(noRecord.publication.reason, 'approval-missing');
  assert.equal(noRecord.publication.id, null);
  assert.deepEqual(noRecord.publication.approvedProfiles, []);

  // Explicit empty scope still means Desktop-only on a healthy empty index.
  const desktopOnly = await host.internals.readStableFacts(experimentId, { approval: { experimentId, targetProfiles: [] } });
  assert.equal(desktopOnly.publication.status, 'desktop-only');
  assert.equal(desktopOnly.publication.reason, 'desktop-only');
  assert.deepEqual(desktopOnly.publication.approvedProfiles, []);
});

test('durable stable adoption with a verified record but no usable approval scope reports approval-missing', async (t) => {
  const scenarios = [
    ['missing approval', null],
    ['missing targetProfiles', { experimentId: 'exp-adopt-scope' }],
    ['non-array targetProfiles', { experimentId: 'exp-adopt-scope', targetProfiles: 'acp' }],
    ['invalid target profile', { experimentId: 'exp-adopt-scope', targetProfiles: ['desktop'] }],
    ['duplicate target profiles', { experimentId: 'exp-adopt-scope', targetProfiles: ['acp', 'acp'] }],
  ];
  for (const [name, approval] of scenarios) {
    const home = temporary(t);
    const taskId = mintTaskId();
    const experimentId = 'exp-adopt-scope';
    const state = recoveryState(taskId, experimentId, approval);
    await writeStableEvidence(home, experimentId);
    await writeSharedIndex(home, [sharedRecord(home, { id: RECOVERED_RECORD_ID, experimentId, approvedProfiles: ['acp'] })]);
    const kernel = fakeKernel();
    const host = createDesktopTaskHost(fakeCtx(kernel, planFor(taskId)), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    const adopted = await host.internals.adoptDurableStable(state);
    assert.ok(adopted, name);
    assert.equal(adopted.phase, 'stable', name);
    assert.equal(adopted.error, null, name);
    assert.equal(adopted.result.stable, true, name);
    assert.equal(adopted.result.summary, 'Desktop recovered the stable commit, but its publication scope could not be verified.', name);
    assert.equal(adopted.publication.status, 'unknown', name);
    assert.equal(adopted.publication.reason, 'approval-missing', name);
    assert.equal(adopted.publication.id, null, name);
    assert.equal(adopted.publication.pluginName, null, name);
    assert.equal(adopted.publication.sourceSha256, null, name);
    assert.deepEqual(adopted.publication.approvedProfiles, [], name);
    if (approval === null) {
      assert.equal(adopted.approval, undefined, `${name}: no approval is synthesized`);
    } else {
      assert.deepEqual(adopted.approval, approval, `${name}: approval must stay unchanged`);
    }
    assert.equal(kernel.calls.length, 0, `${name}: recovery must not re-run the kernel`);
    assert.equal(kernel.state.confirmedPromotions, 0, name);
    assert.equal(kernel.state.reverts, 0, name);
  }
});

test('a verified record without a matching stable evidence digest reports evidence-missing on normal completion', async (t) => {
  const variants = [
    {
      name: 'missing evidence sidecar',
      facts: (home) => ({
        async write(experimentId) {
          await writeSharedIndex(home, [sharedRecord(home, { experimentId })]);
        },
      }),
    },
    {
      name: 'unreadable evidence sidecar',
      facts: (home) => ({
        async write(experimentId) {
          const file = path.join(home, 'storages', 'evolution', 'archive', 'experiments', `${experimentId}.evidence.json`);
          await fsp.mkdir(file, { recursive: true });
          await writeSharedIndex(home, [sharedRecord(home, { experimentId })]);
        },
      }),
    },
    {
      name: 'evidence without publication object',
      facts: (home) => ({
        async write(experimentId) {
          await writeStableEvidence(home, experimentId, { publication: undefined });
          await writeSharedIndex(home, [sharedRecord(home, { experimentId })]);
        },
      }),
    },
    {
      name: 'evidence with non-string publication digest',
      facts: (home) => ({
        async write(experimentId) {
          await writeStableEvidence(home, experimentId, { publication: { sourceSha256: 42 } });
          await writeSharedIndex(home, [sharedRecord(home, { experimentId })]);
        },
      }),
    },
  ];
  for (const variant of variants) {
    const { state, kernel } = await completeStableTask(t, { facts: variant.facts });
    assert.equal(state.phase, 'stable', variant.name);
    assert.equal(state.error, null, variant.name);
    assert.equal(state.result.stable, true, variant.name);
    assert.equal(state.result.summary, 'Desktop committed the promotion as stable, but its publication scope could not be verified.', variant.name);
    assert.equal(state.publication.status, 'unknown', variant.name);
    assert.equal(state.publication.reason, 'evidence-missing', variant.name);
    assert.equal(state.publication.id, null, variant.name);
    assert.equal(state.publication.pluginName, null, variant.name);
    assert.equal(state.publication.sourceSha256, null, variant.name);
    assert.deepEqual(state.publication.approvedProfiles, [], variant.name);
    assert.deepEqual(state.approval.targetProfiles, ['acp'], `${variant.name}: approval must not be rewritten`);
    assert.equal(kernel.state.reverts, 0, `${variant.name}: evidence-missing must not roll back`);
    assert.equal(kernel.state.confirmedPromotions, 1, `${variant.name}: no duplicate promotion`);
  }
});

test('durable stable adoption with a verified record but no stable evidence digest reports evidence-missing', async (t) => {
  const variants = [
    ['evidence without publication object', { publication: undefined }],
    ['publication is not an object', { publication: 'kernel-sha' }],
    ['publication digest is not a string', { publication: { sourceSha256: 42 } }],
  ];
  for (const [name, evidenceOverrides] of variants) {
    const home = temporary(t);
    const taskId = mintTaskId();
    const experimentId = 'exp-recovered-evidence-missing';
    const approval = { experimentId, targetProfiles: ['acp'] };
    const state = recoveryState(taskId, experimentId, approval);
    await writeStableEvidence(home, experimentId, evidenceOverrides);
    await writeSharedIndex(home, [sharedRecord(home, { id: RECOVERED_RECORD_ID, experimentId, approvedProfiles: ['acp'] })]);
    const kernel = fakeKernel();
    const host = createDesktopTaskHost(fakeCtx(kernel, planFor(taskId)), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    const adopted = await host.internals.adoptDurableStable(state);
    assert.ok(adopted, name);
    assert.equal(adopted.phase, 'stable', name);
    assert.equal(adopted.error, null, name);
    assert.equal(adopted.result.stable, true, name);
    assert.equal(adopted.result.summary, 'Desktop recovered the stable commit, but its publication scope could not be verified.', name);
    assert.equal(adopted.publication.status, 'unknown', name);
    assert.equal(adopted.publication.reason, 'evidence-missing', name);
    assert.equal(adopted.publication.id, null, name);
    assert.equal(adopted.publication.pluginName, null, name);
    assert.equal(adopted.publication.sourceSha256, null, name);
    assert.deepEqual(adopted.publication.approvedProfiles, [], name);
    assert.deepEqual(adopted.approval, approval, `${name}: approval must stay unchanged`);
    assert.equal(kernel.calls.length, 0, `${name}: recovery must not re-run the kernel`);
    assert.equal(kernel.state.confirmedPromotions, 0, name);
    assert.equal(kernel.state.reverts, 0, name);
  }
});

function repairWorkloadPlan() {
  const check = {
    tool: 'read',
    arguments: { file_path: '/tmp/check', offset: 1, limit: 1 },
    resultPath: ['lines', '0', 'text'],
    expected: 'FULL-LINE',
  };
  return {
    check,
    plan: {
      proposal: {
        why: 'Complete a truncated line before the next step.',
        target: 'plugin:repair-replay',
        impactScope: ['runtime'],
        successMetrics: ['a repair answers with the complete line'],
        improvement: 'context-policy',
        benefitModel: { kind: 'workflow' },
      },
      composition: {
        name: 'repair-replay',
        purpose: 'Complete a truncated read line before the next step.',
        code: { host: 'return { name: "repair-replay", inject: ["tools"], apply() {} };' },
      },
      verification: {
        observations: 1,
        task: { id: 'read-repair', prompt: 'read the long line', expect: 'FULL-LINE', runs: 5, mode: 'repair' },
        functionalCheck: check,
        workload: {
          kind: 'workflow',
          id: 'repair-workload',
          repetitions: 5,
          steps: [
            { name: 'read', role: 'target', arguments: { path: '/tmp/workload' }, resultPath: ['value'], expected: 'ok' },
            { name: 'glob', role: 'control', arguments: { pattern: '*.ts' }, resultPath: ['matches'], expected: ['a.ts'] },
          ],
        },
      },
      requestedTargetProfiles: ['acp'],
    },
  };
}

test('A: context-policy repair recovery replays the declared workload before the functional check', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const fixture = repairWorkloadPlan();
  const calls = [];
  const observed = [];
  const kernel = fakeKernel();
  kernel.tools.set('evolution_canary_observe', {
    execute: async (args) => {
      observed.push(args);
      await factsWriter(home).write('exp-repair-work');
      return { stable: true };
    },
  });
  const readTool = {
    execute: async (args) => {
      calls.push({ tool: 'read', args });
      if (args.path === '/tmp/workload') return { value: 'ok' };
      return { path: args.file_path, offset: 1, lines: [{ number: 1, text: 'FULL-LINE' }], totalLines: 1 };
    },
  };
  const globTool = {
    execute: async (args) => {
      calls.push({ tool: 'glob', args });
      return { matches: ['a.ts'] };
    },
  };
  const ctx = fakeCtx(kernel, fixture.plan, { read: readTool, glob: globTool });
  await writeRecoveryTask(home, taskId, fixture.plan, 'canary-observing', {
    kernel: normalizeCanaryVerification({ ...fixture.check, observations: 1 }),
    check: fixture.check,
    observations: 1,
  }, 'exp-repair-work');
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');

  const workloadReads = calls.filter((entry) => entry.tool === 'read' && entry.args.path === '/tmp/workload');
  const workloadControls = calls.filter((entry) => entry.tool === 'glob');
  const functionalReads = calls.filter((entry) => entry.tool === 'read' && entry.args.file_path === '/tmp/check');
  assert.equal(workloadReads.length, 5, 'every declared repetition executed the workload target');
  assert.equal(workloadControls.length, 5, 'every declared repetition executed the workload control');
  assert.equal(functionalReads.length, 1, 'the functional check still ran after the workload');
  assert.equal(calls.at(-1), functionalReads[0], 'the live order (workload then functional) is preserved on recovery');
  assert.equal(observed.length, 1);
  assert.equal(observed[0].metricRegression, false);
  assert.equal(observed[0].verificationKind, 'functional');
  assert.equal(observed[0].evidence.functionalCheck.matched, true);
  assert.equal(state.error, null);
});

test('A/C: a failed repair workload on recovery submits a metricRegression observation and a non-safe definition is refused', async (t) => {
  for (const mode of ['mismatch', 'unsafe-definition']) {
    const home = temporary(t);
    const taskId = mintTaskId();
    const fixture = repairWorkloadPlan();
    const calls = [];
    const observed = [];
    const kernel = fakeKernel();
    kernel.tools.set('evolution_canary_observe', {
      execute: async (args) => {
        observed.push(args);
        return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
      },
    });
    const readTool = {
      ...(mode === 'unsafe-definition' ? { isConcurrencySafe: () => false } : {}),
      execute: async (args) => {
        calls.push({ tool: 'read', args });
        return mode === 'mismatch' && args.path === '/tmp/workload' ? { value: 'wrong' } : { value: 'ok' };
      },
    };
    const globTool = { execute: async (args) => { calls.push({ tool: 'glob', args }); return { matches: ['a.ts'] }; } };
    const ctx = fakeCtx(kernel, fixture.plan, { read: readTool, glob: globTool });
    await writeRecoveryTask(home, taskId, fixture.plan, 'canary-observing', {
      kernel: normalizeCanaryVerification({ ...fixture.check, observations: 1 }),
      check: fixture.check,
      observations: 1,
    }, 'exp-repair-failure');
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
    await waitForState(home, taskId, (value) => value.phase === 'interrupted');
    assert.equal(observed.length, 1, mode);
    assert.equal(observed[0].metricRegression, true, mode);
    assert.equal(observed[0].startupVerified, false, mode);
    if (mode === 'mismatch') {
      assert.equal(calls.filter((entry) => entry.args.path === '/tmp/workload').length, 1,
        'the workload failure stops the remaining repetitions');
      assert.equal(calls.some((entry) => entry.args.file_path === '/tmp/check'), false,
        'the functional check must not run after a failed workload');
    } else {
      assert.equal(calls.length, 0, 'a definition that exposes isConcurrencySafe=false is never called');
    }
  }
});

test('A: missing, corrupt or mismatched replayed request keeps the repair workload obligation replayable', async (t) => {
  for (const mode of ['missing', 'corrupt', 'taskId', 'improvement', 'workload-missing', 'workload-id']) {
    const home = temporary(t);
    const taskId = mintTaskId();
    const fixture = repairWorkloadPlan();
    const calls = [];
    const kernel = fakeKernel();
    kernel.tools.set('evolution_canary_observe', {
      execute: async () => { calls.push('kernel'); return { stable: true }; },
    });
    const readTool = { execute: async (args) => { calls.push('read'); return { value: 'ok', lines: [{ text: 'FULL-LINE' }] }; } };
    const globTool = { execute: async () => { calls.push('glob'); return { matches: ['a.ts'] }; } };
    const ctx = fakeCtx(kernel, fixture.plan, { read: readTool, glob: globTool });
    await writeRecoveryTask(home, taskId, fixture.plan, 'canary-observing', {
      kernel: normalizeCanaryVerification({ ...fixture.check, observations: 1 }),
      check: fixture.check,
      observations: 1,
    }, 'exp-repair-request');
    const inboxFile = path.join(taskChannelPaths(home).inbox, `${taskId}.json`);
    if (mode === 'missing') {
      await fsp.rm(inboxFile);
    } else if (mode === 'corrupt') {
      await fsp.writeFile(inboxFile, '{"broken":');
    } else {
      const request = JSON.parse(await fsp.readFile(inboxFile, 'utf8'));
      if (mode === 'taskId') request.taskId = mintTaskId();
      else if (mode === 'improvement') {
        request.plan.proposal.improvement = 'tool';
        request.plan.proposal.benefitModel = undefined;
        request.plan.verification.functionalCheck = undefined;
        request.plan.verification.targetTool = 'repair_replay_tool';
        request.plan.verification.samples = [
          { label: 's', tool: 'repair_replay_tool', arguments: {}, expected: { ok: true } },
        ];
        request.plan.verification.observations = 2;
      } else if (mode === 'workload-missing') {
        request.plan.verification.task.mode = 'efficiency';
        delete request.plan.verification.workload;
      } else if (mode === 'workload-id') {
        request.plan.verification.workload.id = 'other-workload';
      }
      await fsp.writeFile(inboxFile, `${JSON.stringify(request)}\n`);
    }
    if (mode === 'workload-missing' || mode === 'workload-id') {
      const stateFile = path.join(taskChannelPaths(home).state, `${taskId}.json`);
      const stateDocument = JSON.parse(await fsp.readFile(stateFile, 'utf8'));
      stateDocument.workload = { scenarioId: 'repair-workload', scenarioDigest: 'sha256:repair' };
      await fsp.writeFile(stateFile, `${JSON.stringify(stateDocument)}\n`);
    }
    const before = await fsp.readFile(inboxFile).catch(() => null);
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    assert.deepEqual(await host.internals.recoverPreviousTasks(), [], mode);
    const state = JSON.parse(await fsp.readFile(path.join(taskChannelPaths(home).state, `${taskId}.json`), 'utf8'));
    assert.equal(state.phase, 'canary-observing', `${mode}: the replay stays pending instead of skipping workload`);
    assert.deepEqual(calls, [], `${mode}: no tool or workload step executed from incomplete evidence`);
    const after = await fsp.readFile(inboxFile).catch(() => null);
    assert.deepEqual(after, before, `${mode}: the durable request bytes were not rewritten`);
  }
});

test('a restarted workload replay refuses an existing tool without a proven concurrency-safety contract', async (t) => {
  for (const mode of ['missing-method', 'returns-false']) {
    const home = temporary(t);
    const toolName = `unsafe_control_${mode.replace('-', '_')}`;
    const plan = customWorkloadPlan(toolName);
    const taskId = mintTaskId();
    const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(plan.plan.verification), observations: 2 });
    assert.ok(normalized && normalized.kind === 'candidate-workload');
    const kernel = fakeKernel();
    kernel.state.candidateVisible = true;
    kernel.state.workloadObligation = { bindingDigest: normalized.bindingDigest, requiredObservations: 2 };
    const toolCalls = [];
    const customTool = {
      ...(mode === 'returns-false' ? { isConcurrencySafe: () => false } : {}),
      execute: async (args) => { toolCalls.push({ tool: toolName, arguments: structuredClone(args) }); return { characters: args.text.length, lines: args.text.split('\n').length }; },
    };
    const ctx = candidateCtx(kernel, plan, toolCalls);
    const baseGet = ctx.tools.get;
    ctx.tools.get = (name, agent) => name === toolName ? customTool : baseGet(name, agent);
    await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
      kernel: publicWorkloadObligation(normalized),
      workload: normalized.descriptor,
      observations: 2,
    });
    const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
    stopHost(t, host);
    assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId], mode);
    const state = await waitForState(home, taskId, (value) => value.phase === 'interrupted');
    assert.equal(toolCalls.some((entry) => entry.tool === toolName), false, `${mode}: an unproven tool is never executed`);
    const observations = kernel.calls.filter((row) => row.name === 'evolution_canary_observe');
    assert.equal(observations.length, 1, mode);
    assert.equal(observations[0].args.metricRegression, true, mode);
    assert.equal(state.error.code, 'E_DESKTOP_HOST_LOST', mode);
  }
});

test('a restarted workload replay runs an existing tool only after isConcurrencySafe proves true', async (t) => {
  const home = temporary(t);
  const toolName = 'proven_safe_control';
  const plan = customWorkloadPlan(toolName);
  const taskId = mintTaskId();
  const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(plan.plan.verification), observations: 2 });
  assert.ok(normalized && normalized.kind === 'candidate-workload');
  const kernel = fakeKernel({ facts: factsWriter(home) });
  kernel.state.candidateVisible = true;
  kernel.state.workloadObligation = { bindingDigest: normalized.bindingDigest, requiredObservations: 2 };
  const toolCalls = [];
  const safeTool = {
    isConcurrencySafe: (args) => args.text === 'abc',
    execute: async (args) => { toolCalls.push({ tool: toolName, arguments: structuredClone(args) }); return { characters: args.text.length, lines: args.text.split('\n').length }; },
  };
  const ctx = candidateCtx(kernel, plan, toolCalls);
  const baseGet = ctx.tools.get;
  ctx.tools.get = (name, agent) => name === toolName ? safeTool : baseGet(name, agent);
  await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
    kernel: publicWorkloadObligation(normalized),
    workload: normalized.descriptor,
    observations: 2,
  });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.error, null);
  const controlCalls = toolCalls.filter((entry) => entry.tool === toolName);
  assert.equal(controlCalls.length, plan.plan.verification.workload.repetitions * 2,
    'each observation runs every declared repetition after the definition proves safe');
  assert.ok(controlCalls.every((entry) => entry.arguments.text === 'abc'));
});

test('a live workload regression refuses an existing tool without isConcurrencySafe and never calls it', async (t) => {
  const home = temporary(t);
  const toolName = 'live_unsafe_control';
  const plan = customWorkloadPlan(toolName);
  const kernel = fakeKernel({ facts: factsWriter(home) });
  kernel.tools.set('evolution_probe', { execute: async (args) => {
    kernel.calls.push({ name: 'evolution_probe', args });
    return { scenarioId: 'paired-stats', scenarioDigest: 'sha256:paired', comparison: { benefit: true, workload: { sufficient: true } } };
  } });
  const toolCalls = [];
  const customTool = { execute: async (args) => { toolCalls.push({ tool: toolName, arguments: structuredClone(args) }); return { characters: args.text.length, lines: args.text.split('\n').length }; } };
  const ctx = candidateCtx(kernel, plan, toolCalls);
  const baseGet = ctx.tools.get;
  ctx.tools.get = (name, agent) => name === toolName ? customTool : baseGet(name, agent);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(failed.error.code, 'E_DESKTOP_CANARY_REGRESSION');
  assert.equal(toolCalls.some((entry) => entry.tool === toolName), false, 'the unsafe tool definition is never executed');
  const regressions = kernel.calls.filter((row) => row.name === 'evolution_canary_observe' && row.args.metricRegression === true);
  assert.equal(regressions.length, 1);
});

test('forbidden official write, shell and runtime-inspection tools are refused on live and recovery paths', async (t) => {
  for (const toolName of ['str_replace_editor', 'pwsh', 'cordis_inspect', 'cordis_inspect_list', 'terminal_open', 'team_task_list', 'document_render', 'office_render', 'create_worktree', 'user_terminal_read']) {
    for (const mode of ['live', 'recovery']) {
      const home = temporary(t);
      const plan = customWorkloadPlan(toolName);
      const calls = [];
      const forbiddenTool = {
        isConcurrencySafe: () => true,
        execute: async () => { calls.push(toolName); return { characters: 3, lines: 1 }; },
      };
      if (mode === 'live') {
        const kernel = fakeKernel();
        const ctx = fakeCtx(kernel, plan, { [toolName]: forbiddenTool });
        const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
        stopHost(t, host);
        const taskId = await submit(home, plan);
        await host.start();
        const failed = await waitForState(home, taskId, (value) => value.phase === 'failed');
        assert.equal(failed.error.code, 'E_DESKTOP_TASK_INVALID', `${toolName}/${mode}`);
        assert.deepEqual(calls, [], `${toolName}/${mode}: a forbidden tool must never execute`);
        continue;
      }
      const taskId = mintTaskId();
      const valid = workloadPlanFor();
      const normalized = normalizeCanaryVerification({ workload: workloadDescriptorInput(valid.plan.verification), observations: 2 });
      assert.ok(normalized && normalized.kind === 'candidate-workload');
      const kernel = fakeKernel();
      kernel.state.candidateVisible = true;
      kernel.state.workloadObligation = { bindingDigest: normalized.bindingDigest, requiredObservations: 2 };
      const ctx = fakeCtx(kernel, plan, { [toolName]: forbiddenTool });
      const baseGet = ctx.tools.get;
      ctx.tools.get = (name) => name === plan.tool ? { execute: async () => ({ characters: 3, lines: 1 }) } : baseGet(name);
      await writeRecoveryTask(home, taskId, plan.plan, 'canary-observing', {
        kernel: publicWorkloadObligation(normalized),
        workload: normalized.descriptor,
        observations: 2,
      });
      const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
      stopHost(t, host);
      assert.deepEqual(await host.internals.recoverPreviousTasks(), [], `${toolName}/${mode}: the invalid request is not replayed`);
      assert.deepEqual(calls, [], `${toolName}/${mode}: a forbidden tool must never execute`);
      const state = await readJson(path.join(taskChannelPaths(home).state, `${taskId}.json`));
      assert.equal(state.phase, 'canary-observing', `${toolName}/${mode}: the unproven request stays pending without execution`);
    }
  }
});


test('C: host workload preflight rejects a forbidden descriptor even when request validation is bypassed', async (t) => {
  const home = temporary(t);
  const plan = workloadPlanFor();
  const kernel = fakeKernel();
  const calls = [];
  const forbiddenTool = {
    isConcurrencySafe: () => true,
    execute: async (args) => { calls.push({ tool: 'office_render', arguments: structuredClone(args) }); return { ok: true }; },
  };
  const ctx = fakeCtx(kernel, plan, { office_render: forbiddenTool });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  const descriptor = {
    targetTool: plan.tool,
    samples: [],
    repetitions: 1,
    steps: [{ name: 'office_render', role: 'control', arguments: { path: '/tmp/x' }, expected: { ok: true } }],
  };
  await assert.rejects(
    () => host.internals.runCandidateVerification({ id: 'desktop-task-direct' }, descriptor, 'direct-host', true),
    (error) => error?.code === 'E_DESKTOP_WORKLOAD_TOOL_FORBIDDEN',
  );
  assert.deepEqual(calls, [], 'the host second-line preflight must reject before calling a forbidden tool');
  await assert.rejects(
    () => host.internals.runCandidateVerification({ id: 'desktop-task-direct' }, {
      targetTool: 'office_render', samples: [{ label: 's', arguments: {}, expected: null }], steps: [],
    }, 'direct-host', false),
    (error) => error?.code === 'E_DESKTOP_SAMPLE_TOOL',
  );
  assert.deepEqual(calls, [], 'the host sample path must reject a forbidden target tool before calling it');
});

test('pendingRequests checks state existence without reading existing state documents', async (t) => {
  const { home, plan, host, channel } = harness(t);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  const writeRequest = async (taskId) => {
    await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`),
      `${JSON.stringify(requestFor(taskId, plan.plan), null, 2)}\n`, { mode: 0o600 });
  };

  const ids = {
    valid: mintTaskId(),
    corrupt: mintTaskId(),
    unknown: mintTaskId(),
    empty: mintTaskId(),
    nullValue: mintTaskId(),
    directory: mintTaskId(),
    symlink: mintTaskId(),
    brokenSymlink: mintTaskId(),
  };
  for (const taskId of Object.values(ids)) await writeRequest(taskId);
  const stateFile = (taskId) => path.join(channel.state, `${taskId}.json`);
  const stateBytes = {
    valid: `${JSON.stringify(createTaskState({ taskId: ids.valid }), null, 2)}\n`,
    corrupt: '{not json',
    unknown: `${JSON.stringify({ ...createTaskState({ taskId: ids.unknown }), schemaVersion: SCHEMA_VERSION + 1 }, null, 2)}\n`,
    empty: '',
    nullValue: 'null\n',
  };
  for (const [key, bytes] of Object.entries(stateBytes)) {
    await fsp.writeFile(stateFile(ids[key]), bytes, { mode: 0o600 });
  }
  await fsp.mkdir(stateFile(ids.directory));
  const symlinkTarget = path.join(channel.root, `${ids.symlink}.target.json`);
  await fsp.writeFile(symlinkTarget, `${JSON.stringify(createTaskState({ taskId: ids.symlink }), null, 2)}\n`, { mode: 0o600 });
  await fsp.symlink(symlinkTarget, stateFile(ids.symlink));
  await fsp.symlink(path.join(channel.root, 'missing-state-target.json'), stateFile(ids.brokenSymlink));

  const pendingId = mintTaskId();
  await writeRequest(pendingId);

  const snapshotState = async (taskId) => {
    const file = stateFile(taskId);
    const stat = await fsp.lstat(file);
    if (stat.isSymbolicLink()) return { type: 'symlink', target: await fsp.readlink(file) };
    if (stat.isDirectory()) return { type: 'directory' };
    return { type: 'file', bytes: await fsp.readFile(file, 'utf8') };
  };
  const stateTaskIds = Object.values(ids);
  const before = new Map();
  for (const taskId of stateTaskIds) before.set(taskId, await snapshotState(taskId));

  const trackedStateFiles = new Set(stateTaskIds.map((taskId) => path.resolve(stateFile(taskId))));
  const originalReadFile = fsp.readFile;
  const stateReads = [];
  fsp.readFile = async function observedReadFile(file, ...args) {
    if (typeof file === 'string' && trackedStateFiles.has(path.resolve(file))) stateReads.push(path.resolve(file));
    return originalReadFile.call(this, file, ...args);
  };
  let pending;
  try {
    pending = await host.internals.pendingRequests();
  } finally {
    fsp.readFile = originalReadFile;
  }

  assert.deepEqual(pending.map((entry) => entry.taskId), [pendingId],
    'only the task with no state document is pending');
  assert.deepEqual(stateReads, [],
    `pendingRequests must not read existing state documents; it read ${stateReads.length} (${[...new Set(stateReads.map((file) => path.basename(file)))].join(', ')})`);
  for (const taskId of stateTaskIds) {
    assert.deepEqual(await snapshotState(taskId), before.get(taskId), `state ${path.basename(stateFile(taskId))} must stay untouched`);
  }
});

test('pendingRequests falls back to the original state checks when listing state fails with a non-ENOENT error', async (t) => {
  const { plan, host, channel } = harness(t);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  const writeRequest = async (taskId) => {
    await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`),
      `${JSON.stringify(requestFor(taskId, plan.plan), null, 2)}\n`, { mode: 0o600 });
  };
  const validId = mintTaskId();
  const corruptId = mintTaskId();
  const unknownId = mintTaskId();
  const pendingId = mintTaskId();
  for (const taskId of [validId, corruptId, unknownId, pendingId]) await writeRequest(taskId);
  const validBytes = `${JSON.stringify(createTaskState({ taskId: validId }), null, 2)}\n`;
  const corruptBytes = '{not json';
  const unknownBytes = `${JSON.stringify({ ...createTaskState({ taskId: unknownId }), protocol: PROTOCOL_VERSION + 1 }, null, 2)}\n`;
  await fsp.writeFile(path.join(channel.state, `${validId}.json`), validBytes, { mode: 0o600 });
  await fsp.writeFile(path.join(channel.state, `${corruptId}.json`), corruptBytes, { mode: 0o600 });
  await fsp.writeFile(path.join(channel.state, `${unknownId}.json`), unknownBytes, { mode: 0o600 });

  const stateDirectory = path.resolve(channel.state);
  const originalReaddir = fsp.readdir;
  let stateDirectoryReads = 0;
  fsp.readdir = async function observedReaddir(directory, ...args) {
    if (typeof directory === 'string' && path.resolve(directory) === stateDirectory) {
      stateDirectoryReads += 1;
      throw Object.assign(new Error('state directory is not readable'), { code: 'EACCES' });
    }
    return originalReaddir.call(this, directory, ...args);
  };
  let pending;
  try {
    pending = await host.internals.pendingRequests();
  } finally {
    fsp.readdir = originalReaddir;
  }

  assert.equal(stateDirectoryReads, 1, 'pendingRequests attempts one state directory listing before falling back');
  assert.deepEqual(pending.map((entry) => entry.taskId), [pendingId],
    'the non-ENOENT fallback must preserve the per-task state decisions');
  assert.equal(await fsp.readFile(path.join(channel.state, `${validId}.json`), 'utf8'), validBytes);
  assert.equal(await fsp.readFile(path.join(channel.state, `${corruptId}.json`), 'utf8'), corruptBytes);
  assert.equal(await fsp.readFile(path.join(channel.state, `${unknownId}.json`), 'utf8'), unknownBytes);
});
