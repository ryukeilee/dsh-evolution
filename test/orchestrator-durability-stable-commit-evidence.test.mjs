// P3-16: a `stable-committed` journal is the last durable copy of the canary
// barriers. Recovery must persist them into the sidecar and archive before it
// removes the state directory, and keep the journal when that write fails.
// P3-18: two concurrent canary observations of one experiment must not drop a
// barrier; they are serialized through the same in-process operation claims the
// other lifecycle operations use.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EvolutionOrchestrator, recoverInterruptedPromotion, writeDurablePromotion } from '../lib/orchestrator.js';
import {
  scratchRoot, promotionPaths, unitPromotionRuntime, promotionExperiment, HOST_CODE,
  orchestratorContext, execFor, writeJournal, readJournal, exists,
} from './orchestrator-durability-fixtures.mjs';

async function promotedFixture(name, { canaryWindow = 3 } = {}) {
  const root = await scratchRoot(name);
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  paths.promotionRuntime = unitPromotionRuntime();
  await writeDurablePromotion({
    experiment: promotionExperiment(`exp-${name}`),
    paths,
    packageInspection: { code: { host: HOST_CODE } },
    canaryWindow,
  });
  return { root, paths, experimentId: `exp-${name}` };
}

function barriers(ids) {
  return ids.map((id, index) => ({
    at: `2026-02-02T00:00:0${index}.000Z`,
    barrierId: id,
    startupVerified: true,
    componentHealth: 'active',
    dependenciesPresent: true,
    metricRegression: false,
    metrics: {},
    evidence: { barrier: id },
  }));
}

test('P3-16 stable-committed recovery persists the canary barriers before removing the journal', async t => {
  const { root, paths, experimentId } = await promotedFixture('stable-evidence');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  // An earlier canary window already reached the sidecar; the recovery must
  // merge the journal's barriers into it instead of replacing the evidence.
  const sidecarPath = path.join(paths.archiveDir, `${experimentId}.evidence.json`);
  const persisted = JSON.parse(await fsp.readFile(sidecarPath, 'utf8'));
  persisted.canary = { observations: barriers(['window:0']), startupVerified: false, healthObservationWindow: 3, promotionTimestamp: '2026-02-02T00:00:00.000Z' };
  await fsp.writeFile(sidecarPath, `${JSON.stringify(persisted, null, 2)}\n`);

  const journal = await readJournal(paths);
  journal.phase = 'stable-committed';
  journal.stableCommittedAt = '2026-02-02T00:00:09.000Z';
  journal.canary.observations = barriers(['startup:owner', 'window:1']);
  journal.canary.startupVerified = true;
  await writeJournal(paths, journal);

  const result = await recoverInterruptedPromotion(paths);
  assert.equal(result.status, 'committed-cleaned');
  assert.equal(await exists(paths.promotionStateDir), false, 'the journal was cleaned up after the evidence write');

  const sidecar = JSON.parse(await fsp.readFile(sidecarPath, 'utf8'));
  assert.deepEqual(sidecar.canary.observations.map(entry => entry.barrierId).sort(), ['startup:owner', 'window:0', 'window:1']);
  assert.equal(sidecar.canary.startupVerified, true);
  const archive = await fsp.readFile(path.join(paths.archiveDir, `${experimentId}.md`), 'utf8');
  assert.match(archive, /## Canary/, 'the archive keeps a canary section');
  assert.match(archive, /startup:owner/);
  assert.match(archive, /window:1/);
});

test('P3-16 a failed evidence write keeps the stable-committed journal', async t => {
  const { root, paths, experimentId } = await promotedFixture('stable-evidence-fail');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const journal = await readJournal(paths);
  journal.phase = 'stable-committed';
  journal.canary.observations = barriers(['window:1']);
  await writeJournal(paths, journal);

  const originalWriteFile = fsp.writeFile;
  fsp.writeFile = async function failingWriteFile(file, ...rest) {
    if (String(file).startsWith(paths.archiveDir) && String(file).endsWith('.tmp')) {
      throw new Error('synthetic evidence write failure');
    }
    return originalWriteFile.call(this, file, ...rest);
  };
  let error;
  try {
    await recoverInterruptedPromotion(paths);
  } catch (caught) {
    error = caught;
  } finally {
    fsp.writeFile = originalWriteFile;
  }

  assert.ok(error, 'recovery reported the failed evidence write');
  assert.match(error.message, /synthetic evidence write failure/);
  assert.equal(await exists(path.join(paths.promotionStateDir, 'journal.json')), true, 'the journal is preserved');
  assert.equal((await readJournal(paths)).phase, 'stable-committed');

  // The evidence is not lost: a later recovery persists it and only then cleans up.
  const retried = await recoverInterruptedPromotion(paths);
  assert.equal(retried.status, 'committed-cleaned');
  const sidecar = JSON.parse(await fsp.readFile(path.join(paths.archiveDir, `${experimentId}.evidence.json`), 'utf8'));
  assert.deepEqual(sidecar.canary.observations.map(entry => entry.barrierId), ['window:1']);
});

test('P3-16 a canary-observing journal keeps its pending barriers untouched', async t => {
  const { root, paths, experimentId } = await promotedFixture('stable-evidence-pending');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const journal = await readJournal(paths);
  journal.canary.observations = barriers(['window:1']);
  await writeJournal(paths, journal);
  const result = await recoverInterruptedPromotion(paths);
  assert.equal(result.status, 'canary-pending');
  assert.equal(await exists(path.join(paths.promotionStateDir, 'journal.json')), true);
  const sidecar = JSON.parse(await fsp.readFile(path.join(paths.archiveDir, `${experimentId}.evidence.json`), 'utf8'));
  assert.equal(sidecar.canary, null, 'pending canary evidence stays in the journal only');
});

async function canaryOrchestrator(name, { canaryWindow = 3 } = {}) {
  const { root, paths, experimentId } = await promotedFixture(name, { canaryWindow });
  const journal = await readJournal(paths);
  journal.canary.healthObservationWindow = canaryWindow;
  await writeJournal(paths, journal);
  const core = new EvolutionOrchestrator(orchestratorContext(), {
    ...paths, startupDrift: false, canaryWindow, eventBridge: { emit: () => ({}) },
  });
  core.experiments.set(experimentId, {
    id: experimentId,
    ownerId: journal.ownerId,
    state: 'canary-observing',
    targets: [],
    proposal: journal.proposal,
    observations: [],
    latestObservation: {},
    durable: journal.durable,
    canary: journal.canary,
  });
  const observe = (barrierId) => core.observeCanary({
    experimentId,
    barrier: { id: barrierId, reached: true },
    startupVerified: true,
    componentHealth: 'active',
    dependenciesPresent: true,
  }, execFor());
  return { root, paths, experimentId, core, journal, observe };
}

test('P3-18 concurrent canary observations cannot silently drop a barrier', async t => {
  const { root, paths, observe } = await canaryOrchestrator('canary-concurrent');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const results = await Promise.allSettled([observe('window:1'), observe('window:2')]);
  const fulfilled = results.filter(result => result.status === 'fulfilled');
  const rejected = results.filter(result => result.status === 'rejected');
  assert.equal(fulfilled.length, 1, `exactly one observation wins: ${results.map(r => r.status === 'rejected' ? r.reason.message : 'ok').join(' | ')}`);
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /busy with canary/, 'the losing observation is refused explicitly');

  const journal = await readJournal(paths);
  const stored = journal.canary.observations.map(entry => entry.barrierId);
  assert.equal(stored.length, 1, `the journal holds the winner's barrier: ${JSON.stringify(stored)}`);
  assert.equal(fulfilled[0].value.canary.observations.some(entry => entry.barrierId === stored[0]), true);
});

test('a stable commit resumed from an R1-format journal projects the composition name', async t => {
  const { root, paths, experimentId } = await promotedFixture('stable-composition-redaction', { canaryWindow: 1 });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const journal = await readJournal(paths);
  journal.canary.healthObservationWindow = 1;
  journal.canary.startupVerified = true;
  journal.canary.observations = barriers(['startup:owner']);
  // A journal written before the projection existed can still carry the raw
  // caller object. Resuming it must not write that object into the final
  // sidecar, which is durable evidence.
  journal.evidenceSnapshot.composition = { name: 'edge-cache-prewarm', purpose: 'api_key=synthetic-secret' };
  await writeJournal(paths, journal);
  const core = new EvolutionOrchestrator(orchestratorContext(), {
    ...paths, startupDrift: false, canaryWindow: 1, eventBridge: { emit: () => ({}) },
  });
  core.experiments.set(experimentId, {
    id: experimentId,
    ownerId: journal.ownerId,
    state: 'canary-observing',
    targets: [],
    proposal: journal.proposal,
    observations: [],
    latestObservation: {},
    durable: journal.durable,
    canary: journal.canary,
  });
  await core.observeCanary({
    experimentId,
    barrier: { id: 'stable-commit', reached: true },
    startupVerified: true,
    componentHealth: 'active',
    dependenciesPresent: true,
  }, execFor());
  const sidecar = JSON.parse(await fsp.readFile(path.join(paths.archiveDir, `${experimentId}.evidence.json`), 'utf8'));
  assert.deepEqual(sidecar.composition, { name: 'edge-cache-prewarm' });
  assert.doesNotMatch(JSON.stringify(sidecar), /synthetic-secret/);
});

test('a resumed canary keeps the full durable proposal when the journal projection is bounded', async (t) => {
  const root = await scratchRoot('stable-proposal-identity');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  paths.promotionRuntime = unitPromotionRuntime();
  const experimentId = 'exp-stable-proposal-identity';
  const experiment = promotionExperiment(experimentId);
  const longTarget = `plugin:${'t'.repeat(1600)}`;
  const impactScope = Array.from({ length: 10 }, (_, index) => `scope-${index}-${'s'.repeat(120)}`);
  experiment.proposal.target = longTarget;
  experiment.proposal.impactScope = impactScope;
  await writeDurablePromotion({
    experiment, paths, packageInspection: { code: { host: HOST_CODE } }, canaryWindow: 1,
  });

  const core = new EvolutionOrchestrator(orchestratorContext(), {
    ...paths, startupDrift: false, canaryWindow: 1, eventBridge: { emit: () => ({}) },
  });
  const result = await core.observeCanary({
    experimentId,
    barrier: { id: 'stable:proposal-identity', reached: true },
    startupVerified: true,
    componentHealth: 'active',
    dependenciesPresent: true,
  }, execFor());
  assert.equal(result.stable, true);
  const sidecar = JSON.parse(await fsp.readFile(path.join(paths.archiveDir, `${experimentId}.evidence.json`), 'utf8'));
  assert.equal(sidecar.proposal.target, longTarget, 'the resumed record keeps the full target identity');
  assert.deepEqual(sidecar.proposal.impactScope, impactScope, 'the resumed record keeps the full declared scope');
});

test('P3-18 sequential canary observations still accumulate every barrier', async t => {
  const { root, paths, observe } = await canaryOrchestrator('canary-sequential');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  await observe('window:1');
  await observe('window:2');
  const journal = await readJournal(paths);
  assert.deepEqual(journal.canary.observations.map(entry => entry.barrierId).sort(), ['window:1', 'window:2']);
});

async function liveStableScene(name, { warnings = [] } = {}) {
  const root = await scratchRoot(name);
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  paths.promotionRuntime = unitPromotionRuntime();
  const experimentId = `exp-${name}`;
  await writeDurablePromotion({
    experiment: promotionExperiment(experimentId),
    paths,
    packageInspection: { code: { host: HOST_CODE } },
    canaryWindow: 1,
  });
  const core = new EvolutionOrchestrator(orchestratorContext(warnings), {
    ...paths, startupDrift: false, canaryWindow: 1, eventBridge: { emit: () => ({}) },
  });
  const observe = () => core.observeCanary({
    experimentId,
    barrier: { id: 'stable:cleanup-coverage', reached: true },
    startupVerified: true,
    componentHealth: 'active',
    dependenciesPresent: true,
  }, execFor());
  return { root, paths, experimentId, core, observe };
}

test('live stable cleanup rm failure reports bounded redacted diagnostics and leaves recovery clean', async t => {
  const warnings = [];
  const { root, paths, experimentId, observe } = await liveStableScene('stable-live-cleanup-rm', { warnings });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const secret = 'cleanup-secret-4f9a8b7c6d5e';
  const rawErrorMessage = `password=${secret}\\ntoken=${secret}`;
  const originalRm = fsp.rm;
  let injected = false;
  fsp.rm = async function observedRm(target, ...rest) {
    if (String(target).startsWith(`${paths.promotionStateDir}.cleanup-`)) {
      injected = true;
      const failure = new Error(rawErrorMessage);
      failure.code = 'EACCES';
      throw failure;
    }
    return originalRm.call(this, target, ...rest);
  };
  let result;
  try {
    result = await observe();
  } finally {
    fsp.rm = originalRm;
  }

  assert.equal(injected, true, 'the live stable cleanup must reach rm');
  assert.equal(result.ok, true);
  assert.equal(result.stable, true);
  assert.equal(result.phase, 'stable');
  assert.equal(await exists(paths.promotionStateDir), false, 'the active state directory is atomically absent');
  assert.equal(typeof result.cleanupDir, 'string');
  assert.ok(result.cleanupDir.startsWith(`${paths.promotionStateDir}.cleanup-`), result.cleanupDir);
  assert.ok(path.basename(result.cleanupDir).includes('.cleanup-'), result.cleanupDir);
  assert.equal(await exists(result.cleanupDir), true, 'the residue is kept as diagnostic evidence');

  const diagnostic = result.cleanupDiagnostic;
  assert.ok(diagnostic && typeof diagnostic === 'object');
  for (const key of ['errorCode', 'errorCategory', 'errorDigest', 'errorSummary', 'errorLength']) {
    assert.equal(Object.hasOwn(diagnostic, key), true, `cleanupDiagnostic must expose ${key}`);
  }
  assert.equal(diagnostic.errorCode, 'EACCES');
  assert.equal(typeof diagnostic.errorCategory, 'string');
  assert.match(diagnostic.errorDigest, /^sha256:[0-9a-f]{16}$/);
  assert.equal(typeof diagnostic.errorSummary, 'string');
  assert.ok(diagnostic.errorSummary.length > 0 && diagnostic.errorSummary.length <= 240);
  assert.equal(diagnostic.errorLength, rawErrorMessage.length);
  assert.doesNotMatch(diagnostic.errorSummary, new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(diagnostic), new RegExp(secret));
  assert.doesNotMatch(diagnostic.errorSummary, /cleanup-secret-4f9a8b7c6d5e/);

  assert.ok(warnings.some(row => row.includes('cleanup remains')), JSON.stringify(warnings));
  assert.doesNotMatch(warnings.join('\n'), new RegExp(secret));

  assert.deepEqual(await recoverInterruptedPromotion(paths), { recovered: false, status: 'none' });

  const next = await writeDurablePromotion({
    experiment: promotionExperiment(`${experimentId}-next`),
    paths,
    packageInspection: { code: { host: HOST_CODE } },
    canaryWindow: 1,
  });
  assert.match(next.pluginName, /^dsh-evolution-promoted-/);
});

test('live stable cleanup rename failure keeps the stable journal and recovers after retry', async t => {
  const warnings = [];
  const { root, paths, experimentId, core, observe } = await liveStableScene('stable-live-cleanup-rename', { warnings });
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const originalRename = fsp.rename;
  let injected = false;
  fsp.rename = async function observedRename(from, ...rest) {
    if (String(from) === paths.promotionStateDir) {
      injected = true;
      throw new Error('synthetic live stable cleanup rename failure');
    }
    return originalRename.call(this, from, ...rest);
  };
  let error;
  try {
    await observe();
  } catch (caught) {
    error = caught;
  } finally {
    fsp.rename = originalRename;
  }

  assert.equal(injected, true, 'the live stable cleanup must reach rename');
  assert.ok(error, 'the failed cleanup rename must reject rather than claim stable');
  assert.match(error.message, /synthetic live stable cleanup rename failure/);
  assert.notEqual(core.experiments.get(experimentId)?.state, 'stable');
  assert.equal(await exists(paths.promotionStateDir), true, 'the active state directory is preserved');
  const journalPath = path.join(paths.promotionStateDir, 'journal.json');
  assert.equal(await exists(journalPath), true, 'the stable journal is preserved for recovery');
  assert.equal((await readJournal(paths)).phase, 'stable-committed');

  const recovered = await recoverInterruptedPromotion(paths);
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.status, 'committed-cleaned');
  assert.equal(await exists(paths.promotionStateDir), false, 'retried recovery removes the state directory');
  assert.equal(await exists(journalPath), false);
  assert.deepEqual(await recoverInterruptedPromotion(paths), { recovered: false, status: 'none' });
});
