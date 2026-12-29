// Shared fixtures for the orchestrator durability regressions
// (test/orchestrator-durability-*.test.mjs). Synthetic state only: every path
// lives under a fresh os.tmpdir() directory and is removed by the caller.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function scratchRoot(name) {
  return fs.mkdtemp(path.join(os.tmpdir(), `evo-durability-${name}-`));
}

export function promotionPaths(root) {
  return {
    presetId: 'durability',
    presetDir: root,
    pluginRoot: path.join(root, 'promoted'),
    compositionPath: path.join(root, 'promoted.cordis.yml'),
    evolutionPath: path.join(root, 'EVOLUTION.md'),
    archiveDir: path.join(root, 'archive'),
    promotionStateDir: path.join(root, 'promotion'),
    promotionLockPath: path.join(root, 'promotion.lock'),
    // Never fall back to the real user data root: the default event bridge
    // path lives under os.homedir().
    eventBridgePath: path.join(root, 'evolution-events.jsonl'),
    eventBridgeKey: 'd'.repeat(64),
  };
}

/** Unit-level promotion adapter: the real official Include is only mounted by
 *  the tests that need to observe its lifecycle. */
export function unitPromotionRuntime() {
  return {
    parse: JSON.parse,
    stringify: (rows) => JSON.stringify(rows),
    refresh: async () => {},
    verify: async () => ({ officialInclude: true, active: true }),
    health: async () => ({ componentHealth: 'active', dependenciesPresent: true }),
  };
}

export function promotionExperiment(id, owner = 'durability-owner') {
  return {
    id,
    ownerId: owner,
    state: 'promoting',
    proposal: { owner, why: 'durability regression', target: 'plugin:durability', impactScope: ['test'], successMetrics: ['durability'], createdAt: '2026-01-01T00:00:00.000Z' },
    runtimeRecovered: true,
    observations: [],
    latestObservation: {},
  };
}

export const HOST_CODE = 'return { name: "durability", apply() {} };';

/** Minimal cordis-shaped context for EvolutionOrchestrator without a host. */
export function orchestratorContext(warnings = []) {
  return {
    registry: { values: () => [] },
    reflect: { props: {}, _getImpl: () => undefined },
    events: { _hooks: {} },
    tools: { schemas: () => [], register() {} },
    dynamicCordisRunner: { snapshot: () => [] },
    get: () => ({ list: () => [] }),
    logger: {
      debug() {},
      error() {},
      warn: (...args) => warnings.push(args.map(String).join(' ')),
    },
  };
}

export function execFor(agentId = 'durability-owner') {
  return { agent: { id: agentId }, signal: new AbortController().signal };
}

export async function writeJournal(paths, journal) {
  const file = path.join(paths.promotionStateDir, 'journal.json');
  await fs.mkdir(paths.promotionStateDir, { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(journal, null, 2)}\n`);
  return file;
}

export async function readJournal(paths) {
  return JSON.parse(await fs.readFile(path.join(paths.promotionStateDir, 'journal.json'), 'utf8'));
}

export async function exists(target) {
  return fs.access(target).then(() => true, () => false);
}

/** The host triple these unit fixtures inject so real-session evidence can bind. */
export const TEST_RUNTIME_VERSIONS = Object.freeze({
  host: '1.30.0',
  cordis: '4.1.0',
  evolution: '0.5.1',
});

const fixtureSha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

/**
 * A validated task-coupled artifact for an active Trial in a unit fixture. It is
 * bound to the Trial's candidate source and the configured host triple, so
 * `measure()` accepts it as verified evidence under the P0-B contract while the
 * test stays focused on its own lifecycle/durability boundary.
 */
export function taskEvidenceFor(core, experimentId, { benefit = true, regression = false } = {}) {
  const record = core.experiments.get(experimentId);
  if (!record?.composition?.hostSha256) throw new Error('task evidence requires a Trial with a bound candidate source');
  const applicability = core.applicability();
  if (applicability.dsh === 'unknown' || applicability.cordis === 'unknown') {
    throw new Error('task evidence requires configured runtimeVersions');
  }
  const baseline = { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 90000, durationMs: 30000 };
  const candidate = benefit
    ? { sessions: 3, correct: 3, failures: 0, turns: 12, toolCalls: 12, tokens: 80000, durationMs: 25000 }
    : regression
      ? { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 500000, durationMs: 30000 }
      : { sessions: 3, correct: 3, failures: 0, turns: 15, toolCalls: 15, tokens: 90000, durationMs: 30000 };
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: 'task-durability-verified',
    task: { id: 'durability-verified-task', promptSha256: fixtureSha256('prompt'), expectSha256: fixtureSha256('expect') },
    candidateHostSha256: record.composition.hostSha256,
    model: 'test-model',
    host: { dsh: applicability.dsh, cordis: applicability.cordis },
    improvement: 'tool',
    runs: { baseline: 3, candidate: 3 },
    baseline,
    candidate,
    adoption: { sessionsUsingCandidate: 3, sessionsExercised: 3 },
    rounds: {
      baseline: [1, 2, 3].map((round) => ({
        round, turns: 5, toolCalls: 5, correct: true, failures: 0, usedCandidate: false, exercised: false,
      })),
      candidate: [1, 2, 3].map((round) => ({
        round, turns: benefit ? 4 : 5, toolCalls: benefit ? 4 : 5, correct: true, failures: 0,
        usedCandidate: true, exercised: true,
      })),
    },
  };
}

/** Return a copy of a caller observation carrying validated task-coupled evidence. */
export function withTaskEvidence(core, experimentId, observation, options = {}) {
  return { ...observation, taskBenefit: taskEvidenceFor(core, experimentId, options) };
}
