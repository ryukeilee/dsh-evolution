/**
 * Grading of the shutdown-during-startup reproducer.
 *
 * The runner needs a macOS Desktop install and a packed tarball to produce a
 * single observation, so its decision logic lives in
 * `scripts/acceptance/lib/consumer-shutdown-verdict.mjs` as pure functions and
 * is covered here. What these tests pin:
 *
 *  - an attempt that never observed the claim is ungraded, and never counts as
 *    either a reproduction or a violation (the runner used to report exit 1 for
 *    it, which reads as "the implementation violates the contract");
 *  - the phase still requires exactly `--attempts` graded observations, and an
 *    ungraded attempt is retried only within a bounded budget;
 *  - grading a `fixed` phase still requires all nine fixed checks, and a
 *    `pre-fix` phase still requires one graded reproduction.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  VERDICT_DEFECT,
  VERDICT_SATISFIED,
  VERDICT_UNGRADED,
  exitCodeForVerdict,
  gradeAttempt,
  nextAttemptDecision,
  summarizePhase,
} from '../scripts/acceptance/lib/consumer-shutdown-verdict.mjs';

const RECORD_ID = 'dsh-evolution-promoted-0123456789ab';

/** An active consumer row for the promoted record. */
function row(overrides = {}) {
  return {
    id: RECORD_ID,
    status: 'active',
    reason: null,
    sourceSha256: 'a'.repeat(64),
    activatedAt: '2026-11-13T00:00:00.000Z',
    errorCode: null,
    ...overrides,
  };
}

/** A consumer state file with one active row. */
function state(overrides = {}) {
  return {
    sessionId: 'session-baseline',
    updatedAt: '2026-11-13T00:00:10.000Z',
    observedIndexUpdatedAt: '2026-11-13T00:00:00.000Z',
    disposedAt: '2026-11-13T00:00:20.000Z',
    disposal: { status: 'ok' },
    host: { profile: 'acp', dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '1.1.0', node: '22.19.0' },
    plugins: [row()],
    ...overrides,
  };
}

/** The facts a successful shutdown-during-startup attempt produces. */
function healthyFacts(overrides = {}) {
  const finalState = state();
  return {
    claimObserved: true,
    baselineState: state(),
    finalState,
    finalRow: finalState.plugins[0],
    baselineRow: row(),
    recordReview: { id: RECORD_ID, status: 'active', action: null },
    restartActions: [],
    ...overrides,
  };
}

const attemptFrom = (facts, phase = 'fixed') => gradeAttempt({ phase, facts });

test('a fully preserved report grades as a satisfied fixed attempt', () => {
  const attempt = attemptFrom(healthyFacts());
  assert.equal(attempt.graded, true);
  assert.equal(attempt.ungradedReason, null);
  assert.equal(attempt.destroyed, false);
  assert.equal(attempt.fixedExpectation, true);
  assert.deepEqual(Object.keys(attempt.fixedChecks).sort(), [
    'claimObserved', 'disposalRecorded', 'noRestartAction', 'observedIndexUnchanged',
    'onlyDisposalFieldsChanged', 'reviewActive', 'rowActive', 'rowUnchanged', 'sessionIdRestored',
  ]);
  assert.ok(Object.values(attempt.fixedChecks).every((value) => value === true));
  assert.equal(attempt.reviewBad, false);
});

test('a destroyed row with a restart advice grades as a defect for the fixed phase', () => {
  const rewritten = state({ sessionId: 'session-restarted', plugins: [row({ status: 'failed', reason: 'include-unavailable' })] });
  const attempt = attemptFrom({
    ...healthyFacts(),
    finalState: rewritten,
    finalRow: rewritten.plugins[0],
    recordReview: { id: RECORD_ID, status: 'host-unavailable', action: 'restart-consumer' },
    restartActions: [{ action: 'restart-consumer', recordId: RECORD_ID }],
  });
  assert.equal(attempt.graded, true);
  assert.equal(attempt.destroyed, true);
  assert.equal(attempt.reviewBad, true);
  assert.equal(attempt.fixedExpectation, false);
  assert.equal(attempt.fixedChecks.rowActive, false);
  assert.equal(attempt.fixedChecks.sessionIdRestored, false);
  assert.equal(attempt.fixedChecks.noRestartAction, false);
  assert.equal(attempt.fixedChecks.reviewActive, false);
});

test('a field outside the disposal fields breaks onlyDisposalFieldsChanged', () => {
  const tampered = state({ observedIndexUpdatedAt: '2026-11-13T00:00:30.000Z', extra: 1 });
  const attempt = attemptFrom({ ...healthyFacts(), finalState: tampered, finalRow: tampered.plugins[0] });
  assert.equal(attempt.fixedExpectation, false);
  assert.equal(attempt.fixedChecks.onlyDisposalFieldsChanged, false);
  assert.deepEqual(attempt.changedKeys, ['extra', 'observedIndexUpdatedAt']);
});

test('an attempt that never observed the claim is ungraded, not a violation', () => {
  // This is the case that used to make the fixed phase exit 1: the runner never
  // saw the session claim the profile, so it has no observation to grade. The
  // final state here even looks destroyed - it still grades nothing.
  const rewritten = state({ plugins: [row({ status: 'failed' })] });
  const attempt = attemptFrom({
    ...healthyFacts(),
    claimObserved: false,
    finalState: rewritten,
    finalRow: rewritten.plugins[0],
    recordReview: { id: RECORD_ID, status: 'host-unavailable', action: 'restart-consumer' },
    restartActions: [{ action: 'restart-consumer', recordId: RECORD_ID }],
  });
  assert.equal(attempt.graded, false);
  assert.equal(attempt.ungradedReason, 'claim-not-observed');
  // Reported as a fact, never as a phase expectation.
  assert.equal(attempt.destroyed, true);
  assert.equal(attempt.preFixExpectation, false);
  assert.equal(attempt.fixedExpectation, false);
  assert.equal(attempt.fixedChecks, null);
});

test('an attempt whose review did not run is ungraded for the same reason', () => {
  const attempt = attemptFrom({ ...healthyFacts(), reviewError: 'the review threw' });
  assert.equal(attempt.graded, false);
  assert.equal(attempt.ungradedReason, 'review-failed');
  assert.equal(attempt.fixedExpectation, false);
  assert.equal(attempt.preFixExpectation, false);
});

test('the pre-fix phase grades a reproduction from the destroyed row and the restart advice', () => {
  const reproduced = state({ plugins: [row({ status: 'failed', reason: 'include-unavailable' })] });
  const attempt = attemptFrom({
    ...healthyFacts(),
    finalState: reproduced,
    finalRow: reproduced.plugins[0],
    recordReview: { id: RECORD_ID, status: 'host-unavailable', action: 'restart-consumer' },
    restartActions: [{ action: 'restart-consumer', recordId: RECORD_ID }],
  }, 'pre-fix');
  assert.equal(attempt.graded, true);
  assert.equal(attempt.preFixExpectation, true);

  const preserved = attemptFrom(healthyFacts(), 'pre-fix');
  assert.equal(preserved.graded, true);
  assert.equal(preserved.preFixExpectation, false);
});

test('an unknown phase is refused instead of graded', () => {
  assert.throws(() => gradeAttempt({ phase: 'post-fix', facts: healthyFacts() }), /phase must be one of/);
  assert.throws(() => summarizePhase({ phase: 'post-fix', attempts: [], required: 1 }), /phase must be one of/);
});

test('attempts are graded until exactly the required count exists', () => {
  const required = 3;
  const graded = [];
  let tries = 0;
  const maxTries = 6;
  const outcomes = [false, false, true, true, true]; // two lost observations, then three graded
  for (;;) {
    const decision = nextAttemptDecision({ graded: graded.length, required, tries, maxTries });
    if (decision !== 'continue') break;
    if (outcomes[tries]) graded.push(attemptFrom(healthyFacts()));
    tries += 1;
  }
  assert.equal(graded.length, required, 'the loop must stop at exactly the required graded observations');
  assert.equal(tries, 5);

  const result = summarizePhase({ phase: 'fixed', attempts: graded, required, tries, maxTries });
  assert.equal(result.verdict, VERDICT_SATISFIED);
  assert.equal(result.graded, required);
  assert.equal(result.ungraded, 0);
});

test('the retry budget is bounded and its exhaustion is not a verdict', () => {
  assert.equal(nextAttemptDecision({ graded: 0, required: 2, tries: 0, maxTries: 4 }), 'continue');
  assert.equal(nextAttemptDecision({ graded: 1, required: 2, tries: 3, maxTries: 4 }), 'continue');
  assert.equal(nextAttemptDecision({ graded: 1, required: 2, tries: 4, maxTries: 4 }), 'exhausted');
  // Exactly the required count stops the loop even when budget remains.
  assert.equal(nextAttemptDecision({ graded: 2, required: 2, tries: 2, maxTries: 4 }), 'stop');
});

test('too few graded observations is ungraded-attempts, not a pass and not a defect', () => {
  const attempts = [
    attemptFrom(healthyFacts()),
    attemptFrom(healthyFacts()),
    attemptFrom({ ...healthyFacts(), claimObserved: false }),
  ];
  const result = summarizePhase({ phase: 'fixed', attempts, required: 3, tries: 3, maxTries: 4 });
  assert.equal(result.verdict, VERDICT_UNGRADED);
  assert.equal(result.satisfied, false);
  assert.equal(result.exitCode, 2);
  assert.equal(result.graded, 2);
  assert.equal(result.ungraded, 1);
  assert.equal(result.claimNotObserved, 1);
  assert.equal(result.needsMoreAttempts, true);
});

test('an ungraded attempt cannot turn a satisfied phase into a defect', () => {
  // The regression this replaces: `claimObserved: false` fed straight into the
  // fixed expectation, so one lost sample flipped the whole run to exit 1.
  const attempts = [
    attemptFrom(healthyFacts()),
    attemptFrom(healthyFacts()),
    attemptFrom({ ...healthyFacts(), claimObserved: false }),
  ];
  const result = summarizePhase({ phase: 'fixed', attempts, required: 2, tries: 3, maxTries: 4 });
  assert.equal(result.verdict, VERDICT_SATISFIED);
  assert.equal(result.exitCode, 0);
  assert.equal(result.fixedFailures, undefined);
  assert.equal(result.contradicting, 0);
});

test('one graded contradiction decides the fixed phase as a defect', () => {
  const rewritten = state({ plugins: [row({ status: 'failed' })] });
  const attempts = [
    attemptFrom(healthyFacts()),
    attemptFrom({ ...healthyFacts(), finalState: rewritten, finalRow: rewritten.plugins[0] }),
  ];
  const result = summarizePhase({ phase: 'fixed', attempts, required: 2, tries: 2, maxTries: 4 });
  assert.equal(result.verdict, VERDICT_DEFECT);
  assert.equal(result.exitCode, 1);
  assert.equal(result.contradicting, 1);
});

test('the pre-fix phase is satisfied by one graded reproduction and by nothing else', () => {
  const rewritten = state({ plugins: [row({ status: 'failed' })] });
  const reproducedFacts = {
    ...healthyFacts(),
    finalState: rewritten,
    finalRow: rewritten.plugins[0],
    recordReview: { id: RECORD_ID, status: 'host-unavailable', action: 'restart-consumer' },
    restartActions: [{ action: 'restart-consumer', recordId: RECORD_ID }],
  };
  const reproduced = attemptFrom(reproducedFacts, 'pre-fix');
  const preserved = attemptFrom(healthyFacts(), 'pre-fix');

  const oneOfEach = summarizePhase({ phase: 'pre-fix', attempts: [preserved, reproduced], required: 2, tries: 2, maxTries: 4 });
  assert.equal(oneOfEach.verdict, VERDICT_SATISFIED);
  assert.equal(oneOfEach.reproducing, 1);

  const noneReproduced = summarizePhase({ phase: 'pre-fix', attempts: [preserved, preserved], required: 2, tries: 2, maxTries: 4 });
  assert.equal(noneReproduced.verdict, VERDICT_DEFECT);
  assert.equal(noneReproduced.reproducing, 0);

  // Ungraded observations cannot supply the reproduction either.
  const onlyUngraded = summarizePhase({
    phase: 'pre-fix',
    attempts: [preserved, attemptFrom({ ...reproducedFacts, claimObserved: false }, 'pre-fix')],
    required: 2,
    tries: 2,
    maxTries: 4,
  });
  assert.equal(onlyUngraded.verdict, VERDICT_UNGRADED);
  // The observation is still reported - `destroyed` counts every attempt - but
  // `reproducing` counts graded reproductions only, because that is what decides
  // the phase.
  assert.equal(onlyUngraded.reproducing, 0);
  assert.equal(onlyUngraded.destroyed, 1);
});

test('a run that graded less than it declared never satisfies the phase', () => {
  const attempts = [attemptFrom(healthyFacts()), attemptFrom(healthyFacts())];
  const result = summarizePhase({ phase: 'fixed', attempts, required: 3, tries: 2, maxTries: 2 });
  assert.equal(result.verdict, VERDICT_UNGRADED);
  assert.equal(result.exitCode, 2);
  assert.equal(result.needsMoreAttempts, false, 'the budget is spent, so there is nothing left to try');
});

test('exit codes stay 0 for satisfied, 1 for defect and 2 otherwise', () => {
  assert.equal(exitCodeForVerdict(VERDICT_SATISFIED), 0);
  assert.equal(exitCodeForVerdict(VERDICT_DEFECT), 1);
  assert.equal(exitCodeForVerdict(VERDICT_UNGRADED), 2);
  assert.throws(() => exitCodeForVerdict('green'), /unknown verdict/);
});
