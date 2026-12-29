// P1/M7 acceptance: the composed review keeps blocking stable actions first
// while making a bounded window of additional experience candidates visible.
//
// Separate cross-module composition test: it pins priority preservation,
// multi-candidate visibility, blockedBy references, exact truncation accounting,
// determinism and read-only purity without needing a live host fixture.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  composeSelfEvolutionReview,
  REVIEW_ACTIONS,
  SELF_EVOLUTION_REVIEW_LIMITS,
} from '../lib/self-evolution-review.js';

const VERSIONS = Object.freeze({ dsh: '0.2.2-rc.5', cordis: '4.1.0', evolution: '0.5.1' });

function candidate(problemKey, index = 0) {
  return {
    problemKey,
    occurrences: 5 - index,
    expectedImprovement: `expected improvement for ${problemKey}`,
    requiresNewHypothesis: index > 0,
  };
}

function experienceWith(keys, overrides = {}) {
  const candidates = keys.map((key, index) => candidate(key, index));
  return {
    available: true,
    selected: { ...candidates[0] },
    candidates,
    none: null,
    errors: [],
    ...overrides,
  };
}

function experienceActionsOf(review) {
  return review.nextActions.filter((row) => row.action === REVIEW_ACTIONS.EXPERIENCE);
}

test('all blocking stable actions stay ahead of multiple experience candidates', () => {
  const stable = {
    status: 'blocked',
    nextActions: [
      { action: REVIEW_ACTIONS.RESTART, recordId: 'evolution-promoted-restart', why: 'stale consumer' },
      { action: REVIEW_ACTIONS.REPAIR, recordId: 'evolution-promoted-repair', why: 'apply failed' },
      { action: REVIEW_ACTIONS.REVALIDATE, recordId: 'evolution-promoted-revalidate', why: 'host changed' },
      { action: REVIEW_ACTIONS.VERIFY_HOST, recordId: 'evolution-promoted-verify', why: 'host unknown' },
      { action: REVIEW_ACTIONS.OPERATOR, recordId: 'evolution-promoted-operator', why: 'operator required' },
    ],
  };
  const composed = composeSelfEvolutionReview({
    stable,
    experience: experienceWith(['tool alpha', 'tool beta', 'tool gamma']),
    versions: VERSIONS,
  });

  assert.equal(composed.kind, REVIEW_ACTIONS.OPERATOR);
  assert.equal(composed.hasBlockingStableIssue, true);
  assert.equal(composed.nextActions[0].recordId, 'evolution-promoted-operator');
  const firstExperience = composed.nextActions.findIndex((row) => row.action === REVIEW_ACTIONS.EXPERIENCE);
  assert.ok(firstExperience > 0);
  const stableBefore = composed.nextActions.slice(0, firstExperience);
  for (const recordId of [
    'evolution-promoted-operator',
    'evolution-promoted-verify',
    'evolution-promoted-revalidate',
    'evolution-promoted-repair',
    'evolution-promoted-restart',
  ]) {
    assert.ok(stableBefore.some((row) => row.recordId === recordId),
      `blocking/stable action ${recordId} must not be dropped or moved behind new work`);
  }

  const experienceActions = experienceActionsOf(composed);
  assert.equal(experienceActions.length, 3, 'no blocking stable capacity is available, so the bounded candidate window is shown');
  const blockingIds = new Set([
    'evolution-promoted-operator',
    'evolution-promoted-verify',
    'evolution-promoted-revalidate',
    'evolution-promoted-repair',
  ]);
  for (const action of experienceActions) {
    assert.equal(typeof action.problemKey, 'string');
    assert.equal(typeof action.why, 'string');
    assert.ok(action.why.length > 0);
    assert.ok(Array.isArray(action.blockedBy) && action.blockedBy.length > 0,
      `each experience candidate must name its blocking stable action: ${JSON.stringify(action)}`);
    for (const id of action.blockedBy) {
      assert.ok(blockingIds.has(id), `blockedBy entry ${id} must reference an actual blocking stable action`);
    }
  }
  assert.deepEqual(
    experienceActions.map((row) => row.problemKey),
    ['tool alpha', 'tool beta', 'tool gamma'],
    'follow-up candidates keep planner order without duplicates',
  );
});

test('without blocking stable actions a bounded set of candidates is visible with problemKey and why', () => {
  const composed = composeSelfEvolutionReview({
    stable: { status: 'active', nextActions: [] },
    experience: experienceWith(['tool alpha', 'tool beta', 'tool gamma']),
    versions: VERSIONS,
  });
  assert.equal(composed.kind, REVIEW_ACTIONS.EXPERIENCE);
  assert.equal(composed.primary, REVIEW_ACTIONS.EXPERIENCE);
  assert.equal(composed.hasBlockingStableIssue, false);
  assert.equal(composed.nextActions.length, 3);
  assert.equal(composed.nextActionsDropped, 0);

  const keys = composed.nextActions.map((row) => row.problemKey);
  assert.deepEqual(keys, ['tool alpha', 'tool beta', 'tool gamma']);
  assert.equal(new Set(keys).size, keys.length, 'candidate actions must not duplicate a problemKey');
  for (const action of composed.nextActions) {
    assert.equal(action.action, REVIEW_ACTIONS.EXPERIENCE);
    assert.equal(typeof action.why, 'string');
    assert.ok(action.why.length > 0);
    assert.equal(action.blockedBy, undefined, 'no blocking stable action means no fabricated blockedBy');
  }
});

test('more candidates than the visibility window stay bounded and deterministic', () => {
  const experience = experienceWith([
    'tool alpha', 'tool beta', 'tool gamma', 'tool delta', 'tool epsilon', 'tool zeta',
  ]);
  const stable = { status: 'active', nextActions: [] };
  const first = composeSelfEvolutionReview({ stable, experience, versions: VERSIONS });
  const second = composeSelfEvolutionReview({ stable, experience, versions: VERSIONS });
  assert.deepEqual(second, first, 'same inputs must compose to byte-identical output');

  assert.ok(first.nextActions.length <= SELF_EVOLUTION_REVIEW_LIMITS.maxActions);
  const experienceActions = experienceActionsOf(first);
  assert.equal(experienceActions.length, 3, 'the experience-candidate visibility window is bounded to 3 actions');
  assert.deepEqual(experienceActions.map((row) => row.problemKey), ['tool alpha', 'tool beta', 'tool gamma']);
  assert.equal(Number.isInteger(first.nextActionsDropped) && first.nextActionsDropped >= 0, true);
  assert.ok(first.nextActionsDropped >= 3,
    `three hidden experience candidates must be counted as dropped, got ${first.nextActionsDropped}`);
  assert.equal(first.incomplete, true,
    'a truncated experience-candidate window must mark the composed review incomplete');
  assert.equal(first.readOnly, true);
});

test('capacity overflow still drops the lowest-priority candidates and counts them accurately', () => {
  const restartActions = Array.from({ length: 11 }, (_, index) => ({
    action: REVIEW_ACTIONS.RESTART,
    recordId: `evolution-promoted-r-${String(index).padStart(2, '0')}`,
    why: 'stale consumer',
  }));
  const composed = composeSelfEvolutionReview({
    stable: { status: 'restart-required', nextActions: restartActions, nextActionsDropped: 0 },
    experience: experienceWith(['tool alpha', 'tool beta', 'tool gamma']),
    versions: VERSIONS,
  });
  assert.equal(composed.nextActions.length, SELF_EVOLUTION_REVIEW_LIMITS.maxActions);
  assert.equal(composed.nextActionsDropped, 2,
    '11 stable restarts + 3 bounded experience candidates = 14 actions; only the first 12 fit');
  assert.equal(composed.incomplete, true);
  const experienceActions = experienceActionsOf(composed);
  assert.equal(experienceActions.length, 1);
  assert.equal(experienceActions[0].problemKey, 'tool alpha');
  assert.equal(composed.stable.nextActionsDropped, 0, 'the upstream stable drop count is not rewritten');
});

test('composition is read-only and leaves its inputs untouched', () => {
  const stable = { status: 'blocked', nextActions: [
    { action: REVIEW_ACTIONS.OPERATOR, recordId: 'evolution-promoted-op', why: 'operator' },
  ] };
  const experience = experienceWith(['tool alpha', 'tool beta', 'tool gamma']);
  const stableBefore = structuredClone(stable);
  const experienceBefore = structuredClone(experience);
  const composed = composeSelfEvolutionReview({ stable, experience, versions: VERSIONS });
  assert.equal(composed.readOnly, true);
  assert.deepEqual(stable, stableBefore);
  assert.deepEqual(experience, experienceBefore);
  assert.deepEqual(JSON.parse(JSON.stringify(composed)), composed, 'the composed review must remain lossless JSON');
});
