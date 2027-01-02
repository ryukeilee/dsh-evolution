/**
 * Focused tests for the ACP-side Desktop task client.
 *
 * Every test uses an isolated `dshHome` under `fs.mkdtemp()`. Host readiness
 * files and task state files are written through the real protocol module, so
 * the client is exercised against the same documents the Desktop host owns.
 * `spawn` is always injected: no test starts the real Desktop application or
 * Electron, and nothing reads the operator's `~/.dsh`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  SYSTEM_PROMPT_ORDER,
  SYSTEM_PROMPT_SECTION,
  TOOL_NAME,
  apply,
  systemText,
} from '../lib/desktop-task-client.js';
import { consumerStateDocument, sha256 } from '../lib/promoted-sharing.js';
import { USAGE_PROJECTION_COVERAGE, writeUsageProjection } from '../lib/capability-usage.js';
import { evolutionPackageVersion } from '../lib/self-evolution-review.js';
import { resolveEvolutionPaths } from '../lib/evolution-paths.js';
import { EvolutionMemory } from '../lib/orchestrator.js';
import { normalizeStoredMemoryEntries } from '../lib/evolution-memory-file.js';
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  TASK_MODES,
  TASK_SCHEMA,
  candidateSourceDigest,
  createTaskState,
  listJsonFiles,
  readJson,
  taskChannelPaths,
  transitionTaskState,
  validateApproval,
  validateTaskRequest,
  writeJson,
} from '../lib/desktop-task-protocol.js';
// The tool registers a raw JSON Schema, so this official raw-schema validator
// is the only honest oracle for "the model can express this plan".
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function tempHome(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-task-client-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  return home;
}

const PLAN = Object.freeze({
  proposal: {
    why: 'ACP sessions need a read-only lookup tool for the smoke-test data.',
    target: 'Add a deterministic read-only smoke-test tool to the ACP profile.',
    impactScope: ['acp'],
    successMetrics: ['All deterministic samples return the expected JSON.'],
  },
  composition: {
    name: 'desktop-client-smoke-tool',
    purpose: 'Return the deterministic smoke-test fixture without side effects.',
    code: {
      host: [
        'return { name: "desktop-client-smoke-tool", inject: ["tools"], apply(ctx) {',
        '  const tool = harness.defineTool({ name: "desktop_client_smoke", description: "read only", parameters: {}, output: { schema: {}, render: () => [] }, isConcurrencySafe: () => true, execute: async () => ({ ok: true }) });',
        '  harness.registerTool(ctx, tool);',
        '} };',
      ].join('\n'),
    },
  },
  verification: {
    targetTool: 'desktop_client_smoke',
    observations: 1,
    samples: [
      { label: 'fixed sample', tool: 'desktop_client_smoke', arguments: {}, expected: { ok: true } },
    ],
  },
  requestedTargetProfiles: ['acp'],
});

const TEST_HOST_INSTANCE = 'test-desktop-instance';

function readyDocument(overrides = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    instanceId: TEST_HOST_INSTANCE,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    host: { dsh: '0.2.2-rc.1', cordis: '4.1.0', node: process.version },
    profile: 'desktop',
    ...overrides,
  };
}

async function writeReady(home, overrides = {}) {
  await writeJson(taskChannelPaths(home).ready, readyDocument(overrides));
}

function matchingHost() {
  return { instanceId: TEST_HOST_INSTANCE, pid: process.pid };
}

async function writeClaim(home, taskId, overrides = {}) {
  await writeJson(path.join(taskChannelPaths(home).claims, `${taskId}.lock`), {
    pid: process.pid,
    instanceId: TEST_HOST_INSTANCE,
    at: new Date().toISOString(),
    request: `${taskId}.json`,
    ...overrides,
  });
}

function phaseSequence(phase) {
  switch (phase) {
    case 'accepted': return [];
    case 'running': return ['running'];
    case 'awaiting-owner-confirmation': return ['running', 'awaiting-owner-confirmation'];
    case 'promoting': return ['running', 'promoting'];
    case 'canary-observing': return ['running', 'promoting', 'canary-observing'];
    case 'stable': return ['running', 'stable'];
    case 'failed': return ['running', 'failed'];
    case 'interrupted': return ['running', 'interrupted'];
    case 'cancelled': return ['running', 'cancelled'];
    default: throw new Error(`unsupported test phase: ${phase}`);
  }
}

function makeState(taskId, phase, patch = {}) {
  let state = createTaskState({ taskId });
  for (const next of phaseSequence(phase)) state = transitionTaskState(state, next);
  return {
    ...state,
    ...(phase === 'awaiting-owner-confirmation' && !Object.hasOwn(patch, 'requestedTargetProfiles')
      ? { requestedTargetProfiles: ['acp'] } : {}),
    ...patch,
    phase,
    updatedAt: patch.updatedAt ?? new Date().toISOString(),
  };
}

async function writeState(home, state) {
  await writeJson(path.join(taskChannelPaths(home).state, `${state.taskId}.json`), state);
}

/**
 * Mount the entry with a fake tools registry and a spawn that fails the test if
 * used. An optional `get` override supplies the live Cordis services the audit
 * action reads (pluginPackages / profileContext / evolutionExperience).
 */
function mount(home, overrides = {}) {
  const tools = new Map();
  const sections = [];
  const { get: getService, ...config } = overrides;
  const ctx = {
    ...(typeof getService === 'function' ? { get: getService } : {}),
    tools: {
      register: (definition) => {
        tools.set(definition.name, definition);
        return () => { tools.delete(definition.name); };
      },
    },
    systemPrompt: {
      section: (section) => { sections.push(section); },
    },
  };
  const client = apply(ctx, {
    dshHome: home,
    platform: 'darwin',
    spawn: () => { throw new Error('the test did not expect a Desktop launch'); },
    launchPollMs: 5,
    launchTimeoutMs: 200,
    statePollMs: 10,
    delegateTimeoutMs: 3000,
    ...config,
  });
  return { tool: tools.get(TOOL_NAME), tools, sections, client };
}

async function pathExists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** Recursive path -> bytes map, used to prove the audit writes nothing. */
async function treeSnapshot(root) {
  const files = new Map();
  async function walk(directory) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) files.set(path.relative(root, file), (await fs.readFile(file)).toString('hex'));
    }
  }
  await walk(root);
  return files;
}

const LIVE_HOST_VERSIONS = Object.freeze({
  '@deepseek-ai/dsh': '0.3.0',
  '@deepseek-ai/cordis': '4.1.2',
  '@deepseek-ai/cordis-plugin-include': '2.0.3',
});

function liveHostServices(versions = LIVE_HOST_VERSIONS) {
  return {
    pluginPackages: {
      packageOf: (name) => (Object.hasOwn(versions, name) ? { version: versions[name] } : null),
    },
    profileContext: { name: 'acp' },
  };
}

/**
 * A complete published record whose source bytes exist under pluginRoot. The
 * optional `dataRoot` writes it under an operator-configured root instead of
 * the documented default.
 */
async function writePublishedRecord(home, overrides = {}, dataRootOverride = null) {
  const dataRoot = dataRootOverride ?? path.join(home, 'storages', 'evolution');
  const id = overrides.id ?? 'evolution-promoted-abc123abc123';
  const pluginName = `dsh-${id}`;
  const pluginDir = path.join(dataRoot, 'promoted', pluginName);
  await fs.mkdir(path.join(pluginDir, 'lib'), { recursive: true });
  const moduleBytes = 'export const name = "published-fixture";\n';
  const manifestBytes = `${JSON.stringify({ name: pluginName, version: '1.0.0' })}\n`;
  await fs.writeFile(path.join(pluginDir, 'lib', 'index.js'), moduleBytes);
  await fs.writeFile(path.join(pluginDir, 'package.json'), manifestBytes);
  const record = {
    schemaVersion: 1,
    id,
    experimentId: 'experiment-published-fixture',
    pluginName,
    entry: 'lib/index.js',
    moduleUrl: pathToFileURL(path.join(pluginDir, 'lib', 'index.js')).href,
    sourceSha256: sha256(moduleBytes),
    manifestSha256: sha256(manifestBytes),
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
    host: { dsh: '0.2.2', cordis: '4.1.2', include: '2.0.3', node: process.version },
    publishedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
  await fs.mkdir(path.join(dataRoot, 'shared-plugins'), { recursive: true });
  await fs.writeFile(path.join(dataRoot, 'shared-plugins', 'published.json'), `${JSON.stringify({
    schemaVersion: 1,
    kind: 'dsh-evolution-shared-plugins',
    updatedAt: '2026-01-01T00:00:00.000Z',
    plugins: [record],
  })}\n`);
  return record;
}

/**
 * A deterministic stand-in for the Desktop host: after the request file appears
 * it writes each supplied state document, in order. It never starts a process
 * and never reads a real data directory.
 */
function simulateDesktop(home, taskId, steps) {
  const paths = taskChannelPaths(home);
  const inboxFile = path.join(paths.inbox, `${taskId}.json`);
  let stopped = false;
  const done = (async () => {
    const deadline = Date.now() + 5000;
    while (!stopped && Date.now() < deadline) {
      try {
        await fs.access(inboxFile);
        break;
      } catch {
        await delay(5);
      }
    }
    if (stopped) return;
    for (const step of steps) {
      if (stopped) return;
      await writeJson(path.join(paths.state, `${taskId}.json`), step);
      await delay(25);
    }
  })();
  return {
    done,
    stop() { stopped = true; },
  };
}

test('the tool exposes a valid JSON Schema, a text renderer, and one prompt section', async (t) => {
  const home = await tempHome(t);
  const { tool, sections } = mount(home);

  assert.ok(tool, 'evolution_desktop is registered');
  assert.equal(tool.name, TOOL_NAME);
  assert.equal(tool.parameters.type, 'object');
  assert.deepEqual(tool.parameters.required, ['action']);
  assert.deepEqual(tool.parameters.properties.action.enum, ['audit', 'delegate', 'status', 'confirm']);
  assert.equal(tool.parameters.properties.plan.type, 'object');
  assert.deepEqual(tool.parameters.properties.plan.required, ['proposal', 'composition', 'verification']);
  assert.equal(tool.parameters.properties.plan.properties.composition.required.includes('code'), true);
  assert.equal(tool.parameters.properties.plan.properties.verification.properties.observations.minimum, 1);
  assert.equal(tool.parameters.properties.plan.properties.verification.properties.observations.maximum, 5);
  const proposal = tool.parameters.properties.plan.properties.proposal;
  assert.equal(proposal.properties.strategy.maxLength, 4096);
  assert.equal(proposal.properties.rootCause.maxLength, 2000);
  assert.equal(proposal.required.includes('strategy'), false);
  assert.equal(proposal.required.includes('rootCause'), false);
  assert.equal(tool.parameters.properties.focus.maxLength, 240);
  assert.equal(tool.parameters.properties.minOccurrences.minimum, 1);
  assert.equal(tool.parameters.properties.limit.maximum, 5);
  assert.deepEqual(tool.parameters.properties.targetProfiles.items.enum, ['acp', 'web']);
  assert.equal(tool.parameters.properties.waitMs.maximum, 120000);
  assert.deepEqual(tool.output.schema, {});
  assert.deepEqual(tool.output.render({}, { ok: true }), [{ type: 'text', text: '{"ok":true}' }]);

  assert.equal(sections.length, 1);
  assert.equal(sections[0].name, SYSTEM_PROMPT_SECTION);
  assert.equal(sections[0].order, SYSTEM_PROMPT_ORDER);
  assert.equal(sections[0].order, 117);
  assert.match(sections[0].text, /awaiting-owner-confirmation/);
  assert.match(sections[0].text, /confirmationText/);
  assert.match(sections[0].text, /harness\.defineTool/);
  assert.match(sections[0].text, /never reuse an approval/);
  assert.match(sections[0].text, /call action "audit"/);
  assert.match(sections[0].text, /selfEvolution\.nextActions/);
  assert.match(sections[0].text, /revalidation is not/);
  assert.match(sections[0].text, /explicit owner confirmation/);
});

test('delegate writes a validated request and returns after the phase advances', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  let spawnCalls = 0;
  const { tool } = mount(home, {
    spawn: () => { spawnCalls += 1; return { unref() {}, on() {} }; },
  });

  const taskId = 'desktop-task-delegate-1';
  const sourceSha256 = candidateSourceDigest(PLAN.composition.code.host);
  const simulator = simulateDesktop(home, taskId, [
    makeState(taskId, 'running'),
    makeState(taskId, 'awaiting-owner-confirmation', {
      experimentId: 'experiment-delegate-1',
      candidateSourceSha256: sourceSha256,
    }),
  ]);
  t.after(() => simulator.stop());

  const result = await tool.execute(
    { action: 'delegate', plan: PLAN, cwd: home, taskId },
    { agent: { id: 'acp-session-42' } },
  );

  assert.equal(result.ok, true);
  assert.equal(result.action, 'delegate');
  assert.equal(result.taskId, taskId);
  assert.equal(result.phase, 'awaiting-owner-confirmation');
  assert.equal(result.experimentId, 'experiment-delegate-1');
  assert.equal(result.candidateSourceSha256, sourceSha256);
  assert.equal(result.terminal, false);
  assert.equal(spawnCalls, 0, 'a live host must not be launched');

  const request = await readJson(path.join(taskChannelPaths(home).inbox, `${taskId}.json`));
  assert.deepEqual(validateTaskRequest(request), { ok: true, value: request });
  assert.equal(request.schemaVersion, SCHEMA_VERSION);
  assert.equal(request.protocol, PROTOCOL_VERSION);
  assert.equal(request.requester.profile, 'acp');
  assert.equal(request.requester.sessionId, 'acp-session-42');
  assert.equal(request.cwd, home);
  assert.deepEqual(request.plan, JSON.parse(JSON.stringify(PLAN)));

  // The in-process memory answers a status call that omits taskId.
  const status = await tool.execute({ action: 'status' }, { agent: { id: 'acp-session-42' } });
  assert.equal(status.ok, true);
  assert.equal(status.action, 'status');
  assert.equal(status.taskId, taskId);
  assert.equal(status.phase, 'awaiting-owner-confirmation');
  assert.equal(Object.hasOwn(status, 'discovery'), false, 'the session taskId path attaches no discovery');

  simulator.stop();
  await simulator.done;
});

test('delegate reports E_DESKTOP_TASK_SLOW with the task id and last state', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const { tool } = mount(home, { delegateTimeoutMs: 80, statePollMs: 5 });
  const taskId = 'desktop-task-slow-1';

  const result = await tool.execute({ action: 'delegate', plan: PLAN, taskId }, {});

  assert.equal(result.ok, false);
  assert.equal(result.action, 'delegate');
  assert.equal(result.code, 'E_DESKTOP_TASK_SLOW');
  assert.equal(result.taskId, taskId);
  assert.equal(result.phase, null);
  assert.equal(result.state, null);
  assert.match(result.message, /status/);
  assert.ok(result.message.length <= 500);

  const requests = await listJsonFiles(taskChannelPaths(home).inbox);
  assert.equal(requests.length, 1, 'the request is kept on disk for a later status call');
  const request = await readJson(requests[0]);
  assert.equal(validateTaskRequest(request).ok, true);
  assert.equal(Object.hasOwn(request.requester, 'sessionId'), false, 'an absent execution context omits the session id');
});

test('delegate honours an aborted signal everywhere before it writes the request', async (t) => {
  // Cancelled before the first write: no request, no task, no launch.
  const earlyHome = await tempHome(t);
  let earlySpawns = 0;
  const { tool: earlyTool } = mount(earlyHome, {
    spawn: () => { earlySpawns += 1; return { unref() {}, on() {} }; },
  });
  const aborted = new AbortController();
  aborted.abort();

  const early = await earlyTool.execute(
    { action: 'delegate', plan: PLAN, taskId: 'desktop-task-cancelled-1' },
    { agent: { id: 'acp-session-42' }, signal: aborted.signal },
  );

  assert.equal(early.ok, false);
  assert.equal(early.action, 'delegate');
  assert.equal(early.code, 'E_DESKTOP_TASK_CANCELLED');
  assert.match(early.message, /cancelled/);
  assert.ok(early.message.length <= 500);
  assert.equal(earlySpawns, 0, 'a call the caller already cancelled must not launch the application');
  assert.deepEqual(await listJsonFiles(taskChannelPaths(earlyHome).inbox), [], 'a cancelled call writes no request');

  // Cancelled inside the launch wait: the application is already starting and
  // this side never kills it, but the caller stops waiting and no request is
  // written for a task nobody is going to watch.
  const launchHome = await tempHome(t);
  let launchSpawns = 0;
  const launching = new AbortController();
  const { tool: launchTool } = mount(launchHome, {
    spawn: () => { launchSpawns += 1; return { unref() {}, on() {} }; },
    launchPollMs: 20,
    launchTimeoutMs: 60_000,
    sleep: () => {
      setTimeout(() => launching.abort(), 5);
      return delay(20);
    },
  });

  const started = Date.now();
  const launch = await launchTool.execute(
    { action: 'delegate', plan: PLAN, taskId: 'desktop-task-cancelled-2' },
    { signal: launching.signal },
  );
  const elapsed = Date.now() - started;

  assert.equal(launch.ok, false);
  assert.equal(launch.code, 'E_DESKTOP_TASK_CANCELLED');
  assert.ok(elapsed < 1000, `the launch wait ends on abort (${elapsed}ms), not at launchTimeoutMs`);
  assert.equal(launchSpawns, 1, 'the launch itself is not taken back');
  assert.deepEqual(await listJsonFiles(taskChannelPaths(launchHome).inbox), []);

  // Cancelled after the entry check and the host probe, just before the write:
  // the abort lands inside the pre-write stretch (the readiness read, the
  // request validation, the inbox read), which must not submit a task either.
  const prewriteHome = await tempHome(t);
  await writeReady(prewriteHome);
  const prewrite = new AbortController();
  const { tool: prewriteTool } = mount(prewriteHome, {
    spawn: () => { throw new Error('a live host must not be launched'); },
  });
  // A nextTick callback runs after `execute()` has entered `delegate` (so the
  // entry check already passed) and before the readiness read resolves, which
  // makes this window deterministic instead of a timer race.
  process.nextTick(() => prewrite.abort());

  const prewriteResult = await prewriteTool.execute(
    { action: 'delegate', plan: PLAN, taskId: 'desktop-task-cancelled-6' },
    { signal: prewrite.signal },
  );

  assert.equal(prewriteResult.ok, false);
  assert.equal(prewriteResult.code, 'E_DESKTOP_TASK_CANCELLED');
  assert.deepEqual(await listJsonFiles(taskChannelPaths(prewriteHome).inbox), [],
    'an abort that lands before the write must not submit the task');
});

test('delegate stops its bounded wait on abort and keeps the request on disk', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const taskId = 'desktop-task-cancelled-3';
  const controller = new AbortController();
  const waits = [];
  const { tool } = mount(home, {
    statePollMs: 20,
    delegateTimeoutMs: 60_000,
    sleep: (ms) => {
      waits.push(ms);
      setTimeout(() => controller.abort(), 5);
      return delay(ms);
    },
  });

  const started = Date.now();
  const result = await tool.execute(
    { action: 'delegate', plan: PLAN, taskId },
    { signal: controller.signal },
  );
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.equal(result.action, 'delegate');
  assert.equal(result.code, 'E_DESKTOP_TASK_CANCELLED');
  assert.equal(result.taskId, taskId);
  // No state was observed, and the cancellation invents none.
  assert.equal(result.phase, null);
  assert.equal(result.state, null);
  assert.match(result.message, /status/);
  assert.ok(elapsed < 1000, `the injected sleep bounds the wait (${elapsed}ms), not delegateTimeoutMs`);
  assert.equal(waits.length, 1, 'the wait stops on the first abort instead of polling to the deadline');

  const requests = await listJsonFiles(taskChannelPaths(home).inbox);
  assert.equal(requests.length, 1, 'cancelling must not delete the request the task still depends on');
  const request = await readJson(requests[0]);
  assert.equal(validateTaskRequest(request).ok, true);
});

test('status answers a cancelled wait with the phase it observed, never a terminal phase', async (t) => {
  const home = await tempHome(t);
  const taskId = 'desktop-task-cancelled-4';
  await writeState(home, makeState(taskId, 'running'));
  const controller = new AbortController();
  const { tool } = mount(home, {
    statePollMs: 20,
    sleep: (ms) => {
      setTimeout(() => controller.abort(), 5);
      return delay(ms);
    },
  });

  const started = Date.now();
  const result = await tool.execute({ action: 'status', taskId, waitMs: 60_000 }, { signal: controller.signal });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, true);
  assert.equal(result.action, 'status');
  assert.equal(result.taskId, taskId);
  assert.equal(result.phase, 'running', 'the observed snapshot is returned unchanged');
  assert.equal(result.terminal, false, 'a cancelled wait never fabricates a terminal phase');
  assert.ok(elapsed < 1000, `cancellation returns at once (${elapsed}ms), not after waitMs`);

  // Cancelled before any state was observed: the answer is the cancellation,
  // not a `not found` the wait never established (which would send the caller
  // off to delegate a duplicate task).
  const emptyHome = await tempHome(t);
  const emptyController = new AbortController();
  const { tool: emptyTool } = mount(emptyHome, {
    statePollMs: 20,
    sleep: (ms) => {
      setTimeout(() => emptyController.abort(), 5);
      return delay(ms);
    },
  });

  const unobserved = await emptyTool.execute(
    { action: 'status', taskId: 'desktop-task-cancelled-7', waitMs: 60_000 },
    { signal: emptyController.signal },
  );

  assert.equal(unobserved.ok, false);
  assert.equal(unobserved.action, 'status');
  assert.equal(unobserved.code, 'E_DESKTOP_TASK_CANCELLED');
  assert.match(unobserved.message, /cancelled/);

  // Cancelled after an unusable state file was read: that diagnosis is durable
  // and stays reported instead of being replaced by the cancellation.
  const corruptHome = await tempHome(t);
  const corruptController = new AbortController();
  const corruptTaskId = 'desktop-task-cancelled-8';
  await writeJson(path.join(taskChannelPaths(corruptHome).state, `${corruptTaskId}.json`), { schemaVersion: 9 });
  const { tool: corruptTool } = mount(corruptHome, {
    statePollMs: 20,
    sleep: (ms) => {
      setTimeout(() => corruptController.abort(), 5);
      return delay(ms);
    },
  });

  const corrupt = await corruptTool.execute(
    { action: 'status', taskId: corruptTaskId, waitMs: 60_000 },
    { signal: corruptController.signal },
  );

  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.action, 'status');
  assert.equal(corrupt.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(corrupt.message,
    `The state for Desktop task ${corruptTaskId} could not be read or validated. Its current phase is unknown. Call status again to check it.`);
});

test('delegate launches the official app and reports an actionable error when it never becomes ready', async (t) => {
  const home = await tempHome(t);
  const calls = [];
  const fakeSpawn = (binary, args, options) => {
    calls.push({ binary, args, options });
    return { unref() {}, on() {} };
  };
  const previous = process.env.ELECTRON_RUN_AS_NODE;
  process.env.ELECTRON_RUN_AS_NODE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = previous;
  });

  const { tool } = mount(home, {
    spawn: fakeSpawn,
    appBinaryPath: '/opt/fake/DeepSeek Harness',
    launchTimeoutMs: 80,
    launchPollMs: 5,
  });

  const result = await tool.execute(
    { action: 'delegate', plan: PLAN, taskId: 'desktop-task-launch-1' },
    { agent: { id: 'acp-session-42' } },
  );

  assert.equal(result.ok, false);
  assert.equal(result.action, 'delegate');
  assert.equal(result.code, 'E_DESKTOP_HOST_UNAVAILABLE');
  assert.match(result.message, /relaunch|restart/i);
  assert.match(result.message, /DeepSeek Harness/);
  assert.ok(result.message.length <= 500);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].binary, '/opt/fake/DeepSeek Harness');
  assert.deepEqual(calls[0].args, []);
  assert.equal(calls[0].options.detached, true);
  assert.equal(calls[0].options.stdio, 'ignore');
  assert.equal(calls[0].options.env.DSH_HOME, home);
  assert.equal('ELECTRON_RUN_AS_NODE' in calls[0].options.env, false);

  assert.deepEqual(await listJsonFiles(taskChannelPaths(home).inbox), []);
});

test('delegate refuses to start the Desktop on a non-macOS platform', async (t) => {
  const home = await tempHome(t);
  let spawnCalls = 0;
  const { tool } = mount(home, {
    platform: 'linux',
    spawn: () => { spawnCalls += 1; return { unref() {}, on() {} }; },
  });

  const result = await tool.execute({ action: 'delegate', plan: PLAN, taskId: 'desktop-task-platform-1' }, {});

  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_DESKTOP_UNSUPPORTED_PLATFORM');
  assert.match(result.message, /macOS/);
  assert.equal(spawnCalls, 0);
  assert.deepEqual(await listJsonFiles(taskChannelPaths(home).inbox), []);
});

test('delegate starts the app when no host is live and then reads the task state', async (t) => {
  const home = await tempHome(t);
  let spawnCalls = 0;
  const fakeSpawn = () => {
    spawnCalls += 1;
    setTimeout(() => { void writeReady(home).catch(() => {}); }, 10);
    return { unref() {}, on() {} };
  };
  const taskId = 'desktop-task-launch-ok-1';
  await writeState(home, makeState(taskId, 'stable', {
    result: { summary: 'stable', stable: true, observations: 1 },
  }));
  // An identical retry is idempotent: the request on disk matches this plan,
  // so the client returns the existing state instead of starting a new task.
  await writeJson(path.join(taskChannelPaths(home).inbox, `${taskId}.json`), {
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId,
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp' },
    plan: PLAN,
  });

  const { tool } = mount(home, {
    spawn: fakeSpawn,
    launchPollMs: 5,
    launchTimeoutMs: 2000,
    delegateTimeoutMs: 2000,
  });

  const result = await tool.execute({ action: 'delegate', plan: PLAN, taskId }, {});

  assert.equal(result.ok, true);
  assert.equal(result.phase, 'stable');
  assert.equal(result.terminal, true);
  assert.equal(result.result.stable, true);
  assert.equal(spawnCalls, 1);
});

test('delegate rejects a taskId that already exists with a different request', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const taskId = 'desktop-task-conflict-1';
  await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', { experimentId: 'exp-old', candidateSourceSha256: 'a'.repeat(64) }));
  const { tool } = mount(home, { delegateTimeoutMs: 500 });
  const result = await tool.execute({ action: 'delegate', plan: PLAN, taskId }, {});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_DESKTOP_TASK_ID_CONFLICT');
});

test('status waits for a phase change and reports the new phase', async (t) => {
  const home = await tempHome(t);
  const taskId = 'desktop-task-status-1';
  const sourceSha256 = candidateSourceDigest('candidate source');
  await writeState(home, makeState(taskId, 'running'));
  // The timer writes through the real state writer. Keep the promise so the
  // test never ends (and the temp home is never removed) while that write is
  // still in flight: an unawaited write used to surface as an ENOENT after the
  // test finished.
  let pendingWrite = null;
  const timer = setTimeout(() => {
    pendingWrite = writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
      experimentId: 'experiment-status-1',
      candidateSourceSha256: sourceSha256,
    }));
  }, 60);
  t.after(() => clearTimeout(timer));

  const { tool } = mount(home, { statePollMs: 10 });
  const result = await tool.execute({ action: 'status', taskId, waitMs: 2000 }, {});
  await pendingWrite?.catch(() => {});

  assert.equal(result.ok, true);
  assert.equal(result.action, 'status');
  assert.equal(result.taskId, taskId);
  assert.equal(result.phase, 'awaiting-owner-confirmation');
  assert.equal(result.experimentId, 'experiment-status-1');
  assert.equal(result.candidateSourceSha256, sourceSha256);
});

test('status does not wait by default, and finds the newest state when no taskId is given', async (t) => {
  const home = await tempHome(t);
  const older = makeState('desktop-task-older-1', 'running', { updatedAt: '2026-01-01T00:00:00.000Z' });
  const newer = makeState('desktop-task-newer-1', 'awaiting-owner-confirmation', {
    updatedAt: '2026-02-01T00:00:00.000Z',
    experimentId: 'experiment-newer-1',
    candidateSourceSha256: candidateSourceDigest('newer candidate'),
  });
  await writeState(home, older);
  await writeState(home, newer);

  const { tool } = mount(home, { statePollMs: 10 });
  const started = Date.now();
  const result = await tool.execute({ action: 'status' }, {});
  assert.equal(result.ok, true);
  assert.equal(result.taskId, 'desktop-task-newer-1');
  assert.equal(result.phase, 'awaiting-owner-confirmation');
  assert.ok(Date.now() - started < 1000, 'waitMs defaults to 0');

  const emptyHome = await tempHome(t);
  const { tool: emptyTool } = mount(emptyHome);
  const missing = await emptyTool.execute({ action: 'status' }, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.action, 'status');
  assert.equal(missing.code, 'E_DESKTOP_TASK_NOT_FOUND');
});

test('confirm refuses every path that is not an exact, explicitly confirmed pending candidate', async (t) => {
  const home = await tempHome(t);
  const { tool } = mount(home);
  const paths = taskChannelPaths(home);
  const approvalFile = (taskId) => path.join(paths.approvals, `${taskId}.json`);
  const sourceSha256 = candidateSourceDigest('confirmed candidate');
  const experimentId = 'experiment-confirm-1';

  const runningTaskId = 'desktop-task-confirm-running-1';
  await writeState(home, makeState(runningTaskId, 'running'));
  const notAwaiting = await tool.execute({
    action: 'confirm',
    taskId: runningTaskId,
    experimentId,
    sourceSha256,
    confirmation: true,
    confirmationText: 'Please promote this candidate.',
  }, {});
  assert.equal(notAwaiting.ok, false);
  assert.equal(notAwaiting.code, 'E_DESKTOP_TASK_NOT_AWAITING_CONFIRMATION');
  assert.equal(notAwaiting.action, 'confirm');
  assert.equal(await readJson(approvalFile(runningTaskId)), null);

  const awaitingTaskId = 'desktop-task-confirm-awaiting-1';
  await writeState(home, makeState(awaitingTaskId, 'awaiting-owner-confirmation', {
    experimentId,
    candidateSourceSha256: sourceSha256,
  }));

  const base = { action: 'confirm', taskId: awaitingTaskId, confirmation: true, confirmationText: 'Please promote this candidate.' };

  const wrongExperiment = await tool.execute({ ...base, experimentId: 'experiment-other-1', sourceSha256 }, {});
  assert.equal(wrongExperiment.ok, false);
  assert.equal(wrongExperiment.code, 'E_DESKTOP_APPROVAL_MISMATCH');
  assert.equal(await readJson(approvalFile(awaitingTaskId)), null);

  const wrongSource = await tool.execute({ ...base, experimentId, sourceSha256: candidateSourceDigest('other candidate') }, {});
  assert.equal(wrongSource.ok, false);
  assert.equal(wrongSource.code, 'E_DESKTOP_APPROVAL_MISMATCH');
  assert.equal(await readJson(approvalFile(awaitingTaskId)), null);

  const confirmationFalse = await tool.execute({ ...base, experimentId, sourceSha256, confirmation: false }, {});
  assert.equal(confirmationFalse.ok, false);
  assert.equal(confirmationFalse.code, 'E_DESKTOP_APPROVAL_CONFIRMATION_REQUIRED');
  assert.equal(await readJson(approvalFile(awaitingTaskId)), null);

  const confirmationMissing = await tool.execute({ ...base, experimentId, sourceSha256, confirmation: undefined }, {});
  assert.equal(confirmationMissing.ok, false);
  assert.equal(confirmationMissing.code, 'E_DESKTOP_APPROVAL_CONFIRMATION_REQUIRED');
  assert.equal(await readJson(approvalFile(awaitingTaskId)), null);

  const blankText = await tool.execute({ ...base, experimentId, sourceSha256, confirmationText: '   ' }, {});
  assert.equal(blankText.ok, false);
  assert.equal(blankText.code, 'E_DESKTOP_APPROVAL_INVALID');
  assert.equal(await readJson(approvalFile(awaitingTaskId)), null);

  const invalidProfile = await tool.execute({ ...base, experimentId, sourceSha256, targetProfiles: ['desktop'] }, {});
  assert.equal(invalidProfile.ok, false);
  assert.equal(invalidProfile.code, 'E_DESKTOP_APPROVAL_INVALID');
  assert.equal(await readJson(approvalFile(awaitingTaskId)), null);

  const scopedTaskId = 'desktop-task-confirm-scoped-1';
  await writeState(home, makeState(scopedTaskId, 'awaiting-owner-confirmation', {
    experimentId, candidateSourceSha256: sourceSha256, requestedTargetProfiles: ['web'],
  }));
  const wrongScope = await tool.execute({ ...base, taskId: scopedTaskId, experimentId, sourceSha256 }, {});
  assert.equal(wrongScope.ok, false, 'the client default ["acp"] must not silently narrow a web-scoped plan');
  assert.equal(wrongScope.code, 'E_DESKTOP_APPROVAL_MISMATCH');
  assert.equal(await readJson(approvalFile(scopedTaskId)), null);

  const stateAfter = await readJson(path.join(paths.state, `${awaitingTaskId}.json`));
  assert.equal(stateAfter.phase, 'awaiting-owner-confirmation', 'refusals never mutate the host-owned state');
});

test('confirm writes a validateApproval-clean approval bound to the pending candidate', async (t) => {
  const home = await tempHome(t);
  const { tool } = mount(home);
  await writeReady(home);
  const taskId = 'desktop-task-confirm-ok-1';
  const experimentId = 'experiment-confirm-ok-1';
  const sourceSha256 = candidateSourceDigest(PLAN.composition.code.host);
  const confirmationText = 'Yes, I explicitly approve promoting this candidate to acp.';
  await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
    host: matchingHost(),
    experimentId,
    candidateSourceSha256: sourceSha256,
    gates: { benefit: true, measured: true, repeatable: true },
    decision: { kind: 'promote', eligible: true, reasons: [] },
  }));
  await writeClaim(home, taskId);

  const result = await tool.execute({
    action: 'confirm',
    taskId,
    experimentId,
    sourceSha256,
    confirmation: true,
    confirmationText,
  }, {});

  assert.equal(result.ok, true);
  assert.equal(result.action, 'confirm');
  assert.equal(result.taskId, taskId);
  assert.equal(result.approval.experimentId, experimentId);
  assert.equal(result.approval.sourceSha256, sourceSha256);
  assert.deepEqual(result.approval.targetProfiles, ['acp']);

  const approval = await readJson(path.join(taskChannelPaths(home).approvals, `${taskId}.json`));
  assert.deepEqual(validateApproval(approval), { ok: true, value: approval });
  assert.equal(approval.schemaVersion, SCHEMA_VERSION);
  assert.equal(approval.protocol, PROTOCOL_VERSION);
  assert.equal(approval.taskId, taskId);
  assert.equal(approval.experimentId, experimentId);
  assert.equal(approval.sourceSha256, sourceSha256);
  assert.equal(approval.confirmation, true);
  assert.equal(approval.confirmationText, confirmationText);
  assert.deepEqual(approval.targetProfiles, ['acp']);
  assert.equal(Number.isNaN(Date.parse(approval.confirmedAt)), false);

  const secondTaskId = 'desktop-task-confirm-ok-2';
  await writeState(home, makeState(secondTaskId, 'awaiting-owner-confirmation', {
    host: matchingHost(),
    experimentId: 'experiment-confirm-ok-2',
    candidateSourceSha256: sourceSha256,
    requestedTargetProfiles: ['web'],
  }));
  await writeClaim(home, secondTaskId);
  const web = await tool.execute({
    action: 'confirm',
    taskId: secondTaskId,
    experimentId: 'experiment-confirm-ok-2',
    sourceSha256,
    confirmation: true,
    confirmationText,
    targetProfiles: ['web'],
  }, {});
  assert.equal(web.ok, true);
  assert.deepEqual(web.approval.targetProfiles, ['web']);
});

test('confirm fails closed without a live Desktop host that holds the waiting task claim', async (t) => {
  const home = await tempHome(t);
  const { tool } = mount(home);
  const sourceSha256 = candidateSourceDigest('host-liveness candidate');
  const cases = [
    {
      name: 'no ready document',
      setup: async (taskId, experimentId) => writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
        host: matchingHost(), experimentId, candidateSourceSha256: sourceSha256,
      })),
    },
    {
      name: 'dead ready pid',
      setup: async (taskId, experimentId) => {
        await writeReady(home, { pid: 2 ** 30 });
        await writeClaim(home, taskId, { pid: 2 ** 30 });
        await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
          host: { instanceId: TEST_HOST_INSTANCE, pid: 2 ** 30 },
          experimentId, candidateSourceSha256: sourceSha256,
        }));
      },
    },
    {
      name: 'claim instance mismatch',
      setup: async (taskId, experimentId) => {
        await writeReady(home);
        await writeClaim(home, taskId, { instanceId: 'another-desktop-instance' });
        await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
          host: matchingHost(), experimentId, candidateSourceSha256: sourceSha256,
        }));
      },
    },
    {
      name: 'state owner mismatch',
      setup: async (taskId, experimentId) => {
        await writeReady(home);
        await writeClaim(home, taskId);
        await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
          host: { instanceId: 'another-desktop-instance', pid: process.pid },
          experimentId, candidateSourceSha256: sourceSha256,
        }));
      },
    },
    {
      name: 'missing claim',
      setup: async (taskId, experimentId) => {
        await writeReady(home);
        await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
          host: matchingHost(), experimentId, candidateSourceSha256: sourceSha256,
        }));
      },
    },
    {
      name: 'dead claim pid',
      setup: async (taskId, experimentId) => {
        await writeReady(home);
        await writeClaim(home, taskId, { pid: 2 ** 30 });
        await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
          host: matchingHost(), experimentId, candidateSourceSha256: sourceSha256,
        }));
      },
    },
    {
      name: 'unreadable ready document',
      setup: async (taskId, experimentId) => {
        await fs.mkdir(taskChannelPaths(home).root, { recursive: true });
        await fs.writeFile(taskChannelPaths(home).ready, '{not json', 'utf8');
        await writeClaim(home, taskId);
        await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
          host: matchingHost(), experimentId, candidateSourceSha256: sourceSha256,
        }));
      },
    },
    {
      name: 'unreadable claim document',
      setup: async (taskId, experimentId) => {
        await writeReady(home);
        const claimFile = path.join(taskChannelPaths(home).claims, `${taskId}.lock`);
        await fs.mkdir(path.dirname(claimFile), { recursive: true });
        await fs.writeFile(claimFile, '{not json', 'utf8');
        await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
          host: matchingHost(), experimentId, candidateSourceSha256: sourceSha256,
        }));
      },
    },
  ];

  for (const [index, scenario] of cases.entries()) {
    const taskId = `desktop-task-no-waiting-host-${index}`;
    const experimentId = `experiment-no-waiting-host-${index}`;
    // Each scenario uses its own task state and experiment identity so one
    // failure cannot be hidden by another fixture on the shared home.
    const stateFile = path.join(taskChannelPaths(home).state, `${taskId}.json`);
    await scenario.setup(taskId, experimentId);
    const stateBytes = await fs.readFile(stateFile);
    const approvalFile = path.join(taskChannelPaths(home).approvals, `${taskId}.json`);
    const result = await tool.execute({
      action: 'confirm',
      taskId,
      experimentId,
      sourceSha256,
      confirmation: true,
      confirmationText: `The owner explicitly approves ${scenario.name}.`,
    }, {});
    assert.equal(result.ok, false, scenario.name);
    assert.equal(result.action, 'confirm', scenario.name);
    assert.equal(result.code, 'E_DESKTOP_HOST_NOT_WAITING', scenario.name);
    assert.match(result.message, /no approval was written/i, scenario.name);
    assert.equal(await readJson(approvalFile), null, scenario.name);
    assert.deepEqual(await fs.readFile(stateFile), stateBytes, `${scenario.name}: state bytes must stay unchanged`);
  }
});

test('confirm refuses after the waiting host settled or released its claim, preserving existing approvals', async (t) => {
  const home = await tempHome(t);
  const { tool } = mount(home);
  const sourceSha256 = candidateSourceDigest('settled host candidate');

  const awaitingId = 'desktop-task-claim-released';
  await writeReady(home);
  await writeState(home, makeState(awaitingId, 'awaiting-owner-confirmation', {
    host: matchingHost(),
    experimentId: 'experiment-claim-released',
    candidateSourceSha256: sourceSha256,
  }));
  await writeClaim(home, awaitingId);
  await fs.rm(path.join(taskChannelPaths(home).claims, `${awaitingId}.lock`));

  const released = await tool.execute({
    action: 'confirm',
    taskId: awaitingId,
    experimentId: 'experiment-claim-released',
    sourceSha256,
    confirmation: true,
    confirmationText: 'Owner approval after the claim was already released.',
  }, {});
  assert.equal(released.ok, false);
  assert.equal(released.code, 'E_DESKTOP_HOST_NOT_WAITING');
  assert.equal(await readJson(path.join(taskChannelPaths(home).approvals, `${awaitingId}.json`)), null);

  const existingId = 'desktop-task-existing-approval';
  await writeState(home, makeState(existingId, 'awaiting-owner-confirmation', {
    host: matchingHost(),
    experimentId: 'experiment-existing-approval',
    candidateSourceSha256: sourceSha256,
  }));
  const approvalFile = path.join(taskChannelPaths(home).approvals, `${existingId}.json`);
  const existingBytes = Buffer.from('{"sentinel":"previous approval"}\n');
  await fs.mkdir(path.dirname(approvalFile), { recursive: true });
  await fs.writeFile(approvalFile, existingBytes);
  const noClaim = await tool.execute({
    action: 'confirm',
    taskId: existingId,
    experimentId: 'experiment-existing-approval',
    sourceSha256,
    confirmation: true,
    confirmationText: 'Owner approval with no live task claim.',
  }, {});
  assert.equal(noClaim.ok, false);
  assert.equal(noClaim.code, 'E_DESKTOP_HOST_NOT_WAITING');
  assert.deepEqual(await fs.readFile(approvalFile), existingBytes, 'an old approval file is never deleted or rewritten on failure');

  const terminalId = 'desktop-task-host-settled';
  await writeState(home, makeState(terminalId, 'stable', {
    host: matchingHost(),
    experimentId: 'experiment-host-settled',
    candidateSourceSha256: sourceSha256,
  }));
  const settled = await tool.execute({
    action: 'confirm',
    taskId: terminalId,
    experimentId: 'experiment-host-settled',
    sourceSha256,
    confirmation: true,
    confirmationText: 'Owner approval after the host already settled the task.',
  }, {});
  assert.equal(settled.ok, false);
  assert.equal(settled.code, 'E_DESKTOP_TASK_NOT_AWAITING_CONFIRMATION');
  assert.equal(await readJson(path.join(taskChannelPaths(home).approvals, `${terminalId}.json`)), null);
  assert.deepEqual(await fs.readFile(approvalFile), existingBytes);
});

test('delegate rejects invalid plans and unknown actions without writing', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const { tool } = mount(home);

  const invalidPlan = await tool.execute({ action: 'delegate', plan: {}, taskId: 'desktop-task-invalid-1' }, {});
  assert.equal(invalidPlan.ok, false);
  assert.equal(invalidPlan.code, 'E_DESKTOP_TASK_INVALID');
  assert.ok(invalidPlan.message.length <= 500);
  assert.deepEqual(await listJsonFiles(taskChannelPaths(home).inbox), []);

  for (const [index, expect] of ['[]', '[123]'].entries()) {
    const invalidExpect = structuredClone(PLAN);
    invalidExpect.verification.task = {
      id: `invalid-expect-${index}`, prompt: 'Count letters.', expect, runs: 3,
    };
    const taskId = `desktop-task-invalid-expect-${index}`;
    const result = await tool.execute({ action: 'delegate', plan: invalidExpect, taskId }, {});
    assert.equal(result.ok, false, expect);
    assert.equal(result.code, 'E_DESKTOP_TASK_INVALID', expect);
    assert.match(result.message, /plan\.verification\.task\.expect/, expect);
    assert.deepEqual(await listJsonFiles(taskChannelPaths(home).inbox), [],
      `${expect}: the client must not write a request`);
  }

  const unknown = await tool.execute({ action: 'bogus' }, {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'E_DESKTOP_ACTION_INVALID');
});

test('a malformed host-owned state becomes a bounded error, never an exception', async (t) => {
  const home = await tempHome(t);
  const taskId = 'desktop-task-malformed-1';
  const stateFile = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  await fs.writeFile(stateFile, '{not json', 'utf8');

  const { tool } = mount(home);
  const result = await tool.execute({ action: 'status', taskId, waitMs: 0 }, {});

  assert.equal(result.ok, false);
  assert.equal(result.action, 'status');
  assert.equal(result.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(typeof result.message, 'string');
  assert.ok(result.message.length <= 500);
  assert.equal(result.message.includes('\n'), false);
});

test('a state file containing JSON null is invalid, never mistaken for a missing task', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const taskId = 'desktop-task-null-state-1';
  const stateFile = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  const nullBytes = Buffer.from('null\n');
  await fs.writeFile(stateFile, nullBytes);

  const { tool } = mount(home, { delegateTimeoutMs: 50, statePollMs: 5 });
  const delegated = await tool.execute({ action: 'delegate', plan: PLAN, taskId }, {});
  assert.equal(delegated.ok, false);
  assert.equal(delegated.action, 'delegate');
  assert.equal(delegated.code, 'E_DESKTOP_TASK_ID_CONFLICT');
  assert.deepEqual(await fs.readFile(stateFile), nullBytes, 'the malformed state bytes are preserved unchanged');
  assert.deepEqual(await listJsonFiles(taskChannelPaths(home).inbox), [],
    'a conflicting task id must not write an orphan inbox request');

  const status = await tool.execute({ action: 'status', taskId }, {});
  assert.equal(status.ok, false);
  assert.equal(status.action, 'status');
  assert.equal(status.code, 'E_DESKTOP_TASK_STATE_INVALID');

  const discovered = await tool.execute({ action: 'status' }, {});
  assert.equal(discovered.ok, false);
  assert.equal(discovered.action, 'status');
  assert.equal(discovered.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.doesNotMatch(discovered.message, /No Desktop task was found/i);

  const sourceSha256 = candidateSourceDigest('null state candidate');
  const experimentId = 'experiment-null-state-1';
  const approvalFile = path.join(taskChannelPaths(home).approvals, `${taskId}.json`);
  const confirmed = await tool.execute({
    action: 'confirm',
    taskId,
    experimentId,
    sourceSha256,
    confirmation: true,
    confirmationText: 'Owner approval for a task with a null state.',
  }, {});
  assert.equal(confirmed.ok, false);
  assert.equal(confirmed.action, 'confirm');
  assert.equal(confirmed.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(await pathExists(approvalFile), false, 'no approval is written for an invalid state');

  // Existing semantics are unchanged: a genuinely absent state is not found,
  // and a state file that fails JSON parsing is invalid.
  const missingId = 'desktop-task-null-state-missing';
  const missingStatus = await tool.execute({ action: 'status', taskId: missingId }, {});
  assert.equal(missingStatus.code, 'E_DESKTOP_TASK_NOT_FOUND');
  const missingConfirm = await tool.execute({
    action: 'confirm',
    taskId: missingId,
    experimentId,
    sourceSha256,
    confirmation: true,
    confirmationText: 'Owner approval for a missing task.',
  }, {});
  assert.equal(missingConfirm.code, 'E_DESKTOP_TASK_NOT_FOUND');

  const malformedId = 'desktop-task-null-state-malformed';
  const malformedFile = path.join(taskChannelPaths(home).state, `${malformedId}.json`);
  await fs.writeFile(malformedFile, '{not json', 'utf8');
  const malformedStatus = await tool.execute({ action: 'status', taskId: malformedId }, {});
  assert.equal(malformedStatus.code, 'E_DESKTOP_TASK_STATE_INVALID');
});

test('a state document whose taskId does not match its filename is rejected, not trusted', async (t) => {
  const home = await tempHome(t);
  const { tool } = mount(home);
  const taskId = 'desktop-task-identity-1';
  const otherId = 'desktop-task-someone-else';
  const sourceSha256 = candidateSourceDigest('confirmed candidate');
  const experimentId = 'experiment-identity-1';
  await writeState(home, makeState(otherId, 'awaiting-owner-confirmation', {
    experimentId,
    candidateSourceSha256: sourceSha256,
    requestedTargetProfiles: ['acp'],
  }));
  // The file was written under otherId; rename it to taskId to model a
  // mismatched filename/body pair.
  const stateDir = taskChannelPaths(home).state;
  await fs.rename(path.join(stateDir, `${otherId}.json`), path.join(stateDir, `${taskId}.json`));

  const status = await tool.execute({ action: 'status', taskId }, {});
  assert.equal(status.ok, false);
  assert.equal(status.code, 'E_DESKTOP_TASK_STATE_INVALID');

  const latest = await tool.execute({ action: 'status' }, {});
  assert.equal(latest.ok, false);
  assert.equal(latest.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(latest.message,
    'No readable Desktop task state was found. Task state could not be validated. Retry status later or ask the Desktop operator to inspect the task state.');

  const confirmed = await tool.execute({
    action: 'confirm',
    taskId,
    experimentId,
    sourceSha256,
    confirmation: true,
    confirmationText: 'Owner approval for the mismatched document.',
  }, {});
  assert.equal(confirmed.ok, false);
  assert.equal(confirmed.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(await readJson(path.join(taskChannelPaths(home).approvals, `${taskId}.json`)), null);
});

test('audit without a publication index reports no-action and writes nothing', async (t) => {
  const home = await tempHome(t);
  let launched = false;
  const { tool } = mount(home, {
    spawn: () => { launched = true; return { unref() {}, on() {} }; },
  });

  const result = await tool.execute({ action: 'audit' }, {});

  assert.equal(result.ok, true);
  assert.equal(result.action, 'audit');
  assert.equal(result.readOnly, true);
  assert.equal(typeof result.host, 'object');
  assert.equal(result.stable.status, 'absent');
  assert.equal(result.stable.reason, 'no published stable plugin');
  assert.deepEqual(result.stable.nextActions, []);
  assert.equal(result.experience.available, false);
  assert.equal(result.experience.none.reason, 'store-unavailable');
  assert.equal(result.selfEvolution.kind, 'no-action');
  assert.equal(result.selfEvolution.primary, 'none');
  assert.deepEqual(result.selfEvolution.nextActions, []);
  assert.equal(result.selfEvolution.readOnly, true);

  // The review is read-only: no inbox/state/approval document and no storage
  // directory may appear, and the Desktop application is never launched.
  assert.deepEqual(await fs.readdir(home), []);
  assert.equal(await pathExists(taskChannelPaths(home).root), false);
  assert.equal(await pathExists(path.join(home, 'storages')), false);
  assert.equal(launched, false);
});

test('audit classifies a stable plugin verified on another host as pending-revalidation', async (t) => {
  const home = await tempHome(t);
  const record = await writePublishedRecord(home);
  const services = liveHostServices();
  const calls = [];
  const { tool } = mount(home, {
    spawn: () => { throw new Error('audit must not launch the Desktop application'); },
    get: (serviceName) => {
      calls.push(serviceName);
      return services[serviceName] ?? null;
    },
  });
  // Pre-populate the whole Desktop channel with unrelated bytes: the audit
  // must leave every one of them untouched.
  const channel = taskChannelPaths(home);
  await fs.mkdir(channel.inbox, { recursive: true });
  await fs.mkdir(channel.state, { recursive: true });
  await fs.mkdir(channel.approvals, { recursive: true });
  await fs.writeFile(path.join(channel.inbox, 'desktop-task-existing-1.json'), '{"sentinel":"request"}\n');
  await fs.writeFile(path.join(channel.state, 'desktop-task-existing-1.json'), '{"sentinel":"state"}\n');
  await fs.writeFile(path.join(channel.approvals, 'desktop-task-existing-1.json'), '{"sentinel":"approval"}\n');
  // This test is about the host mismatch, not about usage evidence. Give the
  // audit a healthy projection so the only next action is the revalidation.
  await writeUsageProjection({
    dataRoot: path.join(home, 'storages', 'evolution'),
    projection: {
      kind: 'dsh-evolution-capability-usage',
      schemaVersion: 1,
      coverage: USAGE_PROJECTION_COVERAGE,
      source: 'session-evidence',
      complete: true,
      recordsComplete: true,
      stale: false,
      capturedAt: new Date().toISOString(),
      records: {
        [record.id]: { workflowInvocations: 1, verificationInvocations: 0, unattributedInvocations: 0, capabilityAssessment: 'workflow-relevant' },
      },
    },
  });
  const sharedPlugins = path.join(home, 'storages', 'evolution', 'shared-plugins');
  const before = await treeSnapshot(home);
  const sharedBefore = await treeSnapshot(sharedPlugins);
  const channelBefore = await treeSnapshot(channel.root);

  const result = await tool.execute({ action: 'audit' }, {});
  const after = await treeSnapshot(home);
  const sharedAfter = await treeSnapshot(sharedPlugins);

  assert.equal(result.ok, true);
  assert.equal(result.action, 'audit');
  assert.equal(result.readOnly, true);
  assert.equal(result.stable.status, 'pending-revalidation');
  assert.equal(result.stable.summary.pendingRevalidation, 1);
  assert.equal(result.stable.records.length, 1);
  assert.equal(result.stable.records[0].id, record.id);
  assert.equal(result.stable.records[0].status, 'pending-revalidation');
  assert.equal(result.stable.records[0].action, 'revalidate');
  assert.equal(result.stable.records[0].hostCompatible, false);
  assert.equal(result.stable.records[0].hostReason, 'host-version-mismatch');

  assert.equal(result.selfEvolution.kind, 'revalidate');
  assert.equal(result.selfEvolution.primary, 'revalidate');
  assert.equal(result.selfEvolution.hasBlockingStableIssue, true);
  assert.equal(result.selfEvolution.nextActions.length, 1);
  const revalidate = result.selfEvolution.nextActions[0];
  assert.equal(revalidate.action, 'revalidate');
  assert.equal(revalidate.recordId, record.id);
  assert.match(revalidate.why, /the live host does not match \(host-version-mismatch\)/);
  assert.match(revalidate.command, /shared-plugins\.mjs/);
  assert.match(revalidate.command, /revalidate --evidence/);
  assert.ok(revalidate.forbidden.includes('edit or regenerate the promoted plugin source'));
  assert.deepEqual(result.selfEvolution.versions, {
    dsh: LIVE_HOST_VERSIONS['@deepseek-ai/dsh'],
    cordis: LIVE_HOST_VERSIONS['@deepseek-ai/cordis'],
    evolution: evolutionPackageVersion(),
  });
  // The absent optional service does not stop stable-plugin classification.
  assert.equal(result.experience.available, false);
  assert.equal(result.experience.errors[0].errorCode, 'E_EVOLUTION_PLAN_NO_SHARED_STORE');

  // Reading the review leaves every byte on disk untouched: the entire
  // desktop-tasks channel and the shared-plugins index are byte-identical.
  assert.deepEqual(after, before);
  assert.deepEqual(sharedAfter, sharedBefore);
  assert.deepEqual(await treeSnapshot(channel.root), channelBefore);
  assert.equal(calls.filter((serviceName) => serviceName === 'evolutionExperience').length, 1);
});

test('the review roots are resolveEvolutionPaths, for the default and a configured dataRoot', async (t) => {
  const home = await tempHome(t);
  const { client: defaultClient } = mount(home);

  const defaults = resolveEvolutionPaths({ dshHome: home });
  assert.deepEqual(defaultClient.reviewPaths(), {
    dataRoot: defaults.dataRoot,
    pluginRoot: defaults.pluginRoot,
  });
  assert.equal(defaultClient.reviewPaths().dataRoot, path.join(home, 'storages', 'evolution'));
  assert.equal(defaultClient.reviewPaths().pluginRoot, path.join(home, 'storages', 'evolution', 'promoted'));

  const customRoot = path.join(home, 'operator-configured-root');
  const { client: customClient } = mount(home, { dataRoot: customRoot });
  const configured = resolveEvolutionPaths({ dshHome: home, dataRoot: customRoot });
  assert.deepEqual(customClient.reviewPaths(), {
    dataRoot: configured.dataRoot,
    pluginRoot: configured.pluginRoot,
  });
  assert.equal(customClient.reviewPaths().dataRoot, customRoot);
  assert.notEqual(customClient.reviewPaths().dataRoot, defaultClient.reviewPaths().dataRoot);
});

test('audit reads the publication index and usage projection from the configured dataRoot', async (t) => {
  const home = await tempHome(t);
  const customRoot = path.join(home, 'operator-configured-root');
  // The only index and the only source bytes live under the configured root.
  const record = await writePublishedRecord(home, {}, customRoot);

  const services = liveHostServices();
  const { tool } = mount(home, {
    dataRoot: customRoot,
    spawn: () => { throw new Error('audit must not launch the Desktop application'); },
    get: (name) => services[name] ?? null,
  });

  const configured = await tool.execute({ action: 'audit' }, {});
  assert.equal(configured.ok, true);
  assert.equal(configured.stable.records.length, 1, 'the index under the configured dataRoot is read');
  assert.equal(configured.stable.records[0].id, record.id);
  assert.equal(configured.stable.status, 'pending-revalidation');

  // The usage table lives in the same root; reading the default one would
  // report `absent` here.
  await writeUsageProjection({
    dataRoot: customRoot,
    projection: {
      kind: 'dsh-evolution-capability-usage',
      schemaVersion: 1,
      coverage: USAGE_PROJECTION_COVERAGE,
      source: 'session-evidence',
      complete: true,
      recordsComplete: true,
      stale: false,
      capturedAt: new Date().toISOString(),
      records: {
        [record.id]: { workflowInvocations: 1, verificationInvocations: 0, unattributedInvocations: 0, capabilityAssessment: 'workflow-relevant' },
      },
    },
  });
  const withUsage = await tool.execute({ action: 'audit' }, {});
  assert.equal(withUsage.stable.usageEvidence.status, 'ok');
  assert.equal(withUsage.stable.records[0].value.tier, 'in-use');

  // The identical call without `dataRoot` looks at the default root, where no
  // index exists: the difference is the configured root, not a missing file.
  const { tool: defaultTool } = mount(home, {
    spawn: () => { throw new Error('audit must not launch the Desktop application'); },
    get: (name) => services[name] ?? null,
  });
  const fallback = await defaultTool.execute({ action: 'audit' }, {});
  assert.equal(fallback.ok, true);
  assert.equal(fallback.stable.records.length, 0);
  assert.equal(fallback.stable.status, 'absent');
  assert.equal(fallback.stable.usageEvidence.status, 'absent');
});

test('audit reads the persisted usage projection and reports its provenance', async (t) => {
  const home = await tempHome(t);
  const record = await writePublishedRecord(home);
  const { tool } = mount(home, { spawn: () => { throw new Error('audit must not launch the Desktop application'); } });

  const absent = await tool.execute({ action: 'audit' }, {});
  assert.equal(absent.stable.usageEvidence.status, 'absent');
  assert.equal(absent.stable.usageEvidence.complete, null);
  assert.equal(absent.stable.records[0].value.tier, 'usage-unknown');
  assert.deepEqual(absent.stable.retirementCandidates, []);

  const usageFile = path.join(home, 'storages', 'evolution', 'shared-plugins', 'usage.json');
  await fs.mkdir(path.dirname(usageFile), { recursive: true });
  await fs.writeFile(usageFile, `${JSON.stringify({
    kind: 'dsh-evolution-capability-usage',
    schemaVersion: 1,
    source: 'session-evidence',
    complete: true,
    capturedAt: new Date().toISOString(),
    records: { [record.id]: { workflowInvocations: 2, verificationInvocations: 0, unattributedInvocations: 0, capabilityAssessment: 'workflow-relevant' } },
  })}\n`);

  const used = await tool.execute({ action: 'audit' }, {});
  assert.equal(used.stable.usageEvidence.status, 'ok');
  assert.equal(used.stable.usageEvidence.complete, true);
  assert.equal(used.stable.usageEvidence.stale, false);
  assert.equal(used.stable.records[0].value.tier, 'in-use');
  assert.equal(used.stable.records[0].value.workflowInvocations, 2);
  assert.equal(used.stable.retirementCandidates.length, 0);

  await fs.writeFile(usageFile, '{"records":');
  const damaged = await tool.execute({ action: 'audit' }, {});
  assert.equal(damaged.ok, true);
  assert.equal(damaged.stable.usageEvidence.status, 'invalid');
  assert.equal(damaged.stable.records[0].value.tier, 'usage-unknown');
});

test('audit obtains the shared experience store lazily and reports its absence honestly', async (t) => {
  const home = await tempHome(t);
  const calls = [];
  const services = liveHostServices();
  const { tool } = mount(home, {
    get: (serviceName) => {
      calls.push(serviceName);
      return services[serviceName] ?? null;
    },
  });
  // apply() must not resolve the optional service; only execute() may touch it.
  assert.equal(calls.includes('evolutionExperience'), false);

  const missing = await tool.execute({ action: 'audit' }, {});
  assert.equal(missing.ok, true);
  assert.equal(missing.experience.available, false);
  assert.equal(missing.experience.none.reason, 'store-unavailable');
  const storeError = missing.experience.errors.find((row) => row.errorCode === 'E_EVOLUTION_PLAN_NO_SHARED_STORE');
  assert.ok(storeError, 'the missing store is reported as a durable error, not as an empty history');
  assert.equal(storeError.reason, 'shared-experience-store-unavailable');
  assert.equal(missing.selfEvolution.experience.available, false);
  assert.equal(missing.selfEvolution.experience.errors[0].errorCode, 'E_EVOLUTION_PLAN_NO_SHARED_STORE');
  assert.equal(missing.selfEvolution.kind, 'no-action');
  assert.equal(calls.filter((serviceName) => serviceName === 'evolutionExperience').length, 1);

  const storeCalls = [];
  const discoverCalls = [];
  const storeServices = liveHostServices();
  const store = { discover: (options) => { discoverCalls.push(options); return { records: [], truncated: false }; } };
  const { tool: storeTool } = mount(home, {
    get: (serviceName) => {
      storeCalls.push(serviceName);
      if (serviceName === 'evolutionExperience') return { store };
      return storeServices[serviceName] ?? null;
    },
  });
  const present = await storeTool.execute({ action: 'audit', focus: 'timeout', minOccurrences: 5, limit: 2 }, {});
  assert.equal(present.ok, true);
  assert.equal(present.experience.available, true);
  assert.deepEqual(present.experience.errors, []);
  assert.equal(present.experience.none.reason, 'no-failure-signal');
  assert.equal(discoverCalls.length, 1);
  assert.equal(discoverCalls[0]?.focus, 'timeout', 'the Desktop audit forwards focus to the bounded store read');
  assert.equal(storeCalls.filter((serviceName) => serviceName === 'evolutionExperience').length, 1);
  assert.deepEqual(await fs.readdir(home), [], 'audit never creates the channel or approval files');
});

test('a review that cannot run is reported as a bounded audit failure, never as success', async (t) => {
  const home = await tempHome(t);
  const services = liveHostServices();
  const { tool } = mount(home, {
    get: (serviceName) => {
      if (serviceName === 'evolutionExperience') {
        return {
          get store() { throw new Error('service exploded at /Users/operator/private/path'); },
        };
      }
      return services[serviceName] ?? null;
    },
  });

  const result = await tool.execute({ action: 'audit' }, {});

  assert.equal(result.ok, false);
  assert.equal(result.action, 'audit');
  assert.equal(result.code, 'E_DESKTOP_AUDIT_FAILED');
  assert.match(result.message, /^Self-evolution audit unavailable/);
  assert.ok(result.message.length <= 500);
  assert.equal(result.message.includes('/Users/operator/private/path'), false);
  assert.deepEqual(await fs.readdir(home), []);
});

test('audit survives a consumer state with a null activation row', async (t) => {
  const home = await tempHome(t);
  const record = await writePublishedRecord(home);
  const consumersDir = path.join(home, 'storages', 'evolution', 'shared-plugins', 'consumers');
  await fs.mkdir(consumersDir, { recursive: true });
  await fs.writeFile(path.join(consumersDir, 'acp.json'), `${JSON.stringify(consumerStateDocument({
    profile: 'acp',
    host: record.host,
    indexUpdatedAt: '2026-01-01T00:00:00.000Z',
    compositionPath: null,
    plugins: [null],
  }), null, 2)}\n`);
  // Keep this test about the null activation row: give the audit a healthy
  // projection so the only action is the consumer restart.
  await writeUsageProjection({
    dataRoot: path.join(home, 'storages', 'evolution'),
    projection: {
      kind: 'dsh-evolution-capability-usage',
      schemaVersion: 1,
      coverage: USAGE_PROJECTION_COVERAGE,
      source: 'session-evidence',
      complete: true,
      recordsComplete: true,
      stale: false,
      capturedAt: new Date().toISOString(),
      records: {
        [record.id]: { workflowInvocations: 1, verificationInvocations: 0, unattributedInvocations: 0, capabilityAssessment: 'workflow-relevant' },
      },
    },
  });
  const services = liveHostServices({
    '@deepseek-ai/dsh': '0.2.2',
    '@deepseek-ai/cordis': '4.1.2',
    '@deepseek-ai/cordis-plugin-include': '2.0.3',
  });
  const { tool } = mount(home, {
    spawn: () => { throw new Error('audit must not launch the Desktop application'); },
    get: (name) => services[name] ?? null,
  });

  const result = await tool.execute({ action: 'audit' }, {});

  assert.equal(result.ok, true);
  assert.equal(result.code, undefined);
  assert.equal(result.action, 'audit');
  assert.equal(result.stable.status, 'restart-required');
  assert.equal(result.stable.records[0].status, 'restart-required');
  assert.equal(result.selfEvolution.kind, 'restart-consumer');
});

test('the tool schema admits a context-policy plan without tool self-tests', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-client-schema-'));
  try {
    const { tool } = mount(home);
    const plan = tool.parameters.properties.plan.properties;
    assert.ok(plan.proposal.properties.improvement, 'proposal.improvement is missing from the public schema');
    assert.ok(plan.verification.properties.task, 'verification.task is missing from the public schema');
    assert.ok(plan.verification.properties.functionalCheck, 'verification.functionalCheck is missing from the public schema');
    assert.deepEqual(plan.verification.properties.functionalCheck.properties.tool.enum, ['read', 'glob', 'grep']);
    // A context-policy plan declares neither a target tool nor capability
    // samples; requiring them here made a legal plan unreachable through the
    // public tool even though the shared protocol accepted it.
    assert.deepEqual(plan.verification.required, ['observations']);
    assert.match(systemText, /context-policy/);
    assert.match(systemText, /verification[.]task/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

/**
 * A plan only a declared repair mode can express: context-policy form (so the
 * capability self-tests a tool plan carries are illegal), task-coupled repair
 * evidence, and the deterministic workload a repair requires.
 */
function repairPlan() {
  return {
    proposal: {
      why: 'A truncated read line sent the model down the wrong path.',
      target: 'Complete the truncated read line through the official post-execute waterfall.',
      impactScope: ['acp'],
      successMetrics: ['All three sentinels are answered correctly.'],
      improvement: 'context-policy',
      benefitModel: { kind: 'workflow' },
    },
    composition: {
      name: 'desktop-client-repair-policy',
      purpose: 'Complete a truncated read line before the next step sees it.',
      code: { host: 'return { name: "desktop-client-repair-policy", apply() {} };' },
    },
    verification: {
      observations: 2,
      task: { id: 'repair-line', prompt: 'Read all three configs.', expect: 'Every sentinel is reported.', runs: 3, mode: 'repair' },
      functionalCheck: {
        tool: 'read',
        arguments: { file_path: 'a.json', offset: 1, limit: 1 },
        resultPath: ['lines', '0', 'text'],
        expected: 'first line',
      },
      workload: {
        kind: 'workflow',
        id: 'repair-line-control',
        repetitions: 5,
        steps: [
          { name: 'read', role: 'target', arguments: { file_path: 'a.json', offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expected: 'first line' },
          { name: 'read', role: 'control', arguments: { file_path: 'control.json', offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expected: 'control line' },
        ],
      },
    },
    requestedTargetProfiles: ['acp'],
  };
}

test('the public tool schema admits a multi-check context-policy plan with structured answers', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-client-multi-schema-'));
  try {
    const { tool } = mount(home);
    const verification = tool.parameters.properties.plan.properties.verification;
    assert.ok(verification.properties.functionalChecks, 'verification.functionalChecks is missing from the public schema');
    assert.deepEqual(verification.properties.functionalChecks.items.properties.tool.enum, ['read', 'glob', 'grep']);
    assert.ok(verification.properties.task.properties.answers, 'verification.task.answers is missing from the public schema');

    const values = { 'a.txt': 'VALUE-A', 'b.txt': 'VALUE-B', 'c.txt': 'VALUE-C' };
    const plan = {
      proposal: {
        why: 'Complete three truncated reads and report the exact filename-to-value mapping.',
        target: 'plugin:complete-three-reads',
        impactScope: ['acp'],
        successMetrics: ['all three files answer correctly'],
        improvement: 'context-policy',
        benefitModel: { kind: 'workflow' },
      },
      composition: {
        name: 'complete-three-reads',
        purpose: 'Complete three read results.',
        code: { host: 'return { name: "complete-three-reads", apply() {} };' },
      },
      verification: {
        observations: 2,
        task: {
          id: 'read-three-lines',
          prompt: 'Read a.txt b.txt c.txt and output one JSON object mapping filenames to exact values.',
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
    };
    assert.deepEqual(validateJsonSchemaValue(tool.parameters, { action: 'delegate', plan }, 'args'), []);
    const request = {
      schemaVersion: SCHEMA_VERSION,
      protocol: PROTOCOL_VERSION,
      taskId: 'desktop-task-multi-1',
      createdAt: new Date().toISOString(),
      requester: { profile: 'acp' },
      plan,
    };
    assert.equal(validateTaskRequest(request).ok, true);

    // The legacy single-check shape remains expressible by the same schema.
    const single = structuredClone(plan);
    delete single.verification.functionalChecks;
    single.verification.functionalCheck = {
      tool: 'read',
      arguments: { file_path: 'a.txt', offset: 1, limit: 1 },
      resultPath: ['lines', '0', 'text'],
      expected: 'VALUE-A',
    };
    assert.deepEqual(validateJsonSchemaValue(tool.parameters, { action: 'delegate', plan: single }, 'args'), []);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('the registered prompt replaces the unconditional ACP auto-load claim with publication outcome branches', async (t) => {
  const home = await tempHome(t);
  const { sections } = mount(home);

  assert.equal(sections.length, 1);
  const prompt = sections[0].text;
  assert.equal(prompt.includes('tell the user that a new ACP session'), false, 'the old unconditional auto-load sentence is gone');
  assert.equal(prompt.includes('an already running session does not'), false, 'no session auto-load promise remains');
  const paragraph = [
    'After phase "stable", use publication.status to describe the verified publication outcome:',
    '- "published": approvedProfiles is the approved publication scope; it does not prove that a consumer has loaded the plugin. Name the approved profiles. If consumer activation is not confirmed, tell the user to start a new session for the relevant consumer and run a read-only audit to check its status.',
    '- "desktop-only": say the promotion is stable in Desktop only.',
    '- "not-published": say the promotion is stable, but the approved shared publication was not found.',
    '- "unknown": say the promotion is stable, but its publication scope could not be verified. Do not describe it as Desktop-only.',
    'Do not claim a consumer is active without consumer activation evidence.',
    'If publication is missing or its status is unknown, treat the publication scope as unknown; do not call it Desktop-only, and run a read-only audit to verify the publication scope and consumer status.',
  ].join('\n');
  assert.equal(prompt.includes(paragraph), true, 'the publication outcome paragraph is present verbatim');
  assert.equal(prompt.includes('Do not describe it as Desktop-only.'), true);
  assert.equal(prompt.includes('Do not claim a consumer is active without consumer activation evidence.'), true);
  assert.equal(prompt.includes('If publication is missing or its status is unknown, treat the publication scope as unknown; do not call it Desktop-only, and run a read-only audit to verify the publication scope and consumer status.'), true);
  // The confirmation/authorization contract stays intact.
  assert.match(prompt, /awaiting-owner-confirmation/);
  assert.match(prompt, /confirmationText/);
  assert.match(prompt, /never reuse an approval/);
});

test('a Web-only stable status retains publication facts for the prompt branches without an ACP promise', async (t) => {
  const home = await tempHome(t);
  const { tool, sections } = mount(home);
  const prompt = sections[0].text;
  const sourceSha256 = candidateSourceDigest('web-only candidate');
  const webTaskId = 'desktop-task-web-only-1';
  const webState = makeState(webTaskId, 'stable', {
    experimentId: 'experiment-web-only-1',
    candidateSourceSha256: sourceSha256,
    approval: {
      experimentId: 'experiment-web-only-1',
      sourceSha256,
      targetProfiles: ['web'],
      confirmedAt: '2026-01-02T00:00:00.000Z',
    },
    requestedTargetProfiles: ['web'],
    publication: {
      id: 'evolution-promoted-webonly',
      pluginName: 'dsh-evolution-promoted-webonly',
      status: 'published',
      sourceSha256,
      approvedProfiles: ['web'],
    },
    result: {
      summary: 'Desktop committed the promotion as stable and published it to Web.',
      stable: true,
      observations: 1,
    },
  });
  await writeState(home, webState);

  const result = await tool.execute({ action: 'status', taskId: webTaskId }, {});
  assert.equal(result.ok, true);
  assert.equal(result.phase, 'stable');
  assert.equal(result.terminal, true);
  assert.deepEqual(result.approval.targetProfiles, ['web']);
  assert.equal(result.publication.status, 'published');
  assert.deepEqual(result.publication.approvedProfiles, ['web']);
  assert.equal(result.publication.pluginName, 'dsh-evolution-promoted-webonly');
  assert.equal(result.result.summary, 'Desktop committed the promotion as stable and published it to Web.');
  assert.match(result.result.summary, /published it to Web\./);
  assert.equal(JSON.stringify(result).includes('ACP session'), false);
  assert.ok(prompt.includes('- "published": approvedProfiles is the approved publication scope'));

  const branches = [
    { id: 'desktop-task-pub-acp', status: 'published', profiles: ['acp'] },
    { id: 'desktop-task-pub-dual', status: 'published', profiles: ['acp', 'web'] },
    { id: 'desktop-task-pub-desktop', status: 'desktop-only', profiles: [] },
    { id: 'desktop-task-pub-not-published', status: 'not-published', profiles: [] },
    { id: 'desktop-task-pub-unknown', status: 'unknown', profiles: [] },
  ];
  for (const branch of branches) {
    await writeState(home, makeState(branch.id, 'stable', {
      publication: { id: `published-${branch.id}`, pluginName: `plugin-${branch.id}`, status: branch.status, sourceSha256, approvedProfiles: branch.profiles },
      result: { summary: `publication ${branch.status}`, stable: true, observations: 1 },
    }));
    const status = await tool.execute({ action: 'status', taskId: branch.id }, {});
    assert.equal(status.ok, true, branch.id);
    assert.equal(status.phase, 'stable', branch.id);
    assert.equal(status.publication.status, branch.status, branch.id);
    assert.deepEqual(status.publication.approvedProfiles, branch.profiles, branch.id);
    assert.ok(prompt.includes(`- "${branch.status}":`), `prompt covers status ${branch.status}`);
  }
});

test('a legacy stable state with publication null keeps publication unknown and the prompt forbids Desktop-only', async (t) => {
  const home = await tempHome(t);
  const { tool, sections } = mount(home);
  const prompt = sections[0].text;
  const unknownSentence = 'If publication is missing or its status is unknown, treat the publication scope as unknown; do not call it Desktop-only, and run a read-only audit to verify the publication scope and consumer status.';
  assert.equal(prompt.includes(unknownSentence), true);

  const taskId = 'desktop-task-legacy-stable-1';
  await writeState(home, makeState(taskId, 'stable', {
    publication: null,
    result: { summary: 'Desktop committed the promotion as a Desktop-only stable plugin.', stable: true, observations: 1 },
  }));

  const result = await tool.execute({ action: 'status', taskId }, {});
  assert.equal(result.ok, true);
  assert.equal(result.phase, 'stable');
  assert.equal(result.terminal, true);
  assert.equal(result.publication, null, 'unknown publication is not fabricated');
  assert.equal(result.approval, null);
  assert.deepEqual(result.requestedTargetProfiles, null);
  assert.equal(JSON.stringify(result).includes('approvedProfiles'), false, 'no approvedProfiles are invented for an unknown publication');
  assert.equal(JSON.stringify(result).includes('"desktop-only"'), false, 'the client does not turn an unknown publication into Desktop-only');
});

test('status wait ends invalid when the last read is corrupt and an immediate re-query agrees', async (t) => {
  const home = await tempHome(t);
  const taskId = 'desktop-task-wait-corrupt-1';
  await writeState(home, makeState(taskId, 'running'));
  const stateFile = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  let sleeps = 0;
  const { tool } = mount(home, {
    statePollMs: 5,
    sleep: async (ms) => {
      sleeps += 1;
      if (sleeps === 1) await fs.writeFile(stateFile, '{not json', 'utf8');
      await delay(ms);
    },
  });

  const expected = `The state for Desktop task ${taskId} could not be read or validated. Its current phase is unknown. Call status again to check it.`;
  const result = await tool.execute({ action: 'status', taskId, waitMs: 60 }, {});

  assert.equal(result.ok, false);
  assert.equal(result.action, 'status');
  assert.equal(result.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(result.message, expected);
  assert.equal(Object.hasOwn(result, 'phase'), false, 'the stale accepted/running snapshot is not returned as success');
  assert.equal(Object.hasOwn(result, 'lastKnownState'), false, 'no new lastKnownState field is introduced');

  const requery = await tool.execute({ action: 'status', taskId }, {});
  assert.deepEqual(requery, result, 'waiting and an immediate re-query agree on the same corrupt file');
});

test('status wait recovers to a new valid state after an intermediate corrupt read', async (t) => {
  const home = await tempHome(t);
  const taskId = 'desktop-task-wait-recover-1';
  const sourceSha256 = candidateSourceDigest('wait recovery candidate');
  await writeState(home, makeState(taskId, 'running'));
  const stateFile = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  const recovered = makeState(taskId, 'awaiting-owner-confirmation', {
    experimentId: 'experiment-wait-recover-1',
    candidateSourceSha256: sourceSha256,
  });
  let sleeps = 0;
  const { tool } = mount(home, {
    statePollMs: 5,
    sleep: async (ms) => {
      sleeps += 1;
      if (sleeps === 1) await fs.writeFile(stateFile, '{not json', 'utf8');
      if (sleeps === 2) await writeState(home, recovered);
      await delay(ms);
    },
  });

  const result = await tool.execute({ action: 'status', taskId, waitMs: 1000 }, {});

  assert.ok(sleeps >= 2, 'the wait polled through the corrupt intermediate read');
  assert.equal(result.ok, true);
  assert.equal(result.action, 'status');
  assert.equal(result.phase, 'awaiting-owner-confirmation');
  assert.equal(result.experimentId, 'experiment-wait-recover-1');
  assert.equal(result.candidateSourceSha256, sourceSha256);
  assert.equal(result.code, undefined);
  assert.equal(Object.hasOwn(result, 'issue'), false, 'the earlier issue is cleared by the recovered read');

  const requery = await tool.execute({ action: 'status', taskId }, {});
  assert.equal(requery.ok, true);
  assert.equal(requery.phase, 'awaiting-owner-confirmation');
});

test('status wait reports not found when the state file disappears after a valid read', async (t) => {
  const home = await tempHome(t);
  const taskId = 'desktop-task-wait-missing-1';
  await writeState(home, makeState(taskId, 'running'));
  const stateFile = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  let sleeps = 0;
  const { tool } = mount(home, {
    statePollMs: 5,
    sleep: async (ms) => {
      sleeps += 1;
      if (sleeps === 1) await fs.rm(stateFile, { force: true });
      await delay(ms);
    },
  });

  const result = await tool.execute({ action: 'status', taskId, waitMs: 60 }, {});

  assert.equal(result.ok, false);
  assert.equal(result.action, 'status');
  assert.equal(result.code, 'E_DESKTOP_TASK_NOT_FOUND');
  assert.equal(result.message, `No Desktop task state was found for ${taskId}. Delegate a task first or pass a taskId.`);
  assert.equal(Object.hasOwn(result, 'phase'), false, 'the older valid state is not reused');

  const requery = await tool.execute({ action: 'status', taskId }, {});
  assert.deepEqual(requery, result);
});

test('a cancelled status wait reports invalid when its last read was corrupt', async (t) => {
  const home = await tempHome(t);
  const taskId = 'desktop-task-cancel-corrupt-1';
  await writeState(home, makeState(taskId, 'running'));
  const stateFile = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  const controller = new AbortController();
  let sleeps = 0;
  const { tool } = mount(home, {
    statePollMs: 5,
    sleep: async (ms) => {
      sleeps += 1;
      if (sleeps === 1) {
        await fs.writeFile(stateFile, '{not json', 'utf8');
        await delay(ms);
        return;
      }
      if (sleeps === 2) {
        controller.abort();
        return;
      }
      await delay(ms);
    },
  });

  const started = Date.now();
  const result = await tool.execute(
    { action: 'status', taskId, waitMs: 60_000 },
    { signal: controller.signal },
  );
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.equal(result.action, 'status');
  assert.equal(result.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(result.message,
    `The state for Desktop task ${taskId} could not be read or validated. Its current phase is unknown. Call status again to check it.`);
  assert.ok(elapsed < 1000, `the abort ends the wait at once (${elapsed}ms)`);
});

test('a cancelled status wait reports not found when a valid state was observed and later disappeared', async (t) => {
  const home = await tempHome(t);
  const taskId = 'desktop-task-cancel-missing-1';
  await writeState(home, makeState(taskId, 'running'));
  const stateFile = path.join(taskChannelPaths(home).state, `${taskId}.json`);
  const controller = new AbortController();
  let sleeps = 0;
  const { tool } = mount(home, {
    statePollMs: 5,
    sleep: async (ms) => {
      sleeps += 1;
      if (sleeps === 1) {
        await fs.rm(stateFile, { force: true });
        await delay(ms);
        return;
      }
      if (sleeps === 2) {
        controller.abort();
        return;
      }
      await delay(ms);
    },
  });

  const started = Date.now();
  const result = await tool.execute(
    { action: 'status', taskId, waitMs: 60_000 },
    { signal: controller.signal },
  );
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.equal(result.action, 'status');
  assert.equal(result.code, 'E_DESKTOP_TASK_NOT_FOUND');
  assert.equal(result.message, `No Desktop task state was found for ${taskId}. Delegate a task first or pass a taskId.`);
  assert.equal(Object.hasOwn(result, 'phase'), false, 'the earlier valid snapshot is not reused on cancellation');
  assert.ok(elapsed < 1000, `the abort ends the wait at once (${elapsed}ms)`);

  const requery = await tool.execute({ action: 'status', taskId }, {});
  assert.deepEqual(requery, result);
});

test('default status discovery reports no task only for missing, empty, or invalid-filename directories', async (t) => {
  const expected = 'No Desktop task was found. Delegate a task first, or pass a taskId to check a specific task.';

  const missingHome = await tempHome(t);
  const { tool: missingTool } = mount(missingHome);
  const missing = await missingTool.execute({ action: 'status' }, {});
  assert.equal(missing.ok, false);
  assert.equal(missing.action, 'status');
  assert.equal(missing.code, 'E_DESKTOP_TASK_NOT_FOUND');
  assert.equal(missing.message, expected);

  const emptyHome = await tempHome(t);
  await fs.mkdir(taskChannelPaths(emptyHome).state, { recursive: true });
  const { tool: emptyTool } = mount(emptyHome);
  const empty = await emptyTool.execute({ action: 'status' }, {});
  assert.equal(empty.ok, false);
  assert.equal(empty.code, 'E_DESKTOP_TASK_NOT_FOUND');
  assert.equal(empty.message, expected);

  const invalidHome = await tempHome(t);
  const invalidPaths = taskChannelPaths(invalidHome);
  await fs.mkdir(invalidPaths.state, { recursive: true });
  await writeJson(path.join(invalidPaths.state, 'not a task.json'), makeState('desktop-task-hidden-1', 'running'));
  await writeJson(path.join(invalidPaths.state, '.hidden.json'), makeState('desktop-task-hidden-2', 'running'));
  await fs.writeFile(path.join(invalidPaths.state, 'ignored.txt'), '{}');
  const { tool: invalidTool } = mount(invalidHome);
  const invalid = await invalidTool.execute({ action: 'status' }, {});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'E_DESKTOP_TASK_NOT_FOUND');
  assert.equal(invalid.message, expected);
});

test('default status discovery reports an unreadable state directory as invalid', async (t) => {
  const home = await tempHome(t);
  const paths = taskChannelPaths(home);
  await fs.mkdir(path.dirname(paths.state), { recursive: true });
  await fs.writeFile(paths.state, 'not a directory', 'utf8');
  const { tool } = mount(home);

  const result = await tool.execute({ action: 'status' }, {});
  assert.equal(result.ok, false);
  assert.equal(result.action, 'status');
  assert.equal(result.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(result.message,
    'Desktop task states could not be read, so the latest task could not be verified. Retry status later or pass a taskId to check a specific task.');

  const explicit = await tool.execute({ action: 'status', taskId: 'desktop-task-explicit-1' }, {});
  assert.equal(explicit.ok, false);
  assert.equal(explicit.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(explicit.message,
    'The state for Desktop task desktop-task-explicit-1 could not be read or validated. Its current phase is unknown. Call status again to check it.');
});

test('default status discovery reports invalid when every candidate state is unusable and recovers after repair', async (t) => {
  const home = await tempHome(t);
  const paths = taskChannelPaths(home);
  await fs.mkdir(paths.state, { recursive: true });
  const corruptId = 'desktop-task-corrupt-1';
  const schemaId = 'desktop-task-schema-1';
  const mismatchId = 'desktop-task-mismatch-1';
  const hiddenId = 'desktop-task-hidden-newest';
  await fs.writeFile(path.join(paths.state, `${corruptId}.json`), '{not json', 'utf8');
  await writeJson(path.join(paths.state, `${schemaId}.json`), {
    schemaVersion: 9,
    protocol: PROTOCOL_VERSION,
    taskId: schemaId,
    phase: 'running',
    updatedAt: '2030-01-01T00:00:00.000Z',
  });
  // A document that names another task, with a newer timestamp, must be
  // rejected by its filename identity and must not select that other task.
  await writeJson(path.join(paths.state, `${mismatchId}.json`),
    makeState(hiddenId, 'stable', { updatedAt: '2030-01-01T00:00:00.000Z' }));

  const { tool } = mount(home);
  const expectedAll = 'No readable Desktop task state was found. Task state could not be validated. Retry status later or ask the Desktop operator to inspect the task state.';
  const result = await tool.execute({ action: 'status' }, {});
  assert.equal(result.ok, false);
  assert.equal(result.action, 'status');
  assert.equal(result.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(result.message, expectedAll);
  assert.equal(Object.hasOwn(result, 'taskId'), false, 'a corrupt document taskId is never surfaced');
  assert.equal(Object.hasOwn(result, 'discovery'), false);

  const explicitCorrupt = await tool.execute({ action: 'status', taskId: corruptId }, {});
  assert.equal(explicitCorrupt.ok, false);
  assert.equal(explicitCorrupt.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(explicitCorrupt.message,
    `The state for Desktop task ${corruptId} could not be read or validated. Its current phase is unknown. Call status again to check it.`);
  assert.equal(Object.hasOwn(explicitCorrupt, 'discovery'), false);

  const hidden = await tool.execute({ action: 'status', taskId: hiddenId }, {});
  assert.equal(hidden.ok, false);
  assert.equal(hidden.code, 'E_DESKTOP_TASK_NOT_FOUND', 'the mismatched document does not create a task named after its body');

  // Recovery: repairing every unusable file makes the default query succeed
  // cleanly again.
  await writeState(home, makeState(corruptId, 'running', { updatedAt: '2026-03-01T00:00:00.000Z' }));
  await writeJson(path.join(paths.state, `${schemaId}.json`), makeState(schemaId, 'running', { updatedAt: '2026-04-01T00:00:00.000Z' }));
  await writeJson(path.join(paths.state, `${mismatchId}.json`), makeState(mismatchId, 'running', { updatedAt: '2026-05-01T00:00:00.000Z' }));
  const recovered = await tool.execute({ action: 'status' }, {});
  assert.equal(recovered.ok, true);
  assert.equal(recovered.taskId, mismatchId);
  assert.equal(recovered.phase, 'running');
  assert.deepEqual(recovered.discovery, { incomplete: false, invalidCount: 0 });
  assert.equal(Object.hasOwn(recovered.discovery, 'message'), false);
});

test('default status discovery picks the newest valid task and marks incomplete discovery through waits', async (t) => {
  const home = await tempHome(t);
  const paths = taskChannelPaths(home);
  await fs.mkdir(paths.state, { recursive: true });
  const oldId = 'desktop-task-mix-old';
  const newId = 'desktop-task-mix-new';
  const sourceSha256 = candidateSourceDigest('mix candidate');
  await writeState(home, makeState(oldId, 'running', { updatedAt: '2026-01-01T00:00:00.000Z' }));
  await writeState(home, makeState(newId, 'awaiting-owner-confirmation', {
    updatedAt: '2026-02-01T00:00:00.000Z',
    experimentId: 'experiment-mix-1',
    candidateSourceSha256: sourceSha256,
  }));
  await fs.writeFile(path.join(paths.state, 'desktop-task-mix-corrupt.json'), '{not json', 'utf8');
  await writeJson(path.join(paths.state, 'desktop-task-mix-schema.json'), {
    schemaVersion: 9,
    protocol: PROTOCOL_VERSION,
    taskId: 'desktop-task-mix-schema',
    phase: 'running',
    updatedAt: '2030-01-01T00:00:00.000Z',
  });
  await writeJson(path.join(paths.state, 'desktop-task-mix-mismatch.json'),
    makeState('desktop-task-mix-hidden', 'stable', { updatedAt: '2031-01-01T00:00:00.000Z' }));
  await writeJson(path.join(paths.state, 'not valid.json'),
    makeState('desktop-task-mix-ignored', 'running', { updatedAt: '2032-01-01T00:00:00.000Z' }));
  const expectedDiscovery = {
    incomplete: true,
    invalidCount: 3,
    message: 'Found the latest readable Desktop task, but discovery was incomplete: 3 task state(s) could not be read or validated.',
  };
  const { tool } = mount(home, { statePollMs: 10 });

  const latest = await tool.execute({ action: 'status' }, {});
  assert.equal(latest.ok, true);
  assert.equal(latest.taskId, newId);
  assert.equal(latest.phase, 'awaiting-owner-confirmation');
  assert.deepEqual(latest.discovery, expectedDiscovery);

  const explicit = await tool.execute({ action: 'status', taskId: oldId }, {});
  assert.equal(explicit.ok, true);
  assert.equal(explicit.taskId, oldId);
  assert.equal(Object.hasOwn(explicit, 'discovery'), false, 'an explicit taskId attaches no discovery');

  // Discovery warning persists when the default query waits for a phase change.
  const waitHome = await tempHome(t);
  const waitPaths = taskChannelPaths(waitHome);
  await fs.mkdir(waitPaths.state, { recursive: true });
  const waitId = 'desktop-task-mix-wait';
  await writeState(waitHome, makeState(waitId, 'running', { updatedAt: '2026-02-01T00:00:00.000Z' }));
  await fs.writeFile(path.join(waitPaths.state, 'desktop-task-mix-wait-corrupt.json'), '{not json', 'utf8');
  let pendingWrite = null;
  const timer = setTimeout(() => {
    pendingWrite = writeState(waitHome, makeState(waitId, 'awaiting-owner-confirmation', {
      updatedAt: '2026-02-02T00:00:00.000Z',
      experimentId: 'experiment-mix-wait-1',
      candidateSourceSha256: candidateSourceDigest('mix wait candidate'),
    }));
  }, 40);
  t.after(() => clearTimeout(timer));
  const { tool: waitTool } = mount(waitHome, { statePollMs: 10 });

  const waited = await waitTool.execute({ action: 'status', waitMs: 2000 }, {});
  await pendingWrite?.catch(() => {});
  assert.equal(waited.ok, true);
  assert.equal(waited.taskId, waitId);
  assert.equal(waited.phase, 'awaiting-owner-confirmation');
  assert.deepEqual(waited.discovery, {
    incomplete: true,
    invalidCount: 1,
    message: 'Found the latest readable Desktop task, but discovery was incomplete: 1 task state(s) could not be read or validated.',
  });

  // Default discovery chooses a task whose state becomes corrupt during its
  // wait: the invalid state wins over the earlier discovery success.
  const corruptHome = await tempHome(t);
  const corruptId = 'desktop-task-discover-corrupt';
  await writeState(corruptHome, makeState(corruptId, 'running'));
  const corruptFile = path.join(taskChannelPaths(corruptHome).state, `${corruptId}.json`);
  let sleeps = 0;
  const { tool: corruptTool } = mount(corruptHome, {
    statePollMs: 5,
    sleep: async (ms) => {
      sleeps += 1;
      if (sleeps === 1) await fs.writeFile(corruptFile, '{not json', 'utf8');
      await delay(ms);
    },
  });
  const corrupted = await corruptTool.execute({ action: 'status', waitMs: 60 }, {});
  assert.equal(corrupted.ok, false);
  assert.equal(corrupted.action, 'status');
  assert.equal(corrupted.code, 'E_DESKTOP_TASK_STATE_INVALID');
  assert.equal(corrupted.message,
    `The state for Desktop task ${corruptId} could not be read or validated. Its current phase is unknown. Call status again to check it.`);
  assert.equal(Object.hasOwn(corrupted, 'discovery'), false);
});

test('the public tool schema admits the declared repair plan the protocol accepts', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-client-repair-schema-'));
  try {
    const { tool } = mount(home);
    const task = tool.parameters.properties.plan.properties.verification.properties.task;
    // The shared protocol owns this block: this tool advertises a raw JSON
    // Schema with `additionalProperties: false`, so a property the protocol
    // accepts but the schema omits makes a legal plan unexpressible.
    for (const key of Object.keys(TASK_SCHEMA.properties)) {
      assert.ok(Object.hasOwn(task.properties, key), `verification.task.${key} is missing from the public schema`);
    }
    assert.deepEqual(task.properties.mode.enum, [...TASK_MODES]);

    const plan = repairPlan();
    const request = {
      schemaVersion: SCHEMA_VERSION,
      protocol: PROTOCOL_VERSION,
      taskId: 'desktop-task-repair-1',
      createdAt: new Date().toISOString(),
      requester: { profile: 'acp' },
      plan,
    };
    assert.deepEqual(validateTaskRequest(request), { ok: true, value: request });
    // The same arguments the model would send, through the official validator
    // for the raw wire schema: this is the only schema the model ever sees.
    assert.deepEqual(validateJsonSchemaValue(tool.parameters, { action: 'delegate', plan }, 'args'), []);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('I: audit remediation uses the real DSH_HOME when dataRoot is configured separately', async (t) => {
  const home = await tempHome(t);
  const customRoot = path.join(home, 'operator-configured-root');
  await writePublishedRecord(home, {}, customRoot);
  const services = liveHostServices();
  const { tool } = mount(home, {
    dataRoot: customRoot,
    spawn: () => { throw new Error('audit must not launch the Desktop application'); },
    get: (name) => services[name] ?? null,
  });
  const result = await tool.execute({ action: 'audit' }, {});
  assert.equal(result.ok, true);
  const action = result.selfEvolution.nextActions.find((row) => typeof row.code === 'string' && row.code.startsWith('usage-projection-'));
  assert.ok(action, `expected a usage projection action: ${JSON.stringify(result.selfEvolution.nextActions)}`);
  for (const command of [action.command, action.templateCommand]) {
    assert.equal(typeof command, 'string');
    assert.ok(command.includes(`--home '${home}'`), `the remediation must bind the actual home: ${command}`);
    assert.equal(command.includes(`--home '${path.dirname(path.dirname(customRoot))}'`), false,
      'guessing home by two dirnames from a custom dataRoot must not happen');
    assert.ok(command.includes(`--data-root '${customRoot}'`));
  }
});

test('R: audit includes bounded local failure memory in planning and survives a damaged file', async (t) => {
  const home = await tempHome(t);
  const memoryDir = path.join(home, 'storages', 'evolution');
  const memoryPath = path.join(memoryDir, 'evolution-memory.json');
  await fs.mkdir(memoryDir, { recursive: true });
  const memory = {
    schema: 1,
    entries: [{
      signature: 'sig-read-memory',
      problem: 'tool read',
      experiment: { target: 'tool:read' },
      result: { category: 'tool-failure' },
      count: 3,
    }],
  };
  await fs.writeFile(memoryPath, `${JSON.stringify(memory)}\n`);
  const { tool } = mount(home);
  const result = await tool.execute({ action: 'audit' }, {});
  assert.equal(result.ok, true);
  assert.equal(result.experience.selected?.problemKey, 'tool read',
    'the ACP review must plan from the same local failure memory the Desktop plan reads');
  assert.equal(result.experience.candidates.length >= 1, true);
  assert.equal(result.experience.sources.failureMemory, 1);

  // A damaged file is not loaded, quarantined, rewritten or allowed to throw.
  await fs.writeFile(memoryPath, '{not json');
  const corruptedBytes = await fs.readFile(memoryPath, 'utf8');
  const damaged = await tool.execute({ action: 'audit' }, {});
  assert.equal(damaged.ok, true);
  assert.equal(damaged.experience.selected, null);
  assert.equal(damaged.experience.sources.failureMemory, 0);
  assert.equal(await fs.readFile(memoryPath, 'utf8'), corruptedBytes);
  assert.deepEqual((await fs.readdir(memoryDir)).filter((name) => name.includes('quarantine')), []);

  // An oversized file is not read into memory and still leaves bytes intact.
  const oversized = Buffer.alloc(2 * 1024 * 1024 + 1, 0x20);
  await fs.writeFile(memoryPath, oversized);
  const tooLarge = await tool.execute({ action: 'audit' }, {});
  assert.equal(tooLarge.ok, true);
  assert.equal(tooLarge.experience.selected, null);
  assert.equal((await fs.readFile(memoryPath)).equals(oversized), true);
});

test('D: concurrent delegates for one taskId let exactly one plan win and never overwrite it', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const { tool: firstTool } = mount(home, { delegateTimeoutMs: 80, statePollMs: 5 });
  const { tool: secondTool } = mount(home, { delegateTimeoutMs: 80, statePollMs: 5 });
  const secondPlan = structuredClone(PLAN);
  secondPlan.proposal.why = 'A different concurrent plan for the same task id.';
  secondPlan.composition.name = 'desktop-client-smoke-tool-b';
  const taskId = 'desktop-task-concurrent-1';
  const results = await Promise.all([
    firstTool.execute({ action: 'delegate', plan: PLAN, taskId }, {}),
    secondTool.execute({ action: 'delegate', plan: secondPlan, taskId }, {}),
  ]);
  const codes = results.map((row) => row.code).sort();
  assert.deepEqual(codes, ['E_DESKTOP_TASK_ID_CONFLICT', 'E_DESKTOP_TASK_SLOW']);
  const winnerPlan = results[0].code === 'E_DESKTOP_TASK_SLOW' ? PLAN : secondPlan;
  const stored = await readJson(path.join(taskChannelPaths(home).inbox, `${taskId}.json`));
  assert.deepEqual(stored.plan, winnerPlan, 'the request on disk must stay the winner plan, never the loser');

  const idempotentTaskId = 'desktop-task-concurrent-2';
  const repeated = await Promise.all([
    firstTool.execute({ action: 'delegate', plan: PLAN, taskId: idempotentTaskId }, {}),
    secondTool.execute({ action: 'delegate', plan: PLAN, taskId: idempotentTaskId }, {}),
  ]);
  assert.deepEqual(repeated.map((row) => row.code), ['E_DESKTOP_TASK_SLOW', 'E_DESKTOP_TASK_SLOW'],
    'an identical retry is idempotent and never reports a task-id conflict');
  const idempotent = await readJson(path.join(taskChannelPaths(home).inbox, `${idempotentTaskId}.json`));
  assert.deepEqual(idempotent.plan, PLAN);
});

test('K: delegate preserves an unreadable or corrupted existing inbox request instead of overwriting it', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const inbox = taskChannelPaths(home).inbox;
  await fs.mkdir(inbox, { recursive: true });
  const corruptId = 'desktop-task-corrupt-request-1';
  const corruptFile = path.join(inbox, `${corruptId}.json`);
  const corruptBytes = '{"schemaVersion":1,"taskId":"' + corruptId + '","broken":';
  await fs.writeFile(corruptFile, corruptBytes);
  const { tool } = mount(home);
  const result = await tool.execute({ action: 'delegate', plan: PLAN, taskId: corruptId }, {});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_DESKTOP_TASK_ID_CONFLICT');
  assert.match(result.message, /unreadable|malformed|preserved/i);
  assert.equal(await fs.readFile(corruptFile, 'utf8'), corruptBytes, 'corrupted bytes must be preserved');
  assert.equal(await readJson(path.join(taskChannelPaths(home).state, `${corruptId}.json`)), null);
});

test('M: delegate rejects a syntactically valid but malformed same-name request and preserves its bytes', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const inbox = taskChannelPaths(home).inbox;
  await fs.mkdir(inbox, { recursive: true });
  const base = () => ({
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp' },
    plan: structuredClone(PLAN),
  });
  const cases = [
    ['wrong protocol', (taskId) => ({ ...base(), taskId, protocol: PROTOCOL_VERSION + 1 })],
    ['mismatched taskId', () => ({ ...base(), taskId: 'desktop-task-another-name' })],
    ['wrong requester profile', (taskId) => ({ ...base(), taskId, requester: { profile: 'web' } })],
    ['invalid createdAt', (taskId) => ({ ...base(), taskId, createdAt: 'not-a-timestamp' })],
    ['unexpected field', (taskId) => ({ ...base(), taskId, unexpected: true })],
  ];
  const { tool } = mount(home, { delegateTimeoutMs: 500 });
  for (const [index, [label, build]] of cases.entries()) {
    const taskId = `desktop-task-malformed-json-${index}`;
    const file = path.join(inbox, `${taskId}.json`);
    const bytes = `${JSON.stringify(build(taskId), null, 2)}\n`;
    await fs.writeFile(file, bytes);
    const result = await tool.execute({ action: 'delegate', plan: PLAN, taskId }, {});
    assert.equal(result.ok, false, label);
    assert.equal(result.code, 'E_DESKTOP_TASK_ID_CONFLICT', label);
    assert.equal(await fs.readFile(file, 'utf8'), bytes, `${label}: bytes must be preserved`);
    assert.equal(await readJson(path.join(taskChannelPaths(home).state, `${taskId}.json`)), null, label);
  }
});

test('N: delegate keeps identical valid retries idempotent and still conflicts on different plan, cwd, or requester', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const inbox = taskChannelPaths(home).inbox;
  await fs.mkdir(inbox, { recursive: true });
  const requestDocument = (taskId, overrides = {}) => ({
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION,
    taskId,
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp', sessionId: 'session-a' },
    plan: structuredClone(PLAN),
    cwd: home,
    ...overrides,
  });
  const { tool } = mount(home, { delegateTimeoutMs: 40, statePollMs: 5 });
  const identicalId = 'desktop-task-identical-retry-1';
  const identicalFile = path.join(inbox, `${identicalId}.json`);
  const identicalBytes = `${JSON.stringify(requestDocument(identicalId), null, 2)}\n`;
  await fs.writeFile(identicalFile, identicalBytes);
  const retried = await tool.execute(
    { action: 'delegate', plan: PLAN, cwd: home, taskId: identicalId },
    { agent: { id: 'session-a' } },
  );
  assert.equal(retried.ok, false);
  assert.equal(retried.code, 'E_DESKTOP_TASK_SLOW', 'an identical valid retry reaches the normal state wait');
  assert.equal(await fs.readFile(identicalFile, 'utf8'), identicalBytes);

  const differentPlan = structuredClone(PLAN);
  differentPlan.proposal.why = 'A different plan under the same task id.';
  const conflictCases = [
    {
      label: 'different plan',
      taskId: 'desktop-task-different-plan-1',
      existing: (taskId) => requestDocument(taskId, { plan: differentPlan }),
      args: (taskId) => ({ action: 'delegate', plan: PLAN, cwd: home, taskId }),
    },
    {
      label: 'different cwd',
      taskId: 'desktop-task-different-cwd-1',
      existing: (taskId) => requestDocument(taskId),
      args: (taskId) => ({ action: 'delegate', plan: PLAN, cwd: path.join(home, 'other'), taskId }),
    },
    {
      label: 'different requester session',
      taskId: 'desktop-task-different-session-1',
      existing: (taskId) => requestDocument(taskId, { requester: { profile: 'acp', sessionId: 'session-b' } }),
      args: (taskId) => ({ action: 'delegate', plan: PLAN, cwd: home, taskId }),
    },
  ];
  for (const entry of conflictCases) {
    const file = path.join(inbox, `${entry.taskId}.json`);
    const bytes = `${JSON.stringify(entry.existing(entry.taskId), null, 2)}\n`;
    await fs.writeFile(file, bytes);
    const result = await tool.execute(entry.args(entry.taskId), { agent: { id: 'session-a' } });
    assert.equal(result.ok, false, entry.label);
    assert.equal(result.code, 'E_DESKTOP_TASK_ID_CONFLICT', entry.label);
    assert.equal(await fs.readFile(file, 'utf8'), bytes, `${entry.label}: bytes must be preserved`);
  }
});

test('O: createRequestIfAbsent reports a conflict when a malformed request wins the link race', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const taskId = 'desktop-task-race-malformed-1';
  const destination = path.join(taskChannelPaths(home).inbox, `${taskId}.json`);
  const malformed = `${JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    protocol: PROTOCOL_VERSION + 1,
    taskId,
    createdAt: new Date().toISOString(),
    requester: { profile: 'acp' },
    plan: structuredClone(PLAN),
  }, null, 2)}\n`;
  const originalLink = fs.link;
  let injected = false;
  fs.link = async (existingPath, newPath) => {
    if (!injected && newPath === destination) {
      injected = true;
      await fs.mkdir(path.dirname(newPath), { recursive: true });
      await fs.writeFile(newPath, malformed);
    }
    return originalLink(existingPath, newPath);
  };
  t.after(() => { fs.link = originalLink; });
  const { tool } = mount(home, { delegateTimeoutMs: 500 });
  let result;
  try {
    result = await tool.execute({ action: 'delegate', plan: PLAN, taskId }, {});
  } finally {
    fs.link = originalLink;
  }
  assert.equal(injected, true, 'the link race was exercised');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_DESKTOP_TASK_ID_CONFLICT');
  assert.equal(await fs.readFile(destination, 'utf8'), malformed);
});

test('J: delegate rejects an invalid plan before resolving or spawning the Desktop host', async (t) => {
  const home = await tempHome(t);
  let spawnCalls = 0;
  const { tool } = mount(home, {
    platform: 'darwin',
    spawn: () => { spawnCalls += 1; return { unref() {}, on() {} }; },
  });
  const invalid = structuredClone(PLAN);
  invalid.composition.code.client = 'return { name: "client-half" };';
  const result = await tool.execute({ action: 'delegate', plan: invalid, taskId: 'desktop-task-invalid-before-host' }, {});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'E_DESKTOP_TASK_INVALID');
  assert.equal(spawnCalls, 0, 'an invalid plan must not launch Desktop as a side effect');
  assert.deepEqual(await listJsonFiles(taskChannelPaths(home).inbox), []);
});

test('L: confirm requires a legal non-empty unique requestedTargetProfiles scope in the awaiting state', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const { tool } = mount(home);
  const sourceSha256 = candidateSourceDigest('scope-check candidate');
  const cases = [
    ['missing', { requestedTargetProfiles: undefined }],
    ['empty', { requestedTargetProfiles: [] }],
    ['duplicate', { requestedTargetProfiles: ['acp', 'acp'] }],
    ['invalid', { requestedTargetProfiles: ['desktop'] }],
    ['non-array', { requestedTargetProfiles: 'acp' }],
  ];
  for (const [index, [label, patch]] of cases.entries()) {
    const taskId = `desktop-task-confirm-scope-${index}`;
    const experimentId = `experiment-confirm-scope-${index}`;
    await writeState(home, makeState(taskId, 'awaiting-owner-confirmation', {
      host: matchingHost(), experimentId, candidateSourceSha256: sourceSha256, ...patch,
    }));
    await writeClaim(home, taskId);
    const result = await tool.execute({
      action: 'confirm', taskId, experimentId, sourceSha256,
      confirmation: true, confirmationText: 'Owner explicitly approved this candidate.',
    }, {});
    assert.equal(result.ok, false, label);
    assert.equal(result.code, 'E_DESKTOP_APPROVAL_MISMATCH', label);
    assert.equal(await readJson(path.join(taskChannelPaths(home).approvals, `${taskId}.json`)), null,
      `${label}: no approval may be written`);
  }
});

test('R: ACP audit ignores duplicate-key and non-preserving failure memory without rewriting bytes', async (t) => {
  const home = await tempHome(t);
  const memoryDir = path.join(home, 'storages', 'evolution');
  const memoryPath = path.join(memoryDir, 'evolution-memory.json');
  await fs.mkdir(memoryDir, { recursive: true });
  const { tool } = mount(home);
  const cases = [
    ['duplicate-key', '{"schema":1,"entries":[{"signature":"sig-dup","problem":"first","problem":"second","result":{"category":"tool-failure"},"experiment":{"target":"tool:dup"},"count":9,"lastSeenAt":"2026-01-01T00:00:00.000Z"}]}'],
    ['overflow-number', '{"schema":1,"entries":[{"signature":"sig-overflow","problem":"tool read","result":{"category":"tool-failure"},"experiment":{"target":"tool:read"},"count":1e999,"lastSeenAt":"2026-01-01T00:00:00.000Z"}]}'],
    ['negative-zero', '{"schema":1,"entries":[{"signature":"sig-zero","problem":"tool read","result":{"category":"tool-failure"},"experiment":{"target":"tool:read"},"count":-0,"lastSeenAt":"2026-01-01T00:00:00.000Z"}]}'],
  ];
  for (const [name, content] of cases) {
    await fs.writeFile(memoryPath, content);
    const before = await fs.readFile(memoryPath);
    const result = await tool.execute({ action: 'audit' }, {});
    assert.equal(result.ok, true, name);
    assert.equal(result.experience.selected, null, name);
    assert.equal(result.experience.candidates.length, 0, name);
    assert.equal(result.experience.sources.failureMemory, 0, name);
    assert.equal((await fs.readFile(memoryPath)).equals(before), true, `${name}: bytes stay untouched`);
    assert.deepEqual((await fs.readdir(memoryDir)).filter((entry) => entry.includes('quarantine')), [],
      `${name}: ACP audit never quarantines local memory`);
  }
});

test('R: ACP audit deduplicates by signature, keeps the newest 200 records and derives missing signatures like Desktop', async (t) => {
  const home = await tempHome(t);
  const memoryDir = path.join(home, 'storages', 'evolution');
  const memoryPath = path.join(memoryDir, 'evolution-memory.json');
  await fs.mkdir(memoryDir, { recursive: true });
  const { tool } = mount(home);

  // One stale record plus 205 recent records: retention must keep the newest
  // 200 and drop the stale one before the planner sees the facts.
  const entries = [{
    signature: 'sig-old', problem: 'dropped history', experiment: { target: 'tool:old' },
    result: { category: 'tool-failure' }, count: 99, lastSeenAt: '2000-01-01T00:00:00.000Z',
  }];
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  for (let index = 0; index < 205; index += 1) {
    entries.push({
      signature: `sig-${index}`, problem: 'tool read', experiment: { target: 'tool:read' },
      result: { category: 'tool-failure' }, count: 1, lastSeenAt: new Date(base + index).toISOString(),
    });
  }
  await fs.writeFile(memoryPath, JSON.stringify({ schema: 1, entries }));
  const retentionBytes = await fs.readFile(memoryPath);
  const retention = await tool.execute({ action: 'audit' }, {});
  assert.equal(retention.ok, true);
  assert.equal(retention.experience.sources.failureMemory, 200, 'only the newest 200 records are kept');
  assert.equal(retention.experience.selected?.problemKey, 'tool read');
  assert.equal(retention.experience.selected?.occurrences, 200, 'the stale 99-count record was dropped');
  assert.equal((await fs.readFile(memoryPath)).equals(retentionBytes), true);
  assert.deepEqual((await fs.readdir(memoryDir)).filter((entry) => entry.includes('quarantine')), []);

  // Duplicate signatures collapse to the latest lastSeenAt even when it is
  // earlier in the file and the older copy appears last.
  const duplicateEntries = [
    {
      signature: 'sig-shared', problem: 'tool read', experiment: { target: 'tool:read' },
      result: { category: 'tool-failure' }, count: 9, lastSeenAt: '2026-02-02T00:00:00.000Z',
    },
    {
      signature: 'sig-shared', problem: 'tool read', experiment: { target: 'tool:read' },
      result: { category: 'tool-failure' }, count: 1, lastSeenAt: '2026-02-01T00:00:00.000Z',
    },
  ];
  await fs.writeFile(memoryPath, JSON.stringify({ schema: 1, entries: duplicateEntries }));
  const deduped = await tool.execute({ action: 'audit' }, {});
  assert.equal(deduped.experience.sources.failureMemory, 1);
  assert.equal(deduped.experience.selected?.problemKey, 'tool read');
  assert.equal(deduped.experience.selected?.occurrences, 9, 'the newest duplicate signature wins');

  // A valid file with a missing signature derives the same identity in the
  // Desktop loader and the ACP audit, and both report the same facts.
  const missingSignatureEntry = {
    problem: 'tool read', experiment: { target: 'tool:read' },
    result: { category: 'tool-failure' }, count: 5, lastSeenAt: '2026-03-01T00:00:00.000Z',
  };
  const text = `${JSON.stringify({ schema: 1, entries: [missingSignatureEntry] })}\n`;
  await fs.writeFile(memoryPath, text);
  const desktop = new EvolutionMemory({ file: memoryPath });
  assert.equal(desktop.quarantine, null);
  const desktopEntries = desktop.snapshot().entries;
  const normalized = normalizeStoredMemoryEntries(JSON.parse(text));
  assert.equal(desktopEntries.length, 1);
  assert.equal(typeof desktopEntries[0].signature, 'string');
  assert.ok(desktopEntries[0].signature.length > 0);
  assert.equal(normalized[0].signature, desktopEntries[0].signature,
    'ACP derives the same missing signature as Desktop load');
  const derived = await tool.execute({ action: 'audit' }, {});
  assert.equal(derived.experience.sources.failureMemory, 1);
  assert.equal(derived.experience.selected?.problemKey, 'tool read');
  assert.equal(derived.experience.selected?.occurrences, 5);
  assert.equal(await fs.readFile(memoryPath, 'utf8'), text, 'the valid memory file stays byte-identical');
});

test('delegate refuses a same-name state that exists but is invalid, without writing an orphan request', async (t) => {
  const home = await tempHome(t);
  await writeReady(home);
  const stateDirectory = taskChannelPaths(home).state;
  const inbox = taskChannelPaths(home).inbox;
  const base = (taskId) => makeState(taskId, 'running');
  const cases = [
    ['invalid phase', (taskId) => `${JSON.stringify({ ...base(taskId), phase: 'not-a-real-phase' }, null, 2)}\n`],
    ['invalid field', (taskId) => `${JSON.stringify({ ...base(taskId), schemaVersion: SCHEMA_VERSION + 1 }, null, 2)}\n`],
    ['unparseable document', () => '{"schemaVersion":1,"taskId":'],
  ];
  const { tool } = mount(home, { delegateTimeoutMs: 200, statePollMs: 5 });
  for (const [index, [label, build]] of cases.entries()) {
    const taskId = `desktop-task-invalid-state-${index}`;
    const stateFile = path.join(stateDirectory, `${taskId}.json`);
    const bytes = build(taskId);
    await fs.mkdir(stateDirectory, { recursive: true });
    await fs.writeFile(stateFile, bytes);
    const result = await tool.execute({ action: 'delegate', plan: PLAN, taskId }, {});
    assert.equal(result.ok, false, label);
    assert.equal(result.action, 'delegate', label);
    assert.equal(result.code, 'E_DESKTOP_TASK_ID_CONFLICT', `${label}: ${JSON.stringify(result)}`);
    assert.doesNotMatch(result.message, /E_DESKTOP_TASK_SLOW|did not write a readable state|still in phase/i, label);
    assert.equal(await fs.readFile(stateFile, 'utf8'), bytes, `${label}: state bytes must be preserved`);
    assert.deepEqual(await listJsonFiles(inbox), [], `${label}: no orphan request may be written`);
  }
});
