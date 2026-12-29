// P2/M9 acceptance: additive evidence-strength projection and reuse of adopted
// conclusion metrics in scoring, while preserving the pinned historical score
// for pure failure candidates. Uses the real shared-experience projection so
// the conclusion metric field shape is the production one (`record.metrics`
// with per-metric `{ sum, count, last }` accumulators).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSharedExperience } from '../lib/shared-experience.js';
import { planEvolutionCandidates } from '../lib/experience-plan.js';

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 0, 1);
const iso = (ms) => new Date(ms).toISOString();
const VERSIONS = Object.freeze({ dsh: '3.1.0', cordis: '0.2.5', evolution: '0.2.3' });
const NOW = BASE + 10 * DAY;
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
    state: 'LEARNING',
    lastOutcome: 'failure',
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

function failureRow() {
  return record({
    key: 'knowledge:read-timeout',
    scope: 'tool:read',
    failureMode: 'timeout',
    failureCount: 3,
    occurrences: 3,
    lastSeen: iso(BASE + 3 * DAY),
  });
}

/** A real adopted conclusion row as projected by shared-experience.discover(). */
function adoptedConclusionRecord(t, { metrics } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-scoring-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = openSharedExperience(root);
  t.after(() => { try { store.close(); } catch { /* already closed */ } });
  store.recordConclusion({
    experimentId: 'exp-evidence',
    target: 'tool:read',
    strategy: 'complete the truncated line',
    strategyFingerprint: FINGERPRINT,
    rootCause: 'truncated output',
    failureMode: 'timeout',
    decision: 'adopted',
    ...(metrics === undefined ? { metrics: { turns: -2, toolCalls: -3 } } : { metrics }),
    applicability: VERSIONS,
    occurredAt: iso(BASE + DAY),
  }, 'test-origin');
  const [row] = store.discover().records.filter((entry) => entry.issueType === 'experiment-conclusion');
  assert.ok(row, 'fixture must project one conclusion record');
  assert.equal(row.decision, 'adopted');
  return row;
}

function candidateFor(knowledge) {
  const planned = planEvolutionCandidates({ knowledge, failureMemory: [], versions: VERSIONS }, { now: NOW });
  assert.equal(planned.scoringVersion, 2, 'plan result must expose scoringVersion 2');
  const candidate = planned.candidates.find((entry) => entry.problemKey === 'tool read');
  assert.ok(candidate, `no tool read candidate: ${JSON.stringify(planned.rejected)}`);
  assert.equal(candidate.scoringVersion, 2, 'candidate must expose scoringVersion 2');
  return candidate;
}

function clone(value) {
  return structuredClone(value);
}

test('P2/M9: adopted conclusion metrics produce verified evidence and a bounded positive bonus', (t) => {
  const failure = failureRow();
  const adopted = adoptedConclusionRecord(t);
  // The production projection carries the numeric metrics under `metrics`.
  assert.deepEqual(adopted.metrics.turns, { sum: -2, count: 1, last: -2 });
  assert.deepEqual(adopted.metrics.toolcalls, { sum: -3, count: 1, last: -3 });

  const verified = candidateFor([failure, adopted]);
  const strength = verified.evidenceStrength;
  assert.ok(strength && typeof strength === 'object', 'evidenceStrength is missing');
  assert.equal(strength.level, 'verified');
  assert.equal(strength.verifiedBenefit, true);
  assert.ok(Number.isInteger(strength.references) && strength.references >= 1 && strength.references <= 64,
    `references must be a bounded non-negative integer: ${strength.references}`);
  assert.ok(typeof strength.scoreBonus === 'number' && strength.scoreBonus > 0 && strength.scoreBonus <= 1,
    `scoreBonus must be bounded and positive: ${strength.scoreBonus}`);
  assert.equal(typeof verified.legacyScore, 'number',
    'verified candidates must expose the de-bonus legacyScore');
  assert.ok(verified.score > verified.legacyScore,
    `verified score ${verified.score} must exceed its legacyScore ${verified.legacyScore}`);
  const expectedVerifiedScore = Math.round(Math.min(1, verified.legacyScore + strength.scoreBonus) * 10_000) / 10_000;
  assert.equal(verified.score, expectedVerifiedScore,
    `verified score must equal legacyScore + bounded scoreBonus (${expectedVerifiedScore})`);

  // Same input with only the metrics removed: the conclusion reference remains,
  // so the baseline is structured, not verified, and scores strictly lower.
  const withoutMetrics = clone(adopted);
  delete withoutMetrics.metrics;
  const baseline = candidateFor([failure, withoutMetrics]);
  assert.equal(baseline.scoringVersion, 2);
  assert.equal(baseline.evidenceStrength.level, 'structured');
  assert.equal(baseline.evidenceStrength.verifiedBenefit, false);
  assert.equal(baseline.evidenceStrength.scoreBonus, 0);
  assert.equal(baseline.legacyScore, baseline.score,
    'a candidate without a bonus must report its score as its legacyScore');
  assert.ok(verified.score > baseline.score,
    `verified score ${verified.score} must exceed baseline ${baseline.score}`);
  assert.equal(verified.score, Math.round(verified.score * 10_000) / 10_000);
  assert.ok(verified.score <= 1);
});

test('P2/M9: pure count candidates are count-only and keep the pinned historical score', () => {
  const knowledge = [record({
    key: 'knowledge:legacy',
    scope: 'tool:legacy',
    failureCount: 6,
    occurrences: 6,
    failureMode: 'timeout',
    lastSeen: iso(BASE),
  })];
  const before = JSON.stringify(knowledge);
  const planned = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE + DAY });
  assert.equal(planned.scoringVersion, 2, 'plan result must expose scoringVersion 2');
  const candidate = planned.candidates.find((entry) => entry.problemKey === 'tool legacy');
  assert.ok(candidate, `no legacy candidate: ${JSON.stringify(planned.rejected)}`);
  assert.equal(candidate.scoringVersion, 2, 'candidate must expose scoringVersion 2');
  // Pinned from test/experience-plan.test.mjs: candidates without an observed
  // window keep the historical score.
  assert.equal(candidate.score, 0.6683);
  assert.equal(candidate.legacyScore, 0.6683, 'count-only candidates keep the pinned legacyScore');
  assert.equal(candidate.score, candidate.legacyScore, 'count-only candidates receive no score bonus');

  const strength = candidate.evidenceStrength;
  assert.ok(strength && typeof strength === 'object', 'evidenceStrength is missing');
  assert.equal(strength.level, 'count-only');
  assert.equal(strength.verifiedBenefit, false);
  assert.equal(strength.scoreBonus, 0);
  assert.ok(Number.isInteger(strength.references) && strength.references >= 0 && strength.references <= 64);

  const second = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE + DAY });
  assert.deepEqual(second, planned);
  assert.equal(JSON.stringify(knowledge), before, 'planner must not mutate its input records');
});

test('P2/M9: zero, empty or non-finite adopted metrics never get verified benefit or a bonus', (t) => {
  const failure = failureRow();
  const adopted = adoptedConclusionRecord(t);
  const variants = [
    ['zero', { turns: { sum: 0, count: 1, last: 0 } }],
    ['empty', {}],
    ['non-finite', { turns: { sum: Number.POSITIVE_INFINITY, count: 1, last: Number.NaN } }],
  ];
  for (const [label, metrics] of variants) {
    const row = { ...clone(adopted), metrics };
    const candidate = candidateFor([failure, row]);
    const strength = candidate.evidenceStrength;
    assert.ok(strength && typeof strength === 'object', `${label}: evidenceStrength is missing`);
    assert.equal(strength.level, 'structured', `${label}: level must not be verified`);
    assert.equal(strength.verifiedBenefit, false, `${label}: verifiedBenefit must be false`);
    assert.equal(strength.scoreBonus, 0, `${label}: scoreBonus must be 0`);
  }
});

test('P2/M9: evidence strength is deterministic, input-preserving and clock-free', (t) => {
  const failure = failureRow();
  const adopted = adoptedConclusionRecord(t);
  const planned = { knowledge: [failure, adopted], failureMemory: [], versions: VERSIONS };
  const before = JSON.stringify(planned);

  const realNow = Date.now;
  let clockCalls = 0;
  Date.now = () => { clockCalls += 1; return NOW; };
  try {
    const first = planEvolutionCandidates(planned, { now: NOW });
    const second = planEvolutionCandidates(planned, { now: NOW });
    assert.deepEqual(first, second);
    assert.equal(JSON.stringify(planned), before, 'planner must not mutate its input');
    assert.equal(clockCalls, 0, 'the planner must not read the system clock');

    for (const options of [undefined, {}, { now: Number.NaN }, { now: Number.POSITIVE_INFINITY }]) {
      assert.throws(() => planEvolutionCandidates(planned, options), /E_EXPERIENCE_PLAN_NOW/);
    }
    assert.equal(clockCalls, 0, 'refusal must not read the system clock either');
  } finally {
    Date.now = realNow;
  }
});
