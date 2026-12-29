// An unproven autonomous cleanup must not end the evolution loop.
//
// `revert` already accepts `revert-failed` / `trial-cleanup-failed` (PR #16), so an
// owner who asks again finishes a cleanup the disposers temporarily refused. The
// observer never asked again: `observeAutonomous` ran `cleanupAutonomousTrial` once,
// suppressed the hypothesis it had been answering for, and every later Trial was
// refused with `E_EVOLUTION_RUNTIME_BUSY` - the record still owned the runtime and
// its target claim, and nothing in the autonomous path retried it. Observed on this
// fixture before the fix:
//
//   A#2 -> rolled-back-no-improvement, cleanup 'not-recovered'  (undefine threw)
//   B#2 -> experiment-deferred / transient-failure, error names the occupant
//   B#n -> experiment-deferred / transient-retry-cooldown (the transient failure
//          defers the hypothesis instead of suppressing it for the session)
//   env heals -> the cleanup retry reclaims the runtime and a later B observation
//               (after the cooldown) attempts the hypothesis again.
//
// What the fix must not do is retry the *strategy*: `suppressForSession` and the
// durable failure memory still answer the hypothesis, so one unproven cleanup can
// never turn into a second experiment or into a retry on every error event (the
// retry is spaced by `cleanupRecoveryCooldownMs` and released only on proof).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { EvolutionOrchestrator } from '../lib/orchestrator.js';
import { context } from './fixtures/runtime-inspect.mjs';
import { AUTONOMOUS_HOST_VERSIONS, attachVerifiedAutonomousEvidence } from './fixtures/autonomous-task-evidence.mjs';

const improved = {
  solvesProblem: true,
  sideEffects: [],
  orphanResources: [],
  performanceChange: 'decreased',
  errorChange: 'decreased',
  metrics: { errCount: 0 },
  beforeMetrics: { errCount: 1 },
  afterMetrics: { errCount: 0 },
  observationWindow: '1h',
  sampleCount: 2,
  benefitEvidence: 'error count fell from 1 to 0 over the window',
  repeatable: true,
  regressionPassed: true,
  reversible: true,
  cleanupEvidence: 'trial stopped and undefined; runtime fingerprint restored',
};

/**
 * The official dynamic runner, reduced to its documented lifecycle and receipt
 * shapes: `stop` answers `not-running` (or `plugin-missing`) once the run is gone
 * and `undefine` answers `plugin-missing` once the plugin is removed, which is what
 * lets a retry prove recovery instead of reading a refusal as a plain failure.
 */
function runner() {
  return {
    defined: false,
    mounted: false,
    undefineFails: false,
    undefineCalls: 0,
    stopCalls: 0,
    // Set to a deferred to suspend `undefine` inside the `reverting` window, so a test
    // can interleave a concurrent observation with a retry that is in flight.
    undefineGate: null,
    snapshot() { return this.defined ? [{ pluginId: 'recovery-plugin', packages: [] }] : []; },
    define() { this.defined = true; this.mounted = true; return { pluginId: 'recovery-plugin', packageId: 'recovery-package' }; },
    async run() { return { ok: true, status: 'active' }; },
    async stop() {
      this.stopCalls += 1;
      if (!this.defined) return { ok: false, reason: 'plugin-missing', message: 'dynamic plugin "recovery-plugin" does not exist' };
      if (!this.mounted) return { ok: false, reason: 'not-running', message: 'dynamic plugin "recovery-plugin" is not running' };
      this.mounted = false;
      return { ok: true };
    },
    async undefine() {
      this.undefineCalls += 1;
      if (this.undefineGate) await this.undefineGate.promise;
      if (this.undefineFails) throw new Error('undefine transport failed');
      if (!this.defined) return { ok: false, reason: 'plugin-missing', message: 'dynamic plugin "recovery-plugin" does not exist' };
      const wasRunning = this.mounted;
      this.defined = false;
      this.mounted = false;
      return { ok: true, wasRunning };
    },
  };
}

function declaration(variant, measure = async () => improved) {
  return {
    risk: 'low',
    target: `plugin:fix-${variant}`,
    idPrefix: `fix${variant}`,
    composition: { name: `fix-${variant}`, purpose: 'narrow the failing path', code: { host: `return { variant: "${variant}" };` } },
    measure,
  };
}

const failing = async () => { throw new Error('measure exploded'); };

const INPUT = {
  AGENT_ERROR: { type: 'agent/error', code: 'AGENT_ERROR', message: 'provider call failed' },
  TOOL_ERROR: { type: 'tool/error', code: 'TOOL_ERROR', message: 'tool call failed', target: 'tool:x' },
  BUILD_ERROR: { type: 'build/error', code: 'BUILD_ERROR', message: 'build failed', target: 'build:x' },
};

async function session(t, { cooldown = 0, strategies } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-cleanup-recovery-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const ctx = context();
  ctx.logger = { warn() {} };
  const runtime = runner();
  ctx.dynamicCordisRunner = runtime;
  const core = new EvolutionOrchestrator(ctx, {
    presetDir: root,
    startupDrift: false,
    eventBridgePath: path.join(root, 'events.jsonl'),
    eventBridgeKey: 'k'.repeat(32),
    driftStatePath: path.join(root, 'drift.json'),
    memoryPath: path.join(root, 'memory.json'),
    patternThreshold: 2,
    mode: 'autonomous',
    unattended: true,
    cleanupRecoveryCooldownMs: cooldown,
    runtimeVersions: AUTONOMOUS_HOST_VERSIONS,
    autonomousStrategies: strategies ?? {
      AGENT_ERROR: declaration('a', failing),
      TOOL_ERROR: declaration('b'),
      BUILD_ERROR: declaration('c'),
    },
  });
  attachVerifiedAutonomousEvidence(core);
  const exec = { agent: { id: 'recovery-owner' }, signal: new AbortController().signal };
  return {
    root,
    ctx,
    core,
    runtime,
    exec,
    observe: (code, owner = exec) => core.observeAutonomous(INPUT[code], owner),
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function claimFile(core, target) {
  return path.join(core.paths.ownershipDir, `${crypto.createHash('sha256').update(target).digest('hex')}.json`);
}

async function claimExists(core, target) {
  try {
    await fs.stat(claimFile(core, target));
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function autonomousRecords(core) {
  return [...core.experiments.values()].filter((record) => record.autonomous && typeof record.autonomous === 'object');
}

/** The hypothesis A whose measure throws: its Trial is mounted, then cleanup fails. */
async function wedged(t, options = {}) {
  const h = await session(t, options);
  assert.equal((await h.observe('AGENT_ERROR')).phase, 'pattern-observing');
  h.runtime.undefineFails = true;
  const failed = await h.observe('AGENT_ERROR');
  assert.equal(failed.phase, 'rolled-back-no-improvement');
  assert.equal(failed.cleanup.status, 'not-recovered');
  const [record] = autonomousRecords(h.core);
  assert.equal(record.state, 'revert-failed');
  assert.equal(record.targetsAcquired, true);
  assert.equal(h.core.targetOwners.get('plugin:fix-a'), record.id);
  assert.equal(await claimExists(h.core, 'plugin:fix-a'), true);
  return { ...h, record, target: 'plugin:fix-a' };
}

// ---------------------------------------------------------------------------
// The defect: a transient cleanup failure ended the loop
// ---------------------------------------------------------------------------

test('a transient cleanup failure is retried by a later observation and the loop continues', async (t) => {
  const h = await wedged(t);

  // A healthy, unrelated hypothesis arrives while the runtime is still occupied.
  // Its Trial is refused before anything runs, and the refusal names the occupant.
  assert.equal((await h.observe('TOOL_ERROR')).phase, 'pattern-observing');
  const deferred = await h.observe('TOOL_ERROR');
  assert.equal(deferred.phase, 'experiment-deferred');
  assert.equal(deferred.reason, 'transient-failure');
  assert.match(deferred.error, /occupies the runtime/);
  assert.match(deferred.error, /retry evolution_revert/);
  assert.equal(deferred.cleanupRecovery.status, 'unproven', 'this event retried the cleanup and could not prove it');
  assert.equal(deferred.cleanupRecovery.experimentId, h.record.id);
  assert.equal(h.record.state, 'revert-failed', 'an unproven retry changes nothing about the record');
  assert.equal(h.core.targetOwners.get(h.target), h.record.id);
  assert.equal(await claimExists(h.core, h.target), true);

  // The disposer transport recovers. The next observation retries the same cleanup
  // - the same disposers and the same baseline - and that proof releases the runtime.
  h.runtime.undefineFails = false;
  const recovered = await h.observe('TOOL_ERROR');
  assert.equal(recovered.cleanupRecovery.status, 'recovered');
  assert.equal(recovered.cleanupRecovery.cleanup.phase, 'reverted');
  assert.equal(h.record.state, 'reverted');
  assert.equal(h.record.targetsAcquired, false);
  assert.equal(h.core.targetOwners.get(h.target), undefined);
  assert.equal(await claimExists(h.core, h.target), false);

  // The refusal above was a transient environment failure, so this hypothesis is
  // deferred for `transientRetryCooldownMs` (this fixture keeps the 30 s default)
  // rather than suppressed for the session; the runtime is free again, so the next
  // hypothesis runs and the loop continues either way.
  assert.equal(recovered.phase, 'experiment-deferred');
  assert.equal(recovered.reason, 'transient-retry-cooldown');
  assert.ok(recovered.retryAfterMs > 0);

  assert.equal((await h.observe('BUILD_ERROR')).phase, 'pattern-observing');
  const ran = await h.observe('BUILD_ERROR');
  assert.equal(ran.phase, 'candidate-awaiting-confirmation');
  assert.equal(h.core.experiments.get(ran.experimentId).state, 'measured');
  assert.equal(h.core.targetOwners.get('plugin:fix-c'), ran.experimentId);

  // The recovery never re-ran the failed strategy: its hypothesis still owns
  // exactly one record, and that record is the reverted one.
  const aRecords = autonomousRecords(h.core).filter((record) => record.autonomous.patternKey === h.record.autonomous.patternKey);
  assert.equal(aRecords.length, 1);
  assert.equal(aRecords[0].id, h.record.id);
  assert.equal(aRecords[0].state, 'reverted');
});

test('a recovered cleanup lets the same hypothesis run when it was never attempted', async (t) => {
  const h = await wedged(t);
  // Nothing has been attempted for `TOOL_ERROR` yet when the disposer transport
  // recovers, so the retry inside that observation frees the runtime and the Trial
  // proceeds in the same event.
  h.runtime.undefineFails = false;
  assert.equal((await h.observe('TOOL_ERROR')).phase, 'pattern-observing', 'the window is below the threshold, so nothing runs yet');
  const ran = await h.observe('TOOL_ERROR');
  assert.equal(ran.phase, 'candidate-awaiting-confirmation');
  // The same event reclaimed the runtime before it started its own Trial, which is
  // why that Trial could claim its target at all.
  assert.equal(h.record.state, 'reverted');
  assert.equal(await claimExists(h.core, 'plugin:fix-a'), false);
  assert.equal(h.core.targetOwners.get('plugin:fix-a'), undefined);
  assert.equal(h.core.targetOwners.get('plugin:fix-b'), ran.experimentId);
});

// ---------------------------------------------------------------------------
// Persistent failure: safe refusal, one attempt per observation, no loop
// ---------------------------------------------------------------------------

test('a cleanup that keeps failing keeps every claim and is retried once per observation', async (t) => {
  const h = await wedged(t);
  const callsAfterTrial = h.runtime.undefineCalls;

  assert.equal((await h.observe('TOOL_ERROR')).phase, 'pattern-observing');
  const second = await h.observe('TOOL_ERROR');
  assert.equal(second.phase, 'experiment-deferred');
  assert.equal(second.cleanupRecovery.status, 'unproven');
  assert.equal(second.cleanupRecovery.attempts, 1);
  assert.equal(h.runtime.undefineCalls, callsAfterTrial + 1, 'exactly one retry, not a loop');

  // A suppressed hypothesis still drives the retry: that is what returns the
  // runtime to a later one, and it is why the suppression cannot hide the defect.
  const suppressed = await h.observe('AGENT_ERROR');
  assert.equal(suppressed.phase, 'suppressed');
  assert.equal(suppressed.cleanupRecovery.status, 'unproven');
  assert.equal(suppressed.cleanupRecovery.attempts, 2);
  assert.equal(h.runtime.undefineCalls, callsAfterTrial + 2, 'one attempt per observation');

  assert.equal(h.record.state, 'revert-failed');
  assert.equal(h.core.targetOwners.get(h.target), h.record.id);
  assert.equal(await claimExists(h.core, h.target), true);
  assert.equal(h.core.experiments.size, 1, 'no second experiment was created');
});

test('the retry is spaced by the cooldown instead of running on every error event', async (t) => {
  const h = await wedged(t, { cooldown: 60_000 });
  const callsAfterTrial = h.runtime.undefineCalls;

  assert.equal((await h.observe('TOOL_ERROR')).phase, 'pattern-observing');
  const first = await h.observe('TOOL_ERROR');
  assert.equal(first.cleanupRecovery.status, 'unproven');
  assert.equal(h.runtime.undefineCalls, callsAfterTrial + 1);
  assert.equal(first.cleanupRecovery.next, 'retry evolution_revert to finish disposing it');

  // The refusal above deferred this hypothesis, and every later event inside the
  // cooldown still reports the wait while touching nothing: the cooldown is what
  // keeps a persistent failure from being retried per error event.
  for (let event = 0; event < 2; event += 1) {
    const cooled = await h.observe('TOOL_ERROR');
    assert.equal(cooled.phase, 'experiment-deferred');
    assert.equal(cooled.reason, 'transient-retry-cooldown');
    assert.equal(cooled.cleanupRecovery.status, 'cooling-down');
    assert.equal(cooled.cleanupRecovery.attempts, 1, 'the cooldown reports the attempt already made');
    assert.equal(h.runtime.undefineCalls, callsAfterTrial + 1, 'no retry inside the cooldown');
  }
  assert.equal(h.core.targetOwners.get(h.target), h.record.id);
  assert.equal(await claimExists(h.core, h.target), true);
});

test('a concurrent observation does not drop the cooldown of a retry that is in flight', async (t) => {
  const h = await wedged(t, { cooldown: 60_000 });
  const callsAfterTrial = h.runtime.undefineCalls;

  // The next retry suspends inside `undefine`: `revert` has already moved the record
  // to `reverting`, which is not a retryable cleanup state.
  const gate = deferred();
  h.runtime.undefineFails = true;
  h.runtime.undefineGate = gate;
  assert.equal((await h.observe('TOOL_ERROR')).phase, 'pattern-observing');
  const retry = h.observe('TOOL_ERROR');
  await waitFor(() => h.record.state === 'reverting', 'the retry to reach the disposer');

  // A concurrent observation of another (already spent) hypothesis reaches the
  // recovery step while that retry is in flight. It must not erase the timestamp the
  // retry is spacing: without it the next observation after a failed retry would run
  // the disposers again immediately.
  const concurrent = await h.observe('AGENT_ERROR');
  assert.equal(concurrent.phase, 'suppressed');
  assert.equal(h.core.cleanupRecoveryAttempts.has(h.record.id), true, 'the in-flight retry keeps its timestamp');

  h.runtime.undefineGate = null;
  gate.resolve();
  const failed = await retry;
  assert.equal(failed.cleanupRecovery.status, 'unproven');
  assert.equal(h.record.state, 'revert-failed');
  assert.equal(h.core.cleanupRecoveryAttempts.get(h.record.id).attempts, 1);
  assert.equal(h.runtime.undefineCalls, callsAfterTrial + 1, 'one disposer run for the retry');

  // The retry failed inside the cooldown, so the cooldown still applies.
  const cooled = await h.observe('AGENT_ERROR');
  assert.equal(cooled.cleanupRecovery.status, 'cooling-down');
  assert.equal(h.runtime.undefineCalls, callsAfterTrial + 1, 'no second disposer run inside the cooldown');
  assert.equal(h.record.state, 'revert-failed');
  assert.equal(await claimExists(h.core, h.target), true);
});

// ---------------------------------------------------------------------------
// Drift and ownership: the retry may not release what it cannot prove
// ---------------------------------------------------------------------------

test('a persistent drift keeps the runtime and the claim, and a later retry finishes once it is gone', async (t) => {
  const drift = { name: 'unrelated-change', fibers: [{ name: 'unrelated-change', uid: 'drift', state: 'active', getEffects: () => [] }] };
  const h = await session(t, {
    strategies: {
      AGENT_ERROR: declaration('a', async () => {
        // The disposers succeed, but the runtime no longer matches the baseline
        // captured before the Trial: recovery is not proven.
        h.ctx.registry.values = () => [drift];
        throw new Error('measure exploded');
      }),
      TOOL_ERROR: declaration('b'),
      BUILD_ERROR: declaration('c'),
    },
  });
  await h.observe('AGENT_ERROR');
  const failed = await h.observe('AGENT_ERROR');
  assert.equal(failed.cleanup.status, 'not-recovered');
  const [record] = autonomousRecords(h.core);
  assert.equal(record.cleanupProof.signatureRecovered, false);
  assert.equal(record.cleanupProof.stopOk, true);
  assert.equal(record.cleanupProof.removedOk, true);

  // The disposers are healthy now, so only the drift can keep the retry unproven.
  h.runtime.undefineFails = false;
  assert.equal((await h.observe('TOOL_ERROR')).phase, 'pattern-observing');
  const retried = await h.observe('TOOL_ERROR');
  assert.equal(retried.phase, 'experiment-deferred');
  assert.equal(retried.cleanupRecovery.status, 'unproven');
  assert.equal(record.state, 'revert-failed');
  assert.equal(h.core.targetOwners.get('plugin:fix-a'), record.id, 'drift keeps the claim');
  assert.equal(await claimExists(h.core, 'plugin:fix-a'), true);

  // Once the host change is gone the same retry proves recovery against the same
  // baseline, and the next hypothesis can run.
  h.ctx.registry.values = () => [];
  const recovered = await h.observe('TOOL_ERROR');
  assert.equal(recovered.cleanupRecovery.status, 'recovered');
  assert.equal(record.state, 'reverted');
  assert.equal(await claimExists(h.core, 'plugin:fix-a'), false);
  const ran = await h.observe('BUILD_ERROR');
  assert.equal(ran.phase, 'pattern-observing');
  assert.equal((await h.observe('BUILD_ERROR')).phase, 'candidate-awaiting-confirmation');
});

test('a record this session does not own is refused, not disposed of', async (t) => {
  const h = await wedged(t);
  assert.equal((await h.observe('TOOL_ERROR')).phase, 'pattern-observing');
  h.runtime.undefineFails = false;
  const other = { agent: { id: 'another-owner' }, signal: new AbortController().signal };

  const refused = await h.observe('TOOL_ERROR', other);
  assert.equal(refused.phase, 'experiment-deferred');
  assert.equal(refused.cleanupRecovery.status, 'unproven');
  assert.equal(refused.cleanupRecovery.cleanup.status, 'failed', 'the ownership check refused the retry');
  assert.equal(h.record.state, 'revert-failed');
  assert.equal(h.core.targetOwners.get(h.target), h.record.id, 'nothing was released');
  assert.equal(await claimExists(h.core, h.target), true);

  // The owner's own later observation still finishes the cleanup.
  const recovered = await h.observe('TOOL_ERROR');
  assert.equal(recovered.cleanupRecovery.status, 'recovered');
  assert.equal(h.record.state, 'reverted');
  assert.equal(await claimExists(h.core, h.target), false);
});

test('a measured candidate awaiting its owner is not treated as an unproven cleanup', async (t) => {
  const h = await session(t, {
    strategies: { AGENT_ERROR: declaration('a'), TOOL_ERROR: declaration('b'), BUILD_ERROR: declaration('c') },
  });
  await h.observe('AGENT_ERROR');
  const pending = await h.observe('AGENT_ERROR');
  assert.equal(pending.phase, 'candidate-awaiting-confirmation');
  const record = h.core.experiments.get(pending.experimentId);

  // A `measured` record occupies the runtime on purpose: it is waiting for the
  // owner's promotion decision, so the observer may not dispose of it (that would
  // discard the only evidence for a strategy that passed every gate).
  h.runtime.undefineFails = true;
  assert.equal((await h.observe('TOOL_ERROR')).phase, 'pattern-observing');
  const blocked = await h.observe('TOOL_ERROR');
  assert.equal(blocked.phase, 'experiment-deferred');
  assert.equal(blocked.cleanupRecovery, undefined, 'no cleanup retry was attempted');
  assert.equal(h.runtime.undefineCalls, 0);
  assert.equal(record.state, 'measured');
  assert.equal(h.core.targetOwners.get('plugin:fix-a'), record.id);
});

// 2026-11-24 reliability round: explicit proposals keep a full inspect()
// baseline each, so an unattended call loop must not grow the experiment map
// without bound.
test('explicit proposals are bounded without dropping the newest record', async (t) => {
  const h = await session(t);
  let last = null;
  for (let index = 0; index < 205; index += 1) {
    last = h.core.propose({
      why: `proposal ${index}`, target: 'tool:read', impactScope: ['runtime'], successMetrics: ['failure rate decreases'],
    }, h.exec);
  }
  assert.ok(last?.experimentId);
  assert.ok(h.core.experiments.size <= 200, `unbounded proposals: ${h.core.experiments.size}`);
  assert.equal(h.core.experiments.get(last.experimentId)?.state, 'proposed');
});

// A `reverted` record whose post-cleanup claim release lost a cross-process
// lock race used to report `recovered` and skip the release retry forever.
test('a reverted record with a residual claim retries the release before reporting recovered', async (t) => {
  const h = await session(t);
  const proposed = h.core.propose({
    why: 'seed', target: 'tool:read', impactScope: ['runtime'], successMetrics: ['failure rate decreases'],
  }, h.exec);
  const record = h.core.experiments.get(proposed.experimentId);
  record.state = 'reverted';
  record.targetsAcquired = true;
  record.autonomous = { patternKey: 'p:1', strategyFingerprint: 's:1', idPrefix: 'x' };
  let attempts = 0;
  h.core.releaseTargets = (target) => {
    attempts += 1;
    if (attempts === 1) return;
    target.targetsAcquired = false;
  };
  const first = await h.core.cleanupAutonomousTrial(record.id, h.exec);
  assert.equal(first.status, 'not-recovered');
  assert.equal(record.targetsAcquired, true);
  const second = await h.core.cleanupAutonomousTrial(record.id, h.exec);
  assert.equal(second.status, 'recovered');
  assert.equal(record.targetsAcquired, false);
  assert.equal(attempts, 2);
});

test('an autonomous proposal does not consume the explicit proposal quota', async (t) => {
  const h = await session(t);
  for (let index = 0; index < 200; index += 1) {
    h.core.propose({ why: `explicit ${index}`, target: 'tool:read', impactScope: ['runtime'], successMetrics: ['failure rate decreases'] }, h.exec);
  }
  const internal = h.core.propose({ why: 'observer', target: 'tool:read', impactScope: ['runtime'], successMetrics: ['failure rate decreases'] }, h.exec, { internal: true });
  assert.equal(h.core.experiments.size, 201);
  assert.equal(h.core.experiments.get(internal.experimentId)?.proposalSource, 'autonomous');
  const explicit = [...h.core.experiments.values()].filter((record) => record.proposalSource === 'explicit');
  assert.equal(explicit.length, 200);
});

test('a residual claim keeps its recovery cooldown and reports an actionable next step', async (t) => {
  const h = await session(t, { cooldown: 30_000 });
  const proposed = h.core.propose({ why: 'seed', target: 'tool:read', impactScope: ['runtime'], successMetrics: ['failure rate decreases'] }, h.exec);
  const record = h.core.experiments.get(proposed.experimentId);
  record.state = 'reverted';
  record.targetsAcquired = true;
  record.autonomous = { patternKey: 'p:2', strategyFingerprint: 's:2', idPrefix: 'x' };
  h.core.releaseTargets = () => {}; // the claim stays held
  const first = await h.core.recoverAutonomousOccupancy(h.exec);
  assert.equal(first.status, 'unproven');
  assert.equal(first.attempts, 1);
  assert.match(first.next, /later observation/);
  assert.match(first.next, /cannot release a claim on a terminal record/);
  const second = await h.core.recoverAutonomousOccupancy(h.exec);
  assert.equal(second.status, 'cooling-down');
  assert.equal(second.attempts, 1);
});
