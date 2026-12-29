// Test-only helper: turn the legacy-shaped observation an autonomous test
// strategy returns into a validated task-coupled measurement. Production
// `measure()` attaches this evidence only from a validated artifact; these tests
// use a synthetic artifact bound to the active Trial's candidate source and
// configured host versions so the autonomous lifecycle flows keep being
// exercised under the P0-B evidence-authority contract.
import crypto from 'node:crypto';

export const AUTONOMOUS_HOST_VERSIONS = Object.freeze({
  host: '1.30.0',
  cordis: '4.1.0',
  evolution: '0.5.1',
});

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

function activeTrial(core) {
  const records = [...core.experiments.values()];
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (records[index].state === 'trial') return records[index];
  }
  return null;
}

function taskArtifact(core, observation) {
  const record = activeTrial(core);
  if (!record?.composition?.hostSha256) return null;
  const applicability = core.applicability();
  if (applicability.dsh === 'unknown' || applicability.cordis === 'unknown') return null;
  const regression = observation.regressionPassed === false;
  const benefit = !regression && observation.solvesProblem === true;
  const baseline = { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 90000, durationMs: 30000 };
  const candidate = benefit
    ? { sessions: 3, correct: 3, failures: 0, turns: 12, toolCalls: 12, tokens: 80000, durationMs: 25000 }
    : regression
      ? { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 500000, durationMs: 30000 }
      : { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 90000, durationMs: 30000 };
  const rounds = {
    baseline: [1, 2, 3].map((round) => ({
      round, turns: 5, toolCalls: 5, correct: true, failures: 0, usedCandidate: false, exercised: false,
    })),
    candidate: [1, 2, 3].map((round) => ({
      round, turns: benefit ? 4 : 5, toolCalls: benefit ? 4 : 5, correct: true, failures: 0,
      usedCandidate: true, exercised: true,
    })),
  };
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: 'task-autonomous-verified',
    task: { id: 'autonomous-verified-task', promptSha256: sha256('prompt'), expectSha256: sha256('expect') },
    candidateHostSha256: record.composition.hostSha256,
    model: 'test-model',
    host: { dsh: applicability.dsh, cordis: applicability.cordis },
    improvement: 'tool',
    runs: { baseline: 3, candidate: 3 },
    baseline,
    candidate,
    adoption: { sessionsUsingCandidate: 3, sessionsExercised: 3 },
    rounds,
  };
}

export function verifiedAutonomousObservation(core, observation) {
  if (!observation || typeof observation !== 'object' || observation.taskBenefit !== undefined) return observation;
  const required = [
    'solvesProblem', 'beforeMetrics', 'afterMetrics', 'observationWindow', 'sampleCount',
    'repeatable', 'regressionPassed', 'reversible',
  ];
  if (!required.every((key) => Object.prototype.hasOwnProperty.call(observation, key))) return observation;
  const artifact = taskArtifact(core, observation);
  if (!artifact) return observation;
  return { ...observation, taskBenefit: artifact };
}

function wrapStrategy(strategy, getCore) {
  if (!strategy || typeof strategy !== 'object') return strategy;
  const copy = { ...strategy };
  if (typeof copy.measure === 'function') {
    const original = copy.measure;
    copy.measure = async (...args) => verifiedAutonomousObservation(getCore(), await original(...args));
  } else if (copy.observation !== undefined) {
    copy.measure = async () => verifiedAutonomousObservation(getCore(), copy.observation);
  }
  return copy;
}

export function installVerifiedStrategies(strategies, getCore) {
  if (!strategies || typeof strategies !== 'object') return strategies;
  return Object.fromEntries(
    Object.entries(strategies).map(([key, strategy]) => [key, wrapStrategy(strategy, getCore)]),
  );
}

/** Wrap a single strategy after it has been assigned to `core.strategies`. */
export function verifiedStrategy(core, strategy) {
  return wrapStrategy(strategy, () => core);
}

/** Mutate a freshly constructed orchestrator's live strategies table in place. */
export function attachVerifiedAutonomousEvidence(core) {
  core.strategies = installVerifiedStrategies(core.strategies, () => core);
  return core;
}
