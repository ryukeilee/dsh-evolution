// DSH-EVOLUTION-CHAIN-GAP-01 / P2: a canary rollback can finish on disk and be
// followed by a crash before any conclusion or archive was written. The durable
// rollback receipt written before the journal is removed must let a fresh
// process rebuild the terminal state and report the rollback; `rollback-failed`
// must still keep its journal and produce no such receipt.
//
// Synthetic fixtures only (os.tmpdir()); no real DSH home is read or written.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  EvolutionOrchestrator,
  externalizeEventBridgeEvidence,
  promotionGates,
  recoverInterruptedPromotion,
  readEvidenceSnapshot,
  snapshotEvidenceFromRecord,
  validateTaskBenefit,
  writeDurablePromotion,
} from '../lib/orchestrator.js';
import { createDesktopTaskHost } from '../lib/desktop-task-host.js';
import { normalizeCanaryVerification } from '../lib/canary-verification.js';
import {
  PROTOCOL_VERSION,
  SCHEMA_VERSION,
  mintTaskId,
  taskChannelPaths,
} from '../lib/desktop-task-protocol.js';
import { openSharedExperience } from '../lib/shared-experience.js';
import { collectDiagnostics, resolveEvolutionPaths, summarize } from '../lib/diagnostics.js';
import { strategyFingerprint } from '../lib/experience-plan.js';
import {
  scratchRoot, promotionPaths, orchestratorContext, unitPromotionRuntime,
  execFor, writeJournal, readJournal, exists,
} from './orchestrator-durability-fixtures.mjs';
import { promotionPlan, derivedPluginName } from './promotion-plan-fixture.mjs';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'chain-gap-01-rollback-worker.mjs');
const EXPERIMENT = 'exp-chain-gap-01';
const APPLICABILITY = Object.freeze({ dsh: '0.2.23', cordis: '4.1.0', evolution: '0.2.23' });
const TARGET = 'tool:chain-gap-01';
const STRATEGY = 'prewarm the cache before the first read';
const FINGERPRINT = strategyFingerprint(TARGET, STRATEGY);

async function scene(t, { corruptBackup = false, dshHome = false } = {}) {
  const root = await scratchRoot('chain-gap-rollback');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(dshHome ? path.join(root, 'storages', 'evolution') : root);
  if (dshHome) paths.archiveDir = path.join(paths.presetDir, 'archive', 'experiments');
  paths.promotionRuntime = unitPromotionRuntime();
  const pluginName = derivedPluginName(EXPERIMENT);
  const pluginPath = path.join(paths.pluginRoot, pluginName);
  await fs.mkdir(pluginPath, { recursive: true });
  await fs.mkdir(paths.archiveDir, { recursive: true });
  await fs.mkdir(path.join(paths.promotionStateDir, 'backups'), { recursive: true });
  const rowId = `evolution-promoted-${pluginName.slice(-12)}`;
  const row = `- id: ${rowId}\n  name: "file://${pluginPath}"\n`;
  await fs.writeFile(paths.compositionPath, row);
  const records = promotionPlan(paths, EXPERIMENT, {
    [paths.compositionPath]: { existed: true, before: '[]\n', after: row },
  });
  await fs.writeFile(path.join(paths.promotionStateDir, 'backups', records[0].backup), corruptBackup ? 'corrupt\n' : '[]\n');
  const proposal = {
    owner: 'durability-owner', why: 'rollback crash window', target: TARGET,
    strategy: STRATEGY, strategyFingerprint: FINGERPRINT, applicability: APPLICABILITY,
    impactScope: ['isolated-test'], successMetrics: ['regression recorded'],
    createdAt: '2026-11-27T00:00:00.000Z',
  };
  const record = {
    id: EXPERIMENT, ownerId: 'durability-owner', proposal, observations: [], latestObservation: {},
    runtimeRecovered: true,
  };
  const journal = {
    version: 1,
    phase: 'canary-observing',
    experimentId: EXPERIMENT,
    ownerId: 'durability-owner',
    proposal,
    stateDir: paths.promotionStateDir,
    records,
    evidenceSnapshot: snapshotEvidenceFromRecord(record),
    canary: { promotionTimestamp: null, healthObservationWindow: 2, startupVerified: false, observations: [] },
    durable: { pluginName, pluginPath, rowId },
  };
  await writeJournal(paths, journal);
  const store = openSharedExperience(path.join(root, 'shared-experience'));
  t.after(() => { try { store.close(); } catch { /* already closed */ } });
  return { root, paths, store, proposal };
}

function orchestratorFor(env, warnings = []) {
  return new EvolutionOrchestrator(orchestratorContext(warnings), {
    ...env.paths, startupDrift: false, sharedExperience: env.store,
    eventBridge: { emit: () => ({}) },
  });
}

function findConclusion(env) {
  return env.store.findConclusions({
    target: TARGET, strategyFingerprint: FINGERPRINT, applicability: APPLICABILITY,
  });
}

const regressionArgs = {
  experimentId: EXPERIMENT,
  metricRegression: true,
  barrier: { id: 'window:regression', reached: true },
  startupVerified: true,
  componentHealth: 'active',
  dependenciesPresent: true,
};

test('a crash after rollback and before any conclusion rebuilds the terminal rollback state', async (t) => {
  const env = await scene(t);
  const child = spawnSync(process.execPath, ['--max-old-space-size=4096', WORKER, env.root, EXPERIMENT], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', `child must die inside archive(): ${child.stdout}${child.stderr}`);
  assert.equal(await exists(path.join(env.root, 'crash-marker')), true);
  assert.equal(await exists(env.paths.promotionStateDir), false, 'rollback removed the journal before the crash');
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), false, 'archive was not written before the crash');
  // A promotion draft archive can survive the crash; mere existence must not
  // be mistaken for the terminal rollback rendering.
  await fs.writeFile(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`), `# Evolution experiment ${EXPERIMENT}\n- state: promoting\n\n## Proposal\n- why: draft\n- target: ${TARGET}\n- impact: test\n- success metrics: test\n`);
  assert.equal(findConclusion(env).best?.decision ?? null, null, 'no conclusion was written before the crash');

  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.ok(receipt, 'a durable rollback receipt survives the crash');
  assert.equal(receipt.state, 'rolled-back');
  assert.equal(receipt.decision?.kind, 'regression');
  assert.equal(receipt.proposal?.target, TARGET);

  const warnings = [];
  const recovery = await orchestratorFor(env, warnings).reconcileRollbackConclusions();
  assert.equal(recovery.published, 1, `${JSON.stringify(recovery)} warnings=${JSON.stringify(warnings)}`);
  assert.deepEqual(recovery.rollbacks, [{ experimentId: EXPERIMENT, state: 'rolled-back' }]);
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), true, 'terminal archive rebuilt');
  const archiveText = await fs.readFile(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`), 'utf8');
  assert.match(archiveText, /- state: rolled-back/);
  assert.match(archiveText, /rolled-back-to-last-known-good/, 'the bounded failure detail is restored');
  const conclusion = findConclusion(env);
  assert.equal(conclusion.best?.decision, 'regression');
  assert.equal(conclusion.best?.lastSeen, receipt.decision.at);

  const report = await collectDiagnostics({
    dshHome: env.root, paths: resolveEvolutionPaths({ dshHome: env.root }),
    config: { rollbackConclusionReconciliation: recovery },
  });
  assert.deepEqual(report.rollbackRecovery.recovered, [{ experimentId: EXPERIMENT, state: 'rolled-back' }]);
  assert.match(summarize(report), new RegExp(`recovered rollback\\(s\\): ${EXPERIMENT}`));

  // Repeating startup recovery must not publish a second fact or rewrite the
  // rebuilt archive: the same conclusion identity stays a duplicate.
  const again = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(again.published, 0);
  assert.equal(again.duplicates, 1);
  assert.equal(again.archived, 0);
});

test('a crash between receipt write and journal cleanup finishes cleanup without rolling back twice', async (t) => {
  const env = await scene(t);
  // Interrupt the atomic move that publishes the active state directory's
  // absence. The durable receipt already exists, so the journal must remain a
  // cleanup-only scene and the live canary must refuse to advance it.
  const originalRename = fs.rename;
  fs.rename = async function observedRename(from, to) {
    if (String(from) === env.paths.promotionStateDir) throw new Error('simulated cleanup rename failure');
    return originalRename.call(this, from, to);
  };
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  try {
    await assert.rejects(core.observeCanary(regressionArgs, execFor()), /simulated cleanup rename failure/);
  } finally {
    fs.rename = originalRename;
  }
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.ok(receipt, 'the receipt landed before the interrupted cleanup');
  assert.equal(receipt.state, 'rolled-back');
  assert.equal((await readJournal(env.paths)).phase, 'canary-observing');
  await assert.rejects(core.observeCanary({
    experimentId: EXPERIMENT,
    barrier: { id: 'window:after-receipt', reached: true },
    startupVerified: true, componentHealth: 'active', dependenciesPresent: true,
  }, execFor()), /already rolled back/, 'the live canary reader must not advance a journal whose rollback completed');
  const report = await collectDiagnostics({
    dshHome: env.root, paths: { ...resolveEvolutionPaths({ dshHome: env.root }), ...env.paths },
  });
  const check = report.checks.find((row) => row.id === 'promotion.journal');
  assert.equal(check.evidence.rollbackReceipt, 'ready');
  assert.match(check.summary, /completed/);
  assert.match(check.summary, /cleanup/);
  const recovered = await recoverInterruptedPromotion(env.paths);
  assert.deepEqual(recovered, { recovered: true, status: 'rolled-back-cleaned', experimentId: EXPERIMENT });
  assert.equal(await exists(env.paths.promotionStateDir), false);
  assert.equal((await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT)).rolledBackAt, receipt.rolledBackAt,
    'cleanup did not start a second rollback');
  const result = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(result.published, 1);
});

test('the rollback receipt is bounded and credential-redacted before it reaches disk', async (t) => {
  const env = await scene(t);
  const sentinel = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const oversized = `${sentinel}${'x'.repeat(3 * 1024 * 1024)}`;
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [{ barrierId: oversized }],
    latestObservation: { barrierId: oversized, componentHealth: sentinel },
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  const result = await core.observeCanary(regressionArgs, execFor());
  assert.equal(result.phase, 'rolled-back');
  const sidecar = path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`);
  const stat = await fs.stat(sidecar);
  assert.ok(stat.size < 2 * 1024 * 1024, `receipt must fit the startup reader bound: ${stat.size}`);
  const text = await fs.readFile(sidecar, 'utf8');
  assert.equal(text.includes(sentinel), false, 'no raw credential shape reaches the receipt');
  // The live path already published the conclusion before this normal run;
  // startup reconciliation must recognise it as the same fact, not a second one.
  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.duplicates, 1, JSON.stringify(recovery));
  assert.equal(recovery.published, 0);
});

test('event evidence externalization preserves a pending rollback receipt terminal identity', async (t) => {
  const env = await scene(t);
  const receipt = {
    version: 1, experimentId: EXPERIMENT, state: 'rolled-back', rolledBackAt: '2026-11-27T00:00:01.000Z',
    source: 'rollback-recovery-receipt',
    rollbackResult: { ok: true, status: 'rolled-back-to-last-known-good' },
    decision: { version: 1, kind: 'regression', source: 'canary', at: '2026-11-27T00:00:01.000Z', reasons: [] },
    proposal: env.proposal,
  };
  await fs.writeFile(path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`), `${JSON.stringify(receipt, null, 2)}\n`);
  const result = await externalizeEventBridgeEvidence(env.paths, [{
    experimentId: EXPERIMENT,
    evidence: { source: 'event-bridge', observations: [{ barrierId: 'retained' }], latestObservation: { at: receipt.rolledBackAt } },
  }]);
  assert.equal(result.written, 1);
  const merged = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.equal(merged.experimentId, EXPERIMENT);
  assert.equal(merged.state, 'rolled-back');
  assert.equal(merged.rolledBackAt, receipt.rolledBackAt);
  assert.deepEqual(merged.rollbackResult, receipt.rollbackResult);
  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.published, 1, JSON.stringify(recovery));
});

test('externalization cannot grow a rollback receipt past the cleanup and rebuild bound', async (t) => {
  const env = await scene(t);
  const receipt = {
    version: 1, experimentId: EXPERIMENT, state: 'rolled-back', rolledBackAt: '2026-11-27T00:00:01.000Z',
    source: 'rollback-recovery-receipt',
    rollbackResult: { ok: true, status: 'rolled-back-to-last-known-good' },
    decision: { version: 1, kind: 'regression', source: 'canary', at: '2026-11-27T00:00:01.000Z', reasons: [] },
    proposal: env.proposal,
  };
  const receiptPath = path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`);
  const original = `${JSON.stringify(receipt, null, 2)}\n`;
  await fs.writeFile(receiptPath, original);
  await assert.rejects(externalizeEventBridgeEvidence(env.paths, [{
    experimentId: EXPERIMENT,
    evidence: { source: 'event-bridge', latestObservation: { padding: 'x'.repeat(2 * 1024 * 1024) } },
  }]), (error) => error?.code === 'E_DOMAIN_ROLLBACK_RECEIPT_TOO_LARGE');
  assert.equal(await fs.readFile(receiptPath, 'utf8'), original, 'the only durable receipt stays byte-identical');

  const oversized = { ...receipt, padding: 'x'.repeat(2 * 1024 * 1024) };
  await fs.writeFile(receiptPath, `${JSON.stringify(oversized, null, 2)}\n`);
  await fs.writeFile(path.join(env.paths.promotionStateDir, 'rollback-intent.json'), `${JSON.stringify({
    version: 1, experimentId: EXPERIMENT, phase: 'rollback-started', terminalSnapshot: receipt,
  }, null, 2)}\n`);
  await assert.rejects(recoverInterruptedPromotion(env.paths), /receipt.*invalid/);
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), true);
  const report = await collectDiagnostics({
    dshHome: env.root, paths: { ...resolveEvolutionPaths({ dshHome: env.root }), ...env.paths },
  });
  assert.equal(report.checks.find((row) => row.id === 'promotion.journal').evidence.rollbackReceipt, 'invalid');
  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.published, 0);
  assert.deepEqual(recovery.skipped, [{ experimentId: EXPERIMENT, reason: 'evidence-too-large' }]);
});

test('a failed receipt write leaves a retryable intent, not a reopenable canary', async (t) => {
  const env = await scene(t);
  // Fail the atomic receipt publish after the rollback restored its targets.
  // The receipt path itself stays absent, so live canary/doctor reads can still
  // classify the retryable intent rather than an unreadable completed receipt.
  const sidecarPath = path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`);
  const originalRename = fs.rename;
  fs.rename = async function observedRename(from, to) {
    if (String(to) === sidecarPath) throw new Error('simulated receipt write failure');
    return originalRename.call(this, from, to);
  };
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  try {
    await assert.rejects(core.observeCanary(regressionArgs, execFor()), /simulated receipt write failure/);
  } finally {
    fs.rename = originalRename;
  }
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'rollback-intent.json')), true);
  assert.equal((await readJournal(env.paths)).phase, 'canary-observing');
  assert.equal(await fs.readFile(env.paths.compositionPath, 'utf8'), '[]\n', 'the targets were already rolled back');
  await assert.rejects(core.observeCanary({
    experimentId: EXPERIMENT,
    barrier: { id: 'window:after-failed-receipt', reached: true },
    startupVerified: true, componentHealth: 'active', dependenciesPresent: true,
  }, execFor()), /unfinished rollback/);
  const pendingReport = await collectDiagnostics({
    dshHome: env.root, paths: { ...resolveEvolutionPaths({ dshHome: env.root }), ...env.paths },
  });
  const pendingCheck = pendingReport.checks.find((row) => row.id === 'promotion.journal');
  assert.equal(pendingCheck.evidence.rollbackIntent, 'ready');
  assert.equal(pendingCheck.evidence.rollbackReceipt, 'absent');
  assert.match(pendingCheck.summary, /was started/);
  assert.doesNotMatch(pendingCheck.summary, /completed and its durable receipt is present/);
  assert.match(pendingCheck.remediation, /Restart/);
  const recovered = await recoverInterruptedPromotion(env.paths);
  assert.equal(recovered.status, 'rolled-back', JSON.stringify(recovered));
  assert.equal(await exists(env.paths.promotionStateDir), false);
  assert.ok(await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT), 'receipt completed on retry');
  const result = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(result.published, 1);
});

test('an incomplete rollback intent is invalid, not a restartable rollback', async (t) => {
  const env = await scene(t);
  const intent = { version: 1, experimentId: EXPERIMENT, phase: 'rollback-started', terminalSnapshot: {} };
  await fs.writeFile(path.join(env.paths.promotionStateDir, 'rollback-intent.json'), `${JSON.stringify(intent, null, 2)}\n`);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  await assert.rejects(recoverInterruptedPromotion(env.paths), /invalid/);
  await assert.rejects(core.observeCanary({
    experimentId: EXPERIMENT,
    barrier: { id: 'window:invalid-intent', reached: true },
    startupVerified: true, componentHealth: 'active', dependenciesPresent: true,
  }, execFor()), /invalid/);
  const report = await collectDiagnostics({
    dshHome: env.root, paths: { ...resolveEvolutionPaths({ dshHome: env.root }), ...env.paths },
  });
  const check = report.checks.find((row) => row.id === 'promotion.journal');
  assert.equal(check.level, 'blocked');
  assert.equal(check.evidence.rollbackIntent, 'invalid');
  assert.equal(await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT), null);
});

test('a rollback intent without rebuild identity is invalid before any target is touched', async (t) => {
  const env = await scene(t);
  const terminal = {
    experimentId: EXPERIMENT, state: 'rolled-back', rolledBackAt: '2026-11-27T00:00:01.000Z',
    decision: { version: 1, kind: 'regression', source: 'canary', at: '2026-11-27T00:00:01.000Z' },
    proposal: env.proposal,
  };
  const variants = [
    { ...terminal, proposal: undefined },
    { ...terminal, proposal: { ...env.proposal, applicability: undefined } },
    { ...terminal, proposal: { ...env.proposal, target: '' } },
    { ...terminal, rolledBackAt: '' },
    { ...terminal, decision: { kind: 'benefit' } },
    { ...terminal, padding: 'x'.repeat(2 * 1024 * 1024) },
  ];
  for (const terminalSnapshot of variants) {
    const intent = { version: 1, experimentId: EXPERIMENT, phase: 'rollback-started', terminalSnapshot };
    await fs.writeFile(path.join(env.paths.promotionStateDir, 'rollback-intent.json'), `${JSON.stringify(intent, null, 2)}\n`);
    await assert.rejects(recoverInterruptedPromotion(env.paths), /intent.*invalid/);
    assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), true);
    assert.equal(await fs.readFile(env.paths.compositionPath, 'utf8').then((text) => text.includes('evolution-promoted-')), true,
      'invalid intent must not start a rollback');
  }
});

test('a deeply nested intent is invalid without breaking startup recovery or doctor', async (t) => {
  const env = await scene(t);
  const terminal = {
    experimentId: EXPERIMENT, state: 'rolled-back', rolledBackAt: '2026-11-27T00:00:01.000Z',
    decision: { version: 1, kind: 'regression', source: 'canary', at: '2026-11-27T00:00:01.000Z' },
    proposal: env.proposal,
  };
  const terminalJson = JSON.stringify(terminal).slice(0, -1);
  const deep = `${'{"next":'.repeat(2000)}"leaf"${'}'.repeat(2000)}`;
  const intentText = `{"version":1,"experimentId":${JSON.stringify(EXPERIMENT)},"phase":"rollback-started","terminalSnapshot":${terminalJson},"deep":${deep}}}\n`;
  await fs.writeFile(path.join(env.paths.promotionStateDir, 'rollback-intent.json'), intentText);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  await assert.rejects(recoverInterruptedPromotion(env.paths), /intent.*invalid/);
  await assert.rejects(core.observeCanary({
    experimentId: EXPERIMENT,
    barrier: { id: 'window:deep-intent', reached: true },
    startupVerified: true, componentHealth: 'active', dependenciesPresent: true,
  }, execFor()), /invalid/);
  const report = await collectDiagnostics({
    dshHome: env.root, paths: { ...resolveEvolutionPaths({ dshHome: env.root }), ...env.paths },
  });
  const check = report.checks.find((row) => row.id === 'promotion.journal');
  assert.equal(check.level, 'blocked');
  assert.equal(check.evidence.rollbackIntent, 'invalid');
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), true);
  assert.equal(await fs.readFile(env.paths.compositionPath, 'utf8').then((text) => text.includes('evolution-promoted-')), true);
});

test('an oversized ordinary canary sidecar is not mistaken for a damaged rollback receipt', async (t) => {
  const env = await scene(t);
  const sidecar = {
    ...snapshotEvidenceFromRecord({ id: EXPERIMENT, proposal: env.proposal }),
    padding: 'x'.repeat(2 * 1024 * 1024),
  };
  await fs.writeFile(path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`), `${JSON.stringify(sidecar, null, 2)}\n`);
  const pending = await recoverInterruptedPromotion(env.paths);
  assert.equal(pending.status, 'canary-pending');
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  const observed = await core.observeCanary({
    experimentId: EXPERIMENT,
    barrier: { id: 'window:ordinary-sidecar', reached: true },
    startupVerified: true, componentHealth: 'active', dependenciesPresent: true,
  }, execFor());
  assert.equal(observed.phase, 'canary-observing');
  const report = await collectDiagnostics({
    dshHome: env.root, paths: { ...resolveEvolutionPaths({ dshHome: env.root }), ...env.paths },
  });
  const check = report.checks.find((row) => row.id === 'promotion.journal');
  assert.equal(check.evidence.rollbackReceipt, 'not-rollback');
  assert.equal(check.level, 'degraded');
});

test('an invalid completed receipt blocks cleanup even when the intent is valid', async (t) => {
  const env = await scene(t);
  const validTerminal = {
    version: 1, experimentId: EXPERIMENT, state: 'rolled-back', rolledBackAt: '2026-11-27T00:00:01.000Z',
    decision: { version: 1, kind: 'regression', source: 'canary', at: '2026-11-27T00:00:01.000Z' },
    proposal: env.proposal,
  };
  await fs.writeFile(path.join(env.paths.promotionStateDir, 'rollback-intent.json'), `${JSON.stringify({
    version: 1, experimentId: EXPERIMENT, phase: 'rollback-started', terminalSnapshot: validTerminal,
  }, null, 2)}\n`);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  const variants = [
    { ...validTerminal, rolledBackAt: '' },
    { ...validTerminal, rolledBackAt: 'not-a-timestamp' },
    { ...validTerminal, decision: undefined },
    { ...validTerminal, decision: { ...validTerminal.decision, at: 'not-a-timestamp' } },
    { ...validTerminal, proposal: undefined },
    { ...validTerminal, proposal: { ...env.proposal, applicability: undefined } },
  ];
  for (const receipt of variants) {
    await fs.writeFile(path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`), `${JSON.stringify(receipt, null, 2)}\n`);
    await assert.rejects(recoverInterruptedPromotion(env.paths), /receipt.*invalid/);
    await assert.rejects(core.observeCanary({
      experimentId: EXPERIMENT,
      barrier: { id: 'window:invalid-receipt', reached: true },
      startupVerified: true, componentHealth: 'active', dependenciesPresent: true,
    }, execFor()), /invalid rollback receipt/);
    assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), true);
    const report = await collectDiagnostics({
      dshHome: env.root, paths: { ...resolveEvolutionPaths({ dshHome: env.root }), ...env.paths },
    });
    const check = report.checks.find((row) => row.id === 'promotion.journal');
    assert.equal(check.level, 'blocked');
    assert.equal(check.evidence.rollbackReceipt, 'invalid');
    const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
    assert.equal(recovery.published, 0);
    assert.deepEqual(recovery.skipped, [{ experimentId: EXPERIMENT, reason: 'invalid-rollback-receipt' }]);
  }
});

test('an interrupted recursive cleanup leaves no active state directory and does not hold the live claim', async (t) => {
  const env = await scene(t);
  const originalRm = fs.rm;
  let cleanupDir = null;
  fs.rm = async function observedRm(target, options) {
    if (String(target).startsWith(`${env.paths.promotionStateDir}.cleanup-`)) {
      cleanupDir = String(target);
      throw new Error('simulated cleanup interruption');
    }
    return originalRm.call(this, target, options);
  };
  const warnings = [];
  const core = orchestratorFor(env, warnings);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  let result;
  try {
    result = await core.observeCanary(regressionArgs, execFor());
  } finally {
    fs.rm = originalRm;
  }
  assert.equal(result.phase, 'rolled-back');
  assert.equal(result.rollbackCleanup, 'pending');
  assert.equal(core.experiments.get(EXPERIMENT).state, 'rolled-back');
  assert.ok(warnings.some((row) => row.includes('cleanup remains')), JSON.stringify(warnings));
  assert.ok(cleanupDir);
  assert.equal(await exists(env.paths.promotionStateDir), false, 'the active state path was atomically removed');
  assert.equal(await exists(cleanupDir), true, 'the moved copy is the only interrupted cleanup residue');
  assert.ok(await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT));
  assert.deepEqual(await recoverInterruptedPromotion(env.paths), { recovered: false, status: 'none' });
  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.published, 0, JSON.stringify(recovery));
  assert.equal(recovery.duplicates, 1);
});

test('a failed parent fsync preserves the moved rollback directory while the live rollback still terminates', async (t) => {
  const env = await scene(t);
  const originalRename = fs.rename;
  const originalFsync = nodeFs.fsyncSync;
  let moved = false;
  let failed = false;
  let cleanupDir = null;
  fs.rename = async function observedRename(from, to) {
    const result = await originalRename.call(this, from, to);
    if (String(from) === env.paths.promotionStateDir) {
      moved = true;
      cleanupDir = String(to);
    }
    return result;
  };
  nodeFs.fsyncSync = function observedFsync(descriptor) {
    if (moved && !failed) {
      failed = true;
      throw new Error('simulated parent fsync failure');
    }
    return originalFsync.call(this, descriptor);
  };
  const warnings = [];
  const core = orchestratorFor(env, warnings);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  let result;
  try {
    result = await core.observeCanary(regressionArgs, execFor());
  } finally {
    fs.rename = originalRename;
    nodeFs.fsyncSync = originalFsync;
  }
  assert.equal(failed, true);
  assert.equal(result.phase, 'rolled-back');
  assert.equal(result.rollbackCleanup, 'pending');
  assert.equal(core.experiments.get(EXPERIMENT).state, 'rolled-back');
  assert.ok(cleanupDir);
  assert.equal(await exists(env.paths.promotionStateDir), false);
  assert.equal(await exists(cleanupDir), true, 'an unconfirmed rename must not be followed by recursive deletion');
  assert.ok(warnings.some((row) => row.includes('cleanup remains')), JSON.stringify(warnings));
});

test('an unreadable rollback intent blocks recovery, live canary advancement and the doctor', async (t) => {
  const env = await scene(t);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  const intentPath = path.join(env.paths.promotionStateDir, 'rollback-intent.json');
  // A directory at the intent path makes reads fail with EISDIR even for a
  // privileged test process; ENOENT is the only "no intent started" signal.
  await fs.mkdir(intentPath, { recursive: true });
  await assert.rejects(recoverInterruptedPromotion(env.paths), /intent is unreadable/);
  await assert.rejects(core.observeCanary({
    experimentId: EXPERIMENT,
    barrier: { id: 'window:unreadable-intent', reached: true },
    startupVerified: true, componentHealth: 'active', dependenciesPresent: true,
  }, execFor()), /intent is unreadable/);
  const diagPaths = { ...resolveEvolutionPaths({ dshHome: env.root }), ...env.paths };
  const report = await collectDiagnostics({ dshHome: env.root, paths: diagPaths });
  const check = report.checks.find((row) => row.id === 'promotion.journal');
  assert.equal(check.level, 'blocked');
  assert.equal(check.evidence.rollbackIntent, 'unreadable', JSON.stringify(check.evidence));
});

test('a trimmed receipt still carries the probe applicability the live publisher used', async (t) => {
  const env = await scene(t);
  const otherVersions = { dsh: '0.2.22', cordis: '4.1.0', evolution: '0.2.22' };
  const proposal = {
    ...env.proposal, applicability: otherVersions,
    successMetrics: Array.from({ length: 40 }, (_, i) => `metric-${i}-${'x'.repeat(60000)}`),
  };
  const latestObservation = { at: '2026-11-27T00:00:00.000Z', probe: { versions: APPLICABILITY, comparison: { regression: true } } };
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal, observations: [], latestObservation,
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  const result = await core.observeCanary(regressionArgs, execFor());
  assert.equal(result.phase, 'rolled-back');
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.ok(receipt);
  assert.ok((await fs.stat(path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`))).size < 2 * 1024 * 1024);
  assert.deepEqual(receipt.latestObservation?.probe?.versions, APPLICABILITY, 'probe versions survive the trimming');
  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.duplicates, 1, JSON.stringify(recovery));
  assert.equal(recovery.published, 0, 'no second conclusion under the proposal versions');
  assert.equal(findConclusion(env).best?.decision, 'regression');
});

test('applicability extras are projected out of the durable receipt', async (t) => {
  const env = await scene(t);
  const sentinel = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const probeVersions = { ...APPLICABILITY, token: sentinel, extra: 'x'.repeat(3 * 1024 * 1024) };
  const proposal = {
    ...env.proposal,
    applicability: { ...APPLICABILITY, token: sentinel },
    successMetrics: Array.from({ length: 40 }, (_, i) => `metric-${i}-${'x'.repeat(60000)}`),
  };
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal, observations: [], latestObservation: { probe: { versions: probeVersions } },
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  const result = await core.observeCanary(regressionArgs, execFor());
  assert.equal(result.phase, 'rolled-back');
  const sidecar = path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`);
  const text = await fs.readFile(sidecar, 'utf8');
  assert.equal(text.includes(sentinel), false, 'credential-shaped version extras are not persisted');
  assert.ok((await fs.stat(sidecar)).size < 2 * 1024 * 1024);
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.deepEqual(receipt.latestObservation.probe.versions, APPLICABILITY);
  assert.deepEqual(receipt.proposal.applicability, APPLICABILITY);
  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.duplicates + recovery.published, 1, JSON.stringify(recovery));
  assert.equal(findConclusion(env).best?.decision, 'regression');
});

test('an oversized proposal cannot block the rollback or overflow the receipt reader', async (t) => {
  const env = await scene(t);
  const proposal = { ...env.proposal, successMetrics: Array.from({ length: 40 }, (_, i) => `metric-${i}-${'x'.repeat(60000)}`) };
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  const result = await core.observeCanary(regressionArgs, execFor());
  assert.equal(result.phase, 'rolled-back');
  assert.equal(await exists(path.join(env.paths.pluginRoot, derivedPluginName(EXPERIMENT))), false, 'rollback was not blocked by receipt construction');
  assert.equal(await exists(env.paths.promotionStateDir), false);
  const sidecar = path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`);
  assert.ok((await fs.stat(sidecar)).size < 2 * 1024 * 1024);
  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.duplicates, 1, JSON.stringify(recovery));
  assert.deepEqual(recovery.rollbacks, [], 'an already-published conclusion is not a new recovery');
  const report = await collectDiagnostics({
    dshHome: env.root, paths: resolveEvolutionPaths({ dshHome: env.root }),
    config: { rollbackConclusionReconciliation: recovery },
  });
  assert.equal(report.rollbackRecovery, undefined, 'a duplicate is not reported as a recovered rollback');
});

test('a duplicate archive render is not counted as a rebuilt terminal archive', async (t) => {
  const env = await scene(t);
  const receipt = {
    version: 1, state: 'rolled-back', rolledBackAt: '2026-11-27T00:00:01.000Z', experimentId: EXPERIMENT,
    decision: { version: 1, kind: 'regression', source: 'canary', at: '2026-11-27T00:00:01.000Z', reasons: [] },
    proposal: env.proposal,
  };
  await fs.mkdir(env.paths.archiveDir, { recursive: true });
  await fs.writeFile(path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`), `${JSON.stringify(receipt, null, 2)}\n`);
  const core = orchestratorFor(env);
  // Emulates archive()'s memory-dedup early return: no Markdown is written.
  core.archive = async () => path.join(env.paths.archiveDir, `${EXPERIMENT}.md`);
  const recovery = await core.reconcileRollbackConclusions();
  assert.equal(recovery.archived, 0, JSON.stringify(recovery));
  assert.equal(recovery.published, 0);
  assert.equal(recovery.failed.some((row) => row.reason === 'archive-failed'), true);
  assert.deepEqual(recovery.rollbacks, []);
});

test('an unavailable startup health probe is not reported as a measured canary regression', async (t) => {
  const env = await scene(t);
  const pluginName = derivedPluginName(EXPERIMENT);
  const pluginPath = path.join(env.paths.pluginRoot, pluginName);
  await fs.mkdir(path.join(pluginPath, 'lib'), { recursive: true });
  await fs.writeFile(path.join(pluginPath, 'package.json'), JSON.stringify({ name: pluginName, main: 'lib/index.js' }));
  await fs.writeFile(path.join(pluginPath, 'lib/index.js'), 'module.exports = {};\n');
  const rowId = `evolution-promoted-${pluginName.slice(-12)}`;
  const composition = JSON.stringify([
    { id: rowId, name: pathToFileURL(path.join(pluginPath, 'lib', 'index.js')).href },
  ]);
  await fs.writeFile(env.paths.compositionPath, composition);
  // Keep the journal's CAS baseline in step with the fixture, so a rollback
  // (the pre-fix behaviour) can actually complete and publish its conclusion.
  const journal = await readJournal(env.paths);
  journal.records[0].expectedAfter = createHash('sha256').update(composition).digest('hex');
  await writeJournal(env.paths, journal);
  // A host that has not wired the official Include adapter cannot answer the
  // health question at all: this is the unavailable case, not a proved failure.
  const unwired = { ...env.paths, promotionRuntime: undefined };
  const journalFile = path.join(env.paths.promotionStateDir, 'journal.json');
  const journalBefore = await fs.readFile(journalFile, 'utf8');
  const emitted = [];
  const core = new EvolutionOrchestrator(orchestratorContext(), {
    ...unwired, startupDrift: false, sharedExperience: env.store,
    eventBridge: { emit: (type, record, payload) => { emitted.push({ type, payload }); return {}; } },
  });

  const result = await core.verifyStartupCanary(execFor().agent);
  assert.equal(result.ok, true, 'an unavailable verification is not an operation failure');
  assert.equal(result.phase, 'canary-observing', 'the canary stays in observing');
  assert.equal(result.verification, 'unavailable', 'the reason for not advancing is explicit');
  assert.match(result.reason, /official Include adapter/, 'the bounded error summary is returned');
  assert.equal(await fs.readFile(journalFile, 'utf8'), journalBefore, 'no observation or startupVerified was written');
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), false, 'no regression archive was written');
  assert.equal(findConclusion(env).best?.decision ?? null, null, 'no regression conclusion was published');
  assert.equal(emitted.length, 1, 'exactly one event explains the unavailable verification');
  assert.equal(emitted[0].type, 'canary-verification-unavailable');
  assert.equal(emitted[0].payload.learn, false, 'the event is not a durable failure lesson');

  // The adapter's `health()` catches a file-system incident and rethrows it with
  // its code: the promotion is unproven, not broken. This has to run before any
  // rolling-back shape, because a rollback clears the journal this test reuses.
  env.paths.promotionRuntime.health = async () => { throw Object.assign(new Error('transport EIO'), { code: 'EIO' }); };
  const transport = await orchestratorFor(env).verifyStartupCanary(execFor().agent);
  assert.equal(transport.phase, 'canary-observing', 'an EIO from the health probe does not roll back');
  assert.equal(transport.verification, 'unavailable');
  assert.equal(await fs.readFile(journalFile, 'utf8'), journalBefore, 'the journal is untouched by an EIO');

  // A proved-inactive entry looks identical to the caller (a rejection) but is a
  // regression: the adapter throws exactly when the entry is not active.
  env.paths.promotionRuntime.health = async () => {
    throw new Error('Evolution promoted Include entry is not active: ' + rowId);
  };
  const inactive = await orchestratorFor(env).verifyStartupCanary(execFor().agent);
  assert.equal(inactive.phase, 'rolled-back', 'a proved-inactive entry is still a regression');
  assert.equal(findConclusion(env).best?.decision, 'regression');
});

test('a workload canary obligation cannot be satisfied by health observations', async (t) => {
  const env = await scene(t);
  const bindingDigest = createHash('sha256').update('workload-canary-binding').digest('hex');
  const verification = {
    kind: 'candidate-workload',
    targetTool: 'stats_tool',
    bindingDigest,
    requiredObservations: 1,
  };
  const journal = await readJournal(env.paths);
  journal.canary.verification = verification;
  journal.canary.startupVerified = true;
  await writeJournal(env.paths, journal);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: structuredClone(journal.canary),
  });
  const healthArgs = (id) => ({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false,
    barrier: { id, reached: true }, evidence: { source: 'new-session-startup' },
  });
  const first = await core.observeCanary(healthArgs('health-1'), execFor());
  assert.equal(first.stable, false, 'a health observation cannot satisfy a workload obligation');
  assert.equal(first.remainingWorkload, 1);
  const second = await core.observeCanary(healthArgs('health-2'), execFor());
  assert.equal(second.stable, false, 'filling the health window cannot commit stable without workload evidence');
  assert.equal(second.remainingWorkload, 1);
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), true);
  const afterHealth = await readJournal(env.paths);
  assert.equal(afterHealth.canary.observations.length, 2);
  assert.ok(afterHealth.canary.observations.every((entry) => entry.verificationKind === 'health'));

  const stable = await core.observeCanary({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false, verificationKind: 'workload',
    barrier: { id: 'workload-1', reached: true },
    evidence: { workloadCheck: { bindingDigest, matched: true } },
  }, execFor());
  assert.equal(stable.stable, true, 'a matching bound workload observation clears the obligation');
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false);
  assert.equal(findConclusion(env).best?.decision, 'adopted');
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.equal(receipt.decision?.kind, 'benefit');
  assert.equal(receipt.stableCommittedAt !== undefined, true);
  const memory = orchestratorFor(env).memory.data.entries;
  assert.equal(memory.some((entry) => entry.status === 'active'), false, 'a stable commit does not leave active failure learning');
});

test('a mismatched workload canary claim rolls back and records negative learning', async (t) => {
  const env = await scene(t);
  const bindingDigest = createHash('sha256').update('workload-canary-binding').digest('hex');
  const journal = await readJournal(env.paths);
  const composition = await fs.readFile(env.paths.compositionPath, 'utf8');
  journal.records[0].expectedAfter = createHash('sha256').update(composition).digest('hex');
  journal.canary.verification = {
    kind: 'candidate-workload',
    targetTool: 'stats_tool',
    bindingDigest,
    requiredObservations: 1,
  };
  await writeJournal(env.paths, journal);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: structuredClone(journal.canary),
  });
  const result = await core.observeCanary({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false, verificationKind: 'workload',
    barrier: { id: 'workload-mismatch', reached: true },
    evidence: { workloadCheck: { bindingDigest: 'f'.repeat(64), matched: true } },
  }, execFor());
  assert.equal(result.ok, false);
  assert.match(String(result.phase), /rolled-back/);
  assert.equal(result.rollback, 'last-known-good');
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false);
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.equal(receipt.state, 'rolled-back');
  assert.equal(receipt.decision?.kind, 'regression');
  assert.equal(findConclusion(env).best?.decision, 'regression');
  const memory = orchestratorFor(env).memory.data.entries;
  assert.ok(memory.some((entry) => entry.status === 'active'), 'the regression is recorded as durable failure learning');
});

const SAMPLES_EXPERIMENT = 'exp-samples-only-01';
const SAMPLES_TARGET = 'plugin:samples-only-01';
const SAMPLES_STRATEGY = 'prefer the candidate statistics tool for deterministic samples';
const SAMPLES_APPLICABILITY = Object.freeze({ dsh: '0.3.0-rc.3', cordis: '4.2.1', evolution: '0.4.0' });
const SAMPLES_FINGERPRINT = strategyFingerprint(SAMPLES_TARGET, SAMPLES_STRATEGY);

function findSamplesConclusion(env) {
  return env.store.findConclusions({
    target: SAMPLES_TARGET, strategyFingerprint: SAMPLES_FINGERPRINT, applicability: SAMPLES_APPLICABILITY,
  });
}

function samplesOnlyTaskPlan(toolName = 'stats_samples_tool') {
  return {
    proposal: {
      why: 'deterministic samples for a task-only tool candidate', target: SAMPLES_TARGET, impactScope: ['test'],
      successMetrics: ['samples match and paired task evidence improves'], strategy: SAMPLES_STRATEGY,
      rootCause: 'fixture', benefitModel: { kind: 'workflow' },
    },
    composition: {
      name: 'samples-only', purpose: 'task-only tool candidate',
      code: { host: "return { name: 'samples-only', inject: [], apply() {} };" },
    },
    verification: {
      targetTool: toolName,
      observations: 2,
      samples: [
        { label: 'letters', tool: toolName, arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } },
        { label: 'lines', tool: toolName, arguments: { text: 'a\nb' }, expected: { characters: 3, lines: 2 } },
      ],
      task: { id: 'sample-task', prompt: 'Report text statistics for the two sample inputs.', expect: 'both sample values match exactly', runs: 3 },
    },
    requestedTargetProfiles: ['acp'],
  };
}

function samplesOnlyDescriptor(plan, overrides = {}) {
  return {
    tool: plan.verification.targetTool,
    samples: plan.verification.samples.map((sample) => ({
      label: sample.label, arguments: sample.arguments ?? {}, expected: sample.expected,
    })),
    observations: plan.verification.observations,
    ...overrides,
  };
}

function samplesOnlyTaskArtifact(plan, taskId) {
  const sha = (value) => createHash('sha256').update(String(value)).digest('hex');
  const task = plan.verification.task;
  const baseline = { sessions: 3, correct: 3, failures: 0, turns: 12, toolCalls: 12, tokens: 10000, durationMs: 3000 };
  const candidate = { sessions: 3, correct: 3, failures: 0, turns: 9, toolCalls: 9, tokens: 9500, durationMs: 2500 };
  return {
    schemaVersion: 1, kind: 'paired-real-session', complete: true, taskId,
    task: { id: task.id, promptSha256: sha(task.prompt), expectSha256: sha(task.expect) },
    candidateHostSha256: sha(plan.composition.code.host),
    model: 'test/model',
    host: { dsh: SAMPLES_APPLICABILITY.dsh, cordis: SAMPLES_APPLICABILITY.cordis },
    runs: { baseline: 3, candidate: 3 },
    baseline, candidate,
    adoption: { sessionsUsingCandidate: 3, sessionsExercised: 0 },
    rounds: {
      baseline: [1, 2, 3].map((round) => ({ round, turns: 4, toolCalls: 4, correct: true, failures: 0, usedCandidate: false, exercised: false })),
      candidate: [1, 2, 3].map((round) => ({ round, turns: 3, toolCalls: 3, correct: true, failures: 0, usedCandidate: true, exercised: false })),
    },
  };
}

async function createSamplesOnlyEnv(t) {
  const root = await scratchRoot('samples-only');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = promotionPaths(path.join(root, 'storages', 'evolution'));
  paths.archiveDir = path.join(paths.presetDir, 'archive', 'experiments');
  paths.promotionRuntime = unitPromotionRuntime();
  await fs.mkdir(paths.presetDir, { recursive: true });
  await fs.mkdir(paths.archiveDir, { recursive: true });
  await fs.mkdir(paths.pluginRoot, { recursive: true });
  await fs.writeFile(paths.compositionPath, '[]\n');
  const store = openSharedExperience(path.join(root, 'shared-experience'));
  t.after(() => { try { store.close(); } catch {} });
  return { root, paths, store };
}

function samplesOnlyExperimentRecord(plan, ownerId, latestObservation = {}) {
  return {
    id: SAMPLES_EXPERIMENT,
    ownerId,
    state: 'promoting',
    targets: [],
    runtimeRecovered: true,
    observations: [],
    latestObservation,
    proposal: {
      owner: ownerId, why: plan.proposal.why, target: plan.proposal.target,
      impactScope: [...plan.proposal.impactScope], successMetrics: [...plan.proposal.successMetrics],
      strategy: plan.proposal.strategy, strategyFingerprint: SAMPLES_FINGERPRINT,
      applicability: SAMPLES_APPLICABILITY, improvement: 'tool', benefitModel: { kind: 'workflow' },
      rootCause: plan.proposal.rootCause, createdAt: '2026-12-17T00:00:00.000Z',
    },
  };
}

async function writeSamplesOnlyHostTask(home, taskId, plan, normalized, phase = 'canary-observing', samplesOverride = undefined) {
  const channel = taskChannelPaths(home);
  await fs.mkdir(channel.inbox, { recursive: true });
  await fs.mkdir(channel.state, { recursive: true });
  await fs.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    createdAt: new Date().toISOString(), requester: { profile: 'acp', sessionId: 'chain-gap' },
    plan, cwd: home,
  }));
  const samples = samplesOverride ?? normalized.descriptor;
  await fs.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: SAMPLES_EXPERIMENT, candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: SAMPLES_EXPERIMENT },
    canaryVerification: {
      kernel: {
        kind: normalized.kind, targetTool: normalized.targetTool,
        bindingDigest: normalized.bindingDigest, requiredObservations: normalized.requiredObservations,
      },
      samples,
      observations: normalized.requiredObservations,
    },
  }));
}

function samplesOnlyHostContext(core, plan, {
  ownerId, taskId, artifact = null, toolCalls = [], canaryCalls = [], injectRef = { mode: null, afterObservations: 1 },
  candidateExecute = null, candidateVisible = { value: true }, live = false,
} = {}) {
  const stats = (args) => ({ characters: args.text.length, lines: args.text.split('\n').length });
  if (live) candidateVisible.value = false;
  let latestObservation = {};
  const candidateTool = plan.verification.targetTool;
  const tools = new Map();
  if (live) {
    const digestHost = createHash('sha256').update(plan.composition.code.host).digest('hex');
    const proposal = {
      ...plan.proposal, owner: ownerId, improvement: 'tool', benefitModel: { kind: 'workflow' },
    };
    tools.set('evolution_runtime_inspect', { execute: async () => ({ components: [], services: [], events: [] }) });
    tools.set('evolution_runtime_propose', { execute: async () => ({ ok: true }) });
    tools.set('evolution_propose', { execute: async () => ({ ok: true, experimentId: SAMPLES_EXPERIMENT, phase: 'proposed' }) });
    tools.set('evolution_trial', { execute: async () => { candidateVisible.value = true; return { ok: true, phase: 'trial' }; } });
    tools.set('evolution_measure', { execute: async (args) => {
      const verdict = validateTaskBenefit(args.observation.taskBenefit, {
        hostSha256: digestHost, taskId: args.taskId, improvement: 'tool', applicability: SAMPLES_APPLICABILITY,
      });
      assert.equal(verdict.ok, true, verdict.issues?.join('; '));
      assert.equal(verdict.benefit, true, 'the task-only artifact proves efficiency benefit');
      latestObservation = {
        solvesProblem: true, evidenceKind: 'task-coupled', taskBenefit: verdict.artifact, taskBenefitVerified: true,
        repeatable: true, regressionPassed: true, reversible: true,
        cleanupEvidence: 'disposed the trial and proved the captured baseline', orphanResources: ['none'],
        metrics: { taskBenefit: 1 }, observationWindow: `task:${plan.verification.task.id}`,
        sampleCount: 3, benefitEvidence: 'paired task sessions improved with correct outputs',
      };
      const gates = promotionGates({
        proposal: { ...proposal, applicability: SAMPLES_APPLICABILITY },
        latestObservation, runtimeRecovered: true,
      });
      assert.equal(gates.eligible, true, JSON.stringify(gates));
      return { ok: true, experimentId: SAMPLES_EXPERIMENT, phase: 'measured', gates, decision: { kind: 'benefit', eligible: true } };
    } });
    tools.set('evolution_promote', { execute: async (args) => {
      const gates = promotionGates({
        proposal: { ...proposal, applicability: SAMPLES_APPLICABILITY },
        latestObservation, runtimeRecovered: true,
      });
      if (args.confirmation !== true) {
        return { ok: false, experimentId: SAMPLES_EXPERIMENT, phase: 'awaiting-owner-confirmation', gates, decision: { kind: 'benefit', eligible: true } };
      }
      const obligation = args.canaryVerification ? normalizeCanaryVerification(args.canaryVerification) : null;
      if (args.canaryVerification && obligation === null) throw new Error('invalid canary obligation in fixture');
      const record = samplesOnlyExperimentRecord(plan, ownerId, latestObservation);
      await writeDurablePromotion({
        experiment: record,
        packageInspection: { code: { host: plan.composition.code.host } },
        paths: core.paths,
        canaryWindow: args.canaryWindow,
        canaryVerification: obligation,
      });
      const recorded = obligation ? {
        kind: obligation.kind, targetTool: obligation.targetTool,
        bindingDigest: obligation.bindingDigest, requiredObservations: obligation.requiredObservations,
      } : null;
      return { ok: true, experimentId: SAMPLES_EXPERIMENT, phase: 'canary-observing', ...(recorded ? { canaryVerification: recorded } : {}) };
    } });
  }
  tools.set('evolution_canary_observe', { execute: async (args, exec) => {
    canaryCalls.push(structuredClone(args));
    return core.observeCanary(args, {
      agent: { id: exec?.agent?.id ?? ownerId },
      signal: exec?.signal ?? new AbortController().signal,
    });
  } });
  tools.set('evolution_revert', { execute: async (args, exec) => core.revert(args, {
    agent: { id: exec?.agent?.id ?? ownerId },
    signal: exec?.signal ?? new AbortController().signal,
  }) });
  tools.set(candidateTool, { execute: async (args) => {
    toolCalls.push({ tool: candidateTool, arguments: structuredClone(args) });
    return (candidateExecute ?? stats)(args);
  } });
  return {
    logger: { warn() {} },
    effect() {},
    agents: { create: async (options) => ({ agent: { id: options.sessionId }, dispose: async () => {} }) },
    get(name) { return name === 'loader' ? { await: async () => {} } : null; },
    tools: {
      get(name) {
        if (name === candidateTool) return candidateVisible.value ? tools.get(name) : null;
        return tools.get(name) ?? null;
      },
      execute: async (input) => {
        const call = input.calls[0];
        const tool = tools.get(call.name);
        if (!tool) {
          return { results: [{ callId: call.id, result: { isError: true, error: { message: 'missing tool', info: { code: 'UNKNOWN_TOOL' } } } }], additionalContexts: [], concluded: false };
        }
        if (live && call.name === candidateTool && injectRef.mode !== null
          && canaryCalls.filter((entry) => entry.metricRegression !== true).length >= injectRef.afterObservations) {
          if (injectRef.mode === 'no-result') return { results: [], additionalContexts: [], concluded: false };
          await waitForSignalAbort(input.signal);
        }
        const value = await tool.execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
        return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
      },
    },
  };
}

async function waitForSignalAbort(signal) {
  await new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    let timer = null;
    const cleanup = () => {
      if (timer !== null) { clearTimeout(timer); timer = null; }
      signal?.removeEventListener?.('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    // Node 22 can resolve the event loop while only an AbortSignal.timeout()
    // timer remains; keep it alive with a bounded referenced fallback that is
    // cleared on abort. The assertion still depends on the real host signal.
    timer = setTimeout(() => {
      cleanup();
      reject(new Error('bounded fallback expired before the host abort signal fired'));
    }, 15_000);
  });
}

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function waitForFile(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('a samples-only canary obligation cannot be satisfied by health observations', async (t) => {
  const env = await scene(t);
  const bindingDigest = createHash('sha256').update('samples-canary-binding').digest('hex');
  const verification = {
    kind: 'candidate-samples', targetTool: 'stats_tool', bindingDigest, requiredObservations: 1,
  };
  const journal = await readJournal(env.paths);
  journal.canary.verification = verification;
  journal.canary.startupVerified = true;
  await writeJournal(env.paths, journal);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: structuredClone(journal.canary),
  });
  const healthArgs = (id) => ({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false,
    barrier: { id, reached: true }, evidence: { source: 'new-session-startup' },
  });
  const first = await core.observeCanary(healthArgs('health-1'), execFor());
  assert.equal(first.stable, false, 'a health observation cannot satisfy a samples obligation');
  assert.equal(first.remainingSamples, 1);
  const second = await core.observeCanary(healthArgs('health-2'), execFor());
  assert.equal(second.stable, false, 'filling the health window cannot commit stable without sample evidence');
  assert.equal(second.remainingSamples, 1);
  const stable = await core.observeCanary({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false, verificationKind: 'samples',
    barrier: { id: 'samples-1', reached: true },
    evidence: { samplesCheck: { bindingDigest, matched: true } },
  }, execFor());
  assert.equal(stable.stable, true, 'a matching bound samples observation clears the obligation');
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false);
});

test('a mismatched samples canary claim rolls back and records negative learning', async (t) => {
  const env = await scene(t);
  const bindingDigest = createHash('sha256').update('samples-canary-binding').digest('hex');
  const journal = await readJournal(env.paths);
  const composition = await fs.readFile(env.paths.compositionPath, 'utf8');
  journal.records[0].expectedAfter = createHash('sha256').update(composition).digest('hex');
  journal.canary.verification = {
    kind: 'candidate-samples', targetTool: 'stats_tool', bindingDigest, requiredObservations: 1,
  };
  await writeJournal(env.paths, journal);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: structuredClone(journal.canary),
  });
  const result = await core.observeCanary({
    experimentId: EXPERIMENT, startupVerified: true, componentHealth: 'active',
    dependenciesPresent: true, metricRegression: false, verificationKind: 'samples',
    barrier: { id: 'samples-mismatch', reached: true },
    evidence: { samplesCheck: { bindingDigest: 'f'.repeat(64), matched: true } },
  }, execFor());
  assert.equal(result.ok, false);
  assert.match(String(result.phase), /rolled-back/);
  assert.equal(result.rollback, 'last-known-good');
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false);
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.equal(receipt.state, 'rolled-back');
  assert.equal(receipt.decision?.kind, 'regression');
  assert.equal(findConclusion(env).best?.decision, 'regression');
  const memory = orchestratorFor(env).memory.data.entries;
  assert.ok(memory.some((entry) => entry.status === 'active'), 'the regression is recorded as durable failure learning');
});

test('task-only tool canary keeps no-result and timeout unavailable across restart; health cannot finish it and valid samples resume', async (t) => {
  for (const mode of ['no-result', 'timeout']) {
    const env = await createSamplesOnlyEnv(t);
    const plan = samplesOnlyTaskPlan();
    const taskId = mintTaskId();
    const ownerId = `desktop-task-${taskId}`;
    const artifact = samplesOnlyTaskArtifact(plan, taskId);
    const channel = taskChannelPaths(env.root);
    await fs.mkdir(channel.inbox, { recursive: true });
    await fs.mkdir(channel.state, { recursive: true });
    await fs.mkdir(channel.approvals, { recursive: true });
    await fs.mkdir(channel.taskEvidence, { recursive: true });
    await fs.writeFile(path.join(channel.taskEvidence, `${taskId}.json`), JSON.stringify(artifact));
    await fs.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify({
      schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
      createdAt: new Date().toISOString(), requester: { profile: 'acp', sessionId: 'chain-gap' },
      plan, cwd: env.root,
    }));
    await fs.writeFile(path.join(channel.approvals, `${taskId}.json`), JSON.stringify({
      schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
      experimentId: SAMPLES_EXPERIMENT,
      sourceSha256: createHash('sha256').update(plan.composition.code.host).digest('hex'),
      confirmation: true, confirmationText: 'Owner approval for task-only samples.', targetProfiles: ['acp'],
      confirmedAt: new Date().toISOString(),
    }));
    const core = orchestratorFor(env);
    const toolCalls = [];
    const canaryCalls = [];
    const injectRef = { mode, afterObservations: 1 };
    const ctx = samplesOnlyHostContext(core, plan, {
      ownerId, taskId, toolCalls, canaryCalls, injectRef, live: true,
    });
    const host = createDesktopTaskHost(ctx, {
      dshHome: env.root, scanIntervalMs: 0, approvalPollMs: 5, approvalTimeoutMs: 5000,
      toolTimeoutMs: mode === 'timeout' ? 40 : 1000, settlePollMs: 1, settleSamples: 4, settleMaxPolls: 20,
    });
    t.after(() => host.dispose());
    await host.start();
    const pending = await waitForFile(async () => {
      const state = await readJson(path.join(channel.state, `${taskId}.json`));
      if (state?.phase === 'failed' || state?.phase === 'interrupted') throw new Error(`task ended ${state.phase}: ${JSON.stringify(state.error)}`);
      return state?.phase === 'canary-observing' && state.verificationPending ? state : null;
    }, 10000, 'samples-only unavailable state');
    assert.equal(pending.verificationPending.status, 'unavailable');
    assert.equal(pending.verificationPending.kind, 'samples');
    assert.equal(pending.verificationPending.reason, mode);
    assert.equal(canaryCalls.length, 1, 'the first observation succeeded before the pipeline failed');
    assert.equal(toolCalls.length, 4, 'trial samples and the first observation samples both ran');
    const journalAfterLive = await readJournal(env.paths);
    assert.equal(journalAfterLive.phase, 'canary-observing');
    assert.equal(journalAfterLive.canary.verification.kind, 'candidate-samples');
    assert.equal(journalAfterLive.canary.observations.length, 1);
    assert.equal(journalAfterLive.canary.observations[0].verificationKind, 'samples');
    assert.equal(findSamplesConclusion(env).best ?? null, null);
    assert.equal(orchestratorFor(env).memory.data.entries.length, 0);
    await host.dispose();

    // Restart: pure startup health observations cannot complete the samples obligation.
    const healthCore = orchestratorFor(env);
    const startupHealth = await healthCore.verifyStartupCanary({ id: ownerId });
    assert.equal(startupHealth.stable, false, 'the startup health observation must not commit stable');
    assert.equal(startupHealth.remainingSamples, 1, 'only the real sample observation has been counted');
    const filledHealth = await healthCore.observeCanary({
      experimentId: SAMPLES_EXPERIMENT, startupVerified: true, componentHealth: 'active',
      dependenciesPresent: true, metricRegression: false,
      barrier: { id: 'health-fill-2', reached: true }, evidence: { source: 'new-session-startup' },
    }, execFor(ownerId));
    assert.equal(filledHealth.stable, false, 'filling the health window must not commit stable');
    assert.equal(filledHealth.remainingSamples, 1, 'the samples obligation still needs a real observation');
    const afterHealth = await readJournal(env.paths);
    assert.equal(afterHealth.phase, 'canary-observing');
    assert.deepEqual(afterHealth.canary.observations.map((entry) => entry.verificationKind), ['samples', 'health', 'health']);
    const uncommittedReceipt = await readEvidenceSnapshot(env.paths.archiveDir, SAMPLES_EXPERIMENT);
    assert.equal(uncommittedReceipt?.stableCommittedAt, undefined, 'health observations did not commit stable');
    assert.notEqual(uncommittedReceipt?.decision?.kind, 'regression', 'health observations are not a regression');
    assert.equal(findSamplesConclusion(env).best ?? null, null);
    assert.equal(orchestratorFor(env).memory.data.entries.length, 0, 'health cannot create failure learning');

    // Restart replay must obtain real sample evidence and finish stable without duplicating the
    // already committed sample observation or dropping the health observations.
    const restartCalls = [];
    const restartCanaryCalls = [];
    const restartCtx = samplesOnlyHostContext(healthCore, plan, {
      ownerId, taskId, toolCalls: restartCalls, canaryCalls: restartCanaryCalls,
    });
    const restarted = createDesktopTaskHost(restartCtx, { dshHome: env.root, scanIntervalMs: 0, settlePollMs: 1 });
    t.after(() => restarted.dispose());
    assert.deepEqual(await restarted.internals.recoverPreviousTasks(), [taskId]);
    const stable = await readJson(path.join(channel.state, `${taskId}.json`));
    assert.equal(stable.phase, 'stable');
    assert.equal(stable.verificationPending ?? null, null);
    assert.deepEqual(restartCalls, [
      { tool: plan.verification.targetTool, arguments: { text: 'abc' } },
      { tool: plan.verification.targetTool, arguments: { text: 'a\nb' } },
    ], 'restart replays both declared samples in order');
    assert.equal(restartCanaryCalls.length, 1);
    assert.equal(restartCanaryCalls[0].verificationKind, 'samples');
    assert.equal(restartCanaryCalls[0].evidence.samplesCheck.matched, true);
    assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false);
    const receipt = await readEvidenceSnapshot(env.paths.archiveDir, SAMPLES_EXPERIMENT);
    assert.equal(receipt.decision?.kind, 'benefit');
    const sampleObservations = receipt.canary.observations.filter((entry) => entry.verificationKind === 'samples');
    assert.equal(sampleObservations.length, 2, 'exactly two valid sample observations were counted');
    assert.equal(new Set(sampleObservations.map((entry) => entry.barrierId)).size, 2, 'each sample observation has its own barrier');
    assert.equal(receipt.canary.observations.filter((entry) => entry.verificationKind === 'health').length, 2);
    assert.equal(findSamplesConclusion(env).best?.decision, 'adopted');
    assert.equal(orchestratorFor(env).memory.data.entries.some((entry) => entry.status === 'active'), false);
  }
});

test('a restarted samples task with a journal missing its obligation follows the kernel health window and commits stable', async (t) => {
  const env = await createSamplesOnlyEnv(t);
  const plan = samplesOnlyTaskPlan();
  const taskId = mintTaskId();
  const ownerId = `desktop-task-${taskId}`;
  const normalized = normalizeCanaryVerification(samplesOnlyDescriptor(plan));
  assert.ok(normalized && normalized.kind === 'candidate-samples');
  const core = orchestratorFor(env);
  await writeDurablePromotion({
    experiment: samplesOnlyExperimentRecord(plan, ownerId),
    packageInspection: { code: { host: plan.composition.code.host } },
    paths: env.paths,
    canaryWindow: 2,
  });
  const journalFile = path.join(env.paths.promotionStateDir, 'journal.json');
  const journal = await readJournal(env.paths);
  assert.equal(journal.canary.verification ?? null, null, 'the real kernel journal carries no bound obligation');
  await writeSamplesOnlyHostTask(env.root, taskId, plan, normalized);
  const toolCalls = [];
  const canaryCalls = [];
  const ctx = samplesOnlyHostContext(core, plan, { ownerId, taskId, toolCalls, canaryCalls });
  const host = createDesktopTaskHost(ctx, { dshHome: env.root, scanIntervalMs: 0, settlePollMs: 1 });
  t.after(() => host.dispose());
  assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
  const state = await readJson(path.join(taskChannelPaths(env.root).state, `${taskId}.json`));
  assert.equal(state.phase, 'stable');
  assert.equal(state.error, null);
  assert.equal(toolCalls.length, 4, 'two observations replay the declared samples in order');
  assert.deepEqual(toolCalls.map((entry) => entry.arguments.text), ['abc', 'a\nb', 'abc', 'a\nb']);
  assert.equal(canaryCalls.length, 2);
  assert.ok(canaryCalls.every((call) => call.verificationKind === 'samples'
    && call.evidence?.samplesCheck?.matched === true));
  assert.equal(await exists(journalFile), false);
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, SAMPLES_EXPERIMENT);
  assert.equal(receipt.decision?.kind, 'benefit');
});

test('a tampered samples-only obligation stays replayable without tools, stable commit, or successful learning', async (t) => {
  const env = await createSamplesOnlyEnv(t);
  const plan = samplesOnlyTaskPlan();
  const taskId = mintTaskId();
  const ownerId = `desktop-task-${taskId}`;
  const normalized = normalizeCanaryVerification(samplesOnlyDescriptor(plan));
  assert.ok(normalized && normalized.kind === 'candidate-samples');
  const core = orchestratorFor(env);
  await writeDurablePromotion({
    experiment: samplesOnlyExperimentRecord(plan, ownerId),
    packageInspection: { code: { host: plan.composition.code.host } },
    paths: env.paths, canaryWindow: 2, canaryVerification: normalized,
  });
  const journalFile = path.join(env.paths.promotionStateDir, 'journal.json');
  const before = await fs.readFile(journalFile, 'utf8');
  const tampered = structuredClone(normalized.descriptor);
  tampered.samples = tampered.samples.slice(0, 1);
  await writeSamplesOnlyHostTask(env.root, taskId, plan, normalized, 'canary-observing', tampered);
  const toolCalls = [];
  const canaryCalls = [];
  const ctx = samplesOnlyHostContext(core, plan, { ownerId, taskId, toolCalls, canaryCalls });
  const host = createDesktopTaskHost(ctx, { dshHome: env.root, scanIntervalMs: 0, settlePollMs: 1 });
  t.after(() => host.dispose());
  assert.deepEqual(await host.internals.recoverPreviousTasks(), [], 'an unverified obligation is not finalized');
  const state = await readJson(path.join(taskChannelPaths(env.root).state, `${taskId}.json`));
  assert.equal(state.phase, 'canary-observing', 'the replayable phase is preserved until the kernel proves an outcome');
  assert.equal(state.error ?? null, null, 'no terminal host-lost error is written');
  assert.equal(toolCalls.length, 0, 'an unprovable descriptor never executes a tool');
  assert.equal(canaryCalls.length, 0);
  assert.equal(await fs.readFile(journalFile, 'utf8'), before, 'the kernel journal is untouched');
  assert.equal(findSamplesConclusion(env).best ?? null, null);
  assert.equal(orchestratorFor(env).memory.data.entries.length, 0, 'no failure learning is recorded');
});

test('a wrong sample value in a task-only canary rolls back and records negative learning', async (t) => {
  const env = await createSamplesOnlyEnv(t);
  const plan = samplesOnlyTaskPlan();
  const taskId = mintTaskId();
  const ownerId = `desktop-task-${taskId}`;
  const normalized = normalizeCanaryVerification(samplesOnlyDescriptor(plan));
  assert.ok(normalized && normalized.kind === 'candidate-samples');
  const core = orchestratorFor(env);
  await writeDurablePromotion({
    experiment: samplesOnlyExperimentRecord(plan, ownerId),
    packageInspection: { code: { host: plan.composition.code.host } },
    paths: env.paths, canaryWindow: 2, canaryVerification: normalized,
  });
  await writeSamplesOnlyHostTask(env.root, taskId, plan, normalized);
  const toolCalls = [];
  const canaryCalls = [];
  const ctx = samplesOnlyHostContext(core, plan, {
    ownerId, taskId, toolCalls, canaryCalls,
    candidateExecute: () => ({ characters: 99, lines: 1 }),
  });
  const host = createDesktopTaskHost(ctx, { dshHome: env.root, scanIntervalMs: 0, settlePollMs: 1 });
  t.after(() => host.dispose());
  assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
  const state = await readJson(path.join(taskChannelPaths(env.root).state, `${taskId}.json`));
  assert.equal(state.phase, 'interrupted');
  assert.equal(state.error.code, 'E_DESKTOP_HOST_LOST');
  assert.equal(toolCalls.length, 1, 'the first mismatching sample stops the observation');
  const regressionCall = canaryCalls.at(-1);
  assert.equal(regressionCall.metricRegression, true);
  assert.equal(regressionCall.verificationKind, 'samples');
  assert.equal(regressionCall.evidence.samplesCheck.matched, false);
  assert.equal(regressionCall.evidence.samplesCheck.bindingDigest, normalized.bindingDigest);
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false);
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, SAMPLES_EXPERIMENT);
  assert.equal(receipt.state, 'rolled-back');
  assert.equal(receipt.decision?.kind, 'regression');
  assert.equal(findSamplesConclusion(env).best?.decision, 'regression');
  assert.ok(orchestratorFor(env).memory.data.entries.some((entry) => entry.status === 'active'));
});

function workloadCanaryPlan(toolName) {
  const steps = [
    { name: 'official_stats', candidateName: toolName, role: 'target', arguments: { text: 'abc' }, resultPath: ['characters'], expected: 3 },
    { name: 'official_stats', role: 'control', arguments: { text: 'a\nb' }, expected: { characters: 3, lines: 2 } },
  ];
  return {
    proposal: {
      why: 'deterministic workload canary', target: TARGET, impactScope: ['test'],
      successMetrics: ['workload matches'], strategy: STRATEGY, rootCause: 'fixture',
    },
    composition: { name: 'stats', purpose: 'deterministic stats', code: { host: 'return {};' } },
    verification: {
      targetTool: toolName,
      observations: 2,
      samples: [{ label: 'letters', tool: toolName, arguments: { text: 'abc' }, expected: { characters: 3, lines: 1 } }],
      workload: { kind: 'workflow', id: 'paired-stats', repetitions: 5, steps },
    },
    requestedTargetProfiles: ['acp'],
  };
}

function workloadDescriptorForTest(plan) {
  return {
    targetTool: plan.verification.targetTool,
    samples: plan.verification.samples.map(({ label, arguments: args, expected }) => ({ label, arguments: args ?? {}, expected })),
    id: plan.verification.workload.id,
    repetitions: plan.verification.workload.repetitions,
    steps: plan.verification.workload.steps,
  };
}

function expectedWorkloadCallsForTest(plan) {
  const calls = [];
  for (const sample of plan.verification.samples) {
    calls.push({ tool: plan.verification.targetTool, arguments: structuredClone(sample.arguments ?? {}) });
  }
  const { steps, repetitions } = plan.verification.workload;
  for (let repetition = 0; repetition < repetitions; repetition += 1) {
    for (const step of steps) {
      calls.push({ tool: step.candidateName ?? step.name, arguments: structuredClone(step.arguments) });
    }
  }
  return calls;
}

function publicWorkloadObligation(normalized) {
  return {
    kind: normalized.kind,
    targetTool: normalized.targetTool,
    bindingDigest: normalized.bindingDigest,
    requiredObservations: normalized.requiredObservations,
  };
}

const statsTool = (calls, name) => ({
  execute: async (args) => {
    if (calls) calls.push({ tool: name, arguments: structuredClone(args) });
    return { characters: args.text.length, lines: args.text.split('\n').length };
  },
});

async function writeHostTask(home, taskId, plan, normalized, phase = 'canary-observing') {
  const channel = taskChannelPaths(home);
  await fs.mkdir(channel.inbox, { recursive: true });
  await fs.mkdir(channel.state, { recursive: true });
  await fs.writeFile(path.join(channel.inbox, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    createdAt: new Date().toISOString(), requester: { profile: 'acp', sessionId: 'chain-gap' },
    plan, cwd: home,
  }));
  await fs.writeFile(path.join(channel.state, `${taskId}.json`), JSON.stringify({
    schemaVersion: SCHEMA_VERSION, protocol: PROTOCOL_VERSION, taskId,
    phase, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    experimentId: EXPERIMENT, candidateSourceSha256: 'e'.repeat(64),
    approval: { experimentId: EXPERIMENT },
    canaryVerification: {
      kernel: publicWorkloadObligation(normalized),
      workload: normalized.descriptor,
      observations: normalized.requiredObservations,
    },
  }));
}

function kernelHostContext(core, planValue, {
  toolCalls, canaryCalls, failModeRef = { value: null }, candidateExecute = null, controlExecute = null,
} = {}) {
  const invoke = (exec) => ({
    agent: { id: exec?.agent?.id ?? 'unknown' },
    signal: exec?.signal ?? new AbortController().signal,
  });
  const stats = (args) => ({ characters: args.text.length, lines: args.text.split('\n').length });
  const instrument = (name, execute) => ({
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      toolCalls?.push({ tool: name, arguments: structuredClone(args) });
      return execute(args, exec);
    },
  });
  const tools = new Map([
    ['evolution_canary_observe', { execute: (args, exec) => {
      canaryCalls?.push(structuredClone(args));
      return core.observeCanary(args, invoke(exec));
    } }],
    ['evolution_revert', { execute: (args, exec) => core.revert(args, invoke(exec)) }],
    [planValue.verification.targetTool, instrument(planValue.verification.targetTool, candidateExecute ?? stats)],
    ['official_stats', instrument('official_stats', controlExecute ?? stats)],
  ]);
  const ctx = {
    logger: { warn() {} },
    effect() {},
    agents: { create: async (options) => ({ agent: { id: options.sessionId }, dispose: async () => {} }) },
    tools: {
      get(name) { return tools.get(name) ?? null; },
      execute: async (input) => {
        const call = input.calls[0];
        if (call.name === planValue.verification.targetTool && failModeRef.value !== null) {
          if (failModeRef.value === 'no-result') return { results: [], additionalContexts: [], concluded: false };
          await waitForSignalAbort(input.signal);
        }
        const tool = tools.get(call.name);
        if (!tool) return { results: [{ callId: call.id, result: { isError: true, error: { message: 'missing tool', info: { code: 'UNKNOWN_TOOL' } } } }], additionalContexts: [], concluded: false };
        const value = await tool.execute(JSON.parse(call.arguments ?? '{}'), { agent: input.agent, signal: input.signal });
        return { results: [{ callId: call.id, result: { isError: false, value } }], additionalContexts: [], concluded: false };
      },
    },
  };
  return ctx;
}

async function seedWorkloadJournal(env, verification, observations = []) {
  const journal = await readJournal(env.paths);
  journal.canary.verification = verification;
  journal.canary.healthObservationWindow = verification.requiredObservations;
  journal.canary.observations = observations;
  journal.canary.startupVerified = observations.length > 0;
  await writeJournal(env.paths, journal);
  return journal;
}

async function prepareRestartWorkloadScenario(t, options = {}) {
  const env = await scene(t, { dshHome: true });
  const taskId = mintTaskId();
  const ownerId = `desktop-task-${taskId}`;
  const toolName = 'stats_tool';
  const plan = workloadCanaryPlan(toolName);
  const normalized = normalizeCanaryVerification({ workload: workloadDescriptorForTest(plan), observations: 2 });
  const journal = await readJournal(env.paths);
  const composition = await fs.readFile(env.paths.compositionPath, 'utf8');
  journal.records[0].expectedAfter = createHash('sha256').update(composition).digest('hex');
  journal.ownerId = ownerId;
  journal.proposal = { ...journal.proposal, owner: ownerId };
  journal.canary.verification = {
    kind: 'candidate-workload', targetTool: toolName,
    bindingDigest: normalized.bindingDigest, requiredObservations: 2,
  };
  await writeJournal(env.paths, journal);
  const core = orchestratorFor(env);
  const toolCalls = [];
  const canaryCalls = [];
  const ctx = kernelHostContext(core, plan, { toolCalls, canaryCalls, ...options });
  const host = createDesktopTaskHost(ctx, { dshHome: env.root, scanIntervalMs: 0, settlePollMs: 1 });
  t.after(() => host.dispose());
  await writeHostTask(env.root, taskId, plan, normalized, 'canary-observing');
  await host.internals.recoverPreviousTasks();
  const state = JSON.parse(await fs.readFile(path.join(taskChannelPaths(env.root).state, `${taskId}.json`), 'utf8'));
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  return { env, taskId, toolName, plan, normalized, core, toolCalls, canaryCalls, state, receipt };
}

test('a partial workload observation resumes without double counting and commits stable', async (t) => {
  const env = await scene(t, { dshHome: true });
  const taskId = mintTaskId();
  const ownerId = `desktop-task-${taskId}`;
  const toolName = 'stats_tool';
  const plan = workloadCanaryPlan(toolName);
  const normalized = normalizeCanaryVerification({ workload: workloadDescriptorForTest(plan), observations: 2 });
  const journal = await readJournal(env.paths);
  journal.ownerId = ownerId;
  journal.proposal = { ...journal.proposal, owner: ownerId };
  journal.canary.verification = {
    kind: 'candidate-workload', targetTool: toolName,
    bindingDigest: normalized.bindingDigest, requiredObservations: 2,
  };
  journal.canary.startupVerified = true;
  journal.canary.observations = [{
    at: new Date().toISOString(), barrierId: 'live-1', startupVerified: true,
    componentHealth: 'active', dependenciesPresent: true, metricRegression: false,
    metrics: {}, verificationKind: 'workload',
    evidence: { workloadCheck: { bindingDigest: normalized.bindingDigest, matched: true } },
  }];
  await writeJournal(env.paths, journal);
  const core = orchestratorFor(env);
  const toolCalls = [];
  const ctx = kernelHostContext(core, plan, { toolCalls });
  const host = createDesktopTaskHost(ctx, { dshHome: env.root, scanIntervalMs: 0, settlePollMs: 1 });
  t.after(() => host.dispose());
  await writeHostTask(env.root, taskId, plan, normalized, 'canary-observing');
  assert.deepEqual(await host.internals.recoverPreviousTasks(), [taskId]);
  const state = JSON.parse(await fs.readFile(path.join(taskChannelPaths(env.root).state, `${taskId}.json`), 'utf8'));
  assert.equal(state.phase, 'stable');
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false);
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.equal(receipt.decision?.kind, 'benefit');
  assert.equal(receipt.canary?.observations?.length, 2, 'the committed partial observation is counted once');
  assert.deepEqual(receipt.canary.observations.map((entry) => entry.barrierId), ['live-1', `${taskId}-resume-workload-1`]);
  assert.ok(receipt.canary.observations.every((entry) => entry.verificationKind === 'workload'));
  const expectedObservationCalls = expectedWorkloadCallsForTest(plan);
  assert.equal(expectedObservationCalls.length, 1 + 5 * 2, 'samples plus five repetitions of both workload steps');
  assert.deepEqual(toolCalls, expectedObservationCalls,
    'the replay executes samples once then every workload repetition in declared order with the same arguments');
  assert.equal(findConclusion(env).best?.decision, 'adopted');
  const memory = orchestratorFor(env).memory.data.entries;
  assert.equal(memory.some((entry) => entry.status === 'active'), false);
});

test('restart workload pipeline no-result and timeout leave the journal untouched then recover to stable', async (t) => {
  for (const mode of ['no-result', 'timeout']) {
    const env = await scene(t, { dshHome: true });
    const taskId = mintTaskId();
    const ownerId = `desktop-task-${taskId}`;
    const toolName = 'stats_tool';
    const plan = workloadCanaryPlan(toolName);
    const normalized = normalizeCanaryVerification({ workload: workloadDescriptorForTest(plan), observations: 2 });
    const journal = await readJournal(env.paths);
    journal.ownerId = ownerId;
    journal.proposal = { ...journal.proposal, owner: ownerId };
    journal.canary.verification = {
      kind: 'candidate-workload', targetTool: toolName,
      bindingDigest: normalized.bindingDigest, requiredObservations: 2,
    };
    await writeJournal(env.paths, journal);
    const journalFile = path.join(env.paths.promotionStateDir, 'journal.json');
    const journalBefore = await fs.readFile(journalFile, 'utf8');
    const core = orchestratorFor(env);
    const failModeRef = { value: mode };
    const toolCalls = [];
    const ctx = kernelHostContext(core, plan, { toolCalls, failModeRef });
    const first = createDesktopTaskHost(ctx, { dshHome: env.root, scanIntervalMs: 0, settlePollMs: 1, toolTimeoutMs: mode === 'timeout' ? 40 : 1000 });
    t.after(() => first.dispose());
    await writeHostTask(env.root, taskId, plan, normalized, 'canary-observing');
    await first.internals.recoverPreviousTasks();
    const pending = JSON.parse(await fs.readFile(path.join(taskChannelPaths(env.root).state, `${taskId}.json`), 'utf8'));
    assert.equal(pending.phase, 'canary-observing');
    assert.equal(pending.verificationPending.status, 'unavailable');
    assert.equal(pending.verificationPending.reason, mode);
    assert.equal(await fs.readFile(journalFile, 'utf8'), journalBefore, 'no observation, startup flag or stage was written');
    assert.equal(findConclusion(env).best?.decision ?? null, null, 'unavailable verification publishes no conclusion');
    assert.equal(orchestratorFor(env).memory.data.entries.length, 0, 'unavailable verification writes no failure memory');
    assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), false);
    await first.dispose();
    failModeRef.value = null;
    const second = createDesktopTaskHost(ctx, { dshHome: env.root, scanIntervalMs: 0, settlePollMs: 1 });
    t.after(() => second.dispose());
    await second.internals.recoverPreviousTasks();
    const stable = JSON.parse(await fs.readFile(path.join(taskChannelPaths(env.root).state, `${taskId}.json`), 'utf8'));
    assert.equal(stable.phase, 'stable');
    assert.equal(stable.verificationPending ?? null, null);
    assert.equal(await exists(journalFile), false);
    const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
    assert.equal(receipt.decision?.kind, 'benefit');
    assert.equal(receipt.canary?.observations?.length, 2, 'only the two real successful observations count');
    assert.ok(receipt.canary.observations.every((entry) => entry.verificationKind === 'workload'
      && entry.evidence?.workloadCheck?.bindingDigest === normalized.bindingDigest));
    assert.equal(findConclusion(env).best?.decision, 'adopted');
    assert.equal(orchestratorFor(env).memory.data.entries.some((entry) => entry.status === 'active'), false);
    const expectedObservationCalls = expectedWorkloadCallsForTest(plan);
    assert.equal(expectedObservationCalls.length, 11);
    assert.deepEqual(toolCalls, [...expectedObservationCalls, ...expectedObservationCalls],
      'the successful restart repeats samples once and every workload repetition for both observations');
  }
});

test('a wrong value in a later workload repetition rolls back and records the failed claim evidence', async (t) => {
  let candidateCalls = 0;
  const { env, normalized, toolCalls, canaryCalls, state, receipt } = await prepareRestartWorkloadScenario(t, {
    candidateExecute: (args) => {
      candidateCalls += 1;
      return candidateCalls === 4
        ? { characters: 99, lines: 1 }
        : { characters: args.text.length, lines: args.text.split('\n').length };
    },
  });
  assert.equal(state.phase, 'interrupted');
  assert.equal(state.error.code, 'E_DESKTOP_HOST_LOST');
  assert.equal(candidateCalls, 4, 'the third repetition target is the fourth candidate call after the sample');
  assert.deepEqual(toolCalls, [
    { tool: 'stats_tool', arguments: { text: 'abc' } },
    { tool: 'stats_tool', arguments: { text: 'abc' } },
    { tool: 'official_stats', arguments: { text: 'a\nb' } },
    { tool: 'stats_tool', arguments: { text: 'abc' } },
    { tool: 'official_stats', arguments: { text: 'a\nb' } },
    { tool: 'stats_tool', arguments: { text: 'abc' } },
  ], 'two complete repetitions run before the third repetition target mismatches');
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false);
  assert.equal(receipt.state, 'rolled-back');
  assert.equal(receipt.decision?.kind, 'regression');
  assert.equal(receipt.rollbackResult?.ok, true);
  const regressionCall = canaryCalls.at(-1);
  assert.equal(regressionCall.metricRegression, true);
  assert.equal(regressionCall.verificationKind, 'workload');
  assert.equal(regressionCall.evidence.workloadCheck.matched, false);
  assert.equal(regressionCall.evidence.workloadCheck.bindingDigest, normalized.bindingDigest);
  assert.equal(findConclusion(env).best?.decision, 'regression');
  assert.ok(orchestratorFor(env).memory.data.entries.some((entry) => entry.status === 'active'));
});

test('a wrong value in a later workload step of a later repetition rolls back and records the failed claim evidence', async (t) => {
  let controlCalls = 0;
  const { env, normalized, toolCalls, canaryCalls, state, receipt } = await prepareRestartWorkloadScenario(t, {
    controlExecute: (args) => {
      controlCalls += 1;
      return controlCalls === 2
        ? { characters: 3, lines: 99 }
        : { characters: args.text.length, lines: args.text.split('\n').length };
    },
  });
  assert.equal(state.phase, 'interrupted');
  assert.equal(state.error.code, 'E_DESKTOP_HOST_LOST');
  assert.equal(controlCalls, 2, 'the second repetition control is the second control call');
  assert.deepEqual(toolCalls, [
    { tool: 'stats_tool', arguments: { text: 'abc' } },
    { tool: 'stats_tool', arguments: { text: 'abc' } },
    { tool: 'official_stats', arguments: { text: 'a\nb' } },
    { tool: 'stats_tool', arguments: { text: 'abc' } },
    { tool: 'official_stats', arguments: { text: 'a\nb' } },
  ], 'the second control step in the second repetition mismatches after the first repetition passed');
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false);
  assert.equal(receipt.state, 'rolled-back');
  assert.equal(receipt.decision?.kind, 'regression');
  assert.equal(receipt.rollbackResult?.ok, true);
  const regressionCall = canaryCalls.at(-1);
  assert.equal(regressionCall.metricRegression, true);
  assert.equal(regressionCall.verificationKind, 'workload');
  assert.equal(regressionCall.evidence.workloadCheck.matched, false);
  assert.equal(regressionCall.evidence.workloadCheck.bindingDigest, normalized.bindingDigest);
  assert.equal(findConclusion(env).best?.decision, 'regression');
  assert.ok(orchestratorFor(env).memory.data.entries.some((entry) => entry.status === 'active'));
});

test('a health shape that names the component failed rolls back', async (t) => {
  const env = await scene(t);
  env.paths.promotionRuntime.health = async () => ({ componentHealth: 'failed', dependenciesPresent: true });
  const result = await orchestratorFor(env).verifyStartupCanary(execFor().agent);
  assert.equal(result.phase, 'rolled-back', 'a reported component failure is a regression');
  assert.equal(findConclusion(env).best?.decision, 'regression');
});

test('a canary journal without its durable identity is reported, not crashed on', async (t) => {
  const env = await scene(t);
  const journalFile = path.join(env.paths.promotionStateDir, 'journal.json');
  const journal = await readJournal(env.paths);
  delete journal.durable;
  await writeJournal(env.paths, journal);
  const before = await fs.readFile(journalFile, 'utf8');

  const result = await orchestratorFor(env).verifyStartupCanary(execFor().agent);
  assert.equal(result.verification, 'unavailable', 'an unidentifiable promoted row cannot be verified');
  assert.equal(result.phase, 'canary-observing');
  assert.match(result.reason, /no durable promotion identity/, 'the reason names the defect instead of a TypeError');
  assert.equal(await fs.readFile(journalFile, 'utf8'), before, 'the journal is preserved verbatim');
});

test('an unreadable plugin manifest is unavailable, not a proved regression', async (t) => {
  const env = await scene(t);
  const pluginName = derivedPluginName(EXPERIMENT);
  const pluginPath = path.join(env.paths.pluginRoot, pluginName);
  await fs.mkdir(path.join(pluginPath, 'lib'), { recursive: true });
  const manifestFile = path.join(pluginPath, 'package.json');
  await fs.writeFile(manifestFile, JSON.stringify({ name: pluginName, main: 'lib/index.js' }));
  await fs.writeFile(path.join(pluginPath, 'lib/index.js'), 'module.exports = {};\n');
  const rowId = `evolution-promoted-${pluginName.slice(-12)}`;
  const composition = JSON.stringify([
    { id: rowId, name: pathToFileURL(path.join(pluginPath, 'lib', 'index.js')).href },
  ]);
  await fs.writeFile(env.paths.compositionPath, composition);
  const journal = await readJournal(env.paths);
  journal.records[0].expectedAfter = createHash('sha256').update(composition).digest('hex');
  await writeJournal(env.paths, journal);
  const journalFile = path.join(env.paths.promotionStateDir, 'journal.json');
  const before = await fs.readFile(journalFile, 'utf8');
  // A manifest that exists but cannot be read proves nothing about the promotion.
  await fs.chmod(manifestFile, 0o000);
  t.after(() => fs.chmod(manifestFile, 0o644).catch(() => {}));

  const result = await orchestratorFor(env).verifyStartupCanary(execFor().agent);
  assert.equal(result.verification, 'unavailable', 'an unreadable manifest is not a proved regression');
  assert.equal(result.phase, 'canary-observing');
  assert.equal(await fs.readFile(journalFile, 'utf8'), before, 'the journal is not advanced or removed');
  assert.equal(findConclusion(env).best?.decision ?? null, null, 'no regression conclusion');
});

test('a manifest that parses but is not an object is a proved defect', async (t) => {
  const env = await scene(t);
  const pluginName = derivedPluginName(EXPERIMENT);
  const pluginPath = path.join(env.paths.pluginRoot, pluginName);
  await fs.mkdir(path.join(pluginPath, 'lib'), { recursive: true });
  await fs.writeFile(path.join(pluginPath, 'package.json'), 'null');
  await fs.writeFile(path.join(pluginPath, 'lib/index.js'), 'module.exports = {};\n');
  const rowId = `evolution-promoted-${pluginName.slice(-12)}`;
  const composition = JSON.stringify([
    { id: rowId, name: pathToFileURL(path.join(pluginPath, 'lib', 'index.js')).href },
  ]);
  await fs.writeFile(env.paths.compositionPath, composition);
  const journal = await readJournal(env.paths);
  journal.records[0].expectedAfter = createHash('sha256').update(composition).digest('hex');
  await writeJournal(env.paths, journal);

  // `null` parses as JSON, so it must not fall into "cannot verify": the promoted
  // package is proved unusable and the canary has to roll back.
  const result = await orchestratorFor(env).verifyStartupCanary(execFor().agent);
  assert.equal(result.phase, 'rolled-back', 'a non-object manifest rolls the canary back');
  assert.equal(findConclusion(env).best?.decision, 'regression');
});

test('a promoted plugin that cannot be loaded is still a canary regression', async (t) => {
  const env = await scene(t);
  const pluginName = derivedPluginName(EXPERIMENT);
  const pluginPath = path.join(env.paths.pluginRoot, pluginName);
  await fs.mkdir(path.join(pluginPath, 'lib'), { recursive: true });
  await fs.writeFile(path.join(pluginPath, 'package.json'), JSON.stringify({ name: pluginName, main: 'lib/index.js' }));
  await fs.writeFile(path.join(pluginPath, 'lib/index.js'), 'module.exports = {};\n');
  const rowId = `evolution-promoted-${pluginName.slice(-12)}`;
  const composition = JSON.stringify([
    { id: rowId, name: pathToFileURL(path.join(pluginPath, 'lib', 'index.js')).href },
  ]);
  await fs.writeFile(env.paths.compositionPath, composition);
  const journal = await readJournal(env.paths);
  journal.records[0].expectedAfter = createHash('sha256').update(composition).digest('hex');
  await writeJournal(env.paths, journal);
  // The durable promotion lost the file it claims to have committed. That is a
  // proved negative fact about the promotion, not an unavailable probe: it must
  // roll back instead of parking the canary in `canary-observing` forever.
  await fs.rm(path.join(pluginPath, 'lib', 'index.js'));

  const result = await orchestratorFor(env).verifyStartupCanary(execFor().agent);
  assert.equal(result.phase, 'rolled-back', 'missing promoted files roll the canary back');
  assert.equal(findConclusion(env).best?.decision, 'regression', 'the proved failure is a regression verdict');
  assert.equal(await exists(path.join(env.paths.promotionStateDir, 'journal.json')), false, 'the rollback cleared the journal');
});

test('rollback-failed keeps its journal, writes no rollback receipt and reports no rollback', async (t) => {
  const env = await scene(t, { corruptBackup: true });
  const core = orchestratorFor(env);
  const { experiments } = core;
  experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
  await assert.rejects(core.observeCanary(regressionArgs, execFor()), /rollback failed/);
  const preserved = await readJournal(env.paths);
  assert.equal(preserved.phase, 'rollback-failed');
  assert.equal(await exists(env.paths.promotionStateDir), true);
  assert.equal(await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT), null);
  await assert.rejects(recoverInterruptedPromotion(env.paths), /rollback is incomplete/);
  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.published, 0);
  assert.deepEqual(recovery.rollbacks, []);
  assert.equal(findConclusion(env).best?.decision ?? null, null);
});

// ---------------------------------------------------------------------------
// Late receipts beyond the fixed newest-20 window and local learning recovery
// ---------------------------------------------------------------------------

function rollbackSidecar(env, experimentId, index) {
  const target = index === undefined ? TARGET : `tool:newer-rollback-${index}`;
  const strategy = index === undefined ? STRATEGY : `newer rollback strategy ${index}`;
  return {
    version: 1,
    state: 'rolled-back',
    rolledBackAt: '2026-12-01T00:00:01.000Z',
    experimentId,
    source: 'rollback-recovery-receipt',
    rollbackResult: { ok: true, status: 'rolled-back-to-last-known-good' },
    decision: { version: 1, kind: 'regression', source: 'canary', at: '2026-12-01T00:00:01.000Z', reasons: ['test'] },
    proposal: {
      ...env.proposal,
      target,
      strategy,
      strategyFingerprint: strategyFingerprint(target, strategy),
    },
  };
}

async function writeRollbackSidecar(env, experimentId, index) {
  await fs.writeFile(
    path.join(env.paths.archiveDir, `${experimentId}.evidence.json`),
    `${JSON.stringify(rollbackSidecar(env, experimentId, index), null, 2)}\n`,
  );
}

test('a late rollback receipt older than the first window is recovered by bounded multi-round startup progress', async (t) => {
  const env = await scene(t);
  const child = spawnSync(process.execPath, ['--max-old-space-size=4096', WORKER, env.root, EXPERIMENT], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', `child must die inside archive(): ${child.stdout}${child.stderr}`);
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), false);
  assert.equal(await exists(env.paths.promotionStateDir), false);
  for (let index = 1; index <= 20; index += 1) {
    await writeRollbackSidecar(env, `exp-z-rollback-${String(index).padStart(2, '0')}`, index);
  }
  const first = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.ok(first.scanned <= 20, `one startup stays inside the batch budget: ${JSON.stringify(first)}`);
  assert.equal(first.published, 20);
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), false,
    'the early experiment is outside the first newest window');
  assert.equal(findConclusion(env).best ?? null, null);

  // Continuously arriving newer sidecars must not push the older receipt out
  // of the traversal again.
  for (let index = 0; index < 5; index += 1) {
    await writeRollbackSidecar(env, `exp-zz-arrived-${index}`, 100 + index);
  }
  const second = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.ok(second.scanned <= 20, `one startup stays inside the batch budget: ${JSON.stringify(second)}`);
  assert.ok(second.rollbacks.some((row) => row.experimentId === EXPERIMENT && row.state === 'rolled-back'));
  const archiveFile = path.join(env.paths.archiveDir, `${EXPERIMENT}.md`);
  assert.equal(await exists(archiveFile), true, 'the terminal rollback archive is rebuilt');
  assert.match(await fs.readFile(archiveFile, 'utf8'), /- state: rolled-back/);
  const earlyReceipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  const conclusion = findConclusion(env);
  assert.equal(conclusion.best?.decision, 'regression');
  assert.equal(conclusion.best?.lastSeen, earlyReceipt.decision.at);
  assert.equal(conclusion.best?.sameApplicability, true);
  assert.equal(conclusion.matches.filter((row) => row.sameApplicability).length, 1);
  assert.equal(await exists(env.paths.promotionStateDir), false, 'recovery never reopens the canary');
  assert.equal(await fs.readFile(env.paths.compositionPath, 'utf8'), '[]\n', 'no second physical rollback happens');

  const archiveBefore = await fs.readFile(archiveFile, 'utf8');
  const earlyMemory = () => orchestratorFor(env).memory.data.entries
    .filter((entry) => entry.experiment?.target === TARGET && entry.experiment?.id === EXPERIMENT);
  assert.equal(earlyMemory().length, 1);
  assert.equal(earlyMemory()[0].count, 1);
  assert.equal(earlyMemory()[0].status, 'active');
  for (let round = 0; round < 6; round += 1) {
    const repeated = await orchestratorFor(env).reconcileRollbackConclusions();
    assert.ok(repeated.scanned <= 20);
  }
  assert.equal(await fs.readFile(archiveFile, 'utf8'), archiveBefore, 'an existing terminal archive is not rewritten');
  assert.equal(earlyMemory().length, 1);
  assert.equal(earlyMemory()[0].count, 1, 'repeated startups do not count the same rollback experiment twice');
  assert.equal(findConclusion(env).matches.filter((row) => row.sameApplicability).length, 1,
    'repeated startups do not publish a second conclusion');
  assert.equal(await exists(env.paths.promotionStateDir), false);
});

test('rollback recovery retries a transient read failure and tolerates corrupt sidecars and interrupted progress', async (t) => {
  const env = await scene(t);
  const earlyId = 'exp-a-rollback-early';
  await writeRollbackSidecar(env, earlyId, undefined);
  await fs.writeFile(path.join(env.paths.archiveDir, 'exp-z-corrupt.evidence.json'), '{ broken\n');
  const transientId = 'exp-m-transient';
  const transientFile = path.join(env.paths.archiveDir, `${transientId}.evidence.json`);
  await writeRollbackSidecar(env, transientId, 200);
  const progressFile = path.join(env.paths.presetDir, '.evolution-reconcile', 'rollback-conclusions.json');
  await fs.mkdir(path.dirname(progressFile), { recursive: true });
  await fs.writeFile(progressFile, '{"cursor":');

  let transientReads = 0;
  const originalReadFile = fs.readFile;
  fs.readFile = async function observedReadFile(file, ...rest) {
    if (String(file) === transientFile && transientReads === 0) {
      transientReads += 1;
      throw Object.assign(new Error('temporary read failure'), { code: 'EIO' });
    }
    return originalReadFile.call(this, file, ...rest);
  };
  try {
    let earlyDone = false;
    let transientDone = false;
    for (let round = 0; round < 15 && (!earlyDone || !transientDone); round += 1) {
      const result = await orchestratorFor(env).reconcileRollbackConclusions({ maxRecords: 1 });
      assert.ok(result.scanned <= 1, `one sidecar per round: ${JSON.stringify(result)}`);
      earlyDone = await exists(path.join(env.paths.archiveDir, `${earlyId}.md`))
        && env.store.findConclusions({
          target: TARGET, strategyFingerprint: FINGERPRINT, applicability: APPLICABILITY,
        }).best?.decision === 'regression';
      transientDone = env.store.findConclusions({
        target: 'tool:newer-rollback-200',
        strategyFingerprint: strategyFingerprint('tool:newer-rollback-200', 'newer rollback strategy 200'),
        applicability: APPLICABILITY,
      }).best?.decision === 'regression';
    }
    assert.equal(earlyDone, true, 'the eligible older receipt is not stalled by corrupt or transient siblings');
    assert.equal(transientDone, true, 'a temporarily unreadable sidecar is retried and eventually published');
    assert.equal(transientReads, 1);
  } finally {
    fs.readFile = originalReadFile;
  }
});

function seedCanaryRecord(core, env) {
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT,
    ownerId: 'durability-owner',
    state: 'canary-observing',
    targets: [],
    proposal: env.proposal,
    observations: [],
    latestObservation: {},
    canary: { healthObservationWindow: 2, observations: [], startupVerified: false },
  });
}

test('crash recovery compensates local failure memory with the same identity as a normal rollback', async (t) => {
  const normalEnv = await scene(t);
  const normalCore = orchestratorFor(normalEnv);
  seedCanaryRecord(normalCore, normalEnv);
  const normalResult = await normalCore.observeCanary(regressionArgs, execFor());
  assert.equal(normalResult.phase, 'rolled-back');
  const normalEntries = orchestratorFor(normalEnv).memory.data.entries;
  assert.equal(normalEntries.length, 1);
  const normalMemory = normalEntries[0];
  assert.equal(normalMemory.status, 'active');

  const env = await scene(t);
  const child = spawnSync(process.execPath, ['--max-old-space-size=4096', WORKER, env.root, EXPERIMENT], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', `child must die before archive/learning: ${child.stdout}${child.stderr}`);
  assert.equal(await fs.readFile(path.join(env.root, 'crash-marker'), 'utf8'), 'after-rollback-before-archive\n');
  assert.ok(await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT));
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), false);
  assert.equal(orchestratorFor(env).memory.data.entries.length, 0);
  assert.equal(findConclusion(env).best ?? null, null);

  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.published, 1, JSON.stringify(recovery));
  const recoveredEntries = orchestratorFor(env).memory.data.entries;
  assert.equal(recoveredEntries.length, 1, 'startup recovery completes the missing local failure memory');
  const learned = recoveredEntries[0];
  assert.equal(learned.status, 'active');
  assert.equal(learned.count, 1);
  for (const field of ['signature', 'problem', 'prevention']) {
    assert.equal(learned[field], normalMemory[field], `${field} matches the normal rollback path`);
  }
  assert.deepEqual(learned.experiment, normalMemory.experiment, 'experiment identity/target/phase match the normal path');
  assert.deepEqual(learned.result, normalMemory.result, 'result state/category/decision effect match the normal path');
  assert.deepEqual(learned.evidence, normalMemory.evidence, 'evidence projection matches the normal path');
  assert.equal(learned.experiment?.target, TARGET);
  assert.equal(learned.result?.state, 'rolled-back');
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), true);
  assert.equal(findConclusion(env).best?.decision, 'regression');
  assert.equal(findConclusion(env).matches.filter((row) => row.sameApplicability).length, 1);
});

test('shared store unavailability still compensates local rollback memory and later only publishes the missing conclusion', async (t) => {
  const env = await scene(t);
  const child = spawnSync(process.execPath, ['--max-old-space-size=4096', WORKER, env.root, EXPERIMENT], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', `${child.stdout}${child.stderr}`);
  const offline = new EvolutionOrchestrator(orchestratorContext(), {
    ...env.paths, startupDrift: false, eventBridge: { emit: () => ({}) },
  });
  const first = await offline.reconcileRollbackConclusions();
  assert.equal(first.status, 'unavailable');
  assert.equal(first.published, 0);
  const archiveFile = path.join(env.paths.archiveDir, `${EXPERIMENT}.md`);
  assert.equal(await exists(archiveFile), true, 'local archive is rebuilt without the shared store');
  assert.match(await fs.readFile(archiveFile, 'utf8'), /- state: rolled-back/);
  const memoryAfterOffline = orchestratorFor(env).memory.data;
  assert.equal(memoryAfterOffline.entries.length, 1);
  assert.equal(memoryAfterOffline.entries[0].status, 'active');
  assert.equal(findConclusion(env).best ?? null, null);

  const archiveBefore = await fs.readFile(archiveFile, 'utf8');
  const second = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(second.published, 1, JSON.stringify(second));
  assert.equal(second.archived, 0);
  assert.deepEqual(orchestratorFor(env).memory.data, memoryAfterOffline, 'recovery available does not learn the entry twice');
  assert.equal(await fs.readFile(archiveFile, 'utf8'), archiveBefore, 'the existing archive is not rewritten');
  assert.equal(findConclusion(env).best?.decision, 'regression');
  assert.equal(findConclusion(env).matches.filter((row) => row.sameApplicability).length, 1);
});

test('an existing archive and conclusion still receive the missing local failure memory on startup', async (t) => {
  const env = await scene(t);
  const core = orchestratorFor(env);
  seedCanaryRecord(core, env);
  const result = await core.observeCanary(regressionArgs, execFor());
  assert.equal(result.phase, 'rolled-back');
  const archiveFile = path.join(env.paths.archiveDir, `${EXPERIMENT}.md`);
  const archiveBefore = await fs.readFile(archiveFile, 'utf8');
  const normalMemory = orchestratorFor(env).memory.data.entries[0];
  const statsBefore = env.store.stats();
  await fs.rm(orchestratorFor(env).paths.memoryPath, { force: true });
  assert.equal(orchestratorFor(env).memory.data.entries.length, 0);

  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.archived, 0);
  assert.equal(recovery.published, 0);
  assert.equal(recovery.duplicates, 1);
  const recovered = orchestratorFor(env).memory.data.entries;
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].signature, normalMemory.signature);
  assert.equal(recovered[0].status, 'active', 'a missing local memory is rebuilt even when archive and conclusion exist');
  assert.equal(await fs.readFile(archiveFile, 'utf8'), archiveBefore);
  assert.deepEqual(env.store.stats(), statsBefore, 'an existing shared conclusion is not republished');
});

test('local memory written before the crash is preserved while the missing archive and conclusion are completed', async (t) => {
  const env = await scene(t);
  const child = spawnSync(process.execPath, ['--max-old-space-size=4096', WORKER, env.root, EXPERIMENT, 'after-memory'], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', `${child.stdout}${child.stderr}`);
  assert.equal(await fs.readFile(path.join(env.root, 'crash-marker'), 'utf8'), 'after-memory-before-archive-markdown\n');
  const archiveFile = path.join(env.paths.archiveDir, `${EXPERIMENT}.md`);
  assert.equal(await exists(archiveFile), false);
  const before = orchestratorFor(env).memory.data;
  assert.equal(before.entries.length, 1);
  assert.equal(before.entries[0].status, 'active');

  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.archived, 1, JSON.stringify(recovery));
  assert.equal(recovery.published, 1, JSON.stringify(recovery));
  assert.deepEqual(orchestratorFor(env).memory.data, before, 'the already-written local memory keeps its count and fields');
  assert.equal(await exists(archiveFile), true);
  assert.equal(findConclusion(env).best?.decision, 'regression');
});

test('a recovery interrupted before the archive markdown keeps the learned memory and completes on the next startup', async (t) => {
  const env = await scene(t);
  const child = spawnSync(process.execPath, ['--max-old-space-size=4096', WORKER, env.root, EXPERIMENT], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', `${child.stdout}${child.stderr}`);
  const interrupted = orchestratorFor(env);
  interrupted.archive = async () => { throw new Error('simulated interruption before markdown'); };
  const first = await interrupted.reconcileRollbackConclusions();
  assert.ok(first.failed.some((row) => row.experimentId === EXPERIMENT && row.reason === 'archive-failed'), JSON.stringify(first));
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), false);
  const learned = orchestratorFor(env).memory.data.entries;
  assert.equal(learned.length, 1, 'local learning happens before the interrupted archive write');
  assert.equal(learned[0].status, 'active');

  const second = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(second.archived, 1, JSON.stringify(second));
  assert.equal(second.published, 1, JSON.stringify(second));
  const after = orchestratorFor(env).memory.data.entries;
  assert.equal(after.length, 1);
  assert.equal(after[0].count, 1, 'the interrupted compensation does not double-count on retry');
  assert.equal(after[0].signature, learned[0].signature);
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), true);
  assert.equal(findConclusion(env).best?.decision, 'regression');
});

test('rollback recovery counts different experiments with the same signature twice but never re-learns one experiment or reactivates resolved memory', async (t) => {
  const env = await scene(t);
  const ids = ['exp-rollback-same-1', 'exp-rollback-same-2'];
  for (const id of ids) {
    await fs.writeFile(
      path.join(env.paths.archiveDir, `${id}.evidence.json`),
      `${JSON.stringify(rollbackSidecar(env, id, undefined), null, 2)}\n`,
    );
  }
  const first = await orchestratorFor(env).reconcileRollbackConclusions({ maxRecords: 2 });
  assert.equal(first.published, 2, JSON.stringify(first));
  const entries = orchestratorFor(env).memory.data.entries.filter((entry) => entry.experiment?.target === TARGET);
  assert.equal(entries.length, 1, 'both experiments share one signature entry');
  assert.equal(entries[0].count, 2, 'two distinct experiments still accumulate under the original rule');
  assert.equal(entries[0].status, 'active');
  assert.deepEqual([...entries[0].experimentIds].sort(), ids);

  const core = orchestratorFor(env);
  assert.equal(core.memory.resolve(entries[0].signature), true);
  const repeated = await orchestratorFor(env).reconcileRollbackConclusions({ maxRecords: 2 });
  assert.equal(repeated.published, 0, JSON.stringify(repeated));
  assert.equal(repeated.duplicates, 2, JSON.stringify(repeated));
  const after = orchestratorFor(env).memory.data.entries.filter((entry) => entry.experiment?.target === TARGET);
  assert.equal(after.length, 1);
  assert.equal(after[0].count, 2, 'repeated startups do not count the same experiments again');
  assert.equal(after[0].status, 'resolved', 'a resolved historical memory is not reactivated');
});

test('a crash after rollback receipt preserves the canary observation in the rebuilt archive', async (t) => {
  const env = await scene(t);
  const child = spawnSync(process.execPath, ['--max-old-space-size=4096', WORKER, env.root, EXPERIMENT, 'before-archive'], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', `child must die inside archive(): ${child.stdout}${child.stderr}`);
  assert.equal(await exists(path.join(env.paths.promotionStateDir)), false, 'rollback removed the journal before the crash');
  assert.equal(await exists(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`)), false, 'archive was not written before the crash');

  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.ok(receipt, 'a durable rollback receipt survives the crash');
  assert.ok(receipt.canary && Array.isArray(receipt.canary.observations),
    'the rollback receipt must carry the canary observation the archive would have rendered');
  const observed = receipt.canary.observations.find((entry) => entry.barrierId === 'window:regression');
  assert.ok(observed, 'the regression barrier is preserved in the receipt canary projection');
  assert.equal(observed.metricRegression, true);
  assert.equal(observed.evidence?.canaryEvidence, 'evidence-marker-01');
  assert.deepEqual(observed.metrics, { latencyMs: 42 });

  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.published, 1, JSON.stringify(recovery));
  const archiveText = await fs.readFile(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`), 'utf8');
  assert.match(archiveText, /## Canary/, 'the rebuilt archive keeps the canary evidence section');
  const block = archiveText.match(/## Canary\n```json\n([\s\S]*?)\n```/);
  assert.ok(block, 'the rebuilt archive contains a parseable canary block');
  const canary = JSON.parse(block[1]);
  assert.ok(Array.isArray(canary.observations) && canary.observations.length >= 1);
  const rebuilt = canary.observations.find((entry) => entry.barrierId === 'window:regression');
  assert.ok(rebuilt, 'the rebuilt canary block still names the regression barrier');
  assert.equal(rebuilt.metricRegression, true);
  assert.equal(rebuilt.evidence?.canaryEvidence, 'evidence-marker-01');
});

test('the rollback receipt projects canary evidence through the credential boundary and rebuilds it', async (t) => {
  const env = await scene(t);
  const sentinel = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const journal = await readJournal(env.paths);
  journal.canary.observations = [{
    at: '2026-11-27T00:00:00.000Z',
    barrierId: 'window:prior-sensitive',
    startupVerified: true,
    componentHealth: 'active',
    dependenciesPresent: true,
    metricRegression: false,
    metrics: {},
    verificationKind: 'health',
    healthOnly: true,
    evidence: { accessToken: sentinel, note: 'visible-prior-evidence' },
  }];
  journal.canary.startupVerified = true;
  await writeJournal(env.paths, journal);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: structuredClone(journal.canary),
  });
  // Stop between the durable receipt and the terminal archive, the crash window
  // this receipt exists for.
  core.archive = async () => { throw new Error('simulated crash before archive'); };
  await assert.rejects(core.observeCanary(regressionArgs, execFor()), /simulated crash before archive/);
  assert.equal(await exists(env.paths.promotionStateDir), false);

  const sidecarText = await fs.readFile(path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`), 'utf8');
  assert.equal(sidecarText.includes(sentinel), false, 'canary credential must not reach the rollback receipt');
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.ok(receipt.canary && Array.isArray(receipt.canary.observations),
    'the receipt carries a projected canary document');
  const prior = receipt.canary.observations.find((entry) => entry.barrierId === 'window:prior-sensitive');
  const regression = receipt.canary.observations.find((entry) => entry.barrierId === 'window:regression');
  assert.ok(prior && regression, 'both the earlier observation and the regression barrier are present');
  assert.equal(prior.evidence?.note, 'visible-prior-evidence');
  assert.notEqual(prior.evidence?.accessToken, sentinel, 'the credential key is redacted in the projection');
  assert.equal(regression.metricRegression, true);

  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.published, 1, JSON.stringify(recovery));
  const archiveText = await fs.readFile(path.join(env.paths.archiveDir, `${EXPERIMENT}.md`), 'utf8');
  assert.match(archiveText, /## Canary/);
  assert.equal(archiveText.includes(sentinel), false, 'the rebuilt archive must not leak the credential');
  assert.match(archiveText, /visible-prior-evidence/);
  assert.match(archiveText, /window:regression/);
});

test('an oversized canary observation is trimmed from the rollback receipt and cannot block the rollback', async (t) => {
  const env = await scene(t);
  const sentinel = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const huge = Object.fromEntries(Array.from({ length: 2400 }, (_, index) => [
    `field${index}`, `${'x'.repeat(1500)}-${index}`,
  ]));
  const journal = await readJournal(env.paths);
  journal.canary.observations = [{
    at: '2026-11-27T00:00:00.000Z',
    barrierId: 'window:huge-canary',
    startupVerified: true,
    componentHealth: 'active',
    dependenciesPresent: true,
    metricRegression: false,
    metrics: {},
    verificationKind: 'health',
    healthOnly: true,
    evidence: { ...huge, accessToken: sentinel },
  }];
  journal.canary.startupVerified = true;
  await writeJournal(env.paths, journal);
  const core = orchestratorFor(env);
  core.experiments.set(EXPERIMENT, {
    id: EXPERIMENT, ownerId: 'durability-owner', state: 'canary-observing', targets: [],
    proposal: env.proposal, observations: [], latestObservation: {},
    canary: structuredClone(journal.canary),
  });
  core.archive = async () => { throw new Error('simulated crash before archive'); };
  await assert.rejects(core.observeCanary(regressionArgs, execFor()), /simulated crash before archive/);
  assert.equal(await exists(path.join(env.paths.promotionStateDir)), false, 'the rollback completed and removed the journal');
  assert.equal(await fs.readFile(env.paths.compositionPath, 'utf8'), '[]\n', 'the rollback restored the target');
  const sidecar = path.join(env.paths.archiveDir, `${EXPERIMENT}.evidence.json`);
  const stat = await fs.stat(sidecar);
  assert.ok(stat.size < 2 * 1024 * 1024, `trimmed receipt must fit the startup reader bound: ${stat.size}`);
  const sidecarText = await fs.readFile(sidecar, 'utf8');
  assert.equal(sidecarText.includes(sentinel), false, 'oversized canary must not leak its credential');
  const receipt = await readEvidenceSnapshot(env.paths.archiveDir, EXPERIMENT);
  assert.notEqual(receipt.canary, undefined, 'the receipt keeps a bounded canary projection field even after trimming');
  const recovery = await orchestratorFor(env).reconcileRollbackConclusions();
  assert.equal(recovery.published, 1, JSON.stringify(recovery));
  assert.equal(findConclusion(env).best?.decision, 'regression');
  const archivePath = path.join(env.paths.archiveDir, `${EXPERIMENT}.md`);
  assert.equal(await exists(archivePath), true, 'the rebuilt terminal archive is written');
  const archiveText = await fs.readFile(archivePath, 'utf8');
  assert.match(archiveText, /## Canary/, 'the rebuilt archive keeps the Canary section even when the observation was trimmed');
  assert.match(archiveText, /window:huge-canary/, 'the trimmed canary still keeps a recognizable minimal observation');
  assert.equal(archiveText.includes(sentinel), false, 'the rebuilt archive must not leak the credential');
  assert.equal(sidecarText.includes(sentinel), false, 'the sidecar must not leak the credential');
});
