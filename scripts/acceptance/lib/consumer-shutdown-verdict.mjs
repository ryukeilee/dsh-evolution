/**
 * Grading for `scripts/acceptance/reproduce-consumer-shutdown-state.mjs`.
 *
 * The runner used to decide its phase result by counting attempts. An attempt
 * whose claim observation never arrived set `claimObserved: false`, which made
 * the fixed-phase expectation false, and the run exited 1 — "the implementation
 * violates the contract" — for a reason that might just as well be a lost
 * sample. The verdict here separates the two: only an attempt that really
 * observed the shutdown-during-startup claim is graded, and only graded
 * attempts can satisfy or violate a phase.
 *
 * This does not loosen the phase. `--attempts` still means "this many graded
 * observations", every fixed check must still be true for the fixed phase, and
 * an ungraded attempt is retried only within a bounded budget. Spending the
 * budget without enough graded observations is its own verdict (exit 2, "no
 * verdict"), never a pass and never a fabricated defect.
 *
 * Verdicts:
 *   satisfied         the phase expectation held on every graded attempt
 *                     (pre-fix: at least one graded attempt reproduced the
 *                     defect; fixed: all of them preserved the report)
 *   defect            a graded attempt contradicted the phase expectation
 *   ungraded-attempts fewer graded observations than required, so no verdict
 *
 * Everything here is pure: plain JSON-shaped facts in, plain JSON-shaped
 * records out. That is what lets a host-free unit test cover the decision
 * logic instead of only a run that needs a macOS Desktop install and a packed
 * tarball.
 */

/** The three verdict names the runner reports. */
export const VERDICT_SATISFIED = 'satisfied';
export const VERDICT_DEFECT = 'defect';
export const VERDICT_UNGRADED = 'ungraded-attempts';

export const PHASES = ['pre-fix', 'fixed'];

/** State fields a real disposal is allowed to touch; anything else is a defect. */
const ALLOWED_DISPOSAL_FIELDS = new Set(['updatedAt', 'disposedAt', 'disposal']);

function assertPhase(phase) {
  if (!PHASES.includes(phase)) throw new Error('phase must be one of ' + PHASES.join('|'));
}

/**
 * The process exit codes the runner documents. They are derived from the
 * verdict here so the mapping cannot drift between the two files.
 */
export function exitCodeForVerdict(verdict) {
  if (verdict === VERDICT_SATISFIED) return 0;
  if (verdict === VERDICT_DEFECT) return 1;
  if (verdict === VERDICT_UNGRADED) return 2;
  throw new Error('unknown verdict');
}

/** Every state field that differs from the baseline, sorted. */
function changedKeys(finalState, baselineState) {
  if (!finalState || !baselineState) return [];
  return [...new Set([...Object.keys(finalState), ...Object.keys(baselineState)])]
    .filter((key) => JSON.stringify(finalState[key]) !== JSON.stringify(baselineState[key]))
    .sort();
}

/**
 * Grade one attempt.
 *
 * `facts` (all plain data, all optional so a partial attempt is representable):
 *   claimObserved   the runner saw this session claim the profile, i.e. the
 *                   shutdown really happened during startup
 *   finalState      the consumer state after the session was closed
 *   baselineState   the state the attempt restored before spawning
 *   finalRow        this record's row in `finalState`
 *   baselineRow     this record's row in `baselineState`
 *   recordReview    the read-side review entry for this record
 *   restartActions  review actions of type `restart-consumer` that name it
 *   reviewError     the read-side review did not run, so nothing can be graded
 *
 * A graded attempt reports `destroyed`, `preFixExpectation`, `fixedExpectation`,
 * the nine `fixedChecks` and the `changedKeys`. An ungraded attempt reports why
 * it could not be graded and never claims an expectation, either way.
 *
 * A review that fails *after* the claim was observed is not ungraded: it is a
 * graded attempt with `gradeNote: 'review-failed'`. What that means differs by
 * phase, deliberately and exactly as before the verdict existed:
 *  - `fixed` requires every graded attempt to preserve the report, so nothing
 *    can be read back for this one and the phase is `defect`;
 *  - `pre-fix` requires one graded reproduction, which lives in the attempt's
 *    own final row and review, so another attempt that could not be reviewed
 *    neither supplies nor removes it. Documenting that is the point: a review
 *    failure must not be retried away, and it must not silently pass either.
 */
export function gradeAttempt({ phase, facts = {} } = {}) {
  assertPhase(phase);
  const finalState = facts.finalState ?? null;
  const baselineState = facts.baselineState ?? null;
  const finalRow = facts.finalRow ?? null;
  const baselineRow = facts.baselineRow ?? null;
  const recordReview = facts.recordReview ?? null;
  const restartActions = Array.isArray(facts.restartActions) ? facts.restartActions : [];
  const changed = changedKeys(finalState, baselineState);
  const unexpectedChanges = changed.filter((key) => !ALLOWED_DISPOSAL_FIELDS.has(key));
  // `undefined`/`null` means the row is gone; a row that is not `active` is the
  // destruction the pre-fix phase expects.
  const destroyed = finalRow?.status !== 'active';

  const ungraded = (reason) => ({
    graded: false,
    ungradedReason: reason,
    gradeNote: null,
    destroyed,
    preFixExpectation: false,
    fixedExpectation: false,
    fixedChecks: null,
    reviewBad: false,
    changedKeys: changed,
  });

  // Without the claim there was no shutdown-during-startup event to grade: the
  // session never reached the consumer, so this attempt says nothing about the
  // implementation and may be retried within the budget.
  if (facts.claimObserved !== true) return ungraded('claim-not-observed');

  if (facts.reviewError != null) {
    // Graded, and a violation: nothing about this attempt may be retried away.
    return {
      graded: true,
      ungradedReason: null,
      gradeNote: 'review-failed',
      destroyed,
      preFixExpectation: false,
      fixedExpectation: false,
      fixedChecks: null,
      reviewBad: false,
      changedKeys: changed,
    };
  }

  const reviewBad = (recordReview?.status === 'host-unavailable' || recordReview?.status === 'restart-required')
    && restartActions.length > 0;

  const fixedChecks = {
    claimObserved: true,
    sessionIdRestored: finalState?.sessionId === baselineState?.sessionId,
    rowActive: finalRow?.status === 'active',
    rowUnchanged: JSON.stringify(finalRow) === JSON.stringify(baselineRow),
    observedIndexUnchanged: finalState?.observedIndexUpdatedAt === baselineState?.observedIndexUpdatedAt,
    disposalRecorded: typeof finalState?.disposedAt === 'string',
    onlyDisposalFieldsChanged: unexpectedChanges.length === 0,
    reviewActive: recordReview?.status === 'active' && recordReview?.action == null,
    noRestartAction: restartActions.length === 0,
  };

  return {
    graded: true,
    ungradedReason: null,
    gradeNote: null,
    destroyed,
    preFixExpectation: destroyed && reviewBad,
    fixedExpectation: Object.values(fixedChecks).every((value) => value === true),
    fixedChecks,
    reviewBad,
    changedKeys: changed,
  };
}

/**
 * The fields a grade contributes to an attempt record.
 *
 * The runner writes its evidence record through this function and
 * `summarizePhase()` reads the same field names, so the two cannot drift: an
 * earlier version wrote the expectations under `attempt.checks` while the
 * summary read them from the record itself, and every green run then summarized
 * as `defect`.
 */
export function recordGrade(grade) {
  return {
    graded: grade.graded,
    ungradedReason: grade.ungradedReason,
    gradeNote: grade.gradeNote ?? null,
    destroyed: grade.destroyed,
    preFixExpectation: grade.preFixExpectation,
    fixedExpectation: grade.fixedExpectation,
  };
}

/**
 * Whether another attempt may run.
 *
 * `stop` once exactly `required` attempts are graded — a run never grades more
 * than it declared. `exhausted` once `tries` has spent the budget `maxTries`;
 * that is the only path to the `ungraded-attempts` verdict.
 */
export function nextAttemptDecision({ graded, required, tries, maxTries }) {
  if (graded === required) return 'stop';
  if (tries >= maxTries) return 'exhausted';
  return 'continue';
}

/**
 * The phase verdict over every attempt that ran.
 *
 * `required` is the number of graded observations the phase asked for, and the
 * verdict only judges when exactly that many exist: a short run is
 * `ungraded-attempts`, and a run that somehow graded more than it declared is
 * not a verdict either (see `nextAttemptDecision`, which is what keeps that
 * unreachable).
 */
export function summarizePhase({ phase, attempts = [], required, tries, maxTries } = {}) {
  assertPhase(phase);
  const list = Array.isArray(attempts) ? attempts : [];
  const gradedAttempts = list.filter((attempt) => attempt?.graded === true);
  const ungradedAttempts = list.filter((attempt) => attempt?.graded !== true);
  const contradicting = gradedAttempts.filter((attempt) => (phase === 'pre-fix'
    ? attempt.preFixExpectation !== true
    : attempt.fixedExpectation !== true));
  const reproducing = gradedAttempts.filter((attempt) => attempt.preFixExpectation === true);
  // The counter the evidence schema already had: every attempt whose fixed checks
  // did not all hold, whatever the phase. An ungraded attempt never claims them,
  // so counting it here matches what the pre-verdict runner recorded.
  const fixedFailures = list.filter((attempt) => attempt?.fixedExpectation !== true);
  const enough = gradedAttempts.length === required;

  let verdict;
  if (!enough) verdict = VERDICT_UNGRADED;
  else if (phase === 'pre-fix') verdict = reproducing.length > 0 ? VERDICT_SATISFIED : VERDICT_DEFECT;
  else verdict = contradicting.length === 0 ? VERDICT_SATISFIED : VERDICT_DEFECT;

  return {
    verdict,
    exitCode: exitCodeForVerdict(verdict),
    satisfied: verdict === VERDICT_SATISFIED,
    required,
    graded: gradedAttempts.length,
    ungraded: ungradedAttempts.length,
    contradicting: contradicting.length,
    fixedFailures: fixedFailures.length,
    reproducing: reproducing.length,
    destroyed: list.filter((attempt) => attempt?.destroyed === true).length,
    claimNotObserved: list.filter((attempt) => attempt?.ungradedReason === 'claim-not-observed').length,
    tries: Number.isInteger(tries) ? tries : list.length,
    maxTries: Number.isInteger(maxTries) ? maxTries : null,
    needsMoreAttempts: !enough && Number.isInteger(maxTries) ? list.length < maxTries : !enough,
  };
}
