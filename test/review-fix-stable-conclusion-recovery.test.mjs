// A stable commit writes its evidence sidecar before it publishes the adopted
// conclusion and the `canary-passed` promotion fact. A crash in that window
// leaves a durable stable plugin whose shared experience has no success fact,
// so `evolution_plan` keeps proposing a target that was already resolved.
//
// The recovery is a bounded startup reconciliation from the same durable
// sidecar: the conclusion is idempotent (its event id is derived from the
// experiment, decision and applicability), so repeating it is a no-op.
//
// Synthetic fixtures only (os.tmpdir()); no real DSH home is read or written.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  EvolutionOrchestrator,
  mergeEvidenceSources,
  replayExperimentEvidence,
  snapshotEvidenceFromRecord,
  hydrateRecordFromSnapshot,
} from '../lib/orchestrator.js';
import { openSharedExperience } from '../lib/shared-experience.js';
import { strategyFingerprint } from '../lib/experience-plan.js';
import {
  scratchRoot,
  promotionPaths,
  orchestratorContext,
  unitPromotionRuntime,
} from './orchestrator-durability-fixtures.mjs';

const APPLICABILITY = Object.freeze({ dsh: '0.2.2-rc.5', cordis: '4.1.0', evolution: '0.2.20' });
const HOST_VERSIONS = Object.freeze({ host: APPLICABILITY.dsh, cordis: APPLICABILITY.cordis, evolution: APPLICABILITY.evolution });
const TARGET = 'tool:edge-cache';
const STRATEGY = 'prewarm the cache before the first read';

function stableSnapshot(experimentId, overrides = {}) {
  return {
    version: 1,
    capturedAt: '2026-11-24T00:00:00.000Z',
    stableCommittedAt: '2026-11-24T00:00:05.000Z',
    runtimeRecovered: true,
    proposal: {
      why: 'stable commit survived the crash',
      target: TARGET,
      strategy: STRATEGY,
      strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
      applicability: APPLICABILITY,
      owner: 'recovery-owner',
      createdAt: '2026-11-24T00:00:00.000Z',
    },
    composition: { name: 'edge-cache-prewarm', purpose: 'prewarm', hostSha256: 'a'.repeat(64) },
    durable: { pluginName: 'dsh-evolution-promoted-aaaaaaaaaaaa', rowId: 'evolution-promoted-aaaaaaaaaaaa', adapter: 'official-include' },
    canary: { healthObservationWindow: 2, startupVerified: true, observations: [{ barrierId: 'startup:owner' }] },
    latestObservation: {
      at: '2026-11-24T00:00:04.000Z',
      solvesProblem: true,
      beforeMetrics: { successRate: 0.5, errorCount: 2 },
      afterMetrics: { successRate: 1, errorCount: 0 },
      probe: { comparison: { benefit: true, regression: false, beforeMetrics: { successRate: 0.5, errorCount: 2 }, afterMetrics: { successRate: 1, errorCount: 0 } } },
    },
    observations: [],
    decision: { version: 1, kind: 'benefit', source: 'canary-passed', at: '2026-11-24T00:00:05.000Z' },
    ownerId: 'recovery-owner',
    ...overrides,
  };
}

async function recoveryFixture(t, name, snapshots, { versions = HOST_VERSIONS } = {}) {
  const root = await scratchRoot(name);
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  paths.promotionRuntime = unitPromotionRuntime();
  await fsp.mkdir(paths.archiveDir, { recursive: true });
  await fsp.writeFile(paths.compositionPath, '[]\n');
  for (const [experimentId, snapshot] of Object.entries(snapshots)) {
    await fsp.writeFile(path.join(paths.archiveDir, `${experimentId}.evidence.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
  }
  const store = openSharedExperience(path.join(root, 'shared-experience'));
  t.after(() => { try { store.close(); } catch { /* already closed */ } });
  const orchestrator = new EvolutionOrchestrator(orchestratorContext(), {
    ...paths,
    sharedExperience: store,
    runtimeVersions: versions,
    eventBridge: { emit: () => ({ audit: { at: '2026-11-24T00:00:05.000Z' } }) },
  });
  return { root, paths, store, orchestrator };
}

test('a bounded startup reconciliation publishes the adopted conclusion a stable crash left behind', async (t) => {
  const experimentId = 'exp-stable-crash-1';
  const { store, orchestrator } = await recoveryFixture(t, 'stable-conclusion-recovery', {
    [experimentId]: stableSnapshot(experimentId),
  });
  const result = await orchestrator.reconcileStableConclusions({ maxRecords: 20 });
  assert.equal(result.scanned, 1);
  assert.equal(result.published, 1);
  assert.deepEqual(result.failed, []);

  const found = store.findConclusions({
    target: TARGET,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    applicability: APPLICABILITY,
  });
  assert.equal(found.best?.decision, 'adopted');
  assert.equal(found.best?.sameApplicability, true);
  assert.equal(found.best?.lastSeen, '2026-11-24T00:00:05.000Z');
  const row = store.discover({ window: 10 }).records.find((record) => record.issueType === 'experiment-conclusion');
  assert.ok(row, 'the conclusion is a canonical knowledge row');
  assert.equal(row.metrics.successratedelta.last, 0.5);
  assert.equal(row.metrics.errorsdelta.last, -2);
});

test('a restarted canary and the startup recovery share the probe versions, so the conclusion is one fact', async (t) => {
  const experimentId = 'exp-stable-probe-split';
  const proposalVersions = { dsh: '0.2.2-rc.4', cordis: '4.1.0', evolution: '0.2.20' };
  const snapshot = stableSnapshot(experimentId);
  snapshot.proposal.applicability = proposalVersions;
  snapshot.latestObservation.probe.versions = APPLICABILITY;
  const { store, orchestrator } = await recoveryFixture(t, 'stable-conclusion-probe-split', { [experimentId]: snapshot });
  // The restarted canary has no in-memory `record.probe`; the durable
  // latestObservation.probe is the same measurement the recovery reads.
  const inMemory = {
    id: experimentId,
    proposal: snapshot.proposal,
    latestObservation: snapshot.latestObservation,
    composition: snapshot.composition,
    decision: snapshot.decision,
    frozenAt: snapshot.stableCommittedAt,
  };
  const first = orchestrator.publishConclusion(inMemory, 'adopted', 'canary-passed');
  assert.equal(first?.duplicate, false);
  const before = store.stats();
  const recovered = await orchestrator.reconcileStableConclusions({ maxRecords: 20 });
  assert.equal(recovered.published, 0);
  assert.equal(recovered.duplicates, 1);
  assert.deepEqual(store.stats(), before, 'the recovery must not add a second adopted fact');
  const measured = store.findConclusions({
    target: TARGET,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    applicability: APPLICABILITY,
  });
  assert.equal(measured.matches.filter((row) => row.sameApplicability).length, 1);
  const proposal = store.findConclusions({
    target: TARGET,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    applicability: proposalVersions,
  });
  assert.equal(proposal.matches.some((row) => row.sameApplicability === true), false,
    'the proposal applicability is not a second measured conclusion');
});

test('a sidecar with a damaged probe version object is not backfilled under a second triple', async (t) => {
  const experimentId = 'exp-stable-damaged-probe';
  const proposalVersions = { dsh: '0.2.2-rc.4', cordis: '4.1.0', evolution: '0.2.20' };
  const snapshot = stableSnapshot(experimentId);
  snapshot.proposal.applicability = proposalVersions;
  snapshot.latestObservation.probe.versions = APPLICABILITY;
  const { paths, store, orchestrator } = await recoveryFixture(t, 'stable-conclusion-damaged-probe', { [experimentId]: snapshot });
  const first = orchestrator.publishConclusion({
    id: experimentId,
    proposal: snapshot.proposal,
    latestObservation: snapshot.latestObservation,
    decision: snapshot.decision,
    frozenAt: snapshot.stableCommittedAt,
  }, 'adopted', 'canary-passed');
  assert.equal(first?.duplicate, false);
  const before = store.stats();
  // Simulate a damaged durable projection after the normal canary wrote its one
  // conclusion. The recovery must skip the damaged probe rather than fall back
  // to the proposal and add a second adopted fact.
  snapshot.latestObservation.probe.versions = {};
  await fsp.writeFile(path.join(paths.archiveDir, `${experimentId}.evidence.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
  const result = await orchestrator.reconcileStableConclusions({ maxRecords: 20 });
  assert.equal(result.published, 0);
  assert.equal(result.skipped.some((row) => row.experimentId === experimentId && row.reason === 'invalid-probe-applicability'), true);
  assert.deepEqual(store.stats(), before);
});

test('the reconciliation is idempotent across starts', async (t) => {
  const experimentId = 'exp-stable-crash-2';
  const { store, orchestrator } = await recoveryFixture(t, 'stable-conclusion-idempotent', {
    [experimentId]: stableSnapshot(experimentId),
  });
  await orchestrator.reconcileStableConclusions({ maxRecords: 20 });
  const before = store.stats();
  const second = await orchestrator.reconcileStableConclusions({ maxRecords: 20 });
  assert.equal(second.published, 0);
  assert.equal(second.duplicates, 1);
  assert.deepEqual(store.stats(), before, 'a repeated reconciliation writes nothing');
});

test('the recovered conclusion keeps the measured applicability after a host upgrade', async (t) => {
  const experimentId = 'exp-stable-upgraded';
  const upgraded = { host: '0.2.3-rc.1', cordis: '4.2.0', evolution: '0.2.20' };
  const { store, orchestrator } = await recoveryFixture(t, 'stable-conclusion-upgraded', {
    [experimentId]: stableSnapshot(experimentId),
  }, { versions: upgraded });
  await orchestrator.reconcileStableConclusions({ maxRecords: 20 });
  const old = store.findConclusions({
    target: TARGET,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    applicability: APPLICABILITY,
  });
  assert.equal(old.best?.decision, 'adopted');
  assert.equal(old.best?.sameApplicability, true);
  const live = store.findConclusions({
    target: TARGET,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    applicability: { dsh: upgraded.host, cordis: upgraded.cordis, evolution: upgraded.evolution },
  });
  assert.equal(live.matches.some((row) => row.sameApplicability === true), false,
    'the recovery must not claim the strategy was adopted under versions it never ran on');
});

test('a probe-only sidecar keeps the measured applicability too', async (t) => {
  const experimentId = 'exp-stable-probe-only';
  const snapshot = stableSnapshot(experimentId);
  delete snapshot.proposal.applicability;
  snapshot.latestObservation.probe.versions = APPLICABILITY;
  const { store, orchestrator } = await recoveryFixture(t, 'stable-conclusion-probe-only', { [experimentId]: snapshot });
  const result = await orchestrator.reconcileStableConclusions({ maxRecords: 20 });
  assert.equal(result.published, 1);
  const found = store.findConclusions({
    target: TARGET,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    applicability: APPLICABILITY,
  });
  assert.equal(found.best?.sameApplicability, true);
});

test('a record without a captured applicability is not relabelled with the live versions', async (t) => {
  const experimentId = 'exp-stable-legacy';
  const snapshot = stableSnapshot(experimentId);
  delete snapshot.proposal.applicability;
  const { store, orchestrator } = await recoveryFixture(t, 'stable-conclusion-legacy', { [experimentId]: snapshot });
  const result = await orchestrator.reconcileStableConclusions({ maxRecords: 20 });
  assert.equal(result.published, 0);
  assert.equal(result.skipped.some((row) => row.experimentId === experimentId && row.reason === 'no-applicability'), true);
  assert.equal(store.stats().knowledge, 0);
});

test('a non-benefit or non-stable sidecar is not adopted', async (t) => {
  const { store, orchestrator } = await recoveryFixture(t, 'stable-conclusion-not-stable', {
    'exp-not-stable': stableSnapshot('exp-not-stable', { stableCommittedAt: null }),
    'exp-not-benefit': stableSnapshot('exp-not-benefit', { decision: { version: 1, kind: 'insufficient-evidence' } }),
  });
  const result = await orchestrator.reconcileStableConclusions({ maxRecords: 20 });
  assert.equal(result.published, 0);
  assert.equal(store.stats().knowledge, 0);
});

test('the snapshot carries the composition name across restart so the fallback identity is stable', async (t) => {
  const record = {
    id: 'exp-stable-composition',
    composition: { name: 'edge-cache-prewarm', purpose: 'prewarm', hostSha256: 'a'.repeat(64) },
    proposal: { target: TARGET, applicability: APPLICABILITY },
    observations: [],
    latestObservation: null,
    decision: { version: 1, kind: 'benefit', source: 'canary-passed' },
    stableCommittedAt: '2026-11-24T00:00:05.000Z',
  };
  const snapshot = snapshotEvidenceFromRecord(record);
  assert.deepEqual(snapshot.composition, { name: 'edge-cache-prewarm' }, 'only the identity-bearing name is persisted');
  assert.equal(Object.hasOwn(snapshot.composition, 'purpose'), false);
  const merged = mergeEvidenceSources([snapshot]);
  assert.deepEqual(merged.composition, { name: 'edge-cache-prewarm' });
  const hydrated = hydrateRecordFromSnapshot({ id: record.id }, merged);
  assert.deepEqual(hydrated.composition, { name: 'edge-cache-prewarm' });
  assert.equal(Object.hasOwn(snapshotEvidenceFromRecord({ id: 'legacy' }), 'composition'), false);
});

test('the formal journal-replay sidecar keeps the projected composition name', async (t) => {
  const root = await scratchRoot('stable-conclusion-replay');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.mkdir(paths.archiveDir, { recursive: true });
  const experimentId = 'exp-stable-replay';
  const snapshot = stableSnapshot(experimentId);
  snapshot.purpose = 'not persisted';
  snapshot.composition = { name: 'edge-cache-prewarm', purpose: 'api_key=synthetic-secret' };
  await fsp.writeFile(path.join(paths.archiveDir, `${experimentId}.evidence.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
  await replayExperimentEvidence(paths, experimentId);
  const replayed = JSON.parse(await fsp.readFile(path.join(paths.archiveDir, `${experimentId}.evidence.json`), 'utf8'));
  assert.deepEqual(replayed.composition, { name: 'edge-cache-prewarm' });
  assert.doesNotMatch(JSON.stringify(replayed), /synthetic-secret/);
});

test('the persisted composition name crosses the credential boundary and stays bounded', () => {
  const secret = 'sk-' + 'a'.repeat(64);
  const snapshot = snapshotEvidenceFromRecord({
    id: 'exp-composition-redaction',
    composition: { name: `edge-cache ${secret}`, purpose: 'api_key=' + secret },
  });
  const serialized = JSON.stringify(snapshot);
  assert.doesNotMatch(serialized, new RegExp(secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(snapshot.composition.purpose, undefined);
  const long = snapshotEvidenceFromRecord({ id: 'exp-composition-bound', composition: { name: 'n'.repeat(5000) } });
  assert.ok(long.composition.name.length <= 220);
  assert.match(long.composition.name, /…\[truncated\]$/);
});

// --- Progress beyond the fixed newest-N window -----------------------------

function stableSnapshotWithTarget(experimentId, target, strategy) {
  const snapshot = stableSnapshot(experimentId);
  snapshot.proposal.target = target;
  snapshot.proposal.strategy = strategy;
  snapshot.proposal.strategyFingerprint = strategyFingerprint(target, strategy);
  return snapshot;
}

async function progressiveFixture(t, name, snapshots) {
  const root = await scratchRoot(name);
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  paths.promotionRuntime = unitPromotionRuntime();
  await fsp.mkdir(paths.archiveDir, { recursive: true });
  await fsp.writeFile(paths.compositionPath, '[]\n');
  for (const [experimentId, snapshot] of Object.entries(snapshots)) {
    await fsp.writeFile(path.join(paths.archiveDir, `${experimentId}.evidence.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
  }
  const store = openSharedExperience(path.join(root, 'shared-experience'));
  t.after(() => { try { store.close(); } catch { /* already closed */ } });
  const start = () => new EvolutionOrchestrator(orchestratorContext(), {
    ...paths,
    sharedExperience: store,
    runtimeVersions: HOST_VERSIONS,
    eventBridge: { emit: () => ({ audit: { at: '2026-11-24T00:00:05.000Z' } }) },
  });
  return { root, paths, store, start };
}

test('a late stable receipt older than the first window is published by bounded multi-round startup progress', async (t) => {
  const earlyId = 'exp-a-early-stable';
  const snapshots = { [earlyId]: stableSnapshot(earlyId) };
  for (let index = 1; index <= 20; index += 1) {
    const id = `exp-z-newer-${String(index).padStart(2, '0')}`;
    snapshots[id] = stableSnapshotWithTarget(id, `tool:newer-${index}`, `strategy ${index}`);
  }
  const { paths, store, start } = await progressiveFixture(t, 'stable-progressive', snapshots);
  const first = await start().reconcileStableConclusions();
  assert.ok(first.scanned <= 20, 'each startup processes a bounded batch');
  assert.equal(first.published, 20);
  assert.equal(store.findConclusions({
    target: TARGET,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    applicability: APPLICABILITY,
  }).best ?? null, null, 'the earliest experiment is outside the first newest window');

  // Newer sidecars arriving continuously must not push the older receipt out
  // of the traversal again.
  for (let index = 0; index < 5; index += 1) {
    const id = `exp-zz-arrived-${index}`;
    await fsp.writeFile(path.join(paths.archiveDir, `${id}.evidence.json`),
      `${JSON.stringify(stableSnapshotWithTarget(id, `tool:arrived-${index}`, `arrived ${index}`), null, 2)}\n`);
  }
  const second = await start().reconcileStableConclusions();
  assert.ok(second.scanned <= 20, `each startup stays inside the batch budget: ${JSON.stringify(second)}`);
  const found = store.findConclusions({
    target: TARGET,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    applicability: APPLICABILITY,
  });
  assert.equal(found.best?.decision, 'adopted', 'the older receipt is finally published');
  assert.equal(found.best?.lastSeen, '2026-11-24T00:00:05.000Z');
  assert.equal(found.best?.sameApplicability, true, 'the captured applicability is preserved');
  assert.equal(found.matches.filter((row) => row.sameApplicability).length, 1);

  // Repeated startups wrap over already-processed receipts idempotently;
  // sidecars that arrived during the traversal are published once, then the
  // ledger stops changing.
  for (let round = 0; round < 6; round += 1) {
    const repeated = await start().reconcileStableConclusions();
    assert.ok(repeated.scanned <= 20);
  }
  const afterTraversal = store.stats();
  for (let round = 0; round < 6; round += 1) {
    const repeated = await start().reconcileStableConclusions();
    assert.ok(repeated.scanned <= 20);
  }
  assert.deepEqual(store.stats(), afterTraversal, 'repeated startups do not write a second conclusion');
  const again = store.findConclusions({
    target: TARGET,
    strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
    applicability: APPLICABILITY,
  });
  assert.equal(again.matches.filter((row) => row.sameApplicability).length, 1);
});

test('a damaged sidecar and a temporarily unreadable one do not stall stable reconciliation or its progress', async (t) => {
  const earlyId = 'exp-a-good';
  const snapshots = { [earlyId]: stableSnapshot(earlyId) };
  const { paths, store, start } = await progressiveFixture(t, 'stable-retry', snapshots);
  await fsp.writeFile(path.join(paths.archiveDir, 'exp-z-corrupt.evidence.json'), '{ not json\n');
  const transientFile = path.join(paths.archiveDir, 'exp-m-transient.evidence.json');
  const transient = stableSnapshotWithTarget('exp-m-transient', 'tool:transient', 'transient strategy');
  await fsp.writeFile(transientFile, `${JSON.stringify(transient, null, 2)}\n`);
  // Interrupt the persisted progress bytes before the next startup.
  const progressFile = path.join(paths.presetDir, '.evolution-reconcile', 'stable-conclusions.json');
  await fsp.mkdir(path.dirname(progressFile), { recursive: true });
  await fsp.writeFile(progressFile, '{"cursor":');

  let transientReads = 0;
  const originalReadFile = fsp.readFile;
  fsp.readFile = async function observedReadFile(file, ...rest) {
    if (String(file) === transientFile && transientReads === 0) {
      transientReads += 1;
      throw Object.assign(new Error('temporary read failure'), { code: 'EIO' });
    }
    return originalReadFile.call(this, file, ...rest);
  };
  try {
    let earlyPublished = false;
    let transientPublished = false;
    const transientConclusion = () => store.findConclusions({
      target: 'tool:transient',
      strategyFingerprint: strategyFingerprint('tool:transient', 'transient strategy'),
      applicability: APPLICABILITY,
    });
    for (let round = 0; round < 15 && (!earlyPublished || !transientPublished); round += 1) {
      const result = await start().reconcileStableConclusions({ maxRecords: 1 });
      assert.ok(result.scanned <= 1, `one sidecar per round: ${JSON.stringify(result)}`);
      earlyPublished = store.findConclusions({
        target: TARGET,
        strategyFingerprint: strategyFingerprint(TARGET, STRATEGY),
        applicability: APPLICABILITY,
      }).best?.decision === 'adopted';
      transientPublished = transientConclusion().best?.decision === 'adopted';
    }
    assert.equal(earlyPublished, true, 'the good older receipt completes despite corrupt, transient and damaged progress state');
    assert.equal(transientReads, 1, 'the temporarily unreadable sidecar was really retried');
    assert.equal(transientPublished, true, 'the retried sidecar is eventually published');
  } finally {
    fsp.readFile = originalReadFile;
  }
});
