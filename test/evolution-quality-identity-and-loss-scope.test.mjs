// P0/M2 acceptance: one latest-effective verdict per hypothesis identity, and
// unscoped adopted conclusions must not mask qualifying unresolved loss kinds.
//
// Separate file because it binds planner-level loss scoping to the durable
// SQLite conclusion store and orchestrator verdict lookup as one cross-module
// acceptance surface; no existing fixture covers that combined contract.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { DatabaseSync } from 'node:sqlite';

import { EvolutionOrchestrator } from '../lib/orchestrator.js';
import { openSharedExperience, sharedExperienceLocation } from '../lib/shared-experience.js';
import { planEvolutionCandidates } from '../lib/experience-plan.js';

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 0, 1);
const iso = (ms) => new Date(ms).toISOString();
const VERSIONS = Object.freeze({ dsh: '3.1.0', cordis: '0.2.5', evolution: '0.2.3' });
const TARGET = 'tool:read';
const FINGERPRINT = '0123456789abcdef';

function record(over = {}) {
  return {
    source: 'knowledge',
    key: 'knowledge:fixture',
    problem: '',
    scope: '',
    strategy: '',
    failureMode: '',
    rootCause: '',
    state: 'KNOWN',
    lastOutcome: 'success',
    decision: '',
    successCount: 0,
    failureCount: 0,
    successRate: 0,
    fitnessMean: null,
    regressionCount: 0,
    occurrences: 1,
    firstSeen: iso(BASE),
    lastSeen: iso(BASE),
    evidenceRefs: [],
    prevention: '',
    ...over,
  };
}

function conclusionStrategy(over = {}) {
  return JSON.stringify({
    approach: 'complete the truncated line',
    cordis: VERSIONS.cordis,
    dsh: VERSIONS.dsh,
    evolution: VERSIONS.evolution,
    fingerprint: FINGERPRINT,
    kind: 'cordis-plugin',
    ...over,
  });
}

function degradation(key, kind, occurrences, lastSeen) {
  return record({
    key: `knowledge:${key}`,
    scope: TARGET,
    issueType: 'tool degradation',
    failureMode: kind,
    occurrences,
    failureCount: 0,
    successCount: 0,
    lastSeen: iso(lastSeen),
    firstSeen: iso(BASE + DAY),
  });
}

function adoptedConclusion(key, over = {}) {
  return record({
    key: `knowledge:${key}`,
    scope: TARGET,
    strategy: conclusionStrategy(over.strategy),
    decision: 'adopted',
    lastOutcome: 'success',
    successCount: 1,
    occurrences: 1,
    lastSeen: iso(BASE + 6 * DAY),
    ...over,
    // Keep the strategy payload override coherent with the record override.
    ...(over.strategy !== undefined ? { strategy: conclusionStrategy(over.strategy) } : {}),
  });
}

function plan(knowledge, now = BASE + 20 * DAY) {
  return planEvolutionCandidates({ knowledge, failureMemory: [], versions: VERSIONS }, { now, minOccurrences: 3 });
}

test('plan: an unscoped adopted conclusion cannot mask a qualifying unresolved loss kind', () => {
  const result = plan([
    degradation('loss-line', 'line-truncated', 3, BASE + 5 * DAY),
    adoptedConclusion('adopted-unscoped', { lastSeen: iso(BASE + 7 * DAY) }),
  ]);
  const targetRejected = result.rejected.find((entry) => entry.problemKey === 'tool read');
  assert.notEqual(targetRejected?.reason, 'already-resolved',
    `an unscoped adopted conclusion must not mask qualifying loss: ${JSON.stringify(result.rejected)}`);
  assert.ok(result.candidates.some((entry) => entry.problemKey === 'tool read'),
    `the qualifying loss target must remain actionable: ${JSON.stringify(result)}`);
});

test('plan: an unscoped adopted conclusion still resolves a target with no qualifying unresolved loss', () => {
  const result = plan([
    degradation('loss-below-floor', 'line-truncated', 1, BASE + 5 * DAY),
    adoptedConclusion('adopted-unscoped', { lastSeen: iso(BASE + 7 * DAY) }),
  ]);
  const targetRejected = result.rejected.find((entry) => entry.problemKey === 'tool read');
  assert.equal(targetRejected?.reason, 'already-resolved',
    `without a qualifying unresolved loss, the unscoped adopted conclusion keeps its historical resolution: ${JSON.stringify(result)}`);
  assert.equal(result.candidates.some((entry) => entry.problemKey === 'tool read'), false);
});

test('plan: a scoped adopted conclusion resolves only the loss kinds it verified and covers', () => {
  const line = degradation('loss-line', 'line-truncated', 3, BASE + 5 * DAY);
  const capped = degradation('loss-capped', 'output-capped', 3, BASE + 5 * DAY);

  const partial = plan([
    line,
    capped,
    adoptedConclusion('adopted-line', {
      verifiedLossKinds: ['line-truncated'],
      lastSeen: iso(BASE + 7 * DAY),
    }),
  ]);
  const partialCandidate = partial.candidates.find((entry) => entry.problemKey === 'tool read');
  assert.ok(partialCandidate, `unverified output-capped loss must remain a candidate: ${JSON.stringify(partial)}`);
  assert.deepEqual(partialCandidate.loss?.kinds, ['output-capped']);
  assert.notEqual(partial.rejected.find((entry) => entry.problemKey === 'tool read')?.reason, 'already-resolved');

  const full = plan([
    line,
    capped,
    adoptedConclusion('adopted-both', {
      verifiedLossKinds: ['line-truncated', 'output-capped'],
      lastSeen: iso(BASE + 7 * DAY),
    }),
  ]);
  assert.equal(full.candidates.some((entry) => entry.problemKey === 'tool read'), false);
  assert.equal(full.rejected.find((entry) => entry.problemKey === 'tool read')?.reason, 'already-resolved');
});

function orchestratorHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-quality-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = openSharedExperience(root);
  t.after(() => { try { store.close(); } catch { /* already closed */ } });
  const orchestrator = new EvolutionOrchestrator(
    { dynamicCordisRunner: {}, tools: {} },
    {
      sharedExperience: store,
      eventBridgePath: path.join(root, 'events.jsonl'),
      runtimeVersions: { host: VERSIONS.dsh, cordis: VERSIONS.cordis, evolution: VERSIONS.evolution },
    },
  );
  return { root, store, orchestrator };
}

/** Simulate a conclusion row written by a plugin version before the additive
 * `substantiveDecision`/`substantiveAt` fields existed. */
function stripDecisiveFields(root, knowledgeKey) {
  const { file } = sharedExperienceLocation(root, { create: false });
  const db = new DatabaseSync(file);
  try {
    const row = db.prepare('SELECT body FROM knowledge WHERE key = ?').get(knowledgeKey);
    assert.ok(row, 'the conclusion row must exist before stripping decisive fields');
    const body = JSON.parse(row.body);
    delete body.substantiveDecision;
    delete body.substantiveAt;
    db.prepare('UPDATE knowledge SET body = ? WHERE key = ?').run(JSON.stringify(body), knowledgeKey);
  } finally { db.close(); }
}

function writeConclusion(store, input) {
  const result = store.recordConclusion({
    target: TARGET,
    strategy: 'complete the truncated line',
    strategyFingerprint: FINGERPRINT,
    metrics: {},
    applicability: VERSIONS,
    ...input,
  }, 'test-origin');
  assert.equal(result.committed, true, `conclusion ${input.experimentId} must commit`);
  return result;
}

test('latest effective verdict: a neutral conclusion on the newer adopted row does not revive an older no-benefit', (t) => {
  const { store, orchestrator } = orchestratorHarness(t);
  const older = writeConclusion(store, {
    experimentId: 'exp-m2a-old-no-benefit',
    decision: 'no-benefit',
    rootCause: 'older root cause diagnostic',
    failureMode: 'line-truncated',
    occurredAt: iso(BASE + DAY),
  });
  const newer = writeConclusion(store, {
    experimentId: 'exp-m2a-new-adopted',
    decision: 'adopted',
    rootCause: 'newer root cause diagnostic',
    failureMode: 'output-capped',
    occurredAt: iso(BASE + 2 * DAY),
  });
  assert.notEqual(newer.knowledgeKey, older.knowledgeKey,
    'different diagnostic dimensions create distinct canonical keys; both rows must exist');
  const neutral = writeConclusion(store, {
    experimentId: 'exp-m2a-new-neutral',
    decision: 'insufficient-evidence',
    rootCause: 'newer root cause diagnostic',
    failureMode: 'output-capped',
    occurredAt: iso(BASE + 3 * DAY),
  });
  assert.equal(neutral.knowledgeKey, newer.knowledgeKey,
    'the neutral conclusion must merge into the newer adopted canonical row');
  const prior = orchestrator.priorIneffectiveConclusion(TARGET, FINGERPRINT);
  assert.ok(prior === null || (prior.decision !== 'no-benefit' && prior.decision !== 'regression'),
    `a neutral write on the newer adopted row must not revive the older no-benefit: ${JSON.stringify(prior)}`);
});

test('latest effective verdict: recentEvidence eviction does not promote an older no-benefit over a newer adopted verdict', (t) => {
  const { store, orchestrator } = orchestratorHarness(t);
  const t1 = BASE + DAY;
  const tAdopted = BASE + 2 * DAY;
  const older = writeConclusion(store, {
    experimentId: 'exp-m2b-old-no-benefit',
    decision: 'no-benefit',
    rootCause: 'older root cause diagnostic',
    failureMode: 'line-truncated',
    occurredAt: iso(t1),
  });
  const adopted = writeConclusion(store, {
    experimentId: 'exp-m2b-new-adopted',
    decision: 'adopted',
    rootCause: 'newer root cause diagnostic',
    failureMode: 'output-capped',
    occurredAt: iso(tAdopted),
  });
  assert.notEqual(adopted.knowledgeKey, older.knowledgeKey,
    'newer adopted verdict must live on its own canonical row');
  for (let index = 0; index < 8; index += 1) {
    const neutral = writeConclusion(store, {
      experimentId: `exp-m2b-neutral-${index}`,
      decision: 'insufficient-evidence',
      rootCause: 'older root cause diagnostic',
      failureMode: 'line-truncated',
      occurredAt: iso(BASE + (3 + index) * DAY),
    });
    assert.equal(neutral.knowledgeKey, older.knowledgeKey,
      'each neutral conclusion must merge into the old no-benefit row to evict its recentEvidence entry');
  }
  const prior = orchestrator.priorIneffectiveConclusion(TARGET, FINGERPRINT);
  assert.equal(prior, null,
    `the old no-benefit must not beat the newer adopted verdict through neutral lastSeen pollution: ${JSON.stringify(prior)}`);
});

test('latest effective verdict: without a newer adopted verdict the old no-benefit still blocks and effectiveAt stays substantive', (t) => {
  const { store, orchestrator } = orchestratorHarness(t);
  const t1 = BASE + DAY;
  const older = writeConclusion(store, {
    experimentId: 'exp-m2c-old-no-benefit',
    decision: 'no-benefit',
    rootCause: 'older root cause diagnostic',
    failureMode: 'line-truncated',
    occurredAt: iso(t1),
  });
  for (let index = 0; index < 8; index += 1) {
    const neutral = writeConclusion(store, {
      experimentId: `exp-m2c-neutral-${index}`,
      decision: 'insufficient-evidence',
      rootCause: 'older root cause diagnostic',
      failureMode: 'line-truncated',
      occurredAt: iso(BASE + (2 + index) * DAY),
    });
    assert.equal(neutral.knowledgeKey, older.knowledgeKey,
      'each neutral conclusion must merge into the old no-benefit row');
  }
  const prior = orchestrator.priorIneffectiveConclusion(TARGET, FINGERPRINT);
  assert.ok(prior, 'without a newer adopted verdict the old no-benefit must still block');
  assert.equal(prior.decision, 'no-benefit');
  const found = store.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT, applicability: VERSIONS });
  const match = found.matches.find((entry) => entry.knowledgeKey === older.knowledgeKey);
  assert.ok(match, 'the canonical no-benefit row must remain readable');
  assert.equal(match.decision, 'no-benefit', 'the substantive verdict must remain effective');
  assert.ok(match.effectiveAt, 'a substantive verdict must expose its effectiveAt');
  assert.ok(Date.parse(match.effectiveAt) <= t1,
    `effectiveAt must reflect the no-benefit event (${iso(t1)}), not later neutral writes: ${match.effectiveAt}`);
});

test('latest effective verdict: an older no-benefit does not block a newer adopted verdict of the same hypothesis identity', (t) => {
  const { store, orchestrator } = orchestratorHarness(t);
  const old = store.recordConclusion({
    experimentId: 'exp-old-no-benefit',
    target: TARGET,
    strategy: 'complete the truncated line',
    strategyFingerprint: FINGERPRINT,
    rootCause: 'old root cause diagnostic',
    failureMode: 'line-truncated',
    decision: 'no-benefit',
    metrics: {},
    applicability: VERSIONS,
    occurredAt: iso(BASE + DAY),
  }, 'test-origin');
  assert.equal(old.committed, true);
  const newer = store.recordConclusion({
    experimentId: 'exp-new-adopted',
    target: TARGET,
    strategy: 'complete the truncated line',
    strategyFingerprint: FINGERPRINT,
    rootCause: 'new root cause diagnostic',
    failureMode: 'output-capped',
    decision: 'adopted',
    metrics: {},
    applicability: VERSIONS,
    occurredAt: iso(BASE + 2 * DAY),
  }, 'test-origin');
  assert.equal(newer.committed, true);
  assert.notEqual(newer.knowledgeKey, old.knowledgeKey,
    'different diagnostic dimensions create distinct canonical keys; the test needs both rows present');

  const prior = orchestrator.priorIneffectiveConclusion(TARGET, FINGERPRINT);
  assert.ok(prior === null || (prior.decision !== 'no-benefit' && prior.decision !== 'regression'),
    `older ineffective verdict must not win over newer adopted verdict: ${JSON.stringify(prior)}`);
});

test('latest effective verdict: a newer no-benefit after an adopted verdict still blocks the hypothesis', (t) => {
  const { store, orchestrator } = orchestratorHarness(t);
  store.recordConclusion({
    experimentId: 'exp-old-adopted',
    target: TARGET,
    strategy: 'complete the truncated line',
    strategyFingerprint: FINGERPRINT,
    rootCause: 'old root cause diagnostic',
    failureMode: 'line-truncated',
    decision: 'adopted',
    metrics: {},
    applicability: VERSIONS,
    occurredAt: iso(BASE + DAY),
  }, 'test-origin');
  store.recordConclusion({
    experimentId: 'exp-new-no-benefit',
    target: TARGET,
    strategy: 'complete the truncated line',
    strategyFingerprint: FINGERPRINT,
    rootCause: 'new root cause diagnostic',
    failureMode: 'output-capped',
    decision: 'no-benefit',
    metrics: {},
    applicability: VERSIONS,
    occurredAt: iso(BASE + 2 * DAY),
  }, 'test-origin');
  const prior = orchestrator.priorIneffectiveConclusion(TARGET, FINGERPRINT);
  assert.ok(prior, 'the latest ineffective verdict must still block');
  assert.equal(prior.decision, 'no-benefit');
});

test('latest effective verdict: a legacy no-benefit row without decisive fields keeps its substantive time through neutral writes', (t) => {
  const { root, store, orchestrator } = orchestratorHarness(t);
  const t1 = BASE + DAY;
  const older = writeConclusion(store, {
    experimentId: 'exp-m2-legacy-no-benefit',
    decision: 'no-benefit',
    rootCause: 'legacy root cause diagnostic',
    failureMode: 'line-truncated',
    occurredAt: iso(t1),
  });
  stripDecisiveFields(root, older.knowledgeKey);
  for (let index = 0; index < 8; index += 1) {
    const neutral = writeConclusion(store, {
      experimentId: `exp-m2-legacy-neutral-${index}`,
      decision: 'insufficient-evidence',
      rootCause: 'legacy root cause diagnostic',
      failureMode: 'line-truncated',
      occurredAt: iso(BASE + (2 + index) * DAY),
    });
    assert.equal(neutral.knowledgeKey, older.knowledgeKey,
      'each neutral conclusion must merge into the legacy no-benefit row');
  }
  const prior = orchestrator.priorIneffectiveConclusion(TARGET, FINGERPRINT);
  assert.ok(prior, 'without a newer adopted verdict the legacy no-benefit must still block');
  assert.equal(prior.decision, 'no-benefit');
  assert.equal(prior.at, iso(t1),
    `prior.at must reflect the substantive verdict time (${iso(t1)}), not a later neutral lastSeen: ${JSON.stringify(prior)}`);
  const found = store.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT, applicability: VERSIONS });
  const match = found.matches.find((entry) => entry.knowledgeKey === older.knowledgeKey);
  assert.ok(match);
  assert.equal(match.effectiveAt, iso(t1),
    `effectiveAt must stay at the substantive verdict time, not the neutral overwrite: ${JSON.stringify(match)}`);
});

test('latest effective verdict: a legacy no-benefit row cannot beat a newer adopted verdict after neutral writes', (t) => {
  const { root, store, orchestrator } = orchestratorHarness(t);
  const older = writeConclusion(store, {
    experimentId: 'exp-m2-legacy-old-no-benefit',
    decision: 'no-benefit',
    rootCause: 'legacy older root cause',
    failureMode: 'line-truncated',
    occurredAt: iso(BASE + DAY),
  });
  stripDecisiveFields(root, older.knowledgeKey);
  for (let index = 0; index < 8; index += 1) {
    const neutral = writeConclusion(store, {
      experimentId: `exp-m2-legacy-adopted-neutral-${index}`,
      decision: 'insufficient-evidence',
      rootCause: 'legacy older root cause',
      failureMode: 'line-truncated',
      occurredAt: iso(BASE + (2 + index) * DAY),
    });
    assert.equal(neutral.knowledgeKey, older.knowledgeKey);
  }
  const adopted = writeConclusion(store, {
    experimentId: 'exp-m2-legacy-newer-adopted',
    decision: 'adopted',
    rootCause: 'newer adopted root cause',
    failureMode: 'output-capped',
    occurredAt: iso(BASE + 10 * DAY),
  });
  assert.notEqual(adopted.knowledgeKey, older.knowledgeKey);
  const prior = orchestrator.priorIneffectiveConclusion(TARGET, FINGERPRINT);
  assert.equal(prior, null,
    `the legacy no-benefit must not beat the newer adopted verdict after neutral lastSeen pollution: ${JSON.stringify(prior)}`);
});

test('plan replay is deterministic for the same loss-scope input', () => {
  const knowledge = [
    degradation('loss-line', 'line-truncated', 3, BASE + 5 * DAY),
    degradation('loss-capped', 'output-capped', 3, BASE + 5 * DAY),
    adoptedConclusion('adopted-unscoped', { lastSeen: iso(BASE + 7 * DAY) }),
  ];
  const first = plan(knowledge);
  const second = plan(knowledge);
  assert.deepEqual(second, first);
});
