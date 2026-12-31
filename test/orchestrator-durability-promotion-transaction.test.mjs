// P2-8: the promotion journal and its target files must be fsynced (file and
// parent directory) before the transaction claims to be on disk.
// P3-17: an external concurrent edit of EVOLUTION.md must be refused instead of
// silently overwritten by the commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { EvolutionOrchestrator, writeDurablePromotion, recoverInterruptedPromotion, evidenceSnapshotPath } from '../lib/orchestrator.js';
import {
  scratchRoot, promotionPaths, unitPromotionRuntime, promotionExperiment, HOST_CODE,
  orchestratorContext, exists, readJournal,
} from './orchestrator-durability-fixtures.mjs';

test('P2-8 the durable promotion fsyncs every written file and its parent directory', async t => {
  const root = await scratchRoot('promotion-fsync');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  paths.promotionRuntime = unitPromotionRuntime();

  const fsyncs = [];
  const sequence = [];
  const originalFsyncSync = fs.fsyncSync;
  fs.fsyncSync = function observedFsyncSync(descriptor) {
    let kind = 'other';
    try {
      const stat = fs.fstatSync(descriptor);
      kind = stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other';
    } catch {}
    fsyncs.push(kind);
    sequence.push(`fsync:${kind}`);
    return originalFsyncSync.call(this, descriptor);
  };
  const originalRename = fsp.rename;
  fsp.rename = async function observedRename(from, to) {
    if (to === paths.compositionPath) sequence.push('commit:composition');
    return originalRename.call(this, from, to);
  };
  let durable;
  try {
    durable = await writeDurablePromotion({ experiment: promotionExperiment('exp-fsync'), paths, packageInspection: { code: { host: HOST_CODE } } });
  } finally {
    fs.fsyncSync = originalFsyncSync;
    fsp.rename = originalRename;
  }

  assert.ok(durable.journalPath, 'the promotion completed');
  assert.ok(fsyncs.filter(kind => kind === 'file').length >= 2, `journal and target bytes were fsynced: ${JSON.stringify(fsyncs)}`);
  assert.ok(fsyncs.includes('directory'), `parent directory entries were fsynced: ${JSON.stringify(fsyncs)}`);
  assert.equal(fsyncs.includes('other'), false, 'every fsync targeted a file or a directory');
  // The journal is on disk before the commit replaces the composition, which is
  // what makes recovery able to find it after a crash.
  const commitAt = sequence.indexOf('commit:composition');
  assert.ok(commitAt > 0, 'the composition commit rename happened');
  const beforeCommit = sequence.slice(0, commitAt);
  assert.ok(beforeCommit.filter(entry => entry === 'fsync:file').length >= 2, `the journal bytes were fsynced before the commit: ${JSON.stringify(beforeCommit)}`);
  assert.ok(beforeCommit.includes('fsync:directory'), `the journal directory entry was fsynced before the commit: ${JSON.stringify(beforeCommit)}`);
});

test('P2-8 a non-journal write keeps its previous cost', async t => {
  const root = await scratchRoot('promotion-fsync-scope');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.mkdir(paths.archiveDir, { recursive: true });
  const target = path.join(paths.archiveDir, 'exp-plain.md');
  const core = new EvolutionOrchestrator(orchestratorContext(), { ...paths, startupDrift: false, eventBridge: { emit: () => ({}) } });

  const fsyncs = [];
  const originalFsyncSync = fs.fsyncSync;
  fs.fsyncSync = function observedFsyncSync(descriptor) { fsyncs.push(descriptor); return originalFsyncSync.call(this, descriptor); };
  try {
    await core.archive({
      id: 'exp-plain',
      state: 'trial-failed',
      ownerId: 'durability-owner',
      proposal: { owner: 'durability-owner', why: 'plain archive', target: 'plugin:durability', impactScope: ['test'], successMetrics: ['durability'], createdAt: '2026-01-01T00:00:00.000Z' },
      observations: [],
      latestObservation: {},
      targets: [],
    }, 'trial-failed');
  } finally {
    fs.fsyncSync = originalFsyncSync;
  }
  assert.equal(await exists(target), true);
  assert.equal(fsyncs.length, 0, 'the per-experiment archive is not on the fsync path');
});

test('recovery preserves every target and the journal when a promotion backup digest is wrong', async t => {
  const root = await scratchRoot('promotion-corrupt-backup');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  paths.promotionRuntime = unitPromotionRuntime();

  const durable = await writeDurablePromotion({
    experiment: promotionExperiment('exp-corrupt-backup'),
    paths,
    packageInspection: { code: { host: HOST_CODE } },
  });
  const journal = await readJournal(paths);
  journal.phase = 'committing';
  await fsp.writeFile(durable.journalPath, `${JSON.stringify(journal, null, 2)}\n`);

  const composition = journal.records.find((record) => record.target === paths.compositionPath);
  assert.ok(composition?.backup, 'the pre-promotion composition backup is recorded');
  const backupFile = path.join(paths.promotionStateDir, 'backups', composition.backup);
  const targetsBefore = new Map();
  for (const record of journal.records) {
    if (record.type === 'file') targetsBefore.set(record.target, await fsp.readFile(record.target));
  }
  await fsp.writeFile(backupFile, '');

  await assert.rejects(recoverInterruptedPromotion(paths), /rollback failed/);

  for (const [target, bytes] of targetsBefore) {
    assert.deepEqual(await fsp.readFile(target), bytes, `preflight leaves ${target} unchanged`);
  }
  assert.equal(await exists(durable.pluginPath), true, 'the promoted path remains available for manual recovery');
  assert.equal(await exists(path.join(paths.promotionStateDir, 'stage')), true, 'the stage remains available for manual recovery');
  assert.equal(await fsp.readFile(backupFile, 'utf8'), '', 'the damaged backup is preserved as evidence');
  const preserved = await readJournal(paths);
  assert.equal(preserved.phase, 'rollback-failed');
  assert.ok(preserved.rollbackFailures.some((failure) => failure.target === paths.compositionPath));
});

test('recovery still validates a damaged backup when its target already matches beforeDigest', async t => {
  const root = await scratchRoot('promotion-corrupt-backup-before');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  paths.promotionRuntime = unitPromotionRuntime();

  const durable = await writeDurablePromotion({
    experiment: promotionExperiment('exp-corrupt-backup-before'),
    paths,
    packageInspection: { code: { host: HOST_CODE } },
  });
  const journal = await readJournal(paths);
  journal.phase = 'committing';
  await fsp.writeFile(durable.journalPath, `${JSON.stringify(journal, null, 2)}\n`);

  const composition = journal.records.find((record) => record.target === paths.compositionPath);
  assert.ok(composition?.backup, 'the pre-promotion composition backup is recorded');
  const backupFile = path.join(paths.promotionStateDir, 'backups', composition.backup);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  await fsp.writeFile(backupFile, '');
  const targetsBefore = new Map();
  for (const record of journal.records) {
    if (record.type === 'file') targetsBefore.set(record.target, await fsp.readFile(record.target));
  }

  await assert.rejects(recoverInterruptedPromotion(paths), /rollback failed/);

  for (const [target, bytes] of targetsBefore) {
    assert.deepEqual(await fsp.readFile(target), bytes, `preflight leaves ${target} unchanged`);
  }
  assert.equal(await exists(durable.pluginPath), true, 'the promoted path remains available for manual recovery');
  assert.equal(await exists(path.join(paths.promotionStateDir, 'stage')), true, 'the stage remains available for manual recovery');
  assert.equal(await fsp.readFile(backupFile, 'utf8'), '', 'the damaged backup is preserved as evidence');
  const preserved = await readJournal(paths);
  assert.equal(preserved.phase, 'rollback-failed');
  assert.ok(preserved.rollbackFailures.some((failure) => failure.target === paths.compositionPath));
});

test('P3-17 an external EVOLUTION.md edit during the commit is refused, not overwritten', async t => {
  const root = await scratchRoot('promotion-cas');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  await fsp.writeFile(paths.evolutionPath, '# Evolution\n\n## 实验指针\n- last experiment: none\n');
  paths.promotionRuntime = unitPromotionRuntime();

  const external = '# Evolution\n\n## External note\n- edited by another writer\n';
  const originalWriteFile = fsp.writeFile;
  let injected = false;
  fsp.writeFile = async function injectedWriteFile(file, ...rest) {
    // The plugin module is written after the before-digests were captured and
    // before the composition/EVOLUTION.md/archive commit, so this is the
    // documented concurrent-edit window.
    if (!injected && String(file).endsWith('.tmp') && String(file).startsWith(paths.pluginRoot)) {
      injected = true;
      await originalWriteFile.call(this, paths.evolutionPath, external, 'utf8');
    }
    return originalWriteFile.call(this, file, ...rest);
  };
  let error;
  try {
    await writeDurablePromotion({ experiment: promotionExperiment('exp-cas'), paths, packageInspection: { code: { host: HOST_CODE } } });
  } catch (caught) {
    error = caught;
  } finally {
    fsp.writeFile = originalWriteFile;
  }

  assert.ok(error, 'the promotion was refused');
  assert.equal(injected, true, 'the concurrent edit happened inside the commit window');
  assert.equal(await fsp.readFile(paths.evolutionPath, 'utf8'), external, 'the external edit is preserved');
  assert.equal(await fsp.readFile(paths.compositionPath, 'utf8'), '[]\n', 'the composition was not committed');
  const journal = await readJournal(paths);
  assert.equal(journal.phase, 'rollback-failed');
  assert.ok(journal.rollbackFailures.some(failure => failure.target === paths.evolutionPath), JSON.stringify(journal.rollbackFailures));
  assert.match(error.message, /rollback failed/);
});

test('a sidecar write failure rolls back the prepared journal and the next promotion succeeds', async t => {
  const root = await scratchRoot('promotion-sidecar-failure');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  paths.promotionRuntime = unitPromotionRuntime();
  const experiment = promotionExperiment('exp-sidecar-failure');
  const sidecar = evidenceSnapshotPath(paths.archiveDir, experiment.id);
  const originalRename = fsp.rename;
  let injected = false;
  fsp.rename = async function failingRename(from, to) {
    if (!injected && String(to) === sidecar) {
      injected = true;
      // Publish the sidecar bytes first, then fail like a directory fsync error:
      // cleanup must handle a file that landed despite the thrown failure.
      await originalRename.call(this, from, to);
      throw new Error('synthetic evidence sidecar failure');
    }
    return originalRename.call(this, from, to);
  };
  let error;
  try {
    await writeDurablePromotion({ experiment, paths, packageInspection: { code: { host: HOST_CODE } } });
  } catch (caught) {
    error = caught;
  } finally {
    fsp.rename = originalRename;
  }
  assert.ok(error, 'the promotion was refused');
  assert.equal(injected, true);
  assert.match(error.message, /synthetic evidence sidecar failure/);
  assert.equal(await exists(paths.promotionStateDir), false, 'the prepared journal was rolled back and removed');
  assert.equal(await exists(sidecar), false, 'the sidecar published by the failed attempt was cleaned up');
  assert.equal(await fsp.readFile(paths.compositionPath, 'utf8'), '[]\n', 'the composition was restored');
  assert.equal(await exists(path.join(paths.pluginRoot, `dsh-evolution-promoted-${createHash('sha256').update(experiment.id).digest('hex').slice(0, 12)}`)), false);

  // A terminal failure archive at the planned path no longer conflicts with a
  // leftover prepared journal.
  const archive = path.join(paths.archiveDir, `${experiment.id}.md`);
  await fsp.writeFile(archive, '# Evolution experiment exp-sidecar-failure\n\n- state: promotion-failed\n');
  assert.deepEqual(await recoverInterruptedPromotion(paths), { recovered: false, status: 'none' });
  assert.equal(await exists(paths.promotionStateDir), false);

  const next = promotionExperiment('exp-sidecar-retry');
  const durable = await writeDurablePromotion({ experiment: next, paths, packageInspection: { code: { host: HOST_CODE } } });
  assert.equal((await readJournal(paths)).phase, 'canary-observing');
  assert.ok(durable.journalPath);
});

test('a sidecar write failure restores a pre-existing sidecar instead of deleting it', async t => {
  const root = await scratchRoot('promotion-sidecar-restore');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  await fsp.mkdir(paths.archiveDir, { recursive: true });
  paths.promotionRuntime = unitPromotionRuntime();
  const experiment = promotionExperiment('exp-sidecar-restore');
  const sidecar = evidenceSnapshotPath(paths.archiveDir, experiment.id);
  const previous = '{"previous":true}\n';
  await fsp.writeFile(sidecar, previous);
  const originalRename = fsp.rename;
  let injected = false;
  fsp.rename = async function failingRename(from, to) {
    if (!injected && String(to) === sidecar) {
      injected = true;
      await originalRename.call(this, from, to);
      throw new Error('synthetic evidence sidecar failure');
    }
    return originalRename.call(this, from, to);
  };
  try {
    await assert.rejects(
      writeDurablePromotion({ experiment, paths, packageInspection: { code: { host: HOST_CODE } } }),
      /synthetic evidence sidecar failure/,
    );
  } finally {
    fsp.rename = originalRename;
  }
  assert.equal(injected, true);
  assert.equal(await exists(paths.promotionStateDir), false);
  assert.equal(await fsp.readFile(sidecar, 'utf8'), previous, 'the prior sidecar bytes are restored');
});

test('P3-17 the normal commit still writes EVOLUTION.md when nothing was edited', async t => {
  const root = await scratchRoot('promotion-cas-clean');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.writeFile(paths.compositionPath, '[]\n');
  await fsp.writeFile(paths.evolutionPath, '# Evolution\n\n## 实验指针\n- last experiment: none\n');
  paths.promotionRuntime = unitPromotionRuntime();
  const durable = await writeDurablePromotion({ experiment: promotionExperiment('exp-clean'), paths, packageInspection: { code: { host: HOST_CODE } } });
  const evolution = await fsp.readFile(paths.evolutionPath, 'utf8');
  assert.match(evolution, /exp-clean/);
  assert.match(evolution, /last experiment: exp-clean/);
  const rows = await fsp.readFile(paths.compositionPath, 'utf8');
  assert.match(rows, /evolution-promoted-/);
  // The journal survives as canary-observing, which is the normal commit result.
  assert.equal((await readJournal(paths)).phase, 'canary-observing');
  assert.equal((await recoverInterruptedPromotion(paths)).status, 'canary-pending');
});

test('S6 archive pruning keeps retryable, journal-owned and sidecar-bearing archives', async t => {
  const root = await scratchRoot('archive-retention');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.mkdir(paths.archiveDir, { recursive: true });
  const core = new EvolutionOrchestrator(orchestratorContext(), {
    ...paths, startupDrift: false, memoryMaxEntries: 3, eventBridge: { emit: () => ({}) },
  });

  const base = Date.now() - 200000;
  const oldIds = ['exp-retryable', 'exp-sidecar', 'exp-journal', 'exp-plain-old', 'exp-recent-one', 'exp-recent-two'];
  for (const [index, id] of oldIds.entries()) {
    const file = path.join(paths.archiveDir, `${id}.md`);
    await fsp.writeFile(file, `# Evolution experiment ${id}\n\n- state: trial-failed\n`);
    const stamp = new Date(base + index * 10000);
    await fsp.utimes(file, stamp, stamp);
  }
  await fsp.writeFile(path.join(paths.archiveDir, 'exp-sidecar.failure.json'), '{}\n');
  // A live promotion journal also owns its archive.
  await fsp.mkdir(paths.promotionStateDir, { recursive: true });
  await fsp.writeFile(path.join(paths.promotionStateDir, 'journal.json'), JSON.stringify({ experimentId: 'exp-journal', phase: 'canary-observing' }));
  // A retryable record must keep its archive: the state is explicitly re-entrant.
  core.experiments.set('exp-retryable', {
    id: 'exp-retryable', state: 'revert-failed', ownerId: 'durability-owner',
    proposal: { owner: 'durability-owner', why: 'retryable', target: 'plugin:retryable', impactScope: ['test'], successMetrics: ['m'], createdAt: '2026-01-01T00:00:00.000Z' },
    observations: [], latestObservation: {},
  });

  const fresh = {
    id: 'exp-fresh', state: 'trial-failed', ownerId: 'durability-owner',
    proposal: { owner: 'durability-owner', why: 'fresh', target: 'plugin:fresh', impactScope: ['test'], successMetrics: ['m'], createdAt: '2026-01-01T00:00:00.000Z' },
    observations: [], latestObservation: {},
  };
  const written = await core.archive(fresh, 'trial-failed');
  assert.equal(written, path.join(paths.archiveDir, 'exp-fresh.md'));
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-fresh.md')), true, 'the current archive is never pruned');
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-retryable.md')), true, 'a revert-failed archive stays retryable');
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-sidecar.md')), true, 'an archive with a failure sidecar is protected');
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-sidecar.failure.json')), true, 'the protected sidecar stays with its archive');
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-journal.md')), true, 'a journal-owned archive is protected');
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-plain-old.md')), false, 'an unprotected oldest archive is pruned');
  // Skipping protected entries must not stop the prune: the unprotected archives
  // are removed until the cap is met, so one protected entry per round cannot pin
  // the tree above `maxEntries` forever.
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-recent-one.md')), false, 'the prune continues past a protected entry');
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-recent-two.md')), false, 'every unprotected archive is exhausted');
});

// ---------------------------------------------------------------------------
// F4: archive() retention cleanup only probes deletion candidates.
// ---------------------------------------------------------------------------

function archiveRecordFor(id) {
  return {
    id,
    state: 'trial-failed',
    ownerId: 'durability-owner',
    proposal: {
      owner: 'durability-owner',
      why: 'retention probe fixture',
      target: 'plugin:retention',
      impactScope: ['test'],
      successMetrics: ['m'],
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    observations: [],
    latestObservation: {},
    targets: [],
  };
}

async function seedArchiveFiles(archiveDir, ids, { sidecarIds = [], baseMs = Date.UTC(2020, 0, 1) } = {}) {
  for (const [index, id] of ids.entries()) {
    const file = path.join(archiveDir, `${id}.md`);
    await fsp.writeFile(file, `# Evolution experiment ${id}\n\n- state: trial-failed\n`);
    const stamp = new Date(baseMs + index * 10000);
    await fsp.utimes(file, stamp, stamp);
  }
  for (const id of sidecarIds) {
    await fsp.writeFile(path.join(archiveDir, `${id}.failure.json`), '{}\n');
  }
}

/** Count fsp.access/fsp.stat probes against archive entries (.md and
 *  .failure.json) under archiveDir. Other filesystem traffic is ignored. */
function instrumentArchiveProbes(archiveDir) {
  const root = path.resolve(archiveDir);
  const original = { access: fsp.access, stat: fsp.stat };
  const probes = [];
  const record = (op, target) => {
    const resolved = path.resolve(String(target));
    const name = path.basename(resolved);
    if (path.dirname(resolved) === root && (name.endsWith('.md') || name.endsWith('.failure.json'))) {
      probes.push({ op, path: resolved });
    }
  };
  fsp.access = function observedAccess(target, ...args) {
    record('access', target);
    return original.access.call(this, target, ...args);
  };
  fsp.stat = function observedStat(target, ...args) {
    record('stat', target);
    return original.stat.call(this, target, ...args);
  };
  return {
    probes,
    accesses: () => probes.filter((entry) => entry.op === 'access'),
    stats: () => probes.filter((entry) => entry.op === 'stat'),
    restore() {
      fsp.access = original.access;
      fsp.stat = original.stat;
    },
  };
}

test('S6 archive retention below or at maxEntries performs no cleanup probes', async t => {
  const cases = [
    ['below-cap', 10],
    ['at-cap', 6],
  ];
  for (const [label, maxEntries] of cases) {
    const root = await scratchRoot(`archive-retention-${label}`);
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const paths = promotionPaths(root);
    await fsp.mkdir(paths.archiveDir, { recursive: true });
    const core = new EvolutionOrchestrator(orchestratorContext(), {
      ...paths, startupDrift: false, memoryMaxEntries: maxEntries, eventBridge: { emit: () => ({}) },
    });
    const existing = ['exp-a', 'exp-b', 'exp-c', 'exp-d', 'exp-e'];
    await seedArchiveFiles(paths.archiveDir, existing);
    const probe = instrumentArchiveProbes(paths.archiveDir);
    let written;
    try {
      written = await core.archive(archiveRecordFor('exp-fresh'), 'trial-failed');
    } finally {
      probe.restore();
    }
    assert.equal(written, path.join(paths.archiveDir, 'exp-fresh.md'), label);
    for (const name of ['exp-fresh.md', ...existing.map((id) => `${id}.md`)]) {
      assert.equal(await exists(path.join(paths.archiveDir, name)), true, `${label}: ${name} stays`);
    }
    assert.ok(
      probe.probes.length <= 1,
      `${label}: expected the cleanup block to skip probing, got ${probe.probes.length} probe(s): ${JSON.stringify(probe.probes)}`,
    );
  }
});

test('S6 archive retention only probes deletion candidates above maxEntries and keeps no cross-call cache', async t => {
  const root = await scratchRoot('archive-retention-probes');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.mkdir(paths.archiveDir, { recursive: true });
  const core = new EvolutionOrchestrator(orchestratorContext(), {
    ...paths, startupDrift: false, memoryMaxEntries: 13, eventBridge: { emit: () => ({}) },
  });
  const existing = Array.from({ length: 15 }, (_, index) => `exp-old-${String(index).padStart(2, '0')}`);
  await seedArchiveFiles(paths.archiveDir, existing);

  let probe = instrumentArchiveProbes(paths.archiveDir);
  let written;
  try {
    written = await core.archive(archiveRecordFor('exp-fresh-1'), 'trial-failed');
  } finally {
    probe.restore();
  }
  assert.equal(written, path.join(paths.archiveDir, 'exp-fresh-1.md'));
  for (const index of [0, 1, 2]) {
    assert.equal(await exists(path.join(paths.archiveDir, `${existing[index]}.md`)), false, `oldest ${existing[index]} pruned`);
  }
  for (const index of [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]) {
    assert.equal(await exists(path.join(paths.archiveDir, `${existing[index]}.md`)), true, `${existing[index]} stays`);
  }
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-fresh-1.md')), true, 'the fresh archive stays');
  // The old block probed every archive sidecar and stat'ed every archive
  // (15 access + 15 stat, plus the fresh archive for 16+16). The lazy block
  // stats only unprotected candidates and accesses only the examined sidecars.
  assert.ok(probe.accesses().length <= 4, `access probes should be limited to examined candidates: ${JSON.stringify(probe.accesses())}`);
  assert.ok(
    probe.probes.length <= existing.length + 3 + 2,
    `total probes should be O(candidates + excess), got ${probe.probes.length}: ${JSON.stringify(probe.probes)}`,
  );

  // A second archive() call must re-evaluate the current directory rather than
  // reuse protection state from the previous call.
  probe = instrumentArchiveProbes(paths.archiveDir);
  let writtenSecond;
  try {
    writtenSecond = await core.archive(archiveRecordFor('exp-fresh-2'), 'trial-failed');
  } finally {
    probe.restore();
  }
  assert.equal(writtenSecond, path.join(paths.archiveDir, 'exp-fresh-2.md'));
  assert.equal(await exists(path.join(paths.archiveDir, `${existing[3]}.md`)), false, 'the next oldest archive is pruned on the next call');
  assert.equal(await exists(path.join(paths.archiveDir, `${existing[4]}.md`)), true);
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-fresh-1.md')), true);
  assert.ok(probe.accesses().length <= 2, `second call access probes: ${JSON.stringify(probe.accesses())}`);
  assert.ok(probe.probes.length <= 13 + 1 + 2, `second call probes: ${probe.probes.length}`);
});

test('S6 archive retention keeps sidecar pairs, skips protected entries, and keeps pruning past them', async t => {
  const root = await scratchRoot('archive-retention-protected');
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(root);
  await fsp.mkdir(paths.archiveDir, { recursive: true });
  const core = new EvolutionOrchestrator(orchestratorContext(), {
    ...paths, startupDrift: false, memoryMaxEntries: 10, eventBridge: { emit: () => ({}) },
  });
  const existing = Array.from({ length: 12 }, (_, index) => `exp-p-${String(index).padStart(2, '0')}`);
  await seedArchiveFiles(paths.archiveDir, existing, { sidecarIds: ['exp-p-01'] });
  // p-02 is a retryable live record; p-03 is owned by a live promotion journal.
  core.experiments.set('exp-p-02', {
    id: 'exp-p-02', state: 'revert-failed', ownerId: 'durability-owner',
    proposal: archiveRecordFor('exp-p-02').proposal,
    observations: [], latestObservation: {},
  });
  await fsp.mkdir(paths.promotionStateDir, { recursive: true });
  await fsp.writeFile(
    path.join(paths.promotionStateDir, 'journal.json'),
    JSON.stringify({ experimentId: 'exp-p-03', phase: 'canary-observing' }),
  );

  const probe = instrumentArchiveProbes(paths.archiveDir);
  let written;
  try {
    written = await core.archive(archiveRecordFor('exp-fresh'), 'trial-failed');
  } finally {
    probe.restore();
  }
  assert.equal(written, path.join(paths.archiveDir, 'exp-fresh.md'));
  // excess = 13 - 10 = 3: delete p-00, skip protected p-01/02/03, delete p-04 and p-05.
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-p-00.md')), false);
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-p-04.md')), false);
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-p-05.md')), false);
  for (const id of ['exp-p-01', 'exp-p-02', 'exp-p-03', 'exp-p-06', 'exp-p-07', 'exp-p-08', 'exp-p-09', 'exp-p-10', 'exp-p-11']) {
    assert.equal(await exists(path.join(paths.archiveDir, `${id}.md`)), true, `${id} stays`);
  }
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-p-01.failure.json')), true, 'the sidecar stays with its archive');
  assert.equal(await exists(path.join(paths.archiveDir, 'exp-fresh.md')), true);
  // 13 archives exist; the lazy sidecar check probes only candidates it
  // examines (p-00, p-01 sidecar, p-04, p-05), not every archive.
  assert.ok(probe.accesses().length <= 5, `access probes: ${JSON.stringify(probe.accesses())}`);
});

test('S6 archive retention swallows cleanup failures and deletes nothing when protection cannot be built', async t => {
  // (1) Corrupt journal: protection construction throws, the outer catch keeps
  // every archive and archive() still returns the written path.
  {
    const root = await scratchRoot('archive-retention-corrupt-journal');
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const paths = promotionPaths(root);
    await fsp.mkdir(paths.archiveDir, { recursive: true });
    const core = new EvolutionOrchestrator(orchestratorContext(), {
      ...paths, startupDrift: false, memoryMaxEntries: 2, eventBridge: { emit: () => ({}) },
    });
    const existing = ['exp-a', 'exp-b', 'exp-c', 'exp-d'];
    await seedArchiveFiles(paths.archiveDir, existing);
    await fsp.mkdir(paths.promotionStateDir, { recursive: true });
    await fsp.writeFile(path.join(paths.promotionStateDir, 'journal.json'), '{invalid\n');
    const written = await core.archive(archiveRecordFor('exp-fresh'), 'trial-failed');
    assert.equal(written, path.join(paths.archiveDir, 'exp-fresh.md'));
    for (const id of existing) {
      assert.equal(await exists(path.join(paths.archiveDir, `${id}.md`)), true, `corrupt journal keeps ${id}`);
    }
  }
  // (2) Unsafe live experiment id: protectExperiment throws, no archive is deleted.
  {
    const root = await scratchRoot('archive-retention-unsafe-id');
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const paths = promotionPaths(root);
    await fsp.mkdir(paths.archiveDir, { recursive: true });
    const core = new EvolutionOrchestrator(orchestratorContext(), {
      ...paths, startupDrift: false, memoryMaxEntries: 2, eventBridge: { emit: () => ({}) },
    });
    const existing = ['exp-a', 'exp-b', 'exp-c', 'exp-d'];
    await seedArchiveFiles(paths.archiveDir, existing);
    core.experiments.set('exp-unsafe', {
      id: 'unsafe/id', state: 'revert-failed', ownerId: 'durability-owner',
      proposal: archiveRecordFor('exp-unsafe').proposal,
      observations: [], latestObservation: {},
    });
    const written = await core.archive(archiveRecordFor('exp-fresh'), 'trial-failed');
    assert.equal(written, path.join(paths.archiveDir, 'exp-fresh.md'));
    for (const id of existing) {
      assert.equal(await exists(path.join(paths.archiveDir, `${id}.md`)), true, `unsafe id keeps ${id}`);
    }
  }
  // (3) readdir failure: swallowed after the archive was written, nothing pruned.
  {
    const root = await scratchRoot('archive-retention-readdir-fail');
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const paths = promotionPaths(root);
    await fsp.mkdir(paths.archiveDir, { recursive: true });
    const core = new EvolutionOrchestrator(orchestratorContext(), {
      ...paths, startupDrift: false, memoryMaxEntries: 2, eventBridge: { emit: () => ({}) },
    });
    const existing = ['exp-a', 'exp-b', 'exp-c', 'exp-d'];
    await seedArchiveFiles(paths.archiveDir, existing);
    const originalReaddir = fsp.readdir;
    const archiveRoot = path.resolve(paths.archiveDir);
    fsp.readdir = function failingReaddir(target, ...args) {
      if (path.resolve(String(target)) === archiveRoot) {
        throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' });
      }
      return originalReaddir.call(this, target, ...args);
    };
    let written;
    try {
      written = await core.archive(archiveRecordFor('exp-fresh'), 'trial-failed');
    } finally {
      fsp.readdir = originalReaddir;
    }
    assert.equal(written, path.join(paths.archiveDir, 'exp-fresh.md'));
    for (const id of existing) {
      assert.equal(await exists(path.join(paths.archiveDir, `${id}.md`)), true, `readdir failure keeps ${id}`);
    }
  }
  // (4) Unreadable journal (non-ENOENT read error): swallowed, nothing pruned.
  {
    const root = await scratchRoot('archive-retention-journal-unreadable');
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
    const paths = promotionPaths(root);
    await fsp.mkdir(paths.archiveDir, { recursive: true });
    const core = new EvolutionOrchestrator(orchestratorContext(), {
      ...paths, startupDrift: false, memoryMaxEntries: 2, eventBridge: { emit: () => ({}) },
    });
    const existing = ['exp-a', 'exp-b', 'exp-c', 'exp-d'];
    await seedArchiveFiles(paths.archiveDir, existing);
    const journalPath = path.resolve(path.join(paths.promotionStateDir, 'journal.json'));
    const originalReadFile = fsp.readFile;
    fsp.readFile = function failingReadFile(target, ...args) {
      if (path.resolve(String(target)) === journalPath) {
        throw Object.assign(new Error('EACCES: permission denied, open journal'), { code: 'EACCES' });
      }
      return originalReadFile.call(this, target, ...args);
    };
    let written;
    try {
      written = await core.archive(archiveRecordFor('exp-fresh'), 'trial-failed');
    } finally {
      fsp.readFile = originalReadFile;
    }
    assert.equal(written, path.join(paths.archiveDir, 'exp-fresh.md'));
    for (const id of existing) {
      assert.equal(await exists(path.join(paths.archiveDir, `${id}.md`)), true, `unreadable journal keeps ${id}`);
    }
  }
});

