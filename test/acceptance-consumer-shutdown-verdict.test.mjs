/**
 * Grading of the shutdown-during-startup reproducer.
 *
 * The runner needs a macOS Desktop install and a packed tarball to produce a
 * single observation, so its decision logic lives in
 * `scripts/acceptance/lib/consumer-shutdown-verdict.mjs` as pure functions and
 * is covered here. What these tests pin:
 *
 *  - the record the runner stores in evidence is the record the summary reads
 *    (the two were once separate: the runner wrote the expectations under
 *    `attempt.checks`, the summary read them from the record, and every green run
 *    summarized as a defect);
 *  - an attempt that never observed the claim is ungraded and is retried within a
 *    bounded budget, and it never counts as either a reproduction or a
 *    violation;
 *  - a review that fails after the claim was observed is a graded violation, not
 *    a retryable sample;
 *  - the phase still requires exactly `--attempts` graded observations, and a
 *    `fixed` phase still requires all nine fixed checks while a `pre-fix` phase
 *    still requires one graded reproduction;
 *  - exit codes stay 0 / 1 / 2, with budget exhaustion on 2.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  VERDICT_DEFECT,
  VERDICT_SATISFIED,
  VERDICT_UNGRADED,
  exitCodeForVerdict,
  gradeAttempt,
  nextAttemptDecision,
  recordGrade,
  summarizePhase,
} from '../scripts/acceptance/lib/consumer-shutdown-verdict.mjs';

const RECORD_ID = 'dsh-evolution-promoted-0123456789ab';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNNER = path.join(REPO_ROOT, 'scripts', 'acceptance', 'reproduce-consumer-shutdown-state.mjs');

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

/** The facts of an attempt whose session claimed the profile and was closed. */
function reproducedFacts() {
  const rewritten = state({ sessionId: 'session-attempt', plugins: [row({ status: 'failed', reason: 'include-unavailable' })] });
  return {
    ...healthyFacts(),
    finalState: rewritten,
    finalRow: rewritten.plugins[0],
    recordReview: { id: RECORD_ID, status: 'host-unavailable', action: 'restart-consumer' },
    restartActions: [{ action: 'restart-consumer', recordId: RECORD_ID }],
  };
}

const gradeFrom = (facts, phase = 'fixed') => gradeAttempt({ phase, facts });
/** Exactly what the runner pushes into `evidence.attempts`. */
const attemptFrom = (facts, phase = 'fixed') => recordGrade(gradeFrom(facts, phase));

test('a fully preserved report grades as a satisfied fixed attempt', () => {
  const grade = gradeFrom(healthyFacts());
  assert.equal(grade.graded, true);
  assert.equal(grade.ungradedReason, null);
  assert.equal(grade.gradeNote, null);
  assert.equal(grade.destroyed, false);
  assert.equal(grade.fixedExpectation, true);
  assert.deepEqual(Object.keys(grade.fixedChecks).sort(), [
    'claimObserved', 'disposalRecorded', 'noRestartAction', 'observedIndexUnchanged',
    'onlyDisposalFieldsChanged', 'reviewActive', 'rowActive', 'rowUnchanged', 'sessionIdRestored',
  ]);
  assert.ok(Object.values(grade.fixedChecks).every((value) => value === true));
  assert.equal(grade.reviewBad, false);
});

test('a destroyed row with a restart advice grades as a defect for the fixed phase', () => {
  const grade = gradeFrom(reproducedFacts());
  assert.equal(grade.graded, true);
  assert.equal(grade.destroyed, true);
  assert.equal(grade.reviewBad, true);
  assert.equal(grade.fixedExpectation, false);
  assert.equal(grade.fixedChecks.rowActive, false);
  assert.equal(grade.fixedChecks.sessionIdRestored, false);
  assert.equal(grade.fixedChecks.noRestartAction, false);
  assert.equal(grade.fixedChecks.reviewActive, false);
});

test('a field outside the disposal fields breaks onlyDisposalFieldsChanged', () => {
  const tampered = state({ observedIndexUpdatedAt: '2026-11-13T00:00:30.000Z', extra: 1 });
  const grade = gradeFrom({ ...healthyFacts(), finalState: tampered, finalRow: tampered.plugins[0] });
  assert.equal(grade.fixedExpectation, false);
  assert.equal(grade.fixedChecks.onlyDisposalFieldsChanged, false);
  assert.deepEqual(grade.changedKeys, ['extra', 'observedIndexUpdatedAt']);
});

test('an attempt that never observed the claim is ungraded, not a violation', () => {
  // This is the case that used to make the fixed phase exit 1: the runner never
  // saw the session claim the profile, so it has no observation to grade. The
  // final state here even looks destroyed - it still grades nothing.
  const attempt = attemptFrom({ ...reproducedFacts(), claimObserved: false });
  assert.equal(attempt.graded, false);
  assert.equal(attempt.ungradedReason, 'claim-not-observed');
  assert.equal(attempt.gradeNote, null);
  // Reported as a fact, never as a phase expectation.
  assert.equal(attempt.destroyed, true);
  assert.equal(attempt.preFixExpectation, false);
  assert.equal(attempt.fixedExpectation, false);
  assert.equal(gradeFrom({ ...reproducedFacts(), claimObserved: false }).fixedChecks, null);
});

test('a review failure after the claim was observed is graded, and is not retried', () => {
  // The claim was observed, so the run did produce an observation: losing the
  // review afterwards is not a sample to replace with a later healthy one.
  const attempt = attemptFrom({ ...healthyFacts(), reviewError: 'the review threw' });
  assert.equal(attempt.graded, true);
  assert.equal(attempt.ungradedReason, null);
  assert.equal(attempt.gradeNote, 'review-failed');
  assert.equal(attempt.fixedExpectation, false);
  assert.equal(attempt.preFixExpectation, false);
  // A graded attempt consumes the required sample, so nothing is retried away.
  assert.equal(nextAttemptDecision({ graded: 1, required: 1, tries: 1, maxTries: 4 }), 'stop');
  const result = summarizePhase({ phase: 'fixed', attempts: [attempt], required: 1, tries: 1, maxTries: 4 });
  assert.equal(result.verdict, VERDICT_DEFECT);
  assert.equal(result.exitCode, 1);
});

test('a review failure decides the fixed phase and leaves the pre-fix verdict alone', () => {
  // The two phases judge different things, and the difference is deliberate:
  // `fixed` needs every graded attempt to preserve the report, so an attempt that
  // cannot be read back fails it; `pre-fix` needs one graded reproduction, which
  // lives in that attempt's own row and review. That is exactly the pre-verdict
  // behaviour - an unreadable review never counted as a reproduction either.
  const unreadable = attemptFrom({ ...healthyFacts(), reviewError: 'the review threw' });

  const fixed = summarizePhase({
    phase: 'fixed',
    attempts: [attemptFrom(healthyFacts()), unreadable],
    required: 2,
    tries: 2,
    maxTries: 4,
  });
  assert.equal(fixed.verdict, VERDICT_DEFECT);
  assert.equal(fixed.exitCode, 1);

  const preFix = summarizePhase({
    phase: 'pre-fix',
    attempts: [attemptFrom(reproducedFacts(), 'pre-fix'), unreadable],
    required: 2,
    tries: 2,
    maxTries: 4,
  });
  assert.equal(preFix.verdict, VERDICT_SATISFIED);
  assert.equal(preFix.exitCode, 0);
  assert.equal(preFix.reproducing, 1);

  // ... and an unreadable review is not a reproduction on its own.
  const preFixNoReproduction = summarizePhase({
    phase: 'pre-fix',
    attempts: [attemptFrom(healthyFacts(), 'pre-fix'), unreadable],
    required: 2,
    tries: 2,
    maxTries: 4,
  });
  assert.equal(preFixNoReproduction.verdict, VERDICT_DEFECT);
});

test('the pre-fix phase grades a reproduction from the destroyed row and the restart advice', () => {
  assert.equal(gradeFrom(reproducedFacts(), 'pre-fix').preFixExpectation, true);
  assert.equal(gradeFrom(healthyFacts(), 'pre-fix').preFixExpectation, false);
});

test('an unknown phase is refused instead of graded', () => {
  assert.throws(() => gradeAttempt({ phase: 'post-fix', facts: healthyFacts() }), /phase must be one of/);
  assert.throws(() => summarizePhase({ phase: 'post-fix', attempts: [], required: 1 }), /phase must be one of/);
});

test('the record the runner stores is the record the summary reads', () => {
  // Regression: the runner once wrote `attempt.checks.fixedExpectation` while the
  // summary read `attempt.fixedExpectation`, so a run where every check held
  // summarized as a defect. These three cases go through `recordGrade()`, i.e.
  // through the runner's own record shape.
  const fixedGreen = summarizePhase({
    phase: 'fixed',
    attempts: [attemptFrom(healthyFacts()), attemptFrom(healthyFacts())],
    required: 2,
    tries: 2,
    maxTries: 4,
  });
  assert.equal(fixedGreen.verdict, VERDICT_SATISFIED);
  assert.equal(fixedGreen.exitCode, 0);

  const preFixGreen = summarizePhase({
    phase: 'pre-fix',
    attempts: [attemptFrom(reproducedFacts(), 'pre-fix')],
    required: 1,
    tries: 1,
    maxTries: 2,
  });
  assert.equal(preFixGreen.verdict, VERDICT_SATISFIED);
  assert.equal(preFixGreen.exitCode, 0);

  const exhausted = summarizePhase({
    phase: 'fixed',
    attempts: [attemptFrom({ ...healthyFacts(), claimObserved: false })],
    required: 1,
    tries: 1,
    maxTries: 1,
  });
  assert.equal(exhausted.verdict, VERDICT_UNGRADED);
  assert.equal(exhausted.exitCode, 2);

  // Negative control: an expectation that only exists nested under `checks` is
  // not a graded expectation, and must not satisfy the phase.
  const nested = summarizePhase({
    phase: 'fixed',
    attempts: [{ graded: true, checks: { fixedExpectation: true } }],
    required: 1,
    tries: 1,
    maxTries: 2,
  });
  assert.equal(nested.verdict, VERDICT_DEFECT);
});

test('attempts are graded until exactly the required count exists', () => {
  const required = 3;
  const attempts = [];
  const maxTries = 6;
  const outcomes = [false, false, true, true, true, true]; // two lost observations, then graded ones
  let tries = 0;
  for (;;) {
    const decision = nextAttemptDecision({ graded: attempts.length, required, tries, maxTries });
    if (decision !== 'continue') break;
    if (outcomes[tries]) attempts.push(attemptFrom(healthyFacts()));
    tries += 1;
  }
  assert.equal(attempts.length, required, 'the loop must stop at exactly the required graded observations');
  assert.equal(tries, 5, 'the two ungraded tries are retried, not counted');

  const result = summarizePhase({ phase: 'fixed', attempts, required, tries, maxTries });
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

  const attempts = [attemptFrom(healthyFacts()), attemptFrom({ ...healthyFacts(), claimObserved: false })];
  const result = summarizePhase({ phase: 'fixed', attempts, required: 2, tries: 2, maxTries: 2 });
  assert.equal(result.verdict, VERDICT_UNGRADED);
  assert.equal(result.exitCode, 2);
  assert.equal(result.needsMoreAttempts, false, 'the budget is spent, so there is nothing left to try');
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
  assert.equal(result.contradicting, 0);
});

test('one graded contradiction decides the fixed phase as a defect', () => {
  const attempts = [attemptFrom(healthyFacts()), attemptFrom(reproducedFacts())];
  const result = summarizePhase({ phase: 'fixed', attempts, required: 2, tries: 2, maxTries: 4 });
  assert.equal(result.verdict, VERDICT_DEFECT);
  assert.equal(result.exitCode, 1);
  assert.equal(result.contradicting, 1);
});

test('the evidence counters keep the meanings they had before the verdict existed', () => {
  const attempts = [
    attemptFrom(healthyFacts()),
    attemptFrom(reproducedFacts()),
    attemptFrom({ ...reproducedFacts(), claimObserved: false }),
  ];
  const fixedPhase = summarizePhase({ phase: 'fixed', attempts, required: 2, tries: 3, maxTries: 4 });
  // `fixedFailures` counted every attempt whose fixed checks did not all hold,
  // whatever the phase - including an attempt that never claimed the profile.
  assert.equal(fixedPhase.fixedFailures, 2);
  assert.equal(fixedPhase.contradicting, 1);

  const preFixPhase = summarizePhase({ phase: 'pre-fix', attempts, required: 2, tries: 3, maxTries: 4 });
  // `reproducing` is what the verdict uses, and it now requires the claim to have
  // been observed: the third attempt has a destroyed row and a restart advice but
  // never saw a claim, so it cannot reproduce anything.
  assert.equal(preFixPhase.reproducing, 1);
  // The pre-verdict runner counted that third attempt in `destroyedAttempts` and
  // set `defectReproduced` from it, because it derived the expectation from the
  // final row and review alone. `nonActiveRows` keeps that broader count next to
  // the stricter one.
  assert.equal(preFixPhase.destroyed, 2);
  assert.equal(preFixPhase.contradicting, 1, 'the graded healthy attempt did not reproduce');
});

test('the pre-fix phase is satisfied by one graded reproduction and by nothing else', () => {
  const reproduced = attemptFrom(reproducedFacts(), 'pre-fix');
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
    attempts: [preserved, attemptFrom({ ...reproducedFacts(), claimObserved: false }, 'pre-fix')],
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
});

test('exit codes stay 0 for satisfied, 1 for defect and 2 otherwise', () => {
  assert.equal(exitCodeForVerdict(VERDICT_SATISFIED), 0);
  assert.equal(exitCodeForVerdict(VERDICT_DEFECT), 1);
  assert.equal(exitCodeForVerdict(VERDICT_UNGRADED), 2);
  assert.throws(() => exitCodeForVerdict('green'), /unknown verdict/);
});

test('every argument error exits 2 and writes no evidence', () => {
  // Exit 1 belongs to a defect. Reading the arguments used to throw outside the
  // usage-error path, so a flag missing its value exited 1 - the same code as
  // "the implementation violates the contract".
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-consumer-shutdown-args-'));
  try {
    const cases = [
      ['--tarball', 'x', '--out', path.join(scratch, 'a.json'), '--max-attempts'],
      ['--tarball', 'x', '--out', path.join(scratch, 'b.json'), '--bogus', '1'],
      ['--tarball', 'x', '--out', path.join(scratch, 'c.json'), '--phase', 'post-fix'],
      ['--tarball', 'x', '--out', path.join(scratch, 'd.json'), '--attempts', '0'],
      ['--tarball', 'x', '--out', path.join(scratch, 'e.json'), '--max-attempts', '0'],
    ];
    for (const args of cases) {
      const result = spawnSync(process.execPath, [RUNNER, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 2, `${args.join(' ')} exited ${result.status}: ${result.stderr}`);
      assert.match(result.stderr, /consumer-shutdown/);
    }
    const evidence = ['a.json', 'b.json', 'c.json', 'd.json', 'e.json'].filter((name) => fs.existsSync(path.join(scratch, name)));
    assert.deepEqual(evidence, [], 'a usage error must not write evidence');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
