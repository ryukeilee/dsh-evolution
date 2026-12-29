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

import { EvolutionOrchestrator } from '../lib/orchestrator.js';
import { openSharedExperience } from '../lib/shared-experience.js';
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
  return { store, orchestrator };
}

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
