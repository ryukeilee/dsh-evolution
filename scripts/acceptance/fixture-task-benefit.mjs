/**
 * Deterministic acceptance fixture for the validated task-coupled evidence
 * channel.
 *
 * It is NOT real-session evidence and never claims to be: no model runs here.
 * Base host acceptance exercises the lifecycle of install, core flow and
 * promotion on hosts that predate the official batch tool executor, so the
 * probe pipeline is unavailable there. This fixture supplies an internally
 * consistent, bound task artifact (3 paired rounds, every round saving one
 * turn and two tool calls) only to pass `validateTaskBenefit()` and the
 * promotion gates while those acceptance probes prove real host behaviour.
 * Real probe-derived evidence is exercised separately by the
 * `--experience-evolution` acceptance on the hosts that provide the batch
 * executor, and real model sessions by the out-of-band task-benefit producer.
 */
import crypto from 'node:crypto';

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/**
 * Build one fixture artifact bound to the exact candidate Host source, task
 * id and host applicability of the running acceptance probe.
 */
export function fixtureTaskBenefit({ hostCode, taskId, applicability }) {
  const hash = (label) => sha256(`acceptance-fixture:${label}:${hostCode.length}`);
  const baselineRounds = [1, 2, 3].map((round) => ({
    round, turns: 4, toolCalls: 6, failures: 0,
    correct: true, usedCandidate: false, exercised: false,
  }));
  const candidateRounds = [1, 2, 3].map((round) => ({
    round, turns: 3, toolCalls: 4, failures: 0,
    correct: true, usedCandidate: true, exercised: false,
  }));
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId,
    task: {
      id: `fixture-${taskId}`,
      mode: 'efficiency',
      promptSha256: hash('prompt'),
      expectSha256: hash('expect'),
    },
    candidateHostSha256: sha256(hostCode),
    model: 'acceptance-fixture/no-model',
    host: { dsh: applicability.dsh, cordis: applicability.cordis },
    improvement: 'tool',
    runs: { baseline: 3, candidate: 3 },
    baseline: { sessions: 3, correct: 3, failures: 0, turns: 12, toolCalls: 18, tokens: 1000, durationMs: 1000 },
    candidate: { sessions: 3, correct: 3, failures: 0, turns: 9, toolCalls: 12, tokens: 900, durationMs: 900 },
    adoption: { sessionsUsingCandidate: 3, sessionsExercised: 0 },
    rounds: { baseline: baselineRounds, candidate: candidateRounds },
  };
}
