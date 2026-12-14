import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import { onTeardown, tempDir } from './fixtures/temp-dir.mjs';
import { assertTaskEvidenceModeBinding, createDesktopTaskHost, losslessCanonicalText } from '../lib/desktop-task-host.js';
import { normalizeCanaryVerification } from '../lib/canary-verification.js';
import { isVerificationCall } from '../lib/verification-call.js';
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  candidateSourceDigest,
  createTaskState,
  mintTaskId,
  taskChannelPaths,
  transitionTaskState,
  validateTaskRequest,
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
  const state = { candidateVisible: false, observations: 0, confirmedPromotions: 0, reverts: 0 };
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
    return { ok: true, experimentId: 'exp-desktop-task-1', phase: 'canary-observing' };
  } });
  tools.set('evolution_canary_observe', { execute: async (args) => {
    record('evolution_canary_observe', args);
    state.observations += 1;
    if (args.metricRegression === true) return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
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

function factsWriter(home) {
  return {
    async write(experimentId) {
      const dataRoot = path.join(home, 'storages', 'evolution');
      await fsp.mkdir(path.join(dataRoot, 'archive', 'experiments'), { recursive: true });
      await fsp.writeFile(path.join(dataRoot, 'archive', 'experiments', `${experimentId}.evidence.json`), JSON.stringify({
        experimentId,
        runtimeRecovered: true,
        recoveryProof: { status: 'recovered' },
        gateEvidence: { gates: GATES },
        decision: { version: 1, kind: 'benefit', source: 'canary-passed', at: new Date().toISOString(), eligible: true },
        stableCommittedAt: new Date().toISOString(),
        publication: { sourceSha256: 'kernel-source-sha' },
      }));
      await fsp.mkdir(path.join(dataRoot, 'shared-plugins'), { recursive: true });
      await fsp.writeFile(path.join(dataRoot, 'shared-plugins', 'published.json'), JSON.stringify({
        schemaVersion: 1,
        plugins: [{
          id: 'evolution-promoted-abc123abc123',
          experimentId,
          pluginName: 'dsh-evolution-promoted-abc123abc123',
          sourceSha256: 'kernel-source-sha',
          approvedProfiles: ['acp'],
          publisherProfile: 'desktop',
          stable: { committedAt: new Date().toISOString() },
        }],
      }));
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
  assert.equal(state.kernelSourceSha256, 'kernel-source-sha');
  assert.deepEqual(state.gates, GATES);
  assert.equal(state.publication.id, 'evolution-promoted-abc123abc123');
  assert.deepEqual(state.publication.approvedProfiles, ['acp']);
  assert.equal(state.result.stable, true);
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
    host: { instanceId: 'dead-host', pid: 2 ** 30 },
  };
  await fsp.writeFile(path.join(paths.state, `${taskId}.json`), JSON.stringify(state));
  const dataRoot = path.join(home, 'storages', 'evolution');
  await fsp.mkdir(path.join(dataRoot, 'archive', 'experiments'), { recursive: true });
  await fsp.writeFile(path.join(dataRoot, 'archive', 'experiments', `${experimentId}.evidence.json`), JSON.stringify({
    experimentId,
    decision: { version: 1, kind: 'benefit', source: 'canary-passed', at: new Date().toISOString(), eligible: true },
    runtimeRecovered: true,
    recoveryProof: { status: 'recovered' },
    stableCommittedAt: new Date().toISOString(),
    gateEvidence: { gates: GATES },
    publication: { sourceSha256: 'kernel-source-sha' },
  }));
  await fsp.mkdir(path.join(dataRoot, 'shared-plugins'), { recursive: true });
  await fsp.writeFile(path.join(dataRoot, 'shared-plugins', 'published.json'), JSON.stringify({
    plugins: [{ id: 'evolution-promoted-recovered', experimentId, pluginName: 'dsh-evolution-promoted-recovered', sourceSha256: 'kernel-source-sha', approvedProfiles: ['acp'], publisherProfile: 'desktop', stable: { committedAt: new Date().toISOString() } }],
  }));
  const kernel = fakeKernel();
  const host = createDesktopTaskHost(fakeCtx(kernel, planFor(taskId)), { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  await host.start();
  const recovered = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(recovered.kernelSourceSha256, 'kernel-source-sha');
  assert.equal(recovered.publication.id, 'evolution-promoted-recovered');
  assert.equal(recovered.error, null);
  assert.equal(kernel.calls.length, 0, 'a durable stable commit must not be re-executed');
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
    if (args.confirmation === true) { promoted = true; return { ok: true, phase: 'canary-observing' }; }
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
    if (args.confirmation === true) { promoted = true; return { ok: true, phase: 'canary-observing' }; }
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
  tools.set('evolution_promote', { execute: async (args) => args.confirmation === true ? { ok: true, phase: 'canary-observing' } : { ok: false, phase: 'awaiting-owner-confirmation', gates: GATES, decision: { kind: 'benefit', eligible: true } } });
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
  assert.equal(state.kernelSourceSha256, 'kernel-source-sha');
  assert.equal(state.publication.id, 'evolution-promoted-abc123abc123');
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
  };
  await factsWriter(home).write('exp-aborted-stable');
  const adopted = await host.internals.adoptDurableStable(state);
  assert.ok(adopted, 'durable stable must be adopted regardless of interruption state');
  assert.equal(adopted.phase, 'stable');
  assert.equal(adopted.error, null);
  assert.equal(adopted.publication.id, 'evolution-promoted-abc123abc123');
});

test('a restarted host replays the functional check instead of stranding a canary', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const check = { tool: 'read', arguments: { path: '/tmp/replay-fixture' }, resultPath: ['value'], expected: { transformed: true } };
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:replay', impactScope: ['runtime'], successMetrics: ['m'] },
    composition: { name: 'replay', purpose: 'replay', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1 },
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
    approval: { experimentId: 'exp-replay' },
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

/**
 * One canary replay fixture with two places to declare the obligation:
 * `declared: true` writes the descriptor into the state document, `declared:
 * false` leaves the document without it so the only same-named value in scope
 * is the one every parsed object inherits from `Object.prototype`. Only the own
 * field is something this host wrote.
 */
async function seedReplayFixture(t, { declared }) {
  const home = temporary(t);
  const taskId = mintTaskId();
  const label = declared ? 'own' : 'inherited';
  const check = { tool: 'read', arguments: { path: `/tmp/proto-${label}` }, resultPath: ['value'], expected: { ok: true } };
  const plan = {
    proposal: { why: 'context policy', target: `plugin:proto-${label}`, impactScope: ['runtime'], successMetrics: ['m'] },
    composition: { name: `proto-${label}`, purpose: 'proto', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1 },
    requestedTargetProfiles: ['acp'],
  };
  const kernelObligation = normalizeCanaryVerification({ ...check, observations: 1 });
  assert.ok(kernelObligation, 'the fixture descriptor must be one the kernel normalizer accepts');
  const descriptor = { kernel: kernelObligation, check, observations: 1 };
  const channel = taskChannelPaths(home);
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify(requestFor(taskId, plan)));
  const stateFile = path.join(channel.state, `${taskId}.json`);
  await fsp.writeFile(stateFile, JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase: 'canary-observing', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: 'exp-proto-declaration', candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: 'exp-proto-declaration' },
    ...(declared ? { canaryVerification: descriptor } : {}),
  }));
  const observed = [];
  const phasesAtObservation = [];
  const kernel = fakeKernel();
  kernel.tools.set('evolution_canary_observe', {
    execute: async (args) => {
      observed.push(args);
      // The replay runs while the document is still `canary-observing`; only a
      // proven stable commit is allowed to move it.
      phasesAtObservation.push(JSON.parse(await fsp.readFile(stateFile, 'utf8')).phase);
      await factsWriter(home).write('exp-proto-declaration');
      return { stable: true };
    },
  });
  const ctx = fakeCtx(kernel, plan, { read: { execute: async () => ({ value: { ok: true } }) } });
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 0, settlePollMs: 1 });
  stopHost(t, host);
  return { home, taskId, stateFile, descriptor, observed, phasesAtObservation, host };
}

test('a canaryVerification that only lives on the prototype is not a declaration', async (t) => {
  const fixture = await seedReplayFixture(t, { declared: false });
  // A state document is parsed JSON, so it inherits `Object.prototype`. This is
  // a structurally valid descriptor in every other respect: the normalizer
  // accepts it, and reading it off the prototype is indistinguishable from
  // reading a declaration unless the read requires an own property.
  const before = JSON.parse(await fsp.readFile(fixture.stateFile, 'utf8'));
  assert.equal(Object.hasOwn(before, 'canaryVerification'), false, 'the state document declares no obligation');
  assert.ok(normalizeCanaryVerification({ ...fixture.descriptor.check, observations: 1 }), 'the inherited descriptor is legal');
  Object.prototype.canaryVerification = fixture.descriptor;
  let recovered;
  try {
    recovered = await fixture.host.internals.recoverPreviousTasks();
  } finally {
    delete Object.prototype.canaryVerification;
  }
  assert.deepEqual(recovered, [fixture.taskId], 'the task is still recovered, just not through a functional replay');
  assert.equal(fixture.observed.length, 0,
    'an obligation that exists only on the prototype must not drive a canary observation');
  assert.equal(fixture.observed.filter((args) => args.verificationKind === 'functional').length, 0);
  const recoveredState = JSON.parse(await fsp.readFile(fixture.stateFile, 'utf8'));
  assert.equal(recoveredState.phase, 'interrupted', 'no recoverable obligation leaves the ordinary interrupted terminal state');
  assert.equal(recoveredState.error?.code, 'E_DESKTOP_HOST_LOST');
  assert.equal(Object.hasOwn(recoveredState, 'canaryVerification'), false, 'the guard must not invent a declaration on disk');
});

test('the same replay still runs when the state document declares the obligation', async (t) => {
  const fixture = await seedReplayFixture(t, { declared: true });
  // Positive control for the own-property guard above: identical fixture, the
  // descriptor is simply where it belongs.
  assert.equal(Object.hasOwn(JSON.parse(await fsp.readFile(fixture.stateFile, 'utf8')), 'canaryVerification'), true);
  assert.deepEqual(await fixture.host.internals.recoverPreviousTasks(), [fixture.taskId]);
  assert.equal(fixture.observed.length, 1, 'the declared obligation is replayed exactly once');
  assert.equal(fixture.observed[0].verificationKind, 'functional');
  assert.equal(fixture.observed[0].evidence.functionalCheck.bindingDigest, fixture.descriptor.kernel.bindingDigest);
  assert.deepEqual(fixture.phasesAtObservation, ['canary-observing'], 'the replay runs while the canary is still observing');
  const state = await waitForState(fixture.home, fixture.taskId, (value) => value.phase === 'stable');
  assert.equal(state.error, null);
});

test('a crash after the kernel write but before the canary state write is replayable', async (t) => {
  const home = temporary(t);
  const taskId = mintTaskId();
  const check = { tool: 'read', arguments: { path: '/tmp/crash-window' }, resultPath: ['value'], expected: { ok: true } };
  const plan = {
    proposal: { why: 'context policy', target: 'plugin:crash', impactScope: ['runtime'], successMetrics: ['m'] },
    composition: { name: 'crash', purpose: 'crash', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1 },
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
    approval: { experimentId: 'exp-crash-window' },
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
    proposal: { why: 'context policy', target: 'plugin:replay-fail', impactScope: ['runtime'], successMetrics: ['m'] },
    composition: { name: 'replay-fail', purpose: 'replay-fail', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1 },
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
    proposal: { why: 'context policy', target: 'plugin:replay-timeout', impactScope: ['runtime'], successMetrics: ['m'] },
    composition: { name: 'replay-timeout', purpose: 'replay-timeout', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1 },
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
    proposal: { why: 'context policy', target: 'plugin:no-journal', impactScope: ['runtime'], successMetrics: ['m'] },
    composition: { name: 'no-journal', purpose: 'no-journal', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1 },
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
    proposal: { why: 'context policy', target: 'plugin:no-journal-failed', impactScope: ['runtime'], successMetrics: ['m'] },
    composition: { name: 'no-journal-failed', purpose: 'no-journal-failed', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1 },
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
    proposal: { why: 'context policy', target: 'plugin:replay-timeout-match', impactScope: ['runtime'], successMetrics: ['m'] },
    composition: { name: 'replay-timeout-match', purpose: 'replay-timeout-match', code: { host: 'return {};' } },
    verification: { functionalCheck: check, observations: 1 },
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
  tools.set('evolution_promote', { execute: async (args) => args.confirmation === true ? { ok: true, phase: 'canary-observing' } : { ok: false, phase: 'awaiting-owner-confirmation', gates: GATES, decision: { kind: 'benefit', eligible: true } } });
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

test('a canary-observing revert refusal stays unproven and keeps retrying', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  let revertAttempts = 0;
  let canaryCalls = 0;
  // The canary observation itself fails (infrastructure error, not a sample
  // mismatch), so the promotion is still mounted in canary-observing. The kernel
  // refuses every revert with its real state-specific wording; the only path
  // that can hand the runtime back is the kernel's own regression observation,
  // which succeeds on the retry.
  kernel.tools.set('evolution_canary_observe', { execute: async () => {
    canaryCalls += 1;
    if (canaryCalls === 1) throw new Error('canary observation storage failed');
    return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
  } });
  kernel.tools.set('evolution_revert', { execute: async () => {
    revertAttempts += 1;
    kernel.state.reverts += 1;
    throw new Error('experiment exp-desktop-task-1 is canary-observing; Revert requires a Trial');
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed', 10_000);
  assert.equal(canaryCalls >= 2, true, 'the cleanup must retry the official canary regression path');
  assert.equal(revertAttempts >= 1, true);
  assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
  assert.equal(failed.cleanupPending, false);
});

test('dispose() must wait for an interval cleanup retry that is still in flight', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  let canaryCalls = 0;
  let releaseRetry;
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  t.after(() => releaseRetry());
  kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
    canaryCalls += 1;
    if (canaryCalls === 1) throw new Error('canary observation storage failed');
    if (args.metricRegression === true) {
      await retryGate;
    }
    return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
  } });
  kernel.tools.set('evolution_revert', { execute: async () => {
    kernel.state.reverts += 1;
    throw new Error('experiment exp-desktop-task-1 is canary-observing; Revert requires a Trial');
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  await waitForState(home, taskId, (value) => value.phase === 'canary-observing' && value.cleanupPending === true);
  const retryDeadline = Date.now() + 2000;
  while (canaryCalls < 2 && Date.now() < retryDeadline) {
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.equal(canaryCalls >= 2, true, 'the interval cleanup retry must reach the gated canary observation');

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
  assert.equal(canaryCalls >= 2, true, 'the retry must have run — otherwise the test proves nothing');
  // Waiting is only half the contract: the proof the retry obtained has to
  // land. A host that refuses the in-flight write instead (by closing earlier)
  // leaves the bytes unchanged above too, but throws the recovery proof away.
  const durable = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(durable.cleanupPending, false, 'the settled retry must clear the durable cleanup marker');
  assert.deepEqual(durable.revert, { ok: true, status: 'last-known-good' }, 'the settled retry must persist the recovery it proved');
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
  let canaryCalls = 0;
  let releaseRetry;
  const retryGate = new Promise((resolve) => { releaseRetry = resolve; });
  t.after(() => releaseRetry());
  // The retry never settles within the bound, so shutdown has to give up on it.
  kernel.tools.set('evolution_canary_observe', { execute: async (args) => {
    canaryCalls += 1;
    if (canaryCalls === 1) throw new Error('canary observation storage failed');
    if (args.metricRegression === true) await retryGate;
    return { ok: false, phase: 'rolled-back', rollback: 'last-known-good' };
  } });
  kernel.tools.set('evolution_revert', { execute: async () => {
    kernel.state.reverts += 1;
    throw new Error('experiment exp-desktop-task-1 is canary-observing; Revert requires a Trial');
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, {
    dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000,
    settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20, shutdownCleanupWaitMs: 50,
  });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  await waitForState(home, taskId, (value) => value.phase === 'canary-observing' && value.cleanupPending === true);
  const retryDeadline = Date.now() + 2000;
  while (canaryCalls < 2 && Date.now() < retryDeadline) {
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.equal(canaryCalls >= 2, true, 'the interval cleanup retry must reach the gated canary observation');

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
  assert.equal(settled.phase, 'canary-observing', 'an unsettled retry must not be recorded as a finished cleanup');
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

test('a kernel rollback whose archive write failed is treated as proven cleanup', async (t) => {
  const home = temporary(t);
  const plan = planFor(mintTaskId());
  const kernel = fakeKernel();
  let canaryCalls = 0;
  let revertCalls = 0;
  // The kernel committed the canary regression rollback, then its archive write
  // threw. The record is already `rolled-back`; revert and observation both
  // refuse that terminal state. That refusal proves the runtime is free.
  kernel.tools.set('evolution_canary_observe', { execute: async () => {
    canaryCalls += 1;
    throw new Error('promotion archive write failed');
  } });
  kernel.tools.set('evolution_revert', { execute: async () => {
    revertCalls += 1;
    throw new Error('experiment exp-desktop-task-1 is rolled-back; Revert requires a Trial');
  } });
  const ctx = fakeCtx(kernel, plan);
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const failed = await waitForState(home, taskId, (value) => value.phase === 'failed', 10_000);
  assert.equal(canaryCalls, 1);
  assert.equal(revertCalls, 1);
  assert.deepEqual(failed.revert, { ok: true, status: 'last-known-good' });
  assert.notEqual(failed.cleanupPending, true);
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
  // The Desktop task lock is taken before validation on purpose (one `failed`
  // record, written by the owner, instead of one per scanning host), and it must
  // be handed back on the rejection path: a leaked lock would keep this taskId
  // unowned by every later host.
  const claimFile = path.join(channel.claims, `${taskId}.lock`);
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      await fsp.access(claimFile);
    } catch {
      break;
    }
    assert.ok(Date.now() < deadline, 'a rejected request must release the Desktop task lock');
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  assert.equal(kernel.calls.length, 0, 'a rejected request never reaches a kernel tool, Trial or target claim');
});

// A state document that exists but cannot be read is still that task's site. It
// is not "no state": folding the two together re-ran the task over an unknown
// record, and letting the read failure escape aborted the whole scan, so a
// single damaged document stopped every other queued task from ever running.
test('an unreadable state document cannot starve the rest of the queue', async (t) => {
  const { home, plan, host, channel } = harness(t);
  const damagedId = 'desktop-task-000-damaged';
  const damagedBytes = '{"schemaVersion":1,"protocol":1,"taskId":"desk';
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.writeFile(path.join(channel.state, `${damagedId}.json`), damagedBytes);
  // The damaged task's own request is still queued and sorts first, so every
  // scan meets the damaged document before it can reach any other request.
  await fsp.writeFile(path.join(channel.inbox, `${damagedId}.json`), `${JSON.stringify({
    ...requestFor(damagedId, plan.plan),
    createdAt: new Date(Date.now() - 1000).toISOString(),
  }, null, 2)}\n`);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.phase, 'stable');
  assert.equal(await fsp.readFile(path.join(channel.state, `${damagedId}.json`), 'utf8'), damagedBytes,
    'the damaged site keeps its bytes instead of being re-run or overwritten');
});

test('a state document this build cannot read is neither re-run nor overwritten', async (t) => {
  const { home, plan, kernel, host, channel } = harness(t);
  const taskId = 'desktop-task-unknown-schema';
  await fsp.mkdir(channel.state, { recursive: true });
  // A durable record written by a build this one cannot read (for example after
  // a downgrade). Its phase looks terminal, so treating it as "absent" proposed,
  // trialed and re-ran the task and replaced the record with a fresh `accepted`.
  const unknown = `${JSON.stringify({
    schemaVersion: SCHEMA_VERSION + 1,
    protocol: PROTOCOL_VERSION,
    taskId,
    phase: 'stable',
    updatedAt: new Date().toISOString(),
    result: { summary: 'committed by a build this one cannot read', stable: true },
  }, null, 2)}\n`;
  await fsp.writeFile(path.join(channel.state, `${taskId}.json`), unknown);
  await submit(home, plan, taskId);
  await host.start();
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.deepEqual(kernel.calls, [], 'a task whose state this build cannot read is not re-run');
  assert.equal(await fsp.readFile(path.join(channel.state, `${taskId}.json`), 'utf8'), unknown,
    'the unreadable record keeps its bytes instead of becoming a fresh accepted state');
});

// The warn dedup key has to include what the site *contains*. A document this
// build cannot use raises no error, so the projection fell back to one fixed
// sentence and the key was that sentence: the same taskId reported its first
// useless document and nothing that was written there afterwards, which is the
// opposite of "a changed document is a different fact". The key now carries the
// site's `lstat` identity (size + nanosecond mtime) next to the reason, so a new
// document is reported once more and an unchanged one still stays quiet.
test('an unusable state site is reported once per document, not once per task', async (t) => {
  const { home, ctx, host, channel } = harness(t, { scanIntervalMs: 10 });
  const warnings = [];
  ctx.logger.warn = (message) => { warnings.push(String(message)); };
  const taskId = 'desktop-task-unknown-schema-warned';
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.mkdir(channel.inbox, { recursive: true });
  const stateFile = path.join(channel.state, `${taskId}.json`);
  const unusableWarnings = () => warnings.filter((line) => line.includes(`unusable task state ${taskId};`));
  // Written atomically, like every channel write: a torn write is a *different*
  // document, so a scan that catches one is reported as its own fact — correct,
  // but it would make the count below an assertion about timing instead.
  const writeDocument = (result) => writeJson(stateFile, {
    schemaVersion: SCHEMA_VERSION + 1,
    protocol: PROTOCOL_VERSION,
    taskId,
    phase: 'stable',
    result,
  });
  await writeDocument({ summary: 'first document this build cannot read' });
  // The scan only classifies a site whose request is queued, so the request has
  // to be there; the site stays unusable and the request stays pending.
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), `${JSON.stringify(requestFor(taskId, {}), null, 2)}\n`);
  await host.start();
  const deadline = Date.now() + 5000;
  while (unusableWarnings().length === 0) {
    assert.ok(Date.now() < deadline, 'the unusable site must be reported at least once');
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  // Several scans later it is still one line for the same document.
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.equal(unusableWarnings().length, 1, 'the same document must not be reported on every scan');

  // A different document at the same site is a different fact.
  await writeDocument({ summary: 'a second, longer document this build cannot read either' });
  const secondDeadline = Date.now() + 5000;
  while (unusableWarnings().length < 2) {
    assert.ok(Date.now() < secondDeadline, 'a changed document must be reported again');
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.equal(unusableWarnings().length, 2, 'the new document is reported once, not on every scan');
  assert.equal(warnings.filter((line) => line.includes(`unusable task state ${taskId};`)).length, 2);
});

// A state site can exist as a link rather than as a regular file, and a link
// whose target is gone still is that task's site. Asking "is there a regular
// file here?" answered both "no record" and "a record this build cannot read
// through" with false, so a dangling link was read as an absence: the task was
// claimed and a fresh `accepted` document was renamed over the link, which
// deleted the site. Existence, not file type, must decide — and the same rule
// has to agree with `listJsonFiles()`, which never lists a link as a file.
test('a state site this build cannot read through is a site, not an absence', { skip: process.platform === 'win32' }, async (t) => {
  const { home, plan, kernel, host, channel } = harness(t);
  const linkedId = 'desktop-task-000-linked';
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.mkdir(channel.inbox, { recursive: true });
  const link = path.join(channel.state, `${linkedId}.json`);
  const target = path.join(home, 'detached', `${linkedId}.json`);
  await fsp.symlink(target, link);
  // The linked site's own request sorts first, so every scan meets the site
  // before it can reach any other request.
  await fsp.writeFile(path.join(channel.inbox, `${linkedId}.json`), `${JSON.stringify({
    ...requestFor(linkedId, plan.plan),
    createdAt: new Date(Date.now() - 1000).toISOString(),
  }, null, 2)}\n`);
  await host.start();
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  assert.deepEqual(kernel.calls, [], 'a state site this build cannot read through is not re-run');
  assert.equal((await fsp.lstat(link)).isSymbolicLink(), true, 'the site keeps its link');
  assert.equal(await fsp.readlink(link), target, 'the site keeps its target');

  // The preserved site must not stop the rest of the queue.
  const taskId = await submit(home, plan);
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.error, null);
  assert.equal(kernel.calls.filter((call) => call.name === 'evolution_propose').length, 1,
    'only the healthy request reached the kernel');
  assert.equal((await fsp.lstat(link)).isSymbolicLink(), true, 'the healthy task does not rewrite the preserved site');
  assert.equal(await fsp.readlink(link), target);
});

// A site's class must be decided before anything opens it. While the read came
// first and the file type was asked afterwards, a link pointing at a *valid*
// state document was classified `usable`: a document outside the channel this
// host owns then decided whether the task had already started. Existence plus
// "a regular file" is the only shape a state site may be read as, and a link is
// never read through, whatever it points at.
test('a state site that links to a valid document is unusable', { skip: process.platform === 'win32' }, async (t) => {
  const { home, plan, kernel, host, channel } = harness(t);
  const linkedId = 'desktop-task-000-linked-valid';
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.mkdir(channel.inbox, { recursive: true });
  const target = path.join(home, 'outside-the-channel', `${linkedId}.json`);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const valid = `${JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId: linkedId,
    phase: 'accepted',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`;
  await fsp.writeFile(target, valid);
  const link = path.join(channel.state, `${linkedId}.json`);
  await fsp.symlink(target, link);

  const site = await host.internals.stateSite(linkedId);
  assert.equal(site.kind, 'unusable', 'a link is not a state document this host reads, even when its target validates');

  // Its own request sorts first, so every scan meets the link before it can
  // reach any other request.
  await fsp.writeFile(path.join(channel.inbox, `${linkedId}.json`), `${JSON.stringify({
    ...requestFor(linkedId, plan.plan),
    createdAt: new Date(Date.now() - 1000).toISOString(),
  }, null, 2)}\n`);
  await host.start();
  await new Promise((resolve) => { setTimeout(resolve, 150); });
  assert.deepEqual(kernel.calls, [], 'a linked site is not re-run');
  assert.equal((await fsp.lstat(link)).isSymbolicLink(), true, 'the linked site keeps its link');
  assert.equal(await fsp.readlink(link), target, 'the linked site keeps its target');
  assert.equal(await fsp.readFile(target, 'utf8'), valid, 'the linked document keeps its bytes');
});

// The other state read (`readState()`, used by the failure and cleanup paths)
// goes through the same order: classify, then read. A link there would supply a
// document from outside the channel and be replaced by the caller's next write,
// and a FIFO would block the cleanup path for as long as it existed.
test('the failure-path state read does not follow a link or open a FIFO', { skip: process.platform === 'win32' }, async (t) => {
  const { home, host, channel } = harness(t);
  await fsp.mkdir(channel.state, { recursive: true });
  const document = `${JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId: 'desktop-task-read-state',
    phase: 'stable',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }, null, 2)}\n`;

  const regularId = 'desktop-task-read-state';
  await fsp.writeFile(path.join(channel.state, `${regularId}.json`), document);
  const readable = await host.internals.readState(regularId);
  assert.equal(readable?.phase, 'stable', 'a regular state document is still read');

  const linkedId = 'desktop-task-read-state-linked';
  const target = path.join(home, 'outside-the-channel', `${linkedId}.json`);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, document.replace(regularId, linkedId));
  const link = path.join(channel.state, `${linkedId}.json`);
  await fsp.symlink(target, link);
  assert.equal(await host.internals.readState(linkedId), null, 'a linked state document is not read through');

  const fifoId = 'desktop-task-read-state-fifo';
  const fifo = path.join(channel.state, `${fifoId}.json`);
  execFileSync('mkfifo', [fifo]);
  const settled = await Promise.race([
    host.internals.readState(fifoId).then((value) => value ?? 'null', (error) => ({ error })),
    new Promise((resolve) => { setTimeout(() => resolve('blocked'), 1000); }),
  ]);
  if (settled === 'blocked') {
    const writer = await fsp.open(fifo, 'w');
    await writer.writeFile('');
    await writer.close();
  }
  assert.notEqual(settled, 'blocked', 'the failure-path state read must not open a FIFO');
  assert.equal(settled, 'null');
});

// Reading a state site to find out what it is blocks forever on a FIFO: the
// open waits for a writer, so one site stopped the queue scan and every other
// queued task with it. `lstat` answers "not a regular file" without opening
// anything, and the site keeps its bytes untouched.
test('a FIFO state site is never opened, so it cannot block the scan', { skip: process.platform === 'win32' }, async (t) => {
  const { home, plan, kernel, host, channel } = harness(t);
  const fifoId = 'desktop-task-000-fifo';
  await fsp.mkdir(channel.state, { recursive: true });
  await fsp.mkdir(channel.inbox, { recursive: true });
  const fifo = path.join(channel.state, `${fifoId}.json`);
  execFileSync('mkfifo', [fifo]);
  assert.equal((await fsp.lstat(fifo)).isFIFO(), true, 'the fixture is a FIFO');

  const settled = await Promise.race([
    host.internals.stateSite(fifoId).then((site) => site, (error) => ({ error })),
    new Promise((resolve) => { setTimeout(() => resolve('blocked'), 1000); }),
  ]);
  if (settled === 'blocked') {
    // The pre-fix classifier is stuck in `open(2)` on the FIFO. Release it so the
    // test process can exit, then fail on the classification that never came.
    const writer = await fsp.open(fifo, 'w');
    await writer.writeFile('');
    await writer.close();
  }
  assert.notEqual(settled, 'blocked', 'classifying a state site must not open it');
  assert.equal(settled.kind, 'unusable', 'a FIFO is a site, and not one this build reads');
  assert.equal((await fsp.lstat(fifo)).isFIFO(), true, 'the FIFO keeps its bytes');

  // The preserved site must not stop the rest of the queue.
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable');
  assert.equal(state.error, null);
  assert.equal(kernel.calls.filter((call) => call.name === 'evolution_propose').length, 1, 'only the healthy request reached the kernel');
});

// The task protocol accepts a tool name with a leading underscore, and the PTC
// executor's refusal names the tool it denied. While the refusal's name syntax
// was narrower than the protocol's, the host read the executor's own refusal as
// an ordinary tool error and never took the official `run_code` path, so a plan
// the protocol accepts failed on a PTC preset.
test('a PTC refusal for an underscore-leading tool name falls back to run_code', async (t) => {
  const home = temporary(t);
  const tool = '_text_stats';
  const hostCode = `const tool = harness.defineTool({ name: '${tool}', execute: async ({ text }) => ({ characters: text.length, lines: text.split('\\n').length }) }); return { name: '${tool}', inject: ['tools'], apply(ctx) { harness.registerTool(ctx, tool); } };`;
  const plan = {
    tool,
    host: hostCode,
    plan: {
      proposal: {
        why: 'Add a deterministic read-only text statistics tool.',
        target: `plugin:${tool}`,
        impactScope: ['test'],
        successMetrics: ['both samples match'],
      },
      composition: { name: tool, purpose: 'Read-only text statistics', code: { host: hostCode } },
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
  const kernel = fakeKernel({ facts: factsWriter(home) });
  const ctx = fakeCtx(kernel, plan);
  const refusedDirect = [];
  const programs = [];
  // One executor refusal, bound to this exact tool name: the kernel tools stay
  // directly callable here so this regression isolates the name syntax.
  ctx.tools.execute = async ({ calls }) => {
    const results = [];
    for (const call of calls) {
      if (call.name === tool) {
        refusedDirect.push(call.name);
        results.push({ callId: call.id, result: { isError: true, error: {
          message: `unknown tool "${call.name}": only \`run_code\` is callable directly — call \`${call.name}\` from inside a \`run_code\` program instead`,
          info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
        } } });
        continue;
      }
      if (call.name === 'run_code') {
        const { code } = JSON.parse(call.arguments);
        programs.push(code);
        const program = new Function('tools', `return (async () => {\n${code}\n})();`);
        const registry = new Proxy({}, { get: (_target, name) => async (args) => {
          const definition = ctx.tools.get(name);
          return definition === null || definition === undefined ? undefined : definition.execute(args);
        } });
        results.push({ callId: call.id, result: { value: { logs: [], result: await program(registry) } } });
        continue;
      }
      const definition = kernel.tools.get(call.name);
      results.push({ callId: call.id, result: { value: definition === undefined ? undefined : await definition.execute(JSON.parse(call.arguments)) } });
    }
    return { results };
  };
  const host = createDesktopTaskHost(ctx, { dshHome: home, scanIntervalMs: 10, approvalPollMs: 10, approvalTimeoutMs: 5000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20 });
  stopHost(t, host);
  const taskId = await submit(home, plan);
  await host.start();
  await approveWhenWaiting(home, taskId);
  const state = await waitForState(home, taskId, (value) => value.phase === 'stable' || value.error !== null);
  assert.equal(state.error, null, `the task must reach stable through run_code (${state.error?.code ?? 'no error'})`);
  assert.ok(refusedDirect.length > 0, 'the host tried the direct call first');
  assert.ok(programs.length >= 2, 'each refused sample call travels inside a run_code program');
  assert.ok(programs.every((code) => code.includes(`await tools["${tool}"]`)), 'the program calls the tool by its protocol-accepted name');
});

// The protocol used to accept a functional-check descriptor deeper than the
// canary binding can normalize. Such a request passed validation and was then
// dropped from the durable canary descriptor, so the plan's declared functional
// check never became a durable obligation and "installed is not effective" lost
// its only crash-safe evidence. The request must be refused at the door.
test('a functional check the canary binding cannot hold is rejected before any kernel call', async (t) => {
  const { home, kernel, host, channel } = harness(t);
  const taskId = mintTaskId();
  const request = requestFor(taskId, contextPolicyPlan(nestedValue(24)));
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), `${JSON.stringify(request, null, 2)}\n`);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TASK_INVALID');
  assert.match(state.error.message, /functionalCheck\.expected/);
  assert.deepEqual(kernel.calls, [], 'nothing reaches the kernel for a plan whose obligation cannot be bound');
});

// The same bound on the other field of the same descriptor: the value the plan
// actually varies is `functionalCheck.arguments`, so a request that nests there
// must be refused at the door too rather than losing its canary obligation.
test('deep functional check arguments are rejected before any kernel call', async (t) => {
  const { home, kernel, host, channel } = harness(t);
  const taskId = mintTaskId();
  const request = requestFor(taskId, contextPolicyPlan({ transformed: true }, { path: nestedValue(23) }));
  await fsp.mkdir(channel.inbox, { recursive: true });
  await fsp.writeFile(path.join(channel.inbox, `${taskId}.json`), `${JSON.stringify(request, null, 2)}\n`);
  await host.start();
  const state = await waitForState(home, taskId, (value) => value.phase === 'failed');
  assert.equal(state.error.code, 'E_DESKTOP_TASK_INVALID');
  assert.match(state.error.message, /functionalCheck\.arguments/);
  assert.deepEqual(kernel.calls, [], 'nothing reaches the kernel for a plan whose obligation cannot be bound');
  // The deepest arguments the binding can hold still pass the request check.
  const acceptable = requestFor(mintTaskId(), contextPolicyPlan({ transformed: true }, { path: nestedValue(22) }));
  assert.equal(validateTaskRequest(acceptable).ok, true, 'the deepest arguments the binding holds still validate');
});

function nestedValue(depth) {
  let value = 'leaf';
  for (let index = 0; index < depth; index += 1) value = [value];
  return value;
}

function contextPolicyPlan(expected, args = { path: '/tmp/x' }) {
  return {
    proposal: {
      why: 'A context policy that rewrites what enters the official read tool.',
      target: 'plugin:ctx',
      impactScope: ['runtime'],
      successMetrics: ['the declared read result changes'],
      improvement: 'context-policy',
      benefitModel: { kind: 'workflow' },
    },
    composition: { name: 'ctx', purpose: 'context policy', code: { host: 'return { name: "ctx", inject: ["tools"], apply() {} };' } },
    verification: {
      observations: 2,
      task: { id: 't1', prompt: 'do thing', expect: 'ok', runs: 3 },
      functionalCheck: { tool: 'read', arguments: args, expected },
    },
    requestedTargetProfiles: ['acp'],
  };
}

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
  kernel.tools.set('official_stats', { execute: async () => ({ characters: 3, lines: 1 }) });
  const ctx = fakeCtx(kernel, plan);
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
    task: { id: task.id, promptSha256: sha(task.prompt), expectSha256: sha(task.expect) },
    candidateHostSha256: sha(plan.composition.code.host),
    model: 'test/model',
    host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs: { baseline: 3, candidate: 3 },
    baseline: { ...side, turns: 9, toolCalls: 6 },
    candidate: side,
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 3 },
  };
  const directory = taskChannelPaths(home).taskEvidence;
  await fsp.mkdir(directory, { recursive: true });
  await fsp.writeFile(path.join(directory, `${taskId}.json`), `${JSON.stringify(artifact)}\n`, { mode: 0o600 });
}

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
