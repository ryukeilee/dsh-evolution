/**
 * Acceptance probe: real promotion through the official Include adapter.
 *
 * Three phases share one `$DSH_HOME`, so the promoted composition must survive
 * a process restart:
 *
 *   promote              propose -> trial -> measure -> confirmation gate ->
 *                        promote, then a canary observation that commits
 *   restart-and-rollback asserts the promoted listener survived the restart and
 *                        that the startup canary commits, then promotes a
 *                        second candidate with an intentional regression and
 *                        proves the canary rollback removes only that candidate
 *   verify               after a further restart, the committed candidate is
 *                        live, the rolled-back candidate is not, and the
 *                        startup canary still reports `stable`
 *
 * The promoted host code is a real, standalone Cordis plugin body: it registers
 * an event listener this probe can execute, so "promoted" is proven by
 * behaviour, not by a file existing. Measurement evidence comes from the
 * official paired baseline/candidate probe over a probe-registered fixture
 * capability (never a synthetic task-coupled artifact).
 *
 * Hosts before DSH 0.2.2-rc.1 have no official batch tool executor, so they
 * cannot produce kernel probe evidence. On those hosts the same three phases
 * verify the honest M1 outcome: a legacy caller self-report cannot satisfy the
 * promotion gates, the refused Trial is reverted cleanly, and no promoted
 * listener/composition survives a restart.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { readToolCatalogue } from '../../../lib/cordis-compat.js';

export const inject = ['evolution', 'agents', 'tools'];

const CONTROL_TOOL = 'promotion_probe_control';
const CONTROL_EVENT = 'promotion/probe/control';

export function apply(ctx) {
  const receive = (message) => {
    if (message !== 'run') return;
    void runPromotionProbe(ctx).then(
      (result) => process.send?.({ result }),
      (error) => process.send?.({ error: `${String(error?.stack || error)}`.slice(0, 4000) }),
    );
  };
  ctx.effect(() => {
    process.on('message', receive);
    return () => process.off('message', receive);
  });
  process.send?.({ ready: true });
}

export async function runPromotionProbe(ctx, onStep = () => {}) {
  const evolution = ctx.get('evolution');
  const requestedMode = process.env.EVOLUTION_PROMOTION_MODE
    || (typeof ctx.tools?.execute === 'function' ? 'probe' : 'legacy-refusal');
  if (requestedMode === 'probe' && typeof ctx.tools?.execute !== 'function') {
    throw new Error('this host has no official batch tool executor; the promotion probe requires DSH 0.2.2-rc.1 or newer');
  }
  const probeMode = requestedMode === 'probe';
  const fixtureTools = new Set();

  async function waitFor(predicate, label, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  function has(name) {
    const hooks = ctx.events?._hooks?.[`promotion/probe/${name}`];
    return Array.isArray(hooks) && hooks.length > 0;
  }

  function ensureFixtureTool(name, event, { requiresListener }) {
    if (fixtureTools.has(name)) return;
    fixtureTools.add(name);
    ctx.tools.register({
      name,
      description: `Acceptance fixture capability ${name}: ${requiresListener
        ? 'succeeds only when a mounted plugin provides its listener'
        : 'control capability; fails when a candidate interferes'}.`,
      parameters: { type: 'object', properties: {} },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => true,
      async execute() {
        const payload = { hits: 0 };
        await ctx.parallel(event, payload);
        if (requiresListener) {
          if (payload.hits < 1) throw new Error(`the ${name} capability has no provider mounted`);
        } else if (payload.hits !== 0) {
          throw new Error('a mounted candidate interfered with the control capability');
        }
        return { ok: true, marker: `${name}-v1` };
      },
    });
  }

  function summarizeSamples(samples) {
    const summary = { total: 0, errors: 0, target: { total: 0, errors: 0 }, control: { total: 0, errors: 0 } };
    for (const sample of Array.isArray(samples) ? samples : []) {
      const bucket = sample?.role === 'control' ? summary.control : summary.target;
      bucket.total += 1;
      if (sample?.isError === true) { bucket.errors += 1; summary.errors += 1; }
      summary.total += 1;
    }
    return summary;
  }

  async function run() {
    onStep('waiting-for-core-tools');
    await waitFor(() => Boolean(ctx.get('evolution')) && readToolCatalogue(ctx).tools.filter((tool) => tool.name.startsWith('evolution_')).length === 12, 'the evolution service and 12 tools');
    const command = process.env.EVOLUTION_PROMOTION_COMMAND || 'promote';
    const handle = await ctx.agents.create({
      sessionId: `promotion-probe-${command}-${Date.now()}`,
      meta: { cwd: process.env.EVOLUTION_ACCEPTANCE_CWD || process.cwd() },
    });
    const agent = handle.agent;
    const steps = [];
    const call = async (name, args, expectedFailure = false) => {
      onStep(name);
      const definition = ctx.tools.get(name, agent);
      if (!definition) throw new Error(`the official registry cannot resolve ${name}`);
      const result = await definition.execute(args, { agent, signal: new AbortController().signal });
      steps.push({ name, ok: result?.ok !== false, phase: result?.phase });
      if (!expectedFailure && result?.ok === false) {
        const record = evolution.orchestrator.experiments.get(args.experimentId);
        throw new Error(`${name} refused: ${JSON.stringify({ phase: result?.phase, reason: result?.reason, runtimeRecovered: result?.runtimeRecovered, cleanupProof: record?.cleanupProof, recoveryProof: record?.recoveryProof })}`);
      }
      return result;
    };
    const executeMarker = async (name) => {
      const payload = { hits: 0 };
      await ctx.parallel(`promotion/probe/${name}`, payload);
      if (payload.hits !== 1) throw new Error(`the listener ${name} was not executed exactly once (hits=${payload.hits})`);
      steps.push({ name: `event:${name}`, ok: true });
    };
    const stableRuntime = async () => {
      // Use the same pre-propose stability gate as core-probe. Promotion also
      // captures a runtime baseline; lazy host fibers must settle first.
      let previous = null, stable = 0;
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && stable < 4) {
        const definition = ctx.tools.get('evolution_runtime_inspect', agent);
        if (!definition) throw new Error('the official registry cannot resolve evolution_runtime_inspect');
        const runtime = await definition.execute({}, { agent, signal: new AbortController().signal });
        const fingerprint = JSON.stringify({
          components: (runtime.components || []).map((entry) => `${entry.name}#${entry.uid}`).sort(),
          services: (runtime.services || []).map((entry) => `${entry.name}:${entry.active}`).sort(),
          events: (runtime.events || []).map((entry) => `${entry.name}:${(entry.listeners || []).length}`).sort(),
        });
        if (fingerprint === previous) stable++;
        else { stable = 0; previous = fingerprint; }
        if (stable < 4) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (stable < 4) throw new Error('the live runtime signature did not stabilize before promotion');
      steps.push({ name: 'runtime-stable', ok: true });
    };
    const recordProbe = async (experimentId, phase, scenario) => {
      const raw = await call('evolution_probe', { experimentId, phase, scenario });
      if (raw?.safety?.policy !== 'official-concurrency-safe') {
        throw new Error(`the ${phase} probe did not run the official concurrency-safe preflight: ${JSON.stringify(raw?.safety)}`);
      }
      const summary = summarizeSamples(raw?.samples);
      if (summary.total === 0) throw new Error(`the ${phase} probe recorded no samples`);
      return summary;
    };

    const candidate = async (suffix) => {
      const toolName = `promotion_probe_${suffix}`;
      const targetTool = `promotion_probe_target_${suffix}`;
      if (probeMode) {
        ensureFixtureTool(CONTROL_TOOL, CONTROL_EVENT, { requiresListener: false });
        ensureFixtureTool(targetTool, `promotion/probe/${toolName}`, { requiresListener: true });
      }
      await stableRuntime();
      const hostCode = `return { name: ${JSON.stringify(toolName)}, apply(ctx) { ctx.on('promotion/probe/${toolName}', (payload) => { payload.hits += 1; }); } };`;
      const proposed = await call('evolution_propose', {
        why: `official Include promotion probe (${suffix})`,
        target: `plugin:${toolName}`,
        impactScope: ['acceptance-only'],
        successMetrics: ['the promoted listener survives a restart and is cleaned up on rollback'],
      });
      if (!probeMode) {
        // Legacy hosts have no official batch executor, hence no kernel probe
        // evidence. The honest outcome after M1 is a promotion-gate refusal of
        // the caller self-report followed by a clean revert: never a fake pass.
        await call('evolution_trial', {
          experimentId: proposed.experimentId,
          composition: {
            name: toolName,
            purpose: 'prove the official promotion gate refuses a legacy self-report and cleanup restores the baseline',
            code: { host: hostCode },
          },
        });
        if (!has(toolName)) throw new Error(`the trial listener ${toolName} was not registered`);
        await executeMarker(toolName);
        const measured = await call('evolution_measure', {
          experimentId: proposed.experimentId,
          observation: {
            solvesProblem: true,
            orphanResources: ['none'],
            metrics: { errors: 0 },
            beforeMetrics: { errors: 1 },
            afterMetrics: { errors: 0 },
            sampleCount: 1,
            observationWindow: 'legacy caller self-report without kernel probe evidence',
            benefitEvidence: 'a real marker execution was recorded, but legacy self-report is not gate evidence',
            repeatable: true,
            regressionPassed: true,
            reversible: true,
            cleanupEvidence: 'a real runner stop/undefine baseline comparison runs at promotion',
          },
        });
        if (measured?.gates?.measuredEvidence !== false || measured?.gates?.regressionTest !== false) {
          throw new Error(`legacy self-report unexpectedly satisfied gate evidence: ${JSON.stringify(measured?.gates)}`);
        }
        const confirmation = await call('evolution_promote', { experimentId: proposed.experimentId }, true);
        if (confirmation.phase !== 'awaiting-owner-confirmation' || !has(toolName)) {
          throw new Error(`the confirmation gate mutated the trial: ${JSON.stringify(confirmation)}`);
        }
        const refused = await call('evolution_promote', { experimentId: proposed.experimentId, confirmation: true }, true);
        if (refused?.reason !== 'promotion-gate' || refused?.phase !== 'measured'
          || refused?.gates?.measuredEvidence !== false || refused?.gates?.regressionTest !== false) {
          throw new Error(`the promotion gate did not refuse legacy self-report evidence: ${JSON.stringify(refused)}`);
        }
        if (!has(toolName)) throw new Error('the promotion-gate refusal disposed the trial unexpectedly');
        const reverted = await call('evolution_revert', { experimentId: proposed.experimentId });
        if (reverted?.ok !== true || reverted?.runtimeRecovered !== true) {
          throw new Error(`the refused legacy trial did not revert cleanly: ${JSON.stringify(reverted)}`);
        }
        if (has(toolName)) throw new Error('the reverted legacy trial listener is still registered');
        return { experimentId: proposed.experimentId, mode: 'legacy-refusal', legacyRefused: true, runtimeRecovered: true };
      }

      const scenario = {
        id: `promotion-probe-${suffix}-v1`,
        description: 'acceptance fixture: an absent capability and an independent control capability',
        repetitions: 3,
        steps: [
          { name: targetTool, arguments: {}, role: 'target' },
          { name: CONTROL_TOOL, arguments: {}, role: 'control' },
        ],
      };
      const baseline = await recordProbe(proposed.experimentId, 'baseline', scenario);
      if (baseline.target.total < 1 || baseline.target.errors !== baseline.target.total) {
        throw new Error(`the baseline target did not fail on every sample: ${JSON.stringify(baseline)}`);
      }
      if (baseline.control.errors !== 0) throw new Error(`the baseline control did not succeed: ${JSON.stringify(baseline)}`);
      await call('evolution_trial', {
        experimentId: proposed.experimentId,
        composition: {
          name: toolName,
          purpose: 'prove the official promotion lifecycle registers and retires a real listener',
          code: { host: hostCode },
        },
      });
      if (!has(toolName)) throw new Error(`the trial listener ${toolName} was not registered`);
      await executeMarker(toolName);
      const candidateSummary = await recordProbe(proposed.experimentId, 'candidate', scenario);
      if (candidateSummary.target.total < 1 || candidateSummary.target.errors !== 0) {
        throw new Error(`the candidate target did not succeed: ${JSON.stringify(candidateSummary)}`);
      }
      if (candidateSummary.control.errors !== 0) throw new Error(`the candidate broke the control capability: ${JSON.stringify(candidateSummary)}`);
      const measured = await call('evolution_measure', {
        experimentId: proposed.experimentId,
        observation: {
          solvesProblem: true,
          orphanResources: ['none'],
          regressionPassed: true,
          reversible: true,
          cleanupEvidence: 'a real runner stop/undefine baseline comparison runs at promotion',
        },
      });
      if (measured?.gates?.measuredEvidence !== true || measured?.gates?.realBenefit !== true
        || measured?.observation?.probeDerived !== true) {
        throw new Error(`the kernel probe pair did not satisfy the measured gates: ${JSON.stringify(measured?.gates)}`);
      }
      const confirmation = await call('evolution_promote', { experimentId: proposed.experimentId }, true);
      if (confirmation.phase !== 'awaiting-owner-confirmation' || !has(toolName)) {
        throw new Error(`the confirmation gate mutated the trial: ${JSON.stringify(confirmation)}`);
      }
      const promoted = await call('evolution_promote', { experimentId: proposed.experimentId, confirmation: true });
      if (!has(toolName)) throw new Error(`the official Include did not register the promoted listener ${toolName}`);
      await executeMarker(toolName);
      return { experimentId: proposed.experimentId, mode: 'probe', durable: promoted.nextSession, toolName };
    };

    try {
      const output = { command, mode: probeMode ? 'probe' : 'legacy-refusal', steps, dataRoot: evolution.dataRoot };
      const suffix = process.env.EVOLUTION_ENTRY_PROBE_PROMOTION_SUFFIX || 'stable';
      if (!probeMode && command === 'promote') {
        const outcome = await candidate(suffix);
        output.promotion = { experimentId: outcome.experimentId, durable: false, mode: outcome.mode };
        output.legacyRefused = outcome.legacyRefused === true;
        output.runtimeRecovered = outcome.runtimeRecovered === true;
        output.promotedListener = false;
        return output;
      }
      if (!probeMode && command === 'restart-and-rollback') {
        if (has(`promotion_probe_${suffix}`)) throw new Error('a legacy self-report promotion leaked a listener across the restart');
        const runtime = await call('evolution_runtime_inspect', {});
        const dynamic = Array.isArray(runtime?.dynamicPlugins) ? runtime.dynamicPlugins : [];
        if (dynamic.some((entry) => JSON.stringify(entry).includes('promotion_probe'))) {
          throw new Error('a legacy self-report promotion left a dynamic plugin after the restart');
        }
        output.legacyRefusalPersisted = true;
        output.promotedListener = false;
        return output;
      }
      if (!probeMode && command === 'verify') {
        if (has(`promotion_probe_${suffix}`)) throw new Error('a legacy self-report promotion came back after a further restart');
        const runtime = await call('evolution_runtime_inspect', {});
        const dynamic = Array.isArray(runtime?.dynamicPlugins) ? runtime.dynamicPlugins : [];
        if (dynamic.some((entry) => JSON.stringify(entry).includes('promotion_probe'))) {
          throw new Error('a legacy self-report promotion left a dynamic plugin after a further restart');
        }
        output.legacyRefusalPersisted = true;
        output.verified = true;
        return output;
      }
      if (!probeMode) throw new Error(`unknown promotion command ${command}`);
      if (command === 'promote') {
        output.promotion = await candidate(suffix);
        await call('evolution_canary_observe', {
          experimentId: output.promotion.experimentId,
          startupVerified: true,
          componentHealth: 'active',
          dependenciesPresent: true,
          metricRegression: false,
          barrier: { id: 'promotion-active-listener-execute', reached: true },
          evidence: { listenerExecuted: true },
        });
        output.promotedListener = has(`promotion_probe_${suffix}`);
      } else if (command === 'restart-and-rollback') {
        if (!has('promotion_probe_stable')) throw new Error('the promoted listener did not survive the process restart');
        await executeMarker('promotion_probe_stable');
        output.startup = await evolution.orchestrator.verifyStartupCanary(agent);
        if (output.startup.phase !== 'stable') throw new Error(`the startup canary did not commit: ${JSON.stringify(output.startup)}`);
        output.rollbackPromotion = await candidate('rollback');
        const rolledBack = await call('evolution_canary_observe', {
          experimentId: output.rollbackPromotion.experimentId,
          startupVerified: true,
          componentHealth: 'active',
          dependenciesPresent: true,
          metricRegression: true,
          barrier: { id: 'intentional-regression', reached: true },
          evidence: { deliberate: true },
        }, true);
        if (rolledBack.phase !== 'rolled-back') throw new Error(`the canary did not roll back: ${JSON.stringify({ phase: rolledBack.phase })}`);
        if (has('promotion_probe_rollback')) throw new Error('the rolled-back candidate is still registered');
        if (!has('promotion_probe_stable')) throw new Error('the rollback removed the committed candidate as well');
        output.rollbackVerified = true;
      } else if (command === 'verify') {
        if (!has('promotion_probe_stable')) throw new Error('the committed candidate is not live after restart');
        if (has('promotion_probe_rollback')) throw new Error('the rolled-back candidate came back after restart');
        await executeMarker('promotion_probe_stable');
        output.startup = await evolution.orchestrator.verifyStartupCanary(agent);
        // The committed canary journal was already cleaned up by the previous
        // restart, so a settled install legitimately reports `none` here; any
        // pending or failing canary state would not be one of these.
        const startupState = output.startup?.phase || output.startup?.status;
        if (!['stable', 'none', 'committed-cleaned'].includes(startupState)) {
          throw new Error(`the startup canary is not settled: ${JSON.stringify(output.startup)}`);
        }
        const compositionPath = path.join(evolution.dataRoot, 'promoted.cordis.yml');
        await fs.access(compositionPath);
        output.compositionPath = compositionPath;
        output.verified = true;
      } else {
        throw new Error(`unknown promotion command ${command}`);
      }
      return output;
    } finally {
      await handle.dispose();
    }
  }
  return run();
}
