import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPERIENCE_PLAN_LIMITS,
  experienceFocusTokens,
  planEvolutionCandidates,
  parseConclusionStrategy,
  strategyFingerprint,
} from '../lib/experience-plan.js';

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 0, 1);
const iso = (ms) => new Date(ms).toISOString();
const VERSIONS = Object.freeze({ dsh: '3.1.0', cordis: '0.2.5', evolution: '0.2.3' });

/** One bounded experience record, i.e. exactly what `discover()` returns. */
function record(over = {}) {
  const value = {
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
  return value;
}

const conclusionStrategy = (over = {}) => JSON.stringify({
  approach: 'prewarm cache',
  cordis: '0.2.5',
  dsh: '3.1.0',
  evolution: '0.2.3',
  fingerprint: '0123456789abcdef',
  kind: 'cordis-plugin',
  ...over,
});

const conclusionRecord = (over = {}) => record({
  key: `knowledge:conclusion-${over.suffix ?? 'a'}`,
  scope: 'plugin:edge-cache',
  strategy: conclusionStrategy(over.strategy),
  state: 'REGRESSED',
  lastOutcome: 'failure',
  decision: 'no-benefit',
  failureCount: 1,
  regressionCount: 1,
  ...over,
});

test('plan: recurring failures become one bounded candidate with evidence', () => {
  const knowledge = [
    record({ key: 'knowledge:f1', scope: 'tool:read_file', failureCount: 2, occurrences: 2, failureMode: 'timeout', lastSeen: iso(BASE + 9 * DAY), evidenceRefs: ['observations:1'] }),
    record({ key: 'knowledge:f2', scope: 'tool:read_file', failureCount: 1, occurrences: 1, failureMode: 'timeout', lastSeen: iso(BASE + 11 * DAY), evidenceRefs: ['observations:2'] }),
    record({ key: 'knowledge:f3', scope: 'tool:read_file', failureCount: 1, occurrences: 1, failureMode: 'econnreset', lastSeen: iso(BASE + 12 * DAY), rootCause: 'socket reset' }),
  ];
  const plan = planEvolutionCandidates({ knowledge, failureMemory: [], versions: VERSIONS }, { now: BASE + 20 * DAY });
  assert.equal(plan.ok, true);
  assert.equal(plan.none, null);
  assert.equal(plan.candidates.length, 1);
  const candidate = plan.candidates[0];
  assert.deepEqual(plan.selected, candidate);
  assert.equal(candidate.problemKey, 'tool read file');
  assert.equal(candidate.problem, 'tool read file');
  assert.equal(candidate.occurrences, 4);
  // Both lists are reported in code-unit order, not in the order the rows were
  // recorded, so the same facts describe the same candidate in every store.
  assert.deepEqual(candidate.failureModes, ['econnreset', 'timeout']);
  assert.deepEqual(candidate.evidenceRefs, ['observations:1', 'observations:2']);
  assert.equal(candidate.firstSeen, iso(BASE));
  assert.equal(candidate.lastSeen, iso(BASE + 12 * DAY));
  assert.equal(candidate.risk, 'low');
  assert.equal(candidate.requiresNewHypothesis, false);
  assert.deepEqual(candidate.priorAttempts, []);
  assert.equal(candidate.applicabilityVerified, true);
  assert.deepEqual(candidate.applicability, VERSIONS);
  assert.match(candidate.whyCordisPlugin, /官方 Cordis 工具注册/);
  assert.match(candidate.expectedImprovement, /latencyMs/);
  assert.deepEqual(candidate.acceptanceMetrics.map((metric) => metric.name), ['latencyMs', 'probeControlStable']);
  assert.ok(candidate.rollbackConditions.length >= 1 && candidate.rollbackConditions.length <= 3);
  assert.ok(candidate.score > 0 && candidate.score <= 1);
  assert.equal(candidate.score, Math.round(candidate.score * 10_000) / 10_000);
});

test('plan: a resolution at least as new as the latest failure excludes the target', () => {
  const knowledge = [
    record({ key: 'knowledge:f1', scope: 'tool:read_file', failureCount: 3, occurrences: 3, failureMode: 'timeout', lastSeen: iso(BASE + 10 * DAY) }),
    record({ key: 'knowledge:r1', scope: 'tool:read_file', successCount: 1, occurrences: 1, lastOutcome: 'success', state: 'KNOWN', lastSeen: iso(BASE + 10 * DAY) }),
  ];
  const excluded = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE + 20 * DAY });
  assert.equal(excluded.candidates.length, 0);
  assert.equal(excluded.none.reason, 'already-resolved');
  assert.equal(excluded.rejected[0].reason, 'already-resolved');
  assert.equal(excluded.rejected[0].problemKey, 'tool read file');

  // An older resolution does not exclude; it is reported as known context.
  const older = planEvolutionCandidates({
    knowledge: [knowledge[0], { ...knowledge[1], lastSeen: iso(BASE + 5 * DAY) }],
    versions: VERSIONS,
  }, { now: BASE + 20 * DAY });
  assert.equal(older.candidates.length, 1);
  assert.deepEqual(older.candidates[0].knownResolution, { at: iso(BASE + 5 * DAY), outcome: 'success' });
});

test('plan: same-version ineffective conclusions require a new hypothesis', () => {
  const knowledge = [
    record({ key: 'knowledge:f1', scope: 'plugin:edge-cache', failureCount: 3, occurrences: 3, failureMode: 'timeout', lastSeen: iso(BASE + 4 * DAY) }),
    conclusionRecord({ suffix: 'nb', lastSeen: iso(BASE + 6 * DAY), decision: 'no-benefit' }),
    conclusionRecord({ suffix: 'rg', lastSeen: iso(BASE + 7 * DAY), decision: 'regression', state: 'REGRESSED', regressionCount: 1 }),
  ];
  const plan = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE + 10 * DAY });
  assert.equal(plan.candidates.length, 1);
  const candidate = plan.candidates[0];
  assert.equal(candidate.requiresNewHypothesis, true);
  assert.equal(candidate.applicabilityVerified, true);
  assert.deepEqual(candidate.provenIneffective.map((entry) => entry.decision), ['regression', 'no-benefit']);
  assert.deepEqual(candidate.priorAttempts.map((entry) => entry.sameApplicability), [true, true]);
  assert.equal(candidate.priorAttempts[0].strategy, 'prewarm cache');
  assert.equal(candidate.priorAttempts[0].fingerprint, '0123456789abcdef');
  assert.equal(candidate.risk, 'medium');
});

test('plan: cross-version attempts are recorded but never verified', () => {
  const knowledge = [
    record({ key: 'knowledge:f1', scope: 'plugin:edge-cache', failureCount: 3, occurrences: 3, failureMode: 'timeout', lastSeen: iso(BASE + 4 * DAY) }),
    conclusionRecord({ suffix: 'nb', lastSeen: iso(BASE + 6 * DAY), decision: 'no-benefit' }),
  ];
  const other = planEvolutionCandidates({ knowledge, versions: { dsh: '4.0.0', cordis: '0.2.5', evolution: '0.2.3' } }, { now: BASE + 10 * DAY });
  const candidate = other.candidates[0];
  assert.equal(candidate.requiresNewHypothesis, false);
  assert.deepEqual(candidate.provenIneffective, []);
  assert.equal(candidate.priorAttempts[0].sameApplicability, false);
  assert.deepEqual(candidate.priorAttempts[0].applicability, { dsh: '3.1.0', cordis: '0.2.5', evolution: '0.2.3' });

  const unknown = planEvolutionCandidates({ knowledge, versions: null }, { now: BASE + 10 * DAY });
  assert.equal(unknown.candidates[0].applicability, null);
  assert.equal(unknown.candidates[0].applicabilityVerified, false);
  assert.equal(unknown.candidates[0].requiresNewHypothesis, false);
});

test('plan: no candidates reports the specific reason', () => {
  assert.equal(planEvolutionCandidates({}, { now: BASE }).none.reason, 'store-unavailable');
  assert.equal(planEvolutionCandidates({ knowledge: undefined }, { now: BASE }).none.reason, 'store-unavailable');
  assert.equal(planEvolutionCandidates({ knowledge: [], failureMemory: [] }, { now: BASE }).none.reason, 'no-failure-signal');
  const thin = planEvolutionCandidates({
    knowledge: [record({ key: 'knowledge:f1', scope: 'tool:read_file', failureCount: 1, occurrences: 1, failureMode: 'timeout' })],
  }, { now: BASE });
  assert.equal(thin.none.reason, 'insufficient-evidence');
  assert.equal(thin.rejected[0].reason, 'insufficient-evidence');
  // The floor is 2: a caller cannot lower it to 1.
  const floor = planEvolutionCandidates({
    knowledge: [record({ key: 'knowledge:f1', scope: 'tool:read_file', failureCount: 1, occurrences: 1 })],
  }, { now: BASE, minOccurrences: 1 });
  assert.equal(floor.none.reason, 'insufficient-evidence');
});

test('plan: ordering is deterministic and independent of source order', () => {
  const knowledge = [
    record({ key: 'knowledge:a1', scope: 'tool:alpha', failureCount: 2, occurrences: 2, failureMode: 'timeout', lastSeen: iso(BASE + 2 * DAY) }),
    record({ key: 'knowledge:a2', scope: 'tool:alpha', failureCount: 1, occurrences: 1, failureMode: 'timeout', lastSeen: iso(BASE + 3 * DAY) }),
    record({ key: 'knowledge:b1', scope: 'tool:beta', failureCount: 3, occurrences: 3, failureMode: 'timeout', lastSeen: iso(BASE + 1 * DAY) }),
  ];
  const forward = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE + 5 * DAY });
  const reverse = planEvolutionCandidates({ knowledge: [...knowledge].reverse(), versions: VERSIONS }, { now: BASE + 5 * DAY });
  assert.deepEqual(forward, reverse);
  assert.equal(forward.candidates.length, 2);
  assert.ok(forward.candidates[0].score >= forward.candidates[1].score);
});

// One target with more distinct failure modes and evidence refs than the
// bounded output keeps. Which three survive used to be decided by the order the
// rows arrived in, which also moved the acceptance metrics (`acceptanceFor()`
// reads the mode keywords) and the reported evidence, so the same recorded
// history produced two different plans.
test('plan: a bounded mode, ref and acceptance selection is independent of source order', () => {
  const modes = [
    { mode: 'timeout failure', ref: 'evidence:timeout' },
    { mode: 'code run failure', ref: 'evidence:code-run' },
    { mode: 'permission denied failure', ref: 'evidence:permission' },
    { mode: 'corrupt output failure', ref: 'evidence:corrupt' },
  ];
  const knowledge = modes.map(({ mode, ref }) => record({
    key: `knowledge:${mode}`,
    scope: 'tool:read',
    problem: `official operation failure ${mode}`,
    issueType: 'tool/error',
    failureMode: mode,
    failureCount: 3,
    occurrences: 3,
    lastSeen: iso(BASE + 2 * DAY),
    evidenceRefs: [ref],
  }));
  const orders = [[0, 1, 2, 3], [3, 2, 1, 0], [1, 3, 0, 2], [2, 0, 3, 1]];
  const plans = orders.map((order) => planEvolutionCandidates(
    { knowledge: order.map((index) => knowledge[index]), versions: VERSIONS }, { now: BASE + 5 * DAY },
  ));
  for (const plan of plans.slice(1)) assert.deepEqual(plan, plans[0]);
  const candidate = plans[0].candidates[0];
  // The bounded output keeps three of the four modes and refs in code-unit
  // order, so the retained subset is the same for every storage order.
  assert.deepEqual(candidate.failureModes,
    ['code run failure', 'corrupt output failure', 'permission denied failure']);
  assert.deepEqual(candidate.evidenceRefs, ['evidence:code-run', 'evidence:corrupt', 'evidence:permission']);
  // `acceptanceFor()` picks the metric set from these keywords: the retained
  // three name no timeout, so the choice can no longer flip with row order.
  assert.deepEqual(candidate.acceptanceMetrics.map((metric) => metric.name),
    ['successRate', 'errorCount', 'probeControlStable']);
});

test('plan: single-character focus tokens match while explicit tokenless focus matches nothing', () => {
  assert.deepEqual(experienceFocusTokens('写'), ['写']);
  assert.deepEqual(experienceFocusTokens('A写了2'), ['a写了2']);
  assert.deepEqual(experienceFocusTokens('!!!'), []);
  assert.deepEqual(experienceFocusTokens('   '), []);

  const knowledge = [
    record({ key: 'knowledge:write', scope: 'tool:写', failureCount: 3, occurrences: 3, failureMode: '写错', lastSeen: iso(BASE + DAY) }),
    record({ key: 'knowledge:read', scope: 'tool:read', failureCount: 3, occurrences: 3, failureMode: 'timeout', lastSeen: iso(BASE + DAY) }),
  ];
  const options = (focus) => ({ now: BASE + 2 * DAY, ...(focus === undefined ? {} : { focus }) });

  const hit = planEvolutionCandidates({ knowledge, versions: VERSIONS }, options('写'));
  assert.equal(hit.selected?.problemKey, 'tool 写');
  assert.deepEqual(hit.candidates.map((candidate) => candidate.problemKey), ['tool 写']);

  const miss = planEvolutionCandidates({ knowledge, versions: VERSIONS }, options('无'));
  assert.equal(miss.selected, null);
  assert.deepEqual(miss.candidates, []);
  assert.ok(miss.none);
  assert.match(miss.none.detail, /focus/);

  const punctuation = planEvolutionCandidates({ knowledge, versions: VERSIONS }, options('!!!'));
  assert.equal(punctuation.selected, null);
  assert.deepEqual(punctuation.candidates, []);
  assert.ok(punctuation.none);
  assert.match(punctuation.none.detail, /focus/);

  const multiword = planEvolutionCandidates({ knowledge, versions: VERSIONS }, options('tool read'));
  assert.equal(multiword.selected?.problemKey, 'tool read');

  const unspecified = planEvolutionCandidates({ knowledge, versions: VERSIONS }, options());
  const empty = planEvolutionCandidates({ knowledge, versions: VERSIONS }, options(''));
  const blank = planEvolutionCandidates({ knowledge, versions: VERSIONS }, options('   '));
  assert.equal(unspecified.candidates.length, 2);
  assert.deepEqual(empty, unspecified);
  assert.deepEqual(blank, unspecified);
});

test('plan: focus matches all effective failure modes beyond the three-item display cap', () => {
  const modes = ['ALPHA', 'BETA', 'DELTA', 'ZULU'];
  const knowledge = modes.map((code) => record({
    key: `knowledge:${code}`,
    scope: 'tool:read',
    problem: `official operation failure ${code}`,
    issueType: 'tool failure',
    failureMode: '',
    failureCount: 3,
    occurrences: 3,
    lastSeen: iso(BASE + DAY),
  }));
  const now = BASE + 2 * DAY;

  const unfocused = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now });
  assert.equal(unfocused.selected?.problemKey, 'tool read');
  assert.deepEqual(unfocused.selected.failureModes, ['alpha', 'beta', 'delta']);
  const forward = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now });
  const reverse = planEvolutionCandidates({ knowledge: [...knowledge].reverse(), versions: VERSIONS }, { now });
  assert.deepEqual(reverse, forward, 'focus evidence must not depend on source order');

  for (const focus of ['alpha', 'beta', 'delta', 'zulu', 'alpha beta', 'alpha zulu']) {
    const planned = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now, focus });
    assert.equal(planned.selected?.problemKey, 'tool read', `focus ${focus} must reach the target`);
    assert.deepEqual(planned.selected.failureModes, ['alpha', 'beta', 'delta'],
      'the displayed failure modes stay bounded to three');
    assert.equal(planned.selected.score, unfocused.selected.score, 'focus must not change scoring');
  }

  const missing = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now, focus: 'omega' });
  assert.deepEqual(missing.candidates, []);
  assert.equal(missing.selected, null);
  assert.match(missing.none?.detail ?? '', /focus/);
});

test('plan: focus keeps caller-input modes excluded while matching actionable evidence', () => {
  const knowledge = [
    record({ key: 'knowledge:a', scope: 'tool:read', problem: 'official operation failure alpha', failureCount: 3, occurrences: 3, lastSeen: iso(BASE) }),
    record({ key: 'knowledge:b', scope: 'tool:read', problem: 'official operation failure beta', failureCount: 3, occurrences: 3, lastSeen: iso(BASE) }),
    record({ key: 'knowledge:d', scope: 'tool:read', problem: 'official operation failure delta', failureCount: 3, occurrences: 3, lastSeen: iso(BASE) }),
    record({ key: 'knowledge:caller', scope: 'tool:read', problem: 'official operation failure invalid args', failureCount: 1, occurrences: 1, lastSeen: iso(BASE) }),
  ];
  const now = BASE + DAY;
  const actionable = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now, focus: 'zulu' });
  assert.deepEqual(actionable.candidates, []);
  const matched = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now, focus: 'beta' });
  assert.equal(matched.selected?.problemKey, 'tool read');
  assert.deepEqual(matched.selected.failureModes, ['alpha', 'beta', 'delta']);
  assert.deepEqual(matched.selected.excludedModes, ['invalid args']);
  const excluded = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now, focus: 'invalid args' });
  assert.deepEqual(excluded.candidates, [], 'an excluded caller-input mode must not match a candidate');
  assert.equal(excluded.selected, null);
});

test('plan: an observed failure rate outranks raw all-time frequency', () => {
  // Same recency, breadth, evidence and saturated frequency by count. The
  // high-count target now almost always succeeds; the low-count one still
  // fails on most observed attempts. Ranking by count alone would pick the
  // first and waste an experiment on an already-working tool.
  const window = (attempts, successes) => ({
    attemptssincefailure: { sum: attempts },
    successessincefailure: { sum: successes },
  });
  const knowledge = [
    record({ key: 'knowledge:bash', scope: 'tool:bash', failureCount: 20, occurrences: 20, failureMode: 'timeout', lastSeen: iso(BASE + 10 * DAY), metrics: window(1000, 999) }),
    record({ key: 'knowledge:run', scope: 'tool:run_code', failureCount: 6, occurrences: 6, failureMode: 'code-run-failed', lastSeen: iso(BASE + 10 * DAY), metrics: window(8, 2) }),
  ];
  const plan = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE + 11 * DAY });
  assert.equal(plan.candidates.length, 2);
  const top = plan.candidates[0];
  assert.equal(top.problemKey, 'tool run code');
  assert.equal(top.rateBasis, 'observed-window');
  assert.equal(top.observedFailureRate, 0.75);
  assert.ok(top.score > plan.candidates[1].score);
  assert.equal(plan.candidates[1].observedFailureRate, 0.001);
});

test('plan: candidates without an observed window keep the historical score', () => {
  const knowledge = [record({
    key: 'knowledge:legacy', scope: 'tool:legacy', failureCount: 6, occurrences: 6,
    failureMode: 'timeout', lastSeen: iso(BASE),
  })];
  const plan = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE + DAY });
  assert.equal(plan.candidates[0].rateBasis, 'failure-count-only');
  // 0.35 frequency + 0.20*(1 - 1/30) recency + 0.15*(1/3) breadth + 0.15*0.5 evidence.
  assert.equal(plan.candidates[0].score, 0.6683);
});

test('plan: output is bounded by the declared limits', () => {
  const crowded = record({
    key: 'knowledge:crowded',
    scope: 'tool:crowded',
    failureCount: 3,
    occurrences: 3,
    failureMode: 'timeout',
    lastSeen: iso(BASE + 2 * DAY),
    evidenceRefs: ['a', 'b', 'c', 'd', 'e', 'f'],
  });
  const attempts = Array.from({ length: 8 }, (_, index) => conclusionRecord({
    suffix: `c${index}`,
    key: `knowledge:attempt-${index}`,
    scope: 'tool:crowded',
    lastSeen: iso(BASE + 3 * DAY + index * DAY),
  }));
  const many = Array.from({ length: 6 }, (_, index) => record({
    key: `knowledge:m${index}`,
    scope: `tool:multi-${index}`,
    failureCount: 3,
    occurrences: 3,
    failureMode: 'timeout',
  })).concat(Array.from({ length: 12 }, (_, index) => record({
    key: `knowledge:t${index}`,
    scope: `tool:thin-${index}`,
    failureCount: 1,
    occurrences: 1,
    failureMode: 'timeout',
  })));
  const plan = planEvolutionCandidates({ knowledge: [crowded, ...attempts, ...many], versions: VERSIONS }, { now: BASE + 20 * DAY });
  assert.equal(plan.candidates.length, EXPERIENCE_PLAN_LIMITS.maxCandidates);
  assert.ok(plan.rejected.length <= EXPERIENCE_PLAN_LIMITS.maxRejected);
  const first = plan.candidates.find((candidate) => candidate.problemKey === 'tool crowded');
  assert.ok(first);
  assert.ok(first.evidenceRefs.length <= EXPERIENCE_PLAN_LIMITS.maxEvidenceRefs);
  assert.ok(first.priorAttempts.length <= EXPERIENCE_PLAN_LIMITS.maxAttempts);
  assert.ok(first.provenIneffective.length <= EXPERIENCE_PLAN_LIMITS.maxAttempts);
  for (const value of [first.whyCordisPlugin, first.expectedImprovement, first.problemKey]) {
    assert.ok(value.length <= EXPERIENCE_PLAN_LIMITS.maxText);
  }
  const tight = planEvolutionCandidates({ knowledge: [crowded, ...attempts, ...many], versions: VERSIONS },
    { now: BASE + 20 * DAY, maxCandidates: 1 });
  assert.equal(tight.candidates.length, 1);
  const wide = planEvolutionCandidates({ knowledge: many, versions: VERSIONS }, { now: BASE, maxCandidates: 100 });
  assert.equal(wide.candidates.length, EXPERIENCE_PLAN_LIMITS.maxCandidates);
});

test('plan: failure memory occurrences are not summed with knowledge occurrences', () => {
  const knowledge = [record({ key: 'knowledge:f1', scope: 'tool:read_file', failureCount: 2, occurrences: 2, failureMode: 'timeout' })];
  const failureMemory = [record({
    source: 'failure-memory', key: 'sig-1', scope: 'tool:read_file', failureCount: 5, occurrences: 5,
    failureMode: 'timeout', decision: 'failed',
  })];
  const plan = planEvolutionCandidates({ knowledge, failureMemory, versions: VERSIONS }, { now: BASE });
  assert.equal(plan.candidates[0].occurrences, 5);
});

test('planner helpers: strategy fingerprint and conclusion parsing', () => {
  const fingerprint = strategyFingerprint('plugin:edge-cache', 'Raise  TTL');
  assert.match(fingerprint, /^[a-f0-9]{16}$/);
  assert.equal(fingerprint, strategyFingerprint('plugin:edge-cache', 'raise ttl'));
  assert.equal(fingerprint, strategyFingerprint('plugin:edge-cache', '  RAISE TTL  '));
  assert.notEqual(fingerprint, strategyFingerprint('plugin:edge-cache', 'lower ttl'));
  assert.notEqual(fingerprint, strategyFingerprint('plugin:other', 'raise ttl'));

  assert.deepEqual(parseConclusionStrategy(conclusionStrategy()), {
    approach: 'prewarm cache', fingerprint: '0123456789abcdef', dsh: '3.1.0', cordis: '0.2.5', evolution: '0.2.3',
  });
  assert.equal(parseConclusionStrategy(''), null);
  assert.equal(parseConclusionStrategy('{}'), null);
  assert.equal(parseConclusionStrategy('not-json'), null);
  assert.equal(parseConclusionStrategy(conclusionStrategy({ kind: 'other' })), null);
  assert.equal(parseConclusionStrategy('x'.repeat(5000)), null);
  assert.equal(parseConclusionStrategy(null), null);
});

test('plan: long text and heavy groups stay inside the declared bounds', () => {
  const long = 'z'.repeat(2000);
  const knowledge = [
    record({ key: 'knowledge:long', scope: long, failureCount: 3, occurrences: 3, failureMode: 'timeout', lastSeen: iso(BASE) }),
    record({ key: 'knowledge:long2', scope: long, failureCount: 3, occurrences: 3, failureMode: 'timeout', lastSeen: iso(BASE) }),
  ];
  const plan = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE });
  assert.equal(plan.candidates.length, 1);
  assert.equal(plan.candidates[0].problemKey.length, EXPERIENCE_PLAN_LIMITS.maxText);
  assert.equal(plan.candidates[0].occurrences, 6);
});

// The planner's contract is "no I/O, no clock (the caller passes `now`), no
// model". It used to fall back to `Date.now()` when `now` was omitted, which
// made one sources-and-options input score and order differently between two
// calls — and this planner is the authority for ranking historical failure
// candidates, so the non-reproducibility landed exactly on the ranking. `now`
// is now required and validated, and nothing here reads a clock.
test('plan: a missing or non-finite `now` is refused and no clock is read', () => {
  const knowledge = [
    record({ key: 'knowledge:f1', scope: 'tool:read_file', failureCount: 2, occurrences: 2, failureMode: 'timeout', lastSeen: iso(BASE) }),
  ];
  const realNow = Date.now;
  let clockCalls = 0;
  Date.now = () => { clockCalls += 1; return BASE; };
  try {
    for (const options of [undefined, {}, { now: NaN }, { now: Infinity }, { now: -Infinity },
      { now: '1700000000000' }, { now: null }, { now: new Date(BASE) }]) {
      assert.throws(() => planEvolutionCandidates({ knowledge, versions: VERSIONS }, options),
        /E_EXPERIENCE_PLAN_NOW/, `options ${JSON.stringify(options)} must be refused`);
    }
    // No arguments at all is refused the same way: the rule does not depend on
    // which argument happened to be missing.
    assert.throws(() => planEvolutionCandidates(), /E_EXPERIENCE_PLAN_NOW/);
    assert.throws(() => planEvolutionCandidates({ knowledge, versions: VERSIONS }), /E_EXPERIENCE_PLAN_NOW/);
    assert.equal(clockCalls, 0, 'the planner read no clock while refusing');
    // Two identical inputs produce one identical plan: the timestamp is the
    // caller's value, not the run's.
    const first = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE });
    const second = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE });
    assert.deepEqual(first, second);
    assert.equal(clockCalls, 0, 'the planner read no clock while planning');
  } finally {
    Date.now = realNow;
  }
});

// Occurrences are summed **inside** one source and compared with `Math.max`
// across the two: one execution can be described by both knowledge and the
// local failure memory, but two entries inside one source are two different
// facts. Taking the maximum inside the memory source collapsed a target's
// three recorded failures into one occurrence, so `insufficient-evidence`
// rejected the one target the local memory knew the most about.
test('plan: failures inside one source are summed, and the two sources keep the maximum', () => {
  const memory = [0, 1, 2].map((index) => record({
    source: 'failure-memory',
    key: `sig-read-${index}`,
    scope: 'tool read',
    failureMode: 'runtime-trial',
    failureCount: 1,
    occurrences: 1,
    firstSeen: iso(BASE + (index + 1) * DAY),
    lastSeen: iso(BASE + (index + 1) * DAY),
  }));
  const planned = (sources) => planEvolutionCandidates({ ...sources, versions: VERSIONS }, { now: BASE + 6 * DAY });

  const fromMemory = planned({ knowledge: [], failureMemory: memory });
  assert.equal(fromMemory.candidates.length, 1, JSON.stringify(fromMemory.rejected));
  assert.equal(fromMemory.candidates[0].problemKey, 'tool read');
  assert.equal(fromMemory.candidates[0].occurrences, 3);

  // The same three facts read from canonical knowledge answer the same way.
  const asKnowledge = memory.map((row) => ({ ...row, source: 'knowledge', key: `knowledge:${row.key}` }));
  const fromKnowledge = planned({ knowledge: asKnowledge, failureMemory: [] });
  assert.equal(fromKnowledge.candidates[0].problemKey, 'tool read');
  assert.equal(fromKnowledge.candidates[0].occurrences, 3, 'one source spelling must not change the count');

  // Both sources describing the same three executions still count three: the
  // maximum across sources, never the sum across them.
  const both = planned({ knowledge: asKnowledge, failureMemory: memory });
  assert.equal(both.candidates.length, 1);
  assert.equal(both.candidates[0].occurrences, 3, 'cross-source evidence must not double count');
});

// One source can describe a target through several origins at once. The
// actionable count must be the sum over those origins (as it already was on the
// knowledge side), not the maximum: taking the maximum per origin read a memory
// holding 2 unclassified rows and 1 capability-gap row as 2 occurrences, so the
// mixed-origin branch rejected the target for `insufficient-evidence` while the
// very same three facts spelled as knowledge produced a candidate.
test('plan: a mixed-origin memory source sums its actionable occurrences', () => {
  const memoryRow = (index, failureMode) => record({
    source: 'failure-memory',
    key: `sig-mixed-${index}`,
    scope: 'tool read',
    failureMode,
    failureCount: 1,
    occurrences: 1,
    firstSeen: iso(BASE + (index + 1) * DAY),
    lastSeen: iso(BASE + (index + 1) * DAY),
  });
  // 2 x origin `unknown`, 1 x origin `capability-gap`.
  const memory = [
    memoryRow(0, 'code run failure'),
    memoryRow(1, 'code run failure'),
    memoryRow(2, 'tool missing'),
  ];
  // A caller-input row is what puts the group on the mixed branch.
  const callerRow = memoryRow(3, 'invalid args');
  const planned = (sources) => planEvolutionCandidates({ ...sources, versions: VERSIONS }, { now: BASE + 8 * DAY });

  const mixed = planned({ knowledge: [], failureMemory: [...memory, callerRow] });
  assert.equal(mixed.candidates.length, 1, JSON.stringify(mixed.rejected));
  assert.equal(mixed.candidates[0].problemKey, 'tool read');
  assert.equal(mixed.candidates[0].occurrences, 3, 'actionable origins of one source are summed');
  assert.equal(mixed.rejected.length, 0, 'the fixed count clears the default floor of 3');

  // The same three facts spelled as knowledge answer the same way.
  const asKnowledge = memory.map((row) => ({ ...row, source: 'knowledge', key: `knowledge:${row.key}` }));
  const fromKnowledge = planned({ knowledge: [...asKnowledge, { ...callerRow, source: 'knowledge', key: 'knowledge:caller' }], failureMemory: [] });
  assert.equal(fromKnowledge.candidates[0].occurrences, 3, 'one source spelling must not change the count');

  // Both sources describing the same three executions still count three: the
  // cross-source maximum, never the sum across sources.
  const both = planned({ knowledge: asKnowledge, failureMemory: [...memory, callerRow] });
  assert.equal(both.candidates.length, 1);
  assert.equal(both.candidates[0].occurrences, 3, 'cross-source evidence must not double count');
});

// P2-2: recovery identity must compare against the same effective failure
// evidence the planner uses for failure time and scoring. Caller-input rows
// stay in the mixed group's excluded evidence and cannot invalidate a guarded
// recovery for the actionable failure batch.
test('plan: recovery identity ignores newer caller-input failures on a mixed target', () => {
  const codeFailureId = 'a'.repeat(64);
  const callerFailureId = 'b'.repeat(64);
  const actionable = record({
    key: 'knowledge:code', scope: 'tool read', issueType: 'tool failure',
    problem: 'official operation failure code run failure',
    failureCount: 5, occurrences: 5, latestEventId: codeFailureId, commitOrder: 10,
    lastSeen: iso(BASE + DAY),
  });
  const caller = record({
    key: 'knowledge:args', scope: 'tool read', issueType: 'tool failure',
    problem: 'official operation failure invalid args',
    failureCount: 2, occurrences: 2, latestEventId: callerFailureId, commitOrder: 20,
    lastSeen: iso(BASE + 2 * DAY),
  });
  const recovery = record({
    key: 'knowledge:recovery', scope: 'tool read', issueType: 'tool recovery',
    successCount: 1, failureCount: 0, lastOutcome: 'success', state: 'KNOWN',
    resolvedFailureId: codeFailureId, occurrences: 1, lastSeen: iso(BASE + 3 * DAY),
  });
  const plan = planEvolutionCandidates({ knowledge: [actionable, caller, recovery], failureMemory: [] }, {
    now: BASE + 4 * DAY, minOccurrences: 3,
  });
  assert.equal(plan.candidates.length, 0, JSON.stringify(plan));
  assert.equal(plan.rejected.find((entry) => entry.problemKey === 'tool read')?.reason, 'already-resolved');

  // Legacy recovery without a resolved failure identity keeps the strict
  // timestamp rule and is not broken by the newer caller-input failure either.
  const legacy = planEvolutionCandidates({
    knowledge: [actionable, caller, { ...recovery, resolvedFailureId: undefined }],
    failureMemory: [],
  }, { now: BASE + 4 * DAY, minOccurrences: 3 });
  assert.equal(legacy.candidates.length, 0, JSON.stringify(legacy));
  assert.equal(legacy.rejected.find((entry) => entry.problemKey === 'tool read')?.reason, 'already-resolved');

  // A newer real failure batch still reopens the target.
  const newer = planEvolutionCandidates({
    knowledge: [
      { ...actionable, failureCount: 6, occurrences: 6, latestEventId: 'c'.repeat(64), commitOrder: 30, lastSeen: iso(BASE + 4 * DAY) },
      caller,
      recovery,
    ],
    failureMemory: [],
  }, { now: BASE + 5 * DAY, minOccurrences: 3 });
  assert.ok(newer.candidates.some((entry) => entry.problemKey === 'tool read'),
    `a newer real failure must reopen the target: ${JSON.stringify(newer)}`);
});

test('plan: a failure-memory row does not clear the latest knowledge failure identity', () => {
  const firstFailureId = 'a'.repeat(64);
  const latestFailureId = 'b'.repeat(64);
  const earlier = record({
    key: 'knowledge:earlier', scope: 'tool read', issueType: 'tool failure',
    problem: 'official operation failure code run failure', failureCount: 5, occurrences: 5,
    latestEventId: firstFailureId, commitOrder: 10, lastSeen: iso(BASE + DAY),
  });
  const newerRevisionEarlierClock = record({
    key: 'knowledge:newer', scope: 'tool read', issueType: 'tool failure',
    problem: 'official operation failure code run failure', failureCount: 5, occurrences: 5,
    latestEventId: latestFailureId, commitOrder: 20, lastSeen: iso(BASE + DAY),
  });
  const recovery = record({
    key: 'knowledge:recovery', scope: 'tool read', issueType: 'tool recovery',
    successCount: 1, failureCount: 0, lastOutcome: 'success', state: 'KNOWN',
    resolvedFailureId: firstFailureId, occurrences: 1, lastSeen: iso(BASE + 2 * DAY),
  });
  const memoryRow = record({
    source: 'failure-memory', key: 'memory:older', scope: 'tool read',
    failureMode: 'code run failure', failureCount: 1, occurrences: 1,
    firstSeen: iso(BASE), lastSeen: iso(BASE),
  });
  const withoutMemory = planEvolutionCandidates({
    knowledge: [earlier, newerRevisionEarlierClock, recovery], failureMemory: [],
  }, { now: BASE + 3 * DAY, minOccurrences: 3 });
  assert.ok(withoutMemory.candidates.some((row) => row.problemKey === 'tool read'),
    'the recovery is bound to the earlier failure, so the newer revision must keep the target open');
  const withMemory = planEvolutionCandidates({
    knowledge: [earlier, newerRevisionEarlierClock, recovery], failureMemory: [memoryRow],
  }, { now: BASE + 3 * DAY, minOccurrences: 3 });
  assert.ok(withMemory.candidates.some((row) => row.problemKey === 'tool read'),
    'a failure-memory timestamp must not erase the latest knowledge failure identity');
  assert.equal(withMemory.rejected.find((row) => row.problemKey === 'tool read')?.reason, undefined);
});

test('plan: recovery identity ignores newer unclassified generic rows beside actionable failures', () => {
  const codeFailureId = 'd'.repeat(64);
  const actionable = record({
    key: 'knowledge:code', scope: 'tool read', issueType: 'tool failure',
    problem: 'official operation failure code run failure',
    failureCount: 5, occurrences: 5, latestEventId: codeFailureId, commitOrder: 10,
    lastSeen: iso(BASE + DAY),
  });
  const generic = record({
    key: 'knowledge:generic', scope: 'tool read', issueType: 'tool failure',
    problem: 'official operation failure host operation failure',
    failureCount: 1, occurrences: 1, latestEventId: 'e'.repeat(64), commitOrder: 20,
    lastSeen: iso(BASE + 2 * DAY),
  });
  const recovery = record({
    key: 'knowledge:recovery', scope: 'tool read', issueType: 'tool recovery',
    successCount: 1, failureCount: 0, lastOutcome: 'success', state: 'KNOWN',
    resolvedFailureId: codeFailureId, occurrences: 1, lastSeen: iso(BASE + 3 * DAY),
  });
  const plan = planEvolutionCandidates({ knowledge: [actionable, generic, recovery], failureMemory: [] }, {
    now: BASE + 4 * DAY, minOccurrences: 3,
  });
  assert.equal(plan.candidates.length, 0, JSON.stringify(plan));
  assert.equal(plan.rejected.find((entry) => entry.problemKey === 'tool read')?.reason, 'already-resolved');
});

test('U: focus matches the recorded problem text without admitting caller-input facts', () => {
  const now = BASE + DAY;
  const actionable = record({
    key: 'knowledge:read-long',
    scope: 'tool:read',
    problem: 'read truncates long lines',
    issueType: 'tool failure',
    failureMode: '',
    failureCount: 3,
    occurrences: 3,
    lastSeen: iso(BASE),
  });
  const selected = planEvolutionCandidates({ knowledge: [actionable], versions: VERSIONS }, { now, focus: 'long' });
  assert.equal(selected.selected?.problemKey, 'tool read');
  assert.equal(selected.selected?.occurrences, 3);
  const miss = planEvolutionCandidates({ knowledge: [actionable], versions: VERSIONS }, { now, focus: 'unrelated' });
  assert.deepEqual(miss.candidates, []);
  assert.equal(miss.selected, null);

  // A caller-input failure fact still cannot be selected through its problem text.
  const callerInput = record({
    key: 'knowledge:caller-input',
    scope: 'tool:read',
    problem: 'official operation failure invalid args',
    issueType: 'tool failure',
    failureMode: '',
    failureCount: 3,
    occurrences: 3,
    lastSeen: iso(BASE),
  });
  const excluded = planEvolutionCandidates({ knowledge: [callerInput], versions: VERSIONS }, { now, focus: 'invalid args' });
  assert.deepEqual(excluded.candidates, []);
  assert.equal(excluded.selected, null);
});
