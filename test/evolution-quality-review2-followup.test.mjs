// Review-round-2 acceptance follow-up: the scorecard must stop reporting the
// G3 statistical-rigor gap and the G4 feedback-surfacing gap once the kernel
// statistics and composed review signals are consumed by its fixtures.
//
// Separate cross-module file because it pins the offline scorecard's gaps and
// composite metrics against the production contracts added by the other
// evolution-quality acceptance files in this round.
import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateScorecard } from '../scripts/benchmarks/evolution-quality-scorecard.mjs';

const FIXED_NOW = 1700000000000;

test('scorecard closes the G3 statistical-rigor and G4 feedback-signal gaps on fixed synthetic fixtures', () => {
  const result = evaluateScorecard({ now: FIXED_NOW });
  assert.ok(Array.isArray(result.gaps));
  assert.equal(result.gaps.includes('G3_TASK_BENEFIT_LACKS_STATISTICAL_RIGOR'), false,
    `task-coupled statistical rigor must be recognized by the scorecard: ${JSON.stringify(result.gaps)}`);
  assert.equal(result.gaps.includes('G4_FEEDBACK_SIGNAL_NOT_SURFACED_IN_REVIEW'), false,
    `stale/incomplete usage, failed consumers and pending revalidation must be surfaced by the review fixtures: ${JSON.stringify(result.gaps)}`);
  assert.equal(result.groups.G3.metrics.statistical_rigor_coverage.value, 1,
    `expected every eligible task/workflow fixture to carry statistical rigor: ${JSON.stringify(result.groups.G3.metrics.statistical_rigor_coverage)}`);
  assert.equal(result.groups.G4.metrics.feedback_gap_rate.value, 0,
    `expected no unsurfaced feedback signal: ${JSON.stringify(result.groups.G4.metrics.feedback_gap_rate)}`);
});
