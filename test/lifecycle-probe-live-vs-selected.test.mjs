// The host's live-vs-selected report is gated on HMR readiness.
//
// CI run 51058118950 failed `host acceptance (0.2.1-rc.2)` at `lifecycle-enable`:
//
//     enable failed: {"stage":"enable","target":"dsh-evolution","enabled":true,
//       "changed":true,"application":"failed","error":{"code":"operation-error",
//       "diagnostic":"HMR profile reconciliation must run inside runExclusive"}}
//
// The host's `ctx.get('hmr')` only resolves once the HMR service's asynchronous
// init completes, and `PluginManager` reads it more than once per call:
// `change()` snapshots it into `application` before the profile write,
// `configure()` re-reads it to choose `runExclusive()` or a direct call, and
// `reload()` re-reads it to decide whether to call `Hmr.reconcileProfile()`.
// A call that starts before HMR is ready can therefore run `configure()`'s
// operation outside `runExclusive()` and still reach `reconcileProfile()`, whose
// guard correctly rejects with `HMR profile reconciliation must run inside
// runExclusive`.
//
// The acceptance probe must not issue the profile change in that window. In
// HMR-enabled mode it waits, with a bounded timeout, for `ctx.get('hmr')` to be
// ready before acting, fails with a diagnostic when the wait expires, and then
// requires the host to report `applied` and switch the mounted service and tool
// surface atomically. With `--no-hmr` the capability is intentionally disabled:
// the probe does not wait for it and asserts the saved selection changes while
// the live tree stays put (`restart-required` / `restartReason: 'no-hmr'`).
//
// The fake host below reproduces the host's real decision shape, including the
// official guard failure when an action starts before HMR is ready. The frozen
// pre-fix predicate is kept as the differential baseline for the historical
// mid-call observation the previous probe accepted.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply as applyLifecycleProbe } from '../scripts/acceptance/probes/lifecycle-probe.mjs';
import { EVOLUTION_TOOLS } from '../lib/registration.js';

const EVOLUTION_TOOL_COUNT = EVOLUTION_TOOLS.length;
const BUNDLE = 'dsh-evolution';
const OFFICIAL_HMR_GUARD = 'HMR profile reconciliation must run inside runExclusive';

/** Escape a message fragment so a template-supplied count is matched literally:
 *  the probe reports the real tool count, and the assertions below stay exact
 *  (not a wider "any N" pattern) while following the registered surface size. */
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The pre-fix live-vs-selected predicate, frozen verbatim (the failing
 * acceptance message included). It is the differential baseline: the historical
 * mid-call observation must still be rejected by it.
 */
const PRE_FIX_LIVE_VIOLATION = ({ action, application, expectMountedBefore, expectSelectedAfter, mounted, toolCount }) => {
  const expectLive = application === 'applied' ? expectSelectedAfter : expectMountedBefore;
  if (mounted !== expectLive || toolCount !== (expectLive ? EVOLUTION_TOOL_COUNT : 0)) {
    return `${action}: application=${application} but live state violates restart semantics`;
  }
  return null;
};

/**
 * A fake host with the plugin manager's real decision shape and HMR startup
 * window.
 *
 * `hmrReadyAfterReads` is the number of `ctx.get('hmr')` reads that miss before
 * the service becomes observable. Every read of the capability — the probe's
 * readiness poll, the pre-call snapshot, `configure()` and `reload()` — advances
 * the same counter, so a call issued before readiness can straddle the
 * transition exactly as on the real host:
 *
 *   - snapshot misses HMR → report is `restart-required` / `no-hmr`;
 *   - `configure()` misses HMR → operation runs outside `runExclusive()`;
 *   - `reload()` sees HMR → guard throws `OFFICIAL_HMR_GUARD`.
 *
 * A probe that waits until HMR is observable reads past the threshold before
 * the call, so all three host reads see it and the switch applies live.
 */
function createHost(overrides = {}) {
  const host = {
    /** Whether `ctx.get('evolution')` resolves. */
    service: true,
    /** How many `evolution_` tools are registered right now. */
    tools: EVOLUTION_TOOL_COUNT,
    /** The saved selection `listBundles()` reports. */
    selection: true,
    /** Capability reads that miss before `hmr` becomes observable (Infinity: never). */
    hmrReadyAfterReads: 0,
    capabilityReads: 0,
    /** Every setBundleEnabled call, for proof the probe waited before acting. */
    calls: [],
    /** Overrides the reported `application`, to emulate a host that lies. */
    application: null,
    /** Replaces the live application of a change, to emulate a broken switch. */
    onLiveEffect: null,
    ...overrides,
  };
  host.readHmr = () => {
    const available = host.capabilityReads >= host.hmrReadyAfterReads;
    host.capabilityReads += 1;
    return available;
  };
  host.setBundleEnabled = async (name, enabled) => {
    assert.equal(name, BUNDLE);
    // PluginManager.change(): the report is a snapshot taken before the write.
    const snapshot = host.readHmr();
    host.calls.push({ enabled, hmrReady: snapshot, capabilityReads: host.capabilityReads });
    host.selection = enabled;
    const result = {
      stage: 'enable',
      target: name,
      enabled,
      changed: true,
      application: snapshot ? 'applied' : 'restart-required',
      ...(snapshot ? {} : { restartReason: 'no-hmr' }),
      warnings: [],
    };
    // configure(): the capability chooses `runExclusive()` or a direct call; the
    // operation body runs either way. Its `reload()` reads the capability again.
    const configureHmr = host.readHmr();
    let inTransaction = false;
    const operation = async () => {
      const reloadHmr = host.readHmr();
      if (!reloadHmr) return;
      if (!inTransaction) throw new Error(OFFICIAL_HMR_GUARD);
      if (host.onLiveEffect) host.onLiveEffect(enabled, host);
      else {
        host.service = enabled;
        host.tools = enabled ? EVOLUTION_TOOL_COUNT : 0;
      }
    };
    try {
      if (configureHmr) {
        inTransaction = true;
        try { await operation(); } finally { inTransaction = false; }
      } else {
        await operation();
      }
      if (host.application !== null && host.application !== undefined) result.application = host.application;
    } catch (error) {
      result.application = 'failed';
      delete result.restartReason;
      result.error = { code: 'operation-error', diagnostic: error.message };
    }
    return result;
  };
  return host;
}

function createContext(host) {
  return {
    get(name) {
      if (name === 'evolution') return host.service ? { orchestrator: {} } : undefined;
      if (name === 'hmr') return host.readHmr() ? { runExclusive: async (work) => work() } : undefined;
      return undefined;
    },
    effect(register) {
      register();
    },
    tools: {
      schemas: () => [
        ...EVOLUTION_TOOLS.slice(0, host.tools).map((name) => ({ name })),
        { name: 'bash' },
      ],
    },
    pluginManager: {
      setBundleEnabled: (name, enabled) => host.setBundleEnabled(name, enabled),
      listBundles: async () => [{ name: BUNDLE, enabled: host.selection }],
    },
  };
}

/** A throwaway `$DSH_HOME` with the Evolution user data the probe hashes. */
function createHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lifecycle-probe-'));
  const dataRoot = path.join(home, 'storages', 'evolution');
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.writeFileSync(path.join(dataRoot, 'evolution-memory.json'), '{"entries":[]}');
  fs.writeFileSync(path.join(dataRoot, 'event-bridge.key'), 'probe-key');
  return { home, dataRoot };
}

/**
 * Run the probe's `apply()` for one action and settle its single reply.
 * `hmr` is the explicit HMR mode the harness passes; `waitMs` overrides the
 * bounded readiness wait for the timeout test.
 */
async function runProbe(host, action, { hmr = 'enabled', waitMs } = {}) {
  const { home, dataRoot } = createHome();
  host.home = home;
  host.dataRoot = dataRoot;
  const saved = {
    action: process.env.EVOLUTION_LIFECYCLE_ACTION,
    mode: process.env.EVOLUTION_LIFECYCLE_HMR,
    wait: process.env.EVOLUTION_LIFECYCLE_HMR_WAIT_MS,
    home: process.env.DSH_HOME,
    send: Object.getOwnPropertyDescriptor(process, 'send'),
  };
  const replies = [];
  const listenersBefore = new Set(process.listeners('message'));
  process.env.EVOLUTION_LIFECYCLE_ACTION = action;
  process.env.EVOLUTION_LIFECYCLE_HMR = hmr;
  if (waitMs === undefined) delete process.env.EVOLUTION_LIFECYCLE_HMR_WAIT_MS;
  else process.env.EVOLUTION_LIFECYCLE_HMR_WAIT_MS = String(waitMs);
  process.env.DSH_HOME = home;
  process.send = (message) => replies.push(message);
  try {
    applyLifecycleProbe(createContext(host));
    process.emit('message', 'run');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !replies.some((reply) => reply.result || reply.error)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const reply = replies.find((entry) => entry.result || entry.error);
    if (!reply) throw new Error(`the probe did not answer action=${action}`);
    return { result: reply.result, error: reply.error, dataRoot, home };
  } finally {
    if (saved.action === undefined) delete process.env.EVOLUTION_LIFECYCLE_ACTION;
    else process.env.EVOLUTION_LIFECYCLE_ACTION = saved.action;
    if (saved.mode === undefined) delete process.env.EVOLUTION_LIFECYCLE_HMR;
    else process.env.EVOLUTION_LIFECYCLE_HMR = saved.mode;
    if (saved.wait === undefined) delete process.env.EVOLUTION_LIFECYCLE_HMR_WAIT_MS;
    else process.env.EVOLUTION_LIFECYCLE_HMR_WAIT_MS = saved.wait;
    if (saved.home === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = saved.home;
    if (saved.send === undefined) delete process.send;
    else Object.defineProperty(process, 'send', saved.send);
    for (const listener of process.listeners('message')) {
      if (!listenersBefore.has(listener)) process.off('message', listener);
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('HMR mode waits for readiness before the action and asserts an atomic live switch', async () => {
  const disableHost = createHost({ hmrReadyAfterReads: 0 });
  const disabled = await runProbe(disableHost, 'disable');
  assert.equal(disabled.error, undefined);
  assert.equal(disabled.result.application, 'applied');
  assert.equal(disabled.result.selected, false);
  assert.equal(disabled.result.mountedAfter, false);
  assert.equal(disabled.result.toolCount, 0);
  assert.equal(disabled.result.memoryUnchanged, true);
  assert.equal(disabled.result.liveApplyBefore, true);
  assert.equal(disabled.result.liveApplyAfter, true);
  assert.equal(disableHost.calls.length, 1);
  assert.equal(disableHost.calls[0].hmrReady, true);

  const enableHost = createHost({
    service: false,
    tools: 0,
    selection: false,
    hmrReadyAfterReads: 0,
  });
  const enabled = await runProbe(enableHost, 'enable');
  assert.equal(enabled.error, undefined);
  assert.equal(enabled.result.application, 'applied');
  assert.equal(enabled.result.restartReason, null);
  assert.equal(enabled.result.selected, true);
  assert.equal(enabled.result.mountedAfter, true);
  assert.equal(enabled.result.toolCount, EVOLUTION_TOOL_COUNT);
  assert.equal(enabled.result.liveApplyBefore, true);
  assert.equal(enabled.result.liveApplyAfter, true);
  assert.equal(enableHost.calls.length, 1);
  assert.equal(enableHost.calls[0].hmrReady, true);
});

test('no-hmr mode does not wait for HMR and asserts restart-required/no-hmr', async () => {
  // A 1 ms readiness budget proves the disabled mode never waits: the host's
  // HMR never becomes observable, yet the action must complete immediately with
  // the saved selection and unchanged live tree.
  const host = createHost({
    service: false,
    tools: 0,
    selection: false,
    hmrReadyAfterReads: Number.POSITIVE_INFINITY,
  });
  const { result, error } = await runProbe(host, 'enable', { hmr: 'disabled', waitMs: 1 });
  assert.equal(error, undefined);
  assert.equal(result.application, 'restart-required');
  assert.equal(result.restartReason, 'no-hmr');
  assert.equal(result.selected, true);
  assert.equal(result.mountedBefore, false);
  assert.equal(result.mountedAfter, false);
  assert.equal(result.toolCount, 0);
  assert.equal(result.liveApplyBefore, false);
  assert.equal(result.liveApplyAfter, false);
  assert.equal(host.calls.length, 1);

  const disableHost = createHost({
    service: true,
    tools: EVOLUTION_TOOL_COUNT,
    selection: true,
    hmrReadyAfterReads: Number.POSITIVE_INFINITY,
  });
  const disabled = await runProbe(disableHost, 'disable', { hmr: 'disabled', waitMs: 1 });
  assert.equal(disabled.error, undefined);
  assert.equal(disabled.result.application, 'restart-required');
  assert.equal(disabled.result.restartReason, 'no-hmr');
  assert.equal(disabled.result.selected, false);
  assert.equal(disabled.result.mountedAfter, true);
  assert.equal(disabled.result.toolCount, EVOLUTION_TOOL_COUNT);
});

test('HMR that becomes ready during the old call window is waited for, not acted on early', async () => {
  // A single direct action issued before readiness: snapshot misses, configure
  // misses, reload sees HMR → the official guard rejects it.
  const preFixHost = createHost({ hmrReadyAfterReads: 2 });
  const preFixResult = await preFixHost.setBundleEnabled(BUNDLE, false);
  assert.equal(preFixResult.application, 'failed');
  assert.equal(preFixResult.changed, true);
  assert.equal(preFixResult.error?.diagnostic, OFFICIAL_HMR_GUARD);
  assert.equal(PRE_FIX_LIVE_VIOLATION({
    action: 'disable',
    application: 'restart-required',
    expectMountedBefore: true,
    expectSelectedAfter: false,
    mounted: false,
    toolCount: 0,
  }), 'disable: application=restart-required but live state violates restart semantics');

  // The probe waits through the same readiness threshold before acting, so the
  // host never sees an unready call and the switch applies live.
  const host = createHost({ hmrReadyAfterReads: 3 });
  const { result, error } = await runProbe(host, 'disable');
  assert.equal(error, undefined, `the probe must wait for HMR readiness: ${error}`);
  assert.equal(result.application, 'applied');
  assert.equal(result.selected, false);
  assert.equal(result.mountedAfter, false);
  assert.equal(result.toolCount, 0);
  assert.equal(result.liveApplyBefore, true);
  assert.equal(result.liveApplyAfter, true);
  assert.equal(host.calls.length, 1);
  assert.equal(host.calls[0].hmrReady, true);
  assert.equal(host.calls[0].capabilityReads >= 4, true, `the action ran after ${host.calls[0].capabilityReads} capability reads, before the readiness threshold`);
});

test('enable waits for HMR readiness instead of issuing the profile change early', async () => {
  // This is the CI failure shape: `lifecycle-enable` boots with Evolution
  // absent, so the old startup-state wait returned immediately and the action
  // raced HMR init. The probe now waits for HMR before enabling.
  const preFixHost = createHost({
    service: false,
    tools: 0,
    selection: false,
    hmrReadyAfterReads: 2,
  });
  const preFixResult = await preFixHost.setBundleEnabled(BUNDLE, true);
  assert.equal(preFixResult.application, 'failed');
  assert.equal(preFixResult.error?.diagnostic, OFFICIAL_HMR_GUARD);

  const host = createHost({
    service: false,
    tools: 0,
    selection: false,
    hmrReadyAfterReads: 3,
  });
  const { result, error } = await runProbe(host, 'enable');
  assert.equal(error, undefined, `enable must wait for HMR readiness: ${error}`);
  assert.equal(result.application, 'applied');
  assert.equal(result.restartReason, null);
  assert.equal(result.selected, true);
  assert.equal(result.mountedAfter, true);
  assert.equal(result.toolCount, EVOLUTION_TOOL_COUNT);
  assert.equal(result.liveApplyBefore, true);
  assert.equal(result.liveApplyAfter, true);
  assert.equal(host.calls[0]?.hmrReady, true);
});

test('a bounded readiness wait fails explicitly with a diagnostic and never calls the host action', async () => {
  const host = createHost({
    service: false,
    tools: 0,
    selection: false,
    hmrReadyAfterReads: Number.POSITIVE_INFINITY,
  });
  const { result, error } = await runProbe(host, 'enable', { hmr: 'enabled', waitMs: 60 });
  assert.equal(result, undefined);
  assert.match(error, /enable: host HMR capability \(hmr\) was not ready within 60 ms; refusing to change the profile before HMR readiness/);
  assert.equal(host.calls.length, 0);
  assert.equal(host.selection, false);
});

test('no-hmr mode rejects an unexpected HMR capability and does not act', async () => {
  const host = createHost({ hmrReadyAfterReads: 0 });
  const { result, error } = await runProbe(host, 'disable', { hmr: 'disabled' });
  assert.equal(result, undefined);
  assert.match(error, /disable: host HMR capability is available although this run disabled HMR/);
  assert.equal(host.calls.length, 0);
});

test('a capability that vanishes during the call is an explicit failure, not an ambiguous success', async () => {
  // HMR is ready before the action (the probe waited), then becomes unavailable
  // while the host handles it. The new contract requires `applied` with HMR
  // available before and after; silence is no longer accepted as consistent.
  const host = createHost({ hmrReadyAfterReads: 0 });
  const original = host.setBundleEnabled;
  host.setBundleEnabled = async (name, enabled) => {
    const result = await original(name, enabled);
    host.capabilityReads = -1; // every subsequent capability read misses HMR
    return result;
  };
  const { error } = await runProbe(host, 'disable');
  // The probe calls the host action once, then reads the capability again.
  assert.equal(host.calls.length, 1);
  assert.match(error, /disable: host HMR capability disappeared during the call \(live apply was true -> false\)/);
});

test('an applied report that does not reach the live tree is rejected', async () => {
  const host = createHost({
    hmrReadyAfterReads: 0,
    // `applied` with an unchanged tree: the unmount never happened.
    onLiveEffect: () => {},
  });
  const { error } = await runProbe(host, 'disable');
  assert.match(error, new RegExp(escapeRegExp(
    `application=applied but live state is mounted=true, tools=${EVOLUTION_TOOL_COUNT}, expected mounted=false, tools=0`,
  )));
});

test('a partial live tree is rejected', async () => {
  const host = createHost({
    hmrReadyAfterReads: 0,
    onLiveEffect: (_enabled, fake) => {
      // The service disappears but the tool registrations stay behind.
      fake.service = false;
      fake.tools = EVOLUTION_TOOL_COUNT;
    },
  });
  const { error } = await runProbe(host, 'disable');
  assert.match(error, new RegExp(escapeRegExp(
    `application=applied but live state is mounted=false, tools=${EVOLUTION_TOOL_COUNT}, expected mounted=false, tools=0`,
  )));
});

test('a report that contradicts a stable HMR capability is rejected', async () => {
  const host = createHost({ hmrReadyAfterReads: 0, application: 'restart-required' });
  const { error } = await runProbe(host, 'disable');
  assert.match(error, /host reported application=restart-required although live apply was available for the whole call/);

  const inverse = createHost({
    service: false,
    tools: 0,
    selection: false,
    hmrReadyAfterReads: Number.POSITIVE_INFINITY,
    application: 'applied',
  });
  const inverted = await runProbe(inverse, 'enable', { hmr: 'disabled' });
  assert.match(inverted.error, /host reported application=applied although live apply was unavailable for the whole call/);
});

test('Evolution user data must stay byte-identical across the switch', async () => {
  const host = createHost({
    hmrReadyAfterReads: 0,
    onLiveEffect: (_enabled, fake) => {
      fs.writeFileSync(path.join(fake.dataRoot, 'evolution-memory.json'), '{"entries":[{"id":"rewritten"}]}');
      fake.service = false;
      fake.tools = 0;
    },
  });
  const { error } = await runProbe(host, 'disable');
  assert.match(error, /disable changed Evolution user data/);
});

test('verify waits for HMR in HMR mode and keeps asserting the mounted surface', async () => {
  const host = createHost({ hmrReadyAfterReads: 2 });
  const { result, error } = await runProbe(host, 'verify');
  assert.equal(error, undefined);
  assert.equal(result.action, 'verify');
  assert.equal(result.mountedAfter, true);
  assert.equal(result.toolCount, EVOLUTION_TOOL_COUNT);
  assert.equal(result.liveApplyBefore, true);
  assert.equal(result.liveApplyAfter, true);
  assert.equal(host.calls.length, 0, 'verify does not change the profile');

  const noHmrHost = createHost({ hmrReadyAfterReads: Number.POSITIVE_INFINITY });
  const noHmr = await runProbe(noHmrHost, 'verify', { hmr: 'disabled', waitMs: 1 });
  assert.equal(noHmr.error, undefined);
  assert.equal(noHmr.result.mountedAfter, true);
  assert.equal(noHmr.result.liveApplyBefore, false);
  assert.equal(noHmr.result.liveApplyAfter, false);
});
