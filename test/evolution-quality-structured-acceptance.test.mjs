// P2/M8 acceptance: per-loss-kind structured acceptance and acceptance metric
// selection that is driven by the structured kind instead of concatenated text.
// This is a cross-module acceptance fixture (planner + degradation telemetry
// shape) and intentionally pins the additive candidate fields the builder must
// add without modifying the existing planner tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EXPERIENCE_PLAN_LIMITS, planEvolutionCandidates } from '../lib/experience-plan.js';

const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 0, 1);
const iso = (ms) => new Date(ms).toISOString();
const VERSIONS = Object.freeze({ dsh: '3.1.0', cordis: '0.2.5', evolution: '0.2.3' });
const NOW = BASE + 10 * DAY;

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

function degradation(key, kind, occurrences, days, recoveryTool) {
  return record({
    key,
    scope: 'tool read',
    issueType: 'tool degradation',
    failureMode: kind,
    failureCount: 0,
    successCount: 0,
    occurrences,
    lastSeen: iso(BASE + days * DAY),
    metrics: { recoverycalls: { sum: occurrences, count: occurrences } },
    recoveryTool,
  });
}

function metricNames(metrics) {
  return metrics.map((metric) => metric.name);
}

function findMetric(metrics, name) {
  return metrics.find((metric) => metric.name === name);
}

test('P2/M8: every unresolved loss kind gets a kind-specific structured acceptance', () => {
  const knowledge = [
    degradation('knowledge:truncated', 'line-truncated', 5, 2, 'tool:bash'),
    degradation('knowledge:capped-1', 'output-capped', 2, 3, 'tool:run_code'),
    degradation('knowledge:capped-2', 'output-capped', 1, 4, 'tool:read'),
  ];
  const planned = planEvolutionCandidates({ knowledge, failureMemory: [], versions: VERSIONS }, {
    now: NOW,
    minOccurrences: 3,
  });
  assert.equal(planned.scoringVersion, 2, 'plan result must expose scoringVersion 2');
  const candidate = planned.candidates.find((entry) => entry.problemKey === 'tool read');
  assert.ok(candidate, `no tool read candidate: ${JSON.stringify(planned.rejected)}`);
  assert.equal(candidate.scoringVersion, 2, 'candidate must expose scoringVersion 2');
  assert.deepEqual(candidate.loss.breakdown.map((row) => row.kind), ['line-truncated', 'output-capped']);

  assert.ok(candidate.structuredAcceptance, 'structuredAcceptance is missing');
  assert.ok(Array.isArray(candidate.structuredAcceptance.byKind));
  const byKind = candidate.structuredAcceptance.byKind;
  // One entry per unresolved kind, in breakdown order.
  assert.deepEqual(byKind.map((entry) => entry.kind), candidate.loss.breakdown.map((row) => row.kind));

  for (const entry of byKind) {
    assert.equal(typeof entry.improvement, 'string');
    assert.ok(entry.improvement.trim().length > 0, `${entry.kind} improvement must not be empty`);
    assert.ok(entry.improvement.length <= EXPERIENCE_PLAN_LIMITS.maxText, `${entry.kind} improvement must be bounded`);
    assert.ok(Array.isArray(entry.metrics), `${entry.kind} metrics must be an array`);
  }

  const line = byKind.find((entry) => entry.kind === 'line-truncated');
  const capped = byKind.find((entry) => entry.kind === 'output-capped');
  assert.ok(line && capped);
  assert.deepEqual(findMetric(line.metrics, 'truncatedLineCount'), { name: 'truncatedLineCount', direction: 'lower' });
  assert.deepEqual(findMetric(line.metrics, 'probeControlStable'), { name: 'probeControlStable', direction: 'stable' });
  assert.deepEqual(findMetric(capped.metrics, 'cappedOutputCount'), { name: 'cappedOutputCount', direction: 'lower' });
  assert.deepEqual(findMetric(capped.metrics, 'probeControlStable'), { name: 'probeControlStable', direction: 'stable' });
  // The kind-specific metric names must be distinguishable between kinds.
  assert.notDeepEqual(metricNames(line.metrics), metricNames(capped.metrics));
});

test('P2/M8: text that matches the timeout regex cannot preempt a single kind-structured acceptance', () => {
  const knowledge = [
    degradation('knowledge:truncated', 'line-truncated', 4, 2, 'tool:bash'),
    // A same-scope failure whose mode text matches the historical free-text
    // `timeout` branch of acceptanceFor(). The qualifying loss kind is still
    // only `line-truncated`, so the top-level acceptance must follow the kind.
    record({
      key: 'knowledge:timeout',
      scope: 'tool read',
      failureMode: 'timeout',
      failureCount: 1,
      occurrences: 1,
      lastSeen: iso(BASE + 3 * DAY),
    }),
  ];
  const planned = planEvolutionCandidates({ knowledge, failureMemory: [], versions: VERSIONS }, {
    now: NOW,
    minOccurrences: 3,
  });
  const candidate = planned.candidates.find((entry) => entry.problemKey === 'tool read');
  assert.ok(candidate, `no tool read candidate: ${JSON.stringify(planned.rejected)}`);
  assert.deepEqual(candidate.loss.kinds, ['line-truncated']);

  assert.ok(candidate.acceptance && Array.isArray(candidate.acceptance.metrics),
    'top-level candidate.acceptance.metrics is missing');
  const names = metricNames(candidate.acceptance.metrics);
  assert.ok(names.includes('truncatedLineCount'), `expected truncatedLineCount in ${JSON.stringify(names)}`);
  assert.ok(names.includes('probeControlStable'), `expected probeControlStable in ${JSON.stringify(names)}`);
  assert.equal(names.includes('latencyMs'), false, 'the concatenated timeout regex must not choose latencyMs');
});

test('P2/M8: structured acceptance is deterministic and does not mutate its input', () => {
  const knowledge = [
    degradation('knowledge:truncated', 'line-truncated', 5, 2, 'tool:bash'),
    degradation('knowledge:capped', 'output-capped', 3, 3, 'tool:run_code'),
  ];
  const before = JSON.stringify(knowledge);
  const first = planEvolutionCandidates({ knowledge, failureMemory: [], versions: VERSIONS }, { now: NOW, minOccurrences: 3 });
  const second = planEvolutionCandidates({ knowledge, failureMemory: [], versions: VERSIONS }, { now: NOW, minOccurrences: 3 });
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(knowledge), before, 'planner must not mutate its input records');
  assert.ok(first.candidates[0].structuredAcceptance, 'structuredAcceptance is missing');
  assert.deepEqual(first.candidates[0].structuredAcceptance.byKind.map((entry) => entry.kind),
    ['line-truncated', 'output-capped']);
});

test('P2/M8: failure-only candidates keep the historical acceptance and do not grow structuredAcceptance', () => {
  const knowledge = [record({
    key: 'knowledge:legacy',
    scope: 'tool:legacy',
    failureCount: 6,
    occurrences: 6,
    failureMode: 'timeout',
    lastSeen: iso(BASE),
  })];
  const planned = planEvolutionCandidates({ knowledge, versions: VERSIONS }, { now: BASE + DAY });
  assert.equal(planned.scoringVersion, 2, 'plan result must expose scoringVersion 2');
  const candidate = planned.candidates.find((entry) => entry.problemKey === 'tool legacy');
  assert.ok(candidate, `no legacy candidate: ${JSON.stringify(planned.rejected)}`);
  assert.equal(candidate.scoringVersion, 2, 'candidate must expose scoringVersion 2');
  assert.equal(candidate.legacyScore, 0.6683, 'count-only candidates keep the pinned legacyScore');
  assert.equal(candidate.score, candidate.legacyScore, 'count-only candidates receive no score bonus');
  assert.equal(candidate.structuredAcceptance, undefined);
  assert.equal(candidate.loss, null);
  // Existing metric projection remains intact and the top-level acceptance
  // continues to report the historical regex-selected metric set.
  assert.deepEqual(metricNames(candidate.acceptanceMetrics), ['latencyMs', 'probeControlStable']);
  assert.ok(candidate.acceptance && Array.isArray(candidate.acceptance.metrics),
    'top-level candidate.acceptance.metrics is missing');
  assert.deepEqual(metricNames(candidate.acceptance.metrics), ['latencyMs', 'probeControlStable']);
  assert.equal(candidate.score, 0.6683);
});

test('P2/M8: a missing now is still refused with E_EXPERIENCE_PLAN_NOW and reads no clock', () => {
  const knowledge = [degradation('knowledge:truncated', 'line-truncated', 4, 2, 'tool:bash')];
  const realNow = Date.now;
  let clockCalls = 0;
  Date.now = () => { clockCalls += 1; return NOW; };
  try {
    for (const options of [undefined, {}, { now: Number.NaN }, { now: Number.POSITIVE_INFINITY }]) {
      assert.throws(() => planEvolutionCandidates({ knowledge, failureMemory: [], versions: VERSIONS }, options),
        /E_EXPERIENCE_PLAN_NOW/);
    }
    const planned = planEvolutionCandidates({ knowledge, failureMemory: [], versions: VERSIONS }, { now: NOW, minOccurrences: 3 });
    assert.ok(planned.candidates.length > 0);
    assert.equal(clockCalls, 0, 'the planner must not read the system clock');
  } finally {
    Date.now = realNow;
  }
});
