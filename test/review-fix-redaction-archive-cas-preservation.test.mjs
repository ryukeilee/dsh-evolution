// Review blocker 3 (P2): the promotion commit correctly refused to overwrite an
// external edit of its own archive and preserved the journal as
// `rollback-failed` — and then `promote()`'s failure path called
// `archiveTerminal()`, which wrote that same `exp-*.md` and destroyed the edit.
// A preserved journal owns its target files, so the terminal failure record goes
// to a sidecar and the archive keeps its bytes (AGENTS.md invariant 2).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { EvolutionOrchestrator, recoverInterruptedPromotion } from '../lib/orchestrator.js';
import {
  scratchRoot, promotionPaths, unitPromotionRuntime, orchestratorContext, execFor, readJournal, exists,
  HOST_CODE, TEST_RUNTIME_VERSIONS, withTaskEvidence,
} from './orchestrator-durability-fixtures.mjs';

const OBSERVATION = {
  solvesProblem: true,
  errorChange: 'decreased',
  metrics: { errors: 0 },
  beforeMetrics: { errors: 1 },
  afterMetrics: { errors: 0 },
  observationWindow: '1h',
  sampleCount: 2,
  benefitEvidence: 'measured',
  repeatable: true,
  regressionPassed: true,
  reversible: true,
  cleanupEvidence: 'clean',
  // The noOrphans gate now requires an explicit declaration; these fixtures
  // describe a measurement whose caller proved there are none.
  orphanResources: [],
};

function runner() {
  let installed = false;
  return {
    snapshot: () => (installed ? [{ pluginId: 'review-plugin', packages: [] }] : []),
    define: () => { installed = true; return { pluginId: 'review-plugin', packageId: 'review-package' }; },
    run: async () => ({ ok: true, status: 'active' }),
    stop: async () => { installed = false; return { ok: true }; },
    undefine: async () => ({ ok: true }),
    inspectPackage: () => ({ code: { host: HOST_CODE } }),
  };
}

async function measuredFixture(t, name, observation = OBSERVATION, { verified = true } = {}) {
  const root = await scratchRoot(name);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  paths.promotionRuntime = unitPromotionRuntime();
  await fs.writeFile(paths.compositionPath, '[]\n');
  const ctx = orchestratorContext([]);
  ctx.dynamicCordisRunner = runner();
  const core = new EvolutionOrchestrator(ctx, {
    ...paths,
    startupDrift: false,
    runtimeVersions: TEST_RUNTIME_VERSIONS,
    driftStatePath: path.join(root, 'drift.json'),
    memoryPath: path.join(root, 'memory.json'),
  });
  const exec = execFor('review-owner');
  const proposal = core.propose({ why: 'review-cas', target: 'plugin:review', impactScope: ['test'], successMetrics: ['errors'] }, exec);
  await core.trial({ experimentId: proposal.experimentId, composition: { name: 'r', purpose: 'r', code: { host: HOST_CODE } } }, exec);
  const measuredObservation = verified ? withTaskEvidence(core, proposal.experimentId, observation) : observation;
  core.measure({ experimentId: proposal.experimentId, observation: measuredObservation }, exec);
  const archive = path.join(paths.archiveDir, `${proposal.experimentId}.md`);
  await fs.mkdir(paths.archiveDir, { recursive: true });
  return { root, paths, core, exec, experimentId: proposal.experimentId, archive };
}

/** Edit the experiment archive inside the commit window, after the prepare digests. */
test('a CAS conflict that preserves the journal leaves the externally edited archive byte-identical', async (t) => {
  const { paths, core, exec, experimentId, archive } = await measuredFixture(t, 'review-cas-preserved');
  const baseline = 'PREPARE BASELINE\n';
  await fs.writeFile(archive, baseline);
  const external = 'EXTERNAL EDIT MUST SURVIVE\n';

  const originalWriteFile = fs.writeFile;
  let injected = false;
  fs.writeFile = async function injectedWriteFile(file, ...rest) {
    if (!injected && String(file).startsWith(paths.pluginRoot) && String(file).endsWith('.tmp')) {
      injected = true;
      await originalWriteFile.call(this, archive, external);
    }
    return originalWriteFile.call(this, file, ...rest);
  };
  let error;
  try {
    await core.promote({ experimentId, confirmation: true }, exec);
  } catch (caught) {
    error = caught;
  } finally {
    fs.writeFile = originalWriteFile;
  }

  assert.ok(error, 'the promotion was refused');
  assert.equal(error.promotionCommitFailed, true, 'the refusal carries the terminal commit-failure marker');
  assert.equal(error.promotionPhase, 'promotion-failed');
  assert.equal(error.promotionRuntimeRecovered, false, 'a failed rollback leaves runtime recovery unproven');
  assert.equal(error.promotionRollbackFailed, true, 'the refusal carries the rollback-failed marker');
  assert.equal(injected, true, 'the concurrent edit happened inside the commit window');
  assert.match(error.message, /rollback failed/, 'the refusal still reports the preserved journal');
  assert.equal(await fs.readFile(archive, 'utf8'), external, 'the external edit is preserved byte for byte');
  assert.notEqual(await fs.readFile(archive, 'utf8'), baseline, 'the archive was not restored over the edit either');
  assert.equal((await readJournal(paths)).phase, 'rollback-failed', 'the journal stays preserved');

  // The failure is not silently dropped: it moves to an independent sidecar next
  // to the archive it must not touch.
  const evidenceFile = path.join(paths.archiveDir, `${experimentId}.failure.json`);
  assert.equal(await exists(evidenceFile), true, `the failure evidence exists at ${evidenceFile}`);
  const evidence = JSON.parse(await fs.readFile(evidenceFile, 'utf8'));
  assert.equal(evidence.experimentId, experimentId);
  assert.equal(evidence.preservedArchive, archive);
  assert.equal(evidence.promotionJournal.preserved, true);
  assert.equal(evidence.promotionJournal.phase, 'rollback-failed');
  assert.equal(evidence.promotionJournal.stateDir, paths.promotionStateDir);
  assert.equal(evidence.promotionJournal.failures.length > 0, true, 'the rollback failure is recorded');
  assert.equal(evidence.failure.failurePhase, 'promotion-commit');
  assert.equal(evidence.failure.rollbackResult.ok, false);
  assert.equal(evidence.failure.rollbackResult.status, 'rollback-failed');
  assert.equal(evidence.failure.errorCategory.length > 0, true, 'the failure keeps a classification');
  assert.match(evidence.failure.errorDigest, /^sha256:[0-9a-f]{16}$/, 'the failure keeps an irreversible digest');
  assert.match(evidence.failure.errorSummary, /rollback failed|journal preserved/, 'the failure keeps a readable summary');

  // The failure remains visible on the event bridge without becoming a strategy
  // verdict: a preserved rollback is an environment outcome, not learned failure.
  const bridge = await fs.readFile(paths.eventBridgePath, 'utf8');
  assert.match(bridge, /"eventType":"experiment-rejected"/);
  assert.doesNotMatch(bridge, /"eventType":"failure-learned"/);
  assert.equal(core.experiments.get(experimentId).failureEvidencePath, evidenceFile);
});

/** Commit with one external archive edit in the window after prepare. */
async function promoteWithExternalArchiveEdit(paths, core, exec, experimentId, archive, external) {
  const originalWriteFile = fs.writeFile;
  let injected = false;
  fs.writeFile = async function injectedWriteFile(file, ...rest) {
    if (!injected && String(file).startsWith(paths.pluginRoot) && String(file).endsWith('.tmp')) {
      injected = true;
      await originalWriteFile.call(this, archive, external);
    }
    return originalWriteFile.call(this, file, ...rest);
  };
  let error;
  try {
    await core.promote({ experimentId, confirmation: true }, exec);
  } catch (caught) {
    error = caught;
  } finally {
    fs.writeFile = originalWriteFile;
  }
  assert.ok(error, 'the promotion was refused');
  assert.equal(injected, true, 'the concurrent edit happened inside the commit window');
  return error;
}

test('a rollback-failed promotion keeps the target claim and learns no strategy failure', async (t) => {
  const { paths, core, exec, experimentId, archive } = await measuredFixture(t, 'spec1-rollback-failed-claim');
  const baseline = 'PREPARE BASELINE\n';
  await fs.writeFile(archive, baseline);
  const external = 'EXTERNAL EDIT MUST SURVIVE\n';
  const record = core.experiments.get(experimentId);
  const target = record.targets[0];
  const journalFile = path.join(paths.promotionStateDir, 'journal.json');
  const evidenceSnapshotFile = path.join(paths.archiveDir, `${experimentId}.evidence.json`);
  const readOptional = (file) => fs.readFile(file, 'utf8').catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw error;
  });
  const memoryBefore = await readOptional(core.paths.memoryPath);
  const memoryEntriesBefore = core.memory.snapshot().entries.length;

  // Capture the preserved transaction files right before the failure path
  // writes its terminal evidence, so an overwrite by that path is observable.
  let preservedBefore = null;
  const originalArchiveTerminal = core.archiveTerminal;
  core.archiveTerminal = async (...args) => {
    preservedBefore = {
      journal: await fs.readFile(journalFile),
      evidenceSnapshot: await fs.readFile(evidenceSnapshotFile),
    };
    return originalArchiveTerminal.apply(core, args);
  };

  const error = await promoteWithExternalArchiveEdit(paths, core, exec, experimentId, archive, external);
  assert.equal(error.promotionCommitFailed, true);
  assert.equal(error.promotionRollbackFailed, true);
  assert.equal(error.promotionRuntimeRecovered, false);
  assert.equal(record.state, 'promotion-failed');
  assert.equal(record.targetsAcquired, true, 'the unresolved rollback keeps the target claim');
  assert.equal(record.promotionRollbackFailed, true);
  assert.equal(await fs.readFile(archive, 'utf8'), external, 'the external edit is preserved');

  // The preserved journal, evidence snapshot and failure sidecar all exist and
  // the failure path did not overwrite the first two.
  assert.equal((await readJournal(paths)).phase, 'rollback-failed');
  const failureSidecar = path.join(paths.archiveDir, `${experimentId}.failure.json`);
  assert.equal(await exists(failureSidecar), true);
  assert.ok(preservedBefore, 'the failure archive step ran after the preserved rollback');
  assert.deepEqual(await fs.readFile(journalFile), preservedBefore.journal, 'the journal bytes are unchanged');
  assert.deepEqual(await fs.readFile(evidenceSnapshotFile), preservedBefore.evidenceSnapshot, 'the evidence snapshot is unchanged');

  // The target claim remains in memory and on disk with its owner.
  assert.equal(core.targetOwners.get(target), experimentId);
  const ownershipDir = core.paths.ownershipDir;
  const ownershipEntries = (await fs.readdir(ownershipDir).catch((error) => {
    if (error?.code === 'ENOENT') return [];
    throw error;
  })).filter((name) => name.endsWith('.json'));
  assert.equal(ownershipEntries.length, 1, 'the ownership claim file is retained');
  const claimFile = path.join(ownershipDir, ownershipEntries[0]);
  const claimBytes = await fs.readFile(claimFile, 'utf8');
  const claim = JSON.parse(claimBytes);
  assert.equal(claim.target, target);
  assert.equal(claim.experimentId, experimentId);
  assert.equal(claim.ownerId, 'review-owner');

  // An unproven rollback is an environment outcome: no local failure-memory
  // entry and no failure-learned event, and the rejected event carries no
  // failure fingerprint that the domain could turn into a dontRepeat outcome.
  assert.equal(core.memory.snapshot().entries.length, memoryEntriesBefore);
  assert.equal(await readOptional(core.paths.memoryPath), memoryBefore);
  const bridgeLines = (await fs.readFile(paths.eventBridgePath, 'utf8')).trim().split('\n');
  const events = bridgeLines.map((line) => JSON.parse(line).event);
  assert.equal(events.some((event) => event.eventType === 'failure-learned'), false);
  const rejected = events.find((event) => event.eventType === 'experiment-rejected');
  assert.ok(rejected, 'the refusal is still observable');
  assert.equal(rejected.failureFingerprint, null);
  assert.equal(rejected.failure.failurePhase, 'promotion-commit');

  // A new Trial on the same target cannot capture a new baseline while the
  // unresolved rollback owns its claim, and the claim itself is untouched.
  const next = core.propose({ why: 'parallel hypothesis after failed rollback', target, impactScope: ['test'], successMetrics: ['errors'] }, exec);
  await assert.rejects(
    core.trial({ experimentId: next.experimentId, composition: { name: 'r2', purpose: 'r2', code: { host: HOST_CODE } } }, exec),
    (caught) => {
      assert.equal(caught?.code, 'E_EVOLUTION_RUNTIME_BUSY');
      assert.match(caught.message, /another experiment occupies the runtime/);
      assert.match(caught.message, /promotion rollback failed/);
      assert.ok(caught.message.includes(journalFile), 'the diagnostic names the preserved journal path');
      assert.doesNotMatch(caught.message, /revert or promote it/);
      assert.doesNotMatch(caught.message, /evolution_revert|evolution_promote/);
      return true;
    },
  );
  assert.equal(core.experiments.get(next.experimentId).state, 'proposed');
  assert.equal(record.targetsAcquired, true);
  assert.equal(await fs.readFile(claimFile, 'utf8'), claimBytes, 'the claim bytes are unchanged');
});

test('a promotion commit failure with a proved rollback still releases the claim for a new Trial', async (t) => {
  const { paths, core, exec, experimentId } = await measuredFixture(t, 'spec1-rollback-proved');
  const record = core.experiments.get(experimentId);
  const target = record.targets[0];
  // Fail the commit after the journal and targets are written, while every
  // rollback step (restore backups, remove the plugin path, refresh) succeeds.
  paths.promotionRuntime.verify = async () => { throw new Error('synthetic include verification failure'); };

  let error;
  try {
    await core.promote({ experimentId, confirmation: true }, exec);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'the promotion was refused');
  assert.equal(error.promotionCommitFailed, true);
  assert.equal(error.promotionRollbackFailed, undefined);
  assert.equal(error.promotionRuntimeRecovered, true);
  assert.equal(record.state, 'promotion-failed');
  assert.equal(record.promotionRollbackFailed, undefined);
  assert.equal(record.targetsAcquired, false, 'a proved rollback releases the target claim');
  assert.equal(await exists(paths.promotionStateDir), false, 'the journal was removed after the rollback');
  assert.equal(core.targetOwners.get(target), undefined);
  const ownershipDir = core.paths.ownershipDir;
  const ownershipEntries = (await fs.readdir(ownershipDir).catch(() => [])).filter((name) => name.endsWith('.json'));
  assert.equal(ownershipEntries.length, 0, 'no target claim remains on disk');

  const next = core.propose({ why: 'after a proved rollback', target, impactScope: ['test'], successMetrics: ['errors'] }, exec);
  const trialed = await core.trial({ experimentId: next.experimentId, composition: { name: 'r2', purpose: 'r2', code: { host: HOST_CODE } } }, exec);
  assert.equal(trialed.phase, 'trial');
  assert.equal(core.targetOwners.get(target), next.experimentId);
});

test('a promotion sidecar write failure rolls back the journal so the failure archive stays recoverable', async (t) => {
  const { paths, core, exec, experimentId, archive } = await measuredFixture(t, 'spec1-sidecar-failure');
  const baseline = 'PREPARE BASELINE\n';
  await fs.writeFile(archive, baseline);
  const sidecar = path.join(paths.archiveDir, `${experimentId}.evidence.json`);
  const originalRename = fs.rename;
  let injected = false;
  fs.rename = async function failingRename(from, to) {
    if (!injected && String(to) === sidecar) {
      injected = true;
      await originalRename.call(this, from, to);
      throw new Error('synthetic evidence sidecar write failure');
    }
    return originalRename.call(this, from, to);
  };
  let error;
  try {
    await core.promote({ experimentId, confirmation: true }, exec);
  } catch (caught) {
    error = caught;
  } finally {
    fs.rename = originalRename;
  }
  assert.ok(error, 'the promotion was refused');
  assert.equal(injected, true, 'the sidecar write failed inside the promotion transaction');
  assert.match(error.message, /synthetic evidence sidecar write failure/);
  assert.equal(error.promotionCommitFailed, true);
  assert.equal(error.promotionRollbackFailed, undefined);
  assert.equal(error.promotionRuntimeRecovered, true);
  const record = core.experiments.get(experimentId);
  assert.equal(record.state, 'promotion-failed');
  assert.equal(record.targetsAcquired, false, 'a proved rollback releases the target claim');
  assert.equal(await exists(paths.promotionStateDir), false, 'no prepared journal remains');
  assert.equal(await exists(sidecar), false, 'the failed sidecar write was cleaned up');
  const failureArchive = await fs.readFile(archive, 'utf8');
  assert.match(failureArchive, /- state: promotion-failed/);
  assert.match(failureArchive, /- terminal reason: promotion-failed/);
  assert.equal(await exists(path.join(paths.archiveDir, `${experimentId}.failure.json`)), false,
    'the ordinary failure archive is written when no journal remains');
  assert.deepEqual(await recoverInterruptedPromotion(paths), { recovered: false, status: 'none' });

  // The failure did not wedge promotion: the same target can be measured and promoted again.
  const next = core.propose({ why: 'retry after sidecar failure', target: 'plugin:review', impactScope: ['test'], successMetrics: ['errors'] }, exec);
  await core.trial({ experimentId: next.experimentId, composition: { name: 'r2', purpose: 'r2', code: { host: HOST_CODE } } }, exec);
  core.measure({ experimentId: next.experimentId, observation: withTaskEvidence(core, next.experimentId, OBSERVATION) }, exec);
  const durable = await core.promote({ experimentId: next.experimentId, confirmation: true }, exec);
  assert.equal(durable.ok, true, 'the next promotion succeeds');
});

test('a preserved journal without a rollback-failed marker still routes the failure to a sidecar', async (t) => {
  const { paths, core, exec, experimentId, archive } = await measuredFixture(t, 'spec1-residual-journal');
  const baseline = 'RESTORED BASELINE\n';
  await fs.writeFile(archive, baseline);
  paths.promotionRuntime.verify = async () => { throw new Error('synthetic include verification failure'); };
  const originalRename = fs.rename;
  let injected = false;
  fs.rename = async function failingRename(from, to) {
    if (!injected && String(from) === paths.promotionStateDir) {
      injected = true;
      throw new Error('synthetic state directory cleanup failure');
    }
    return originalRename.call(this, from, to);
  };
  let error;
  try {
    await core.promote({ experimentId, confirmation: true }, exec);
  } catch (caught) {
    error = caught;
  } finally {
    fs.rename = originalRename;
  }
  assert.ok(error, 'the promotion was refused');
  assert.equal(injected, true);
  assert.match(error.message, /synthetic state directory cleanup failure/);
  assert.equal(await exists(path.join(paths.promotionStateDir, 'journal.json')), true, 'the journal state directory remained');
  assert.equal(await fs.readFile(archive, 'utf8'), baseline,
    'the journal-owned archive is not overwritten by the terminal failure record');
  const failureSidecar = path.join(paths.archiveDir, `${experimentId}.failure.json`);
  assert.equal(await exists(failureSidecar), true, 'the failure record moved to a sidecar');
  const evidence = JSON.parse(await fs.readFile(failureSidecar, 'utf8'));
  assert.equal(evidence.promotionJournal.preserved, true);
  assert.equal(evidence.promotionJournal.phase, 'committing');

  // Recovery still rolls back against the untouched archive and removes the journal.
  const recovered = await recoverInterruptedPromotion(paths);
  assert.equal(recovered.status, 'rolled-back');
  assert.equal(await exists(paths.promotionStateDir), false);
});

test('the normal promotion commit still writes its archive and no failure sidecar', async (t) => {
  const { paths, core, exec, experimentId, archive } = await measuredFixture(t, 'review-cas-clean');
  await fs.writeFile(archive, 'STALE CONTENT FROM AN EARLIER RUN\n');

  const durable = await core.promote({ experimentId, confirmation: true }, exec);
  assert.equal(durable.ok, true, 'the clean promotion succeeds');

  const written = await fs.readFile(archive, 'utf8');
  assert.equal(written.includes('STALE CONTENT FROM AN EARLIER RUN'), false, 'the commit still replaces the archive it plans');
  assert.match(written, new RegExp(`^# Evolution experiment ${experimentId}$`, 'm'));
  assert.match(written, /^- state: canary-observing$/m);
  assert.match(written, /^- durable plugin: dsh-evolution-promoted-[0-9a-f]{12}$/m);
  assert.match(written, /^- source sha256: [0-9a-f]{64}$/m);
  assert.match(written, /^- proof: \{"status":"recovered"/m);
  assert.match(written, /^## Runtime recovery$/m);
  assert.match(written, /^## Observation$/m);
  assert.equal(written.endsWith('\n'), true, 'the archive keeps its trailing newline');
  assert.equal(await exists(path.join(paths.archiveDir, `${experimentId}.failure.json`)), false, 'a successful promotion writes no failure sidecar');
  assert.equal(durable.nextSession.archivePath, archive);
});


test('normalized metrics with unobserved pairs do not block promotion', async (t) => {
  const observation = { ...OBSERVATION, beforeMetrics: { latencyMs: 100, cost: null }, afterMetrics: { latencyMs: 90, cost: null } };
  const { core, exec, experimentId } = await measuredFixture(t, 'review-null-metrics', observation);
  const result = await core.promote({ experimentId, confirmation: true }, exec);
  assert.equal(result.ok, true);
});

test('nested measurement regression blocks promotion and reaches evaluator', async (t) => {
  const observation = { ...OBSERVATION, beforeMetrics: undefined, afterMetrics: undefined, metrics: { before: { latencyMs: 100, metrics: { qualityScore: 0.9 } }, after: { latencyMs: 90, metrics: { qualityScore: 0.1 } } } };
  const { core, exec, experimentId } = await measuredFixture(t, 'review-nested-regression', observation, { verified: false });
  const result = await core.promote({ experimentId, confirmation: true }, exec);
  assert.equal(result.ok, false);
  assert.equal(result.gates.measuredEvidence, false);
});
