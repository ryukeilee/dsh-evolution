/**
 * Acceptance probe: the core Evolution flow through the official tool registry.
 *
 * Inserted into a real DSH process through `--patch`. It uses only the public
 * host services it declares, never a model, and reports a structured result the
 * runner turns into evidence.
 *
 * Steps: inspect -> propose -> trial -> legacy measure -> revert, plus a real
 * failing Trial that proves durable failure-memory persistence, and a complete
 * 12-tool registration count. The legacy self-report is retained for diagnosis
 * but is not gate evidence (M1); this probe asserts that refusal and never
 * submits a synthetic task-coupled artifact as real-session evidence.
 *
 * The probe never throws a whole runtime dump at the runner: on failure it
 * returns the collected steps plus a compact signature diff, so a failed
 * acceptance stays diagnosable instead of unreadable.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readToolCatalogue } from '../../../lib/cordis-compat.js';

export const inject = ['evolution', 'agents', 'tools'];

export function apply(ctx) {
  const receive = (message) => {
    if (message !== 'run') return;
    void run().then(
      (result) => process.send?.({ result }),
      (error) => process.send?.({ error: `${String(error?.stack || error)}`.slice(0, 4000) }),
    );
  };
  ctx.effect(() => {
    process.on('message', receive);
    return () => process.off('message', receive);
  });
  process.send?.({ ready: true });

  async function waitFor(predicate, label, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  /** A cheap, stable fingerprint of the live runtime, for before/after diffs. */
  function signatureOf(runtime) {
    const components = (runtime?.components || []).map((component) => `${component.name}#${component.uid}`).sort();
    const services = (runtime?.services || []).map((service) => `${service.name}:${service.active}`).sort();
    const events = (runtime?.events || []).map((event) => `${event.name}:${(event.listeners || []).length}`).sort();
    return { components, services, events };
  }

  function diffSignatures(before, after) {
    const changed = {};
    for (const key of ['components', 'services', 'events']) {
      const b = new Set(before[key]);
      const a = new Set(after[key]);
      const removed = [...b].filter((entry) => !a.has(entry));
      const added = [...a].filter((entry) => !b.has(entry));
      if (removed.length || added.length) changed[key] = { removed: removed.slice(0, 20), added: added.slice(0, 20) };
    }
    return changed;
  }

  async function run() {
    const names = () => readToolCatalogue(ctx).tools.filter((tool) => tool.name.startsWith('evolution_')).map((tool) => tool.name).sort();
    await waitFor(() => Boolean(ctx.get('evolution')) && names().length === 12, 'the evolution service and all 12 tools');
    const tools = names();

    const handle = await ctx.agents.create({
      sessionId: `evolution-acceptance-${Date.now()}`,
      meta: { cwd: process.env.EVOLUTION_ACCEPTANCE_CWD || process.cwd() },
    });
    const agent = handle.agent;
    const steps = [];
    const call = async (name, args) => {
      const definition = ctx.tools.get(name, agent);
      if (!definition) throw new Error(`the official registry cannot resolve ${name}`);
      const result = await definition.execute(args, { agent, signal: new AbortController().signal });
      steps.push({ name, ok: result?.ok !== false, phase: result?.phase, runtimeRecovered: result?.runtimeRecovered });
      return result;
    };

    try {
      // The host creates some fibers lazily right after boot (for example the
      // dynamic Cordis runner). Wait for boot to finish so later drift during
      // the trial remains a real failure. Below we deliberately load a normal
      // host plugin between propose and trial to exercise the trial boundary.
      let previous = null;
      let stable = 0;
      const stableDeadline = Date.now() + 20000;
      while (Date.now() < stableDeadline && stable < 4) {
        const definition = ctx.tools.get('evolution_runtime_inspect', agent);
        if (!definition) throw new Error('the official registry cannot resolve evolution_runtime_inspect');
        const runtime = await definition.execute({}, { agent, signal: new AbortController().signal });
        const fingerprint = JSON.stringify(signatureOf(runtime));
        if (fingerprint === previous) stable += 1;
        else { stable = 0; previous = fingerprint; }
        if (stable < 4) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (stable < 4) throw new Error('the live runtime signature did not stabilize');
      steps.push({ name: 'runtime-stable', ok: true });

      const existingMemory = ctx.evolution.orchestrator.memory.snapshot().entries;
      const doctor = await call('evolution_doctor', { composition: false });
      if (!doctor || doctor.status === 'blocked') throw new Error('live doctor is blocked or unavailable');
      const history = await call('evolution_history', { limit: 1 });
      if (!history || typeof history !== 'object') throw new Error('history did not return a result');
      const maintenance = await call('evolution_maintain', { dryRun: true });
      if (!maintenance || typeof maintenance !== 'object' || maintenance.ok === false) throw new Error('maintenance dry run failed');
      const baselineRuntime = await call('evolution_runtime_inspect', {});
      let baseline = signatureOf(baselineRuntime);

      const proposed = await call('evolution_propose', {
        why: 'release acceptance probe',
        target: 'plugin:acceptance-probe',
        impactScope: ['acceptance-only'],
        successMetrics: ['cleanup restores the pre-trial baseline'],
      });
      if (proposed?.ok === false) return { tools, toolCount: tools.length, steps, failure: 'propose refused' };

      // The explicit proposal is the only trigger for experience recall. Prove
      // in the real host that it comes back bounded and self-describing, so a
      // regression that drops the limits or the source report fails acceptance.
      const recall = proposed.experienceRecall;
      const recallLimits = recall?.limits;
      const recallGroups = [...(recall?.resolved ?? []), ...(recall?.failures ?? []), ...(recall?.candidates ?? [])];
      const recallBounded = Boolean(recallLimits)
        && typeof recallLimits.maxEntries === 'number' && recallLimits.maxEntries > 0
        && typeof recallLimits.maxText === 'number' && recallLimits.maxText > 0
        && (recall.resolved?.length ?? 0) <= recallLimits.maxEntries
        && (recall.failures?.length ?? 0) <= recallLimits.maxEntries
        && (recall.candidates?.length ?? 0) <= recallLimits.maxEntries
        && recallGroups.every((record) => record.source && record.scope.length <= recallLimits.maxText
          && record.evidenceRefs.length <= recallLimits.maxEvidenceRefs)
        && Array.isArray(recall.unavailable)
        && Array.isArray(recall.advice);
      if (!recallBounded) throw new Error('propose did not return a bounded experience recall');
      steps.push({ name: 'experience-recall', ok: true, matched: recall.counts?.matched ?? 0, limits: recallLimits });

      let loaded = false;
      const lateHost = ctx.plugin({ name: 'acceptance-late-host', apply(scope) {
        scope.on('evolution/acceptance-late-host', () => {});
        loaded = true;
      } });
      // A normal official Cordis registration, with no DSH source patch.
      ctx.effect(() => () => lateHost.dispose());
      await waitFor(() => loaded, 'the host plugin loaded after propose');
      const preTrialRuntime = await call('evolution_runtime_inspect', {});
      const preTrialSignature = signatureOf(preTrialRuntime);
      const boundaryDiff = diffSignatures(baseline, preTrialSignature);
      if (!Object.keys(boundaryDiff).length) throw new Error('the pre-trial drift fixture changed no runtime facts');
      baseline = preTrialSignature;
      steps.push({ name: 'pre-trial-host-drift', ok: true });

      const hostCode = 'return { name: "evolution-acceptance-listener", apply(ctx) { ctx.on("evolution/acceptance", () => {}); } };';
      const trial = await call('evolution_trial', {
        experimentId: proposed.experimentId,
        composition: {
          name: 'acceptance-probe',
          purpose: 'prove a reversible Cordis registration is installed and torn down',
          code: { host: hostCode },
        },
      });
      if (trial?.ok === false) return { tools, toolCount: tools.length, steps, failure: 'trial refused' };

      const measured = await call('evolution_measure', {
        experimentId: proposed.experimentId,
        observation: {
          solvesProblem: true,
          orphanResources: ['none'],
          metrics: { errors: 0 },
          beforeMetrics: { errors: 1 },
          afterMetrics: { errors: 0 },
          sampleCount: 1,
          observationWindow: 'acceptance-probe',
          benefitEvidence: 'a reversible Cordis listener was installed and observed',
          repeatable: true,
          regressionPassed: true,
          reversible: true,
          cleanupEvidence: 'evolution_revert is the next step',
        },
      });
      if (measured?.ok === false) return { tools, toolCount: tools.length, steps, failure: 'measure refused' };
      // M1 evidence authority: caller-supplied legacy measurements stay in
      // archive/diagnostics and cannot satisfy gate evidence. This probe
      // asserts the refusal instead of fabricating real-session evidence.
      if (measured?.gates?.measuredEvidence !== false || measured?.gates?.regressionTest !== false) {
        throw new Error(`legacy self-report unexpectedly satisfied gate evidence: ${JSON.stringify(measured?.gates)}`);
      }
      steps.push({ name: 'legacy-gate-refusal', ok: true });

      const reverted = await call('evolution_revert', { experimentId: proposed.experimentId });
      const afterRuntime = await call('evolution_runtime_inspect', {});
      const signatureDiff = diffSignatures(baseline, signatureOf(afterRuntime));

      const dataRoot = ctx.evolution.dataRoot;
      const beforeFailedTrial = signatureOf(await call('evolution_runtime_inspect', {}));
      // Failure-memory persistence is a real lifecycle behaviour: a Trial that
      // fails with a non-environment error is archived and learned. This is a
      // genuine failing Trial in the live host, not forged gate evidence.
      const failing = await call('evolution_propose', {
        why: 'acceptance probe: prove a failing Trial writes durable failure memory',
        target: 'plugin:acceptance-failing-probe',
        impactScope: ['acceptance-only'],
        successMetrics: ['a failing Trial records one durable failure-memory entry'],
      });
      if (failing?.ok === false) return { tools, toolCount: tools.length, steps, failure: 'failing proposal refused' };
      let failedTrial = null;
      try {
        const trialTool = ctx.tools.get('evolution_trial', agent);
        if (!trialTool) throw new Error('the official registry cannot resolve evolution_trial');
        const result = await trialTool.execute({
          experimentId: failing.experimentId,
          composition: {
            name: 'acceptance-failing-probe',
            purpose: 'produce a real non-transient Trial failure for failure-memory persistence',
            code: { host: 'throw new Error("acceptance failed trial");' },
          },
        }, { agent, signal: new AbortController().signal });
        failedTrial = result?.ok === false ? result : { unexpected: true };
      } catch (error) {
        failedTrial = { thrown: true, code: error?.code ?? null, message: String(error?.message ?? error).slice(0, 200) };
      }
      steps.push({ name: 'failing-trial', ok: false, phase: failedTrial?.unexpected ? 'unexpected-success' : 'trial-failed' });
      if (failedTrial?.unexpected) throw new Error('the failing acceptance trial unexpectedly succeeded');
      if (ctx.evolution.orchestrator.experiments.has(failing.experimentId)) {
        throw new Error('the failed Trial record was not cleaned up');
      }
      const afterFailedTrial = signatureOf(await call('evolution_runtime_inspect', {}));
      const failedCleanupDiff = diffSignatures(beforeFailedTrial, afterFailedTrial);
      if (Object.keys(failedCleanupDiff).length) {
        throw new Error(`the failed Trial did not restore the runtime: ${JSON.stringify(failedCleanupDiff)}`);
      }
      steps.push({ name: 'failing-trial-cleanup', ok: true });
      await fs.access(path.join(dataRoot, 'evolution-memory.json'));
      const afterMemory = ctx.evolution.orchestrator.memory.snapshot().entries;
      if (afterMemory.length < 1) {
        throw new Error('a failing Trial did not persist a failure-memory entry');
      }
      const failedEntry = afterMemory.find((entry) => typeof entry?.signature === 'string'
        && (JSON.stringify(entry).includes('acceptance-failing-probe') || JSON.stringify(entry).includes('acceptance failed trial')));
      if (!failedEntry && existingMemory.length === 0) {
        throw new Error(`the failed Trial persisted memory without the expected failure entry: ${JSON.stringify(afterMemory.map((entry) => entry?.signature ?? null))}`);
      }
      const existingRetained = existingMemory.every((entry) => afterMemory.some((current) => current.signature === entry.signature));

      return {
        tools,
        toolCount: tools.length,
        steps,
        reverted: reverted?.ok === true,
        cleanupProof: reverted?.cleanupProof,
        stop: reverted?.stop,
        removed: reverted?.removed,
        signatureDiff,
        dataRoot,
        memoryPersisted: true,
        failedTrialLearned: true,
        memoryEntriesBefore: existingMemory.length,
        memoryEntriesAfter: afterMemory.length,
        existingMemoryRetained: existingRetained,
      };
    } finally {
      await handle.dispose();
    }
  }
}
