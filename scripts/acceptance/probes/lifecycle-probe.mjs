/**
 * Acceptance probe: the official pluginManager enable/disable lifecycle.
 *
 * The probe asserts the live-vs-selected semantics itself: in HMR-enabled mode
 * `applied` must change the mounted service and the registered tool count
 * immediately and atomically, while with HMR disabled (`--no-hmr`)
 * `restart-required` must change only the saved selection, keep
 * `restartReason: 'no-hmr'`, and leave the live tree unchanged. Evolution user
 * data must be byte-identical before and after every action.
 *
 * HMR readiness is part of the acceptance boundary. The host reads
 * `ctx.get('hmr')` more than once per profile change: `PluginManager.change()`
 * snapshots it into `application` before the profile write, `configure()` reads
 * it to choose `runExclusive()` or a direct call, and `reload()` reads it again
 * to decide whether to call `Hmr.reconcileProfile()`. The HMR service appears
 * only when its asynchronous init completes, so a change issued in that window
 * can run `configure()` outside `runExclusive()` and then reach
 * `reconcileProfile()`, whose official guard rejects with `HMR profile
 * reconciliation must run inside runExclusive`. The probe therefore waits,
 * with a bounded timeout, for the host HMR capability to be ready before any
 * action in HMR-enabled mode, and fails explicitly if it never becomes ready.
 * The action is still issued once; the wait is not a retry.
 *
 * `EVOLUTION_LIFECYCLE_HMR` is the explicit mode passed by the acceptance
 * harness: `enabled` (default) or `disabled`. With `disabled` the host
 * intentionally has no HMR service (the `--no-hmr` deployment shape), so the
 * probe never waits for HMR and instead requires `restart-required` /
 * `no-hmr` with an unchanged live tree. `EVOLUTION_LIFECYCLE_HMR_WAIT_MS`
 * optionally overrides the bounded wait (used by the probe's own tests).
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { readToolCatalogue } from '../../../lib/cordis-compat.js';

/** The tool surface the bundle registers (lib/registration.js#EVOLUTION_TOOLS). */
const EVOLUTION_TOOL_COUNT = 12;
/** The host service whose availability decides a live profile application. */
const LIVE_APPLY_SERVICE = 'hmr';
/** Bounded wait for the host's asynchronous HMR init. */
const HMR_READY_TIMEOUT_MS = 30000;

export const inject = ['pluginManager', 'tools'];

export function apply(ctx) {
  const receive = (message) => {
    if (message !== 'run') return;
    void run().then(
      (result) => process.send?.({ result }),
      (error) => process.send?.({ error: String(error.stack || error) }),
    );
  };
  ctx.effect(() => {
    process.on('message', receive);
    return () => process.off('message', receive);
  });
  process.send?.({ ready: true });

  const dataRoot = () => path.join(process.env.DSH_HOME, 'storages', 'evolution');
  const memoryPath = () => path.join(dataRoot(), 'evolution-memory.json');
  const memorySha = async () => crypto.createHash('sha256').update(await fs.readFile(memoryPath())).digest('hex');
  const names = () => readToolCatalogue(ctx).tools.filter((tool) => tool.name.startsWith('evolution_')).map((tool) => tool.name);
  const liveState = () => ({ mounted: Boolean(ctx.get('evolution')), tools: names().length });
  const format = (state) => `mounted=${state.mounted}, tools=${state.tools}`;
  /** Whether the host can apply a profile change to the live tree right now. */
  const liveApplyAvailable = () => ctx.get(LIVE_APPLY_SERVICE) !== undefined;

  async function waitForHmrReady(action, waitMs) {
    const deadline = Date.now() + waitMs;
    while (!liveApplyAvailable() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!liveApplyAvailable()) {
      throw new Error(`${action}: host HMR capability (${LIVE_APPLY_SERVICE}) was not ready within ${waitMs} ms; refusing to change the profile before HMR readiness`);
    }
  }

  async function run() {
    const action = process.env.EVOLUTION_LIFECYCLE_ACTION || 'verify';
    const hmrMode = process.env.EVOLUTION_LIFECYCLE_HMR || 'enabled';
    if (!['enabled', 'disabled'].includes(hmrMode)) {
      throw new Error(`unknown EVOLUTION_LIFECYCLE_HMR mode ${hmrMode}`);
    }
    const rawWait = process.env.EVOLUTION_LIFECYCLE_HMR_WAIT_MS;
    const waitMs = rawWait === undefined || rawWait === ''
      ? HMR_READY_TIMEOUT_MS
      : Number(rawWait);
    if (hmrMode === 'enabled' && (!Number.isFinite(waitMs) || waitMs <= 0)) {
      throw new Error(`invalid EVOLUTION_LIFECYCLE_HMR_WAIT_MS ${rawWait}`);
    }

    const expectMountedBefore = action !== 'enable' && action !== 'reinstall';
    const expectSelectedAfter = action !== 'disable' && action !== 'uninstall';

    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (Boolean(ctx.get('evolution')) === expectMountedBefore && names().length === (expectMountedBefore ? EVOLUTION_TOOL_COUNT : 0)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const mountedBefore = Boolean(ctx.get('evolution'));
    if (mountedBefore !== expectMountedBefore || names().length !== (expectMountedBefore ? EVOLUTION_TOOL_COUNT : 0)) {
      throw new Error(`${action}: startup state wrong (${format(liveState())})`);
    }

    // HMR-enabled mode must not change the profile while the host's HMR
    // capability is still initializing. `--no-hmr` intentionally has no such
    // capability and must not wait for one.
    if (hmrMode === 'enabled') await waitForHmrReady(action, waitMs);

    const liveApplyBefore = liveApplyAvailable();
    if (hmrMode === 'enabled' && !liveApplyBefore) {
      throw new Error(`${action}: host HMR capability (${LIVE_APPLY_SERVICE}) was not available before the action`);
    }
    if (hmrMode === 'disabled' && liveApplyBefore) {
      throw new Error(`${action}: host HMR capability is available although this run disabled HMR`);
    }

    const before = await memorySha();
    let result = { application: 'applied', changed: false };
    if (action === 'disable') result = await ctx.pluginManager.setBundleEnabled('dsh-evolution', false);
    else if (action === 'enable') result = await ctx.pluginManager.setBundleEnabled('dsh-evolution', true);
    else if (action === 'verify') result = { application: 'applied', changed: false };
    else throw new Error(`unknown lifecycle action ${action}`);
    const liveApplyAfter = liveApplyAvailable();

    if (action !== 'verify') {
      if (!['applied', 'restart-required'].includes(result.application)) {
        throw new Error(`${action} failed: ${JSON.stringify(result)}`);
      }
      if (hmrMode === 'enabled' && !liveApplyAfter) {
        throw new Error(`${action}: host HMR capability disappeared during the call (live apply was true -> false)`);
      }
      if (hmrMode === 'disabled' && liveApplyAfter) {
        throw new Error(`${action}: host HMR capability appeared during the call although this run disabled HMR`);
      }
      if (hmrMode === 'enabled' && result.application !== 'applied') {
        throw new Error(`${action}: host reported application=${result.application} although live apply was available for the whole call`);
      }
      if (hmrMode === 'disabled') {
        if (result.application !== 'restart-required') {
          throw new Error(`${action}: host reported application=${result.application} although live apply was unavailable for the whole call`);
        }
        if (result.restartReason !== 'no-hmr') {
          throw new Error(`${action}: host reported restartReason=${result.restartReason ?? null}, expected no-hmr`);
        }
      }
    } else {
      if (hmrMode === 'enabled' && !liveApplyAfter) {
        throw new Error(`${action}: host HMR capability disappeared during the call (live apply was true -> false)`);
      }
      if (hmrMode === 'disabled' && liveApplyAfter) {
        throw new Error(`${action}: host HMR capability appeared during the call although this run disabled HMR`);
      }
    }

    const selected = (await ctx.pluginManager.listBundles()).some((bundle) => bundle.name === 'dsh-evolution' && bundle.enabled);
    if (selected !== expectSelectedAfter) throw new Error(`${action}: saved selection is ${selected}, expected ${expectSelectedAfter}`);

    const liveBefore = { mounted: expectMountedBefore, tools: expectMountedBefore ? EVOLUTION_TOOL_COUNT : 0 };
    const liveSelected = { mounted: expectSelectedAfter, tools: expectSelectedAfter ? EVOLUTION_TOOL_COUNT : 0 };
    const observed = liveState();
    const matches = (expected) => observed.mounted === expected.mounted && observed.tools === expected.tools;

    if (action === 'verify') {
      if (!matches(liveBefore)) throw new Error(`verify: live state is ${format(observed)}, expected ${format(liveBefore)}`);
    } else {
      const expected = result.application === 'applied' ? liveSelected : liveBefore;
      if (!matches(expected)) {
        throw new Error(`${action}: application=${result.application} but live state is ${format(observed)}, expected ${format(expected)}`);
      }
    }
    const after = await memorySha();
    await fs.access(path.join(dataRoot(), 'event-bridge.key'));
    if (after !== before) throw new Error(`${action} changed Evolution user data`);

    return {
      action,
      application: result.application,
      restartReason: result.restartReason ?? null,
      mountedBefore,
      mountedAfter: observed.mounted,
      selected,
      toolCount: observed.tools,
      memoryUnchanged: true,
      // The mode and the host's live-apply capability around the call are
      // recorded so a wrong deployment shape is visible in the evidence.
      hmrMode,
      liveApplyBefore,
      liveApplyAfter,
    };
  }
}
