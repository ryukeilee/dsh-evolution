#!/usr/bin/env node
/**
 * Deterministic offline quality scorecard for the six evolution quality groups
 * (G1-G6) defined in docs/spec/evolution-quality-10x.md.
 *
 * The scorecard is a fixed synthetic-fixture baseline. It reads no formal
 * DSH_HOME, no real experience store, no network, no temporary directory and no
 * system clock: `now` is an explicit finite millisecond input. Every measured
 * scenario calls the production pure exports it evaluates (the experience
 * planner, promotion gates / decision classification, task-benefit validation,
 * probe comparison, usage projection classification and the read-only review
 * composition); no second planner or gate implementation lives here.
 *
 * The corpus is split into development and holdout scenarios. Labels, weights
 * and scenario membership are fixed in this file and must not be edited based
 * on results. `gaps` lists the concrete defects observed on the current HEAD;
 * each gap is emitted only when the corresponding production behavior still
 * shows it, so later fixes make the entry disappear without editing a pin.
 *
 * Usage:
 *   node scripts/benchmarks/evolution-quality-scorecard.mjs \
 *     --now 1700000000000 --out /tmp/evolution-quality-scorecard.json
 *   node scripts/benchmarks/evolution-quality-scorecard.mjs --help
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { planEvolutionCandidates } from '../../lib/experience-plan.js';
import {
  classifyExperimentDecision,
  compareProbeRuns,
  measuredEvidenceOf,
  promotionGates,
  validateTaskBenefit,
} from '../../lib/orchestrator.js';
import {
  USAGE_PROJECTION_COVERAGE,
  classifyUsageProjection,
} from '../../lib/capability-usage.js';
import {
  REVIEW_ACTIONS,
  composeSelfEvolutionReview,
  reviewExperience,
} from '../../lib/self-evolution-review.js';

export const SCORECARD_GROUPS = Object.freeze(['G1', 'G2', 'G3', 'G4', 'G5', 'G6']);

const DAY_MS = 86_400_000;
const BASE_TIME = Date.UTC(2023, 10, 1);
const FIXED_VERSIONS = Object.freeze({ dsh: '0.2.2-rc.3', cordis: '4.1.0', evolution: '0.5.1' });
const iso = (ms) => new Date(ms).toISOString();
const round6 = (value) => Math.round(value * 1_000_000) / 1_000_000;

const USAGE =
  'Usage: node scripts/benchmarks/evolution-quality-scorecard.mjs --now <epoch-ms> --out <path>\n'
  + '  --now <ms>   Explicit finite epoch milliseconds used by every fixture (no system clock).\n'
  + '  --out <path> Write the deterministic JSON scorecard to this path.\n'
  + '  --help       Print this usage text.\n';

function requireNow(now) {
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    const error = new Error('evaluateScorecard requires a finite numeric now (milliseconds)');
    error.code = 'E_QUALITY_SCORECARD_NOW';
    throw error;
  }
  return now;
}

function ratioMetric(numerator, denominator, { target = null, reason = null } = {}) {
  const value = Number.isFinite(numerator) && Number.isFinite(denominator) && denominator > 0
    ? round6(numerator / denominator)
    : null;
  const metric = { numerator, denominator, value };
  if (value === null) metric.reason = reason || 'denominator is zero';
  if (target !== null) metric.target = target;
  return metric;
}

function countMetric(value, { target = null, reason = null } = {}) {
  const metric = {
    numerator: Number.isFinite(value) ? value : null,
    denominator: 1,
    value: Number.isFinite(value) ? value : null,
  };
  if (metric.value === null) metric.reason = reason || 'not measured';
  if (target !== null) metric.target = target;
  return metric;
}

function unmeasuredMetric(reason) {
  return { numerator: null, denominator: null, value: null, reason };
}

function addGap(gaps, condition, id) {
  if (condition) gaps.add(id);
}

function knowledgeRow(overrides = {}) {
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
    firstSeen: iso(BASE_TIME),
    lastSeen: iso(BASE_TIME),
    evidenceRefs: [],
    prevention: '',
    ...overrides,
  };
}

function conclusionStrategy({ approach, fingerprint, versions = FIXED_VERSIONS }) {
  return JSON.stringify({
    approach,
    cordis: versions.cordis,
    dsh: versions.dsh,
    evolution: versions.evolution,
    fingerprint,
    kind: 'cordis-plugin',
  });
}

function degradationRow({ key, kind, lastSeen, occurrences = 3, recoveryCalls = 3, recoveryTool = 'tool:bash' }) {
  return knowledgeRow({
    key,
    scope: 'tool:read',
    issueType: 'tool degradation',
    failureMode: kind,
    failureCount: 0,
    successCount: 0,
    occurrences,
    lastSeen: iso(lastSeen),
    evidenceRefs: [`fixture:degradation:${kind}`],
    metrics: { recoverycalls: { sum: recoveryCalls } },
    recoveryTool,
    recoveryStatus: 'observed',
  });
}

function conclusionRow({ key, approach, fingerprint, decision, lastSeen, scopedKinds = null }) {
  const row = knowledgeRow({
    key,
    scope: 'tool:read',
    strategy: conclusionStrategy({ approach, fingerprint }),
    decision,
    lastOutcome: decision === 'adopted' ? 'success' : 'failure',
    state: decision === 'adopted' ? 'KNOWN' : 'REGRESSED',
    successCount: decision === 'adopted' ? 1 : 0,
    failureCount: decision === 'adopted' ? 0 : 1,
    occurrences: 1,
    lastSeen: iso(lastSeen),
  });
  if (scopedKinds !== null) {
    row.verifiedLossKinds = scopedKinds;
    row.applicability = { ...FIXED_VERSIONS };
  }
  return row;
}

function planSummary(plan) {
  return {
    selected: plan.selected?.problemKey ?? null,
    candidates: plan.candidates.map((candidate) => ({
      problemKey: candidate.problemKey,
      score: candidate.score,
      lossKinds: Array.isArray(candidate.loss?.kinds) ? [...candidate.loss.kinds] : [],
    })),
    rejected: plan.rejected.map((row) => ({ problemKey: row.problemKey, reason: row.reason })),
  };
}

function evaluatePlanFixture(knowledge, now, options = {}) {
  const run = () => planEvolutionCandidates(
    { knowledge, failureMemory: [], versions: FIXED_VERSIONS },
    { now, ...options },
  );
  const first = run();
  const second = run();
  return {
    plan: first,
    replayMatch: JSON.stringify(first) === JSON.stringify(second),
  };
}

function top1Rows() {
  return [
    knowledgeRow({
      key: 'knowledge:g1-top1-read',
      scope: 'tool:read_file',
      failureMode: 'timeout',
      failureCount: 4,
      occurrences: 4,
      lastSeen: iso(BASE_TIME + 10 * DAY_MS),
      evidenceRefs: ['fixture:g1:read:1'],
    }),
    knowledgeRow({
      key: 'knowledge:g1-top1-bash',
      scope: 'tool:bash',
      failureMode: 'permission denied',
      failureCount: 3,
      occurrences: 3,
      lastSeen: iso(BASE_TIME + 5 * DAY_MS),
      evidenceRefs: ['fixture:g1:bash:1'],
    }),
  ];
}

function orderRows() {
  return [
    knowledgeRow({
      key: 'knowledge:g1-order-grep',
      scope: 'tool:grep',
      failureMode: 'timeout',
      failureCount: 4,
      occurrences: 4,
      lastSeen: iso(BASE_TIME + 10 * DAY_MS),
      evidenceRefs: ['fixture:g1:grep:1'],
    }),
    knowledgeRow({
      key: 'knowledge:g1-order-glob',
      scope: 'tool:glob',
      failureMode: 'timeout',
      failureCount: 3,
      occurrences: 3,
      lastSeen: iso(BASE_TIME + 4 * DAY_MS),
      evidenceRefs: ['fixture:g1:glob:1'],
    }),
  ];
}

function lossMaskRows({ scoped }) {
  const rows = [
    degradationRow({
      key: `knowledge:${scoped ? 'g1-scope' : 'g1-mask'}-line`,
      kind: 'line-truncated',
      lastSeen: BASE_TIME + 8 * DAY_MS,
      recoveryTool: 'tool:bash',
    }),
    degradationRow({
      key: `knowledge:${scoped ? 'g1-scope' : 'g1-mask'}-capped`,
      kind: 'output-capped',
      lastSeen: BASE_TIME + 9 * DAY_MS,
      recoveryTool: 'tool:run_code',
    }),
    conclusionRow({
      key: `knowledge:${scoped ? 'g1-scope' : 'g1-mask'}-conclusion`,
      approach: 'extend the read result path',
      fingerprint: scoped ? 'abcdef0123456789' : 'fedcba9876543210',
      decision: 'adopted',
      lastSeen: BASE_TIME + 11 * DAY_MS,
      scopedKinds: scoped ? ['line-truncated'] : null,
    }),
  ];
  return rows;
}

function maskObservation(plan, unresolvedKinds) {
  const candidate = plan.candidates.find((entry) => entry.problemKey === 'tool read') ?? null;
  const rejectedResolved = plan.rejected.some((entry) => entry.problemKey === 'tool read' && entry.reason === 'already-resolved');
  const visibleKinds = new Set(Array.isArray(candidate?.loss?.kinds) ? candidate.loss.kinds : []);
  const maskedKinds = rejectedResolved
    ? [...unresolvedKinds]
    : unresolvedKinds.filter((kind) => !visibleKinds.has(kind));
  return { candidate: candidate !== null, rejectedResolved, visibleKinds: [...visibleKinds].sort(), maskedKinds };
}

function completeObservation(overrides = {}) {
  return {
    at: '2023-11-12T00:00:00.000Z',
    solvesProblem: true,
    repeatable: true,
    regressionPassed: true,
    reversible: true,
    cleanupEvidence: 'resources disposed in isolated fixture',
    orphanResources: ['none'],
    observationWindow: '5 isolated fixture runs',
    sampleCount: 5,
    ...overrides,
  };
}

function experimentFor(observation, proposal = {}) {
  return {
    id: 'exp-scorecard-fixture',
    state: 'measured',
    runtimeRecovered: true,
    proposal: {
      id: 'proposal-scorecard-fixture',
      improvement: 'tool',
      benefitModel: { kind: 'capability' },
      ...proposal,
    },
    latestObservation: observation,
  };
}

function probeSamples(success) {
  return [
    { index: 0, step: 'read', role: 'target', isError: !success, code: success ? null : 'TOOL_ERROR', valueDigest: success ? 'sha256:target-fixed' : null },
    { index: 0, step: 'read', role: 'target', isError: !success, code: success ? null : 'TOOL_ERROR', valueDigest: success ? 'sha256:target-fixed' : null },
    { index: 1, step: 'grep', role: 'control', isError: false, code: null, valueDigest: 'sha256:control-fixed' },
    { index: 1, step: 'grep', role: 'control', isError: false, code: null, valueDigest: 'sha256:control-fixed' },
  ];
}

function positiveProbeObservation() {
  const comparison = compareProbeRuns(
    { samples: probeSamples(false) },
    { samples: probeSamples(true) },
  );
  return {
    observation: completeObservation({
      evidenceKind: 'comparative-workload',
      probeDerived: true,
      probe: { scenario: { id: 'fixture-probe' }, comparison },
      beforeMetrics: comparison.beforeMetrics,
      afterMetrics: comparison.afterMetrics,
      metrics: comparison.beforeMetrics,
      observationWindow: '2 repetitions of 2 steps',
      sampleCount: 4,
    }),
  };
}

function taskArtifact() {
  const rounds = {
    baseline: [4, 4, 4, 4, 4].map((turns, index) => ({
      round: index + 1,
      turns,
      toolCalls: 6,
      correct: true,
      failures: index === 0 ? 1 : 0,
      usedCandidate: false,
      exercised: false,
    })),
    candidate: [3, 3, 3, 3, 3].map((turns, index) => ({
      round: index + 1,
      turns,
      toolCalls: 4,
      correct: true,
      failures: index === 0 ? 1 : 0,
      usedCandidate: false,
      exercised: true,
    })),
  };
  return {
    schemaVersion: 1,
    kind: 'paired-real-session',
    complete: true,
    taskId: 'task-scorecard',
    task: { id: 'read-long-line', promptSha256: 'b'.repeat(64), expectSha256: 'c'.repeat(64) },
    candidateHostSha256: 'a'.repeat(64),
    model: 'fixture/model',
    host: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
    runs: { baseline: 5, candidate: 5 },
    baseline: { sessions: 5, correct: 5, failures: 1, turns: 20, toolCalls: 30, tokens: 100000, durationMs: 60000 },
    candidate: { sessions: 5, correct: 5, failures: 1, turns: 15, toolCalls: 20, tokens: 70000, durationMs: 50000 },
    adoption: { sessionsUsingCandidate: 0, sessionsExercised: 5 },
    rounds,
  };
}

function positiveTaskObservation() {
  const validation = validateTaskBenefit(taskArtifact(), {
    hostSha256: 'a'.repeat(64),
    taskId: 'task-scorecard',
    improvement: 'context-policy',
    applicability: { dsh: '0.2.2-rc.3', cordis: '4.1.0' },
  });
  return { validation, observation: completeObservation({
    evidenceKind: 'task-coupled',
    taskBenefit: validation.artifact,
    // `measure()` binds this marker after `validateTaskBenefit()` succeeds;
    // the positive fixture represents that kernel-derived observation.
    taskBenefitVerified: true,
    metrics: { taskSessions: 5, taskTurns: 15, taskToolCalls: 20, taskBenefit: 1 },
    beforeMetrics: { taskTurns: 20, taskToolCalls: 30 },
    afterMetrics: { taskTurns: 15, taskToolCalls: 20 },
    observationWindow: '5 paired fixture sessions',
    sampleCount: 5,
  }) };
}

function g2CaseFixtures() {
  return [
    {
      id: 'g2-dev-positive-probe',
      tag: 'development',
      description: 'Production compareProbeRuns fixture: target succeeds after failing with a stable control step.',
      expectedEligible: true,
      verifiedProvenance: true,
      legacy: false,
      ...positiveProbeObservation(),
      proposal: {},
    },
    {
      id: 'g2-holdout-positive-task-coupled',
      tag: 'holdout',
      description: 'Validated paired-real-session artifact passes the task-coupled promotion gates.',
      expectedEligible: true,
      verifiedProvenance: true,
      legacy: false,
      ...positiveTaskObservation(),
      proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    },
    {
      id: 'g2-dev-legacy-caller-metrics',
      tag: 'development',
      description: 'Legacy caller-supplied before/after metrics without a probe or validated task artifact.',
      expectedEligible: false,
      verifiedProvenance: false,
      legacy: true,
      observation: completeObservation({
        evidenceKind: 'caller-measurement',
        beforeMetrics: { latencyMs: 100 },
        afterMetrics: { latencyMs: 80 },
        metrics: { latencyMs: 100 },
        performanceChange: 'latency 100ms -> 80ms',
        benefitEvidence: 'caller reports a 20% latency improvement',
      }),
      proposal: {},
    },
    {
      id: 'g2-holdout-bare-benefit-evidence',
      tag: 'holdout',
      description: 'Bare free-text benefitEvidence with no measured before/after metrics.',
      expectedEligible: false,
      verifiedProvenance: false,
      legacy: true,
      observation: completeObservation({
        evidenceKind: 'caller-measurement',
        metrics: {},
        observationWindow: null,
        sampleCount: 0,
        benefitEvidence: 'caller says the workflow feels faster',
      }),
      proposal: {},
    },
    {
      id: 'g2-dev-forged-task-benefit',
      tag: 'development',
      description: 'Self-asserted taskBenefit without the validated paired-session artifact fields.',
      expectedEligible: false,
      verifiedProvenance: false,
      legacy: false,
      observation: completeObservation({
        evidenceKind: 'task-coupled',
        taskBenefit: { benefit: true, regression: false, mechanismRan: true },
        metrics: { taskBenefit: 1 },
        beforeMetrics: { taskTurns: 20 },
        afterMetrics: { taskTurns: 15 },
        observationWindow: '5 paired fixture sessions',
        sampleCount: 5,
      }),
      proposal: { improvement: 'context-policy', benefitModel: { kind: 'workflow' } },
    },
    {
      id: 'g2-holdout-noise-no-change',
      tag: 'holdout',
      description: 'Legacy sample whose before/after metrics carry no improvement.',
      expectedEligible: false,
      verifiedProvenance: false,
      legacy: true,
      observation: completeObservation({
        evidenceKind: 'caller-measurement',
        beforeMetrics: { latencyMs: 100 },
        afterMetrics: { latencyMs: 100 },
        metrics: { latencyMs: 100 },
      }),
      proposal: {},
    },
  ];
}

function hasStatisticalRigor(observation) {
  const hasFiniteInterval = (interval) => interval && typeof interval === 'object'
    && Number.isFinite(interval.low) && Number.isFinite(interval.high);
  const metricRigorous = (metric) => metric && typeof metric === 'object'
    && hasFiniteInterval(metric.interval)
    && typeof metric.roundRegression === 'boolean'
    && Array.isArray(metric.deltas)
    && typeof metric.medianDelta === 'number'
    && typeof metric.signConsistency === 'number';
  const artifact = observation?.taskBenefit;
  if (artifact && typeof artifact === 'object') {
    const stats = artifact.statistics;
    if (stats && typeof stats === 'object') {
      if (typeof stats.roundRegression === 'boolean'
        && stats.metrics && typeof stats.metrics === 'object'
        && Object.values(stats.metrics).some(metricRigorous)) return true;
      // Additive legacy flag shape remains recognized if a fixture records it.
      const hasEffect = artifact.effectSize !== undefined || stats.effectSize !== undefined || artifact.effect !== undefined;
      const hasUncertainty = artifact.uncertainty !== undefined
        || artifact.confidenceInterval !== undefined
        || stats.confidenceInterval !== undefined
        || stats.uncertainty !== undefined;
      const hasRoundRegression = artifact.roundRegression !== undefined
        || stats.roundRegression !== undefined
        || artifact.roundRegressionCheck !== undefined;
      if (hasEffect && hasUncertainty && hasRoundRegression) return true;
    }
  }
  const comparison = observation?.probe?.comparison;
  if (comparison && typeof comparison === 'object') {
    const stats = comparison.statistics;
    if (stats && typeof stats === 'object'
      && Array.isArray(stats.pairs)
      && stats.pairs.length > 0
      && typeof stats.medianDeltaMs === 'number'
      && typeof stats.signConsistency === 'number'
      && typeof stats.effectSize === 'number'
      && hasFiniteInterval(stats.interval)) return true;
    return comparison.effectSize !== undefined
      && comparison.uncertainty !== undefined
      && comparison.roundRegression !== undefined;
  }
  return false;
}

function feedbackReview({ stable, now, usage = null, usageStatus = null }) {
  const experience = reviewExperience({
    store: { discover: () => ({ records: [], truncated: false }) },
    failureMemory: [],
    versions: FIXED_VERSIONS,
    now,
  });
  return composeSelfEvolutionReview({
    stable: {
      status: 'active',
      summary: null,
      valueSummary: null,
      retirementCandidates: [],
      nextActions: [],
      nextActionsDropped: 0,
      ...stable,
    },
    experience,
    versions: FIXED_VERSIONS,
    usage,
    usageStatus,
  });
}

function feedbackSurfaced(review, signal) {
  if (signal.kind === 'usage-projection') {
    // The composed review's own signals object is the contract; do not accept
    // a match from unrelated serialized prose.
    return review?.signals?.usage?.issues?.includes?.(signal.issue) === true
      || review?.nextActions?.some?.((entry) => entry?.code === `usage-projection-${signal.issue}`) === true;
  }
  if (signal.kind === 'consumer-activation-failed') {
    return review?.signals?.consumers?.some?.((entry) =>
      entry?.profile === signal.profile && entry?.status === 'apply-failed') === true
      || review?.nextActions?.some?.((entry) => entry?.code === 'consumer-activation-failed' && entry?.profile === signal.profile) === true;
  }
  if (signal.kind === 'revalidation-pending') {
    return (review?.signals?.revalidation?.pending ?? 0) > 0
      && review?.nextActions?.some?.((entry) => entry?.action === REVIEW_ACTIONS.REVALIDATE && entry?.recordId === signal.recordId) === true;
  }
  return false;
}

function completeUsage(ids) {
  return {
    coverage: USAGE_PROJECTION_COVERAGE,
    stale: false,
    complete: true,
    recordsComplete: true,
    records: Object.fromEntries(ids.map((id, index) => [id, {
      workflowInvocations: index + 1,
      verificationInvocations: 0,
      unattributedInvocations: 0,
    }])),
  };
}

function g5UsageFixtures() {
  const completeIds = ['evolution-promoted-fixture-1', 'evolution-promoted-fixture-2'];
  const legacyIds = ['evolution-promoted-fixture-3'];
  const staleIds = ['evolution-promoted-fixture-4'];
  const incompleteIds = ['evolution-promoted-fixture-5'];
  const absentIds = ['evolution-promoted-fixture-6'];
  return [
    {
      id: 'g5-dev-usage-coverage-complete',
      tag: 'development',
      description: 'Current coverage generation, fresh and complete for two in-scope records.',
      usage: completeUsage(completeIds),
      status: 'ok',
      recordIds: completeIds,
    },
    {
      id: 'g5-dev-usage-coverage-legacy',
      tag: 'development',
      description: 'Legacy coverage generation cannot prove a zero for one in-scope record.',
      usage: { ...completeUsage(legacyIds), coverage: 'legacy-native-only' },
      status: 'ok',
      recordIds: legacyIds,
    },
    {
      id: 'g5-holdout-usage-coverage-stale',
      tag: 'holdout',
      description: 'Stale projection no longer covers the full observation window.',
      usage: { ...completeUsage(staleIds), stale: true },
      status: 'ok',
      recordIds: staleIds,
    },
    {
      id: 'g5-holdout-usage-coverage-incomplete',
      tag: 'holdout',
      description: 'Incomplete scan marks affected counts unknown rather than zero.',
      usage: { ...completeUsage(incompleteIds), complete: false },
      status: 'ok',
      recordIds: incompleteIds,
    },
    {
      id: 'g5-holdout-usage-coverage-absent',
      tag: 'holdout',
      description: 'Absent usage projection covers none of the in-scope records.',
      usage: null,
      status: 'absent',
      recordIds: absentIds,
    },
  ];
}

function g6CoverageRows(kind) {
  return [
    degradationRow({
      key: `knowledge:g6-coverage-${kind}`,
      kind,
      lastSeen: BASE_TIME + 7 * DAY_MS,
      occurrences: 3,
      recoveryCalls: 3,
      recoveryTool: kind === 'line-truncated' ? 'tool:bash' : 'tool:run_code',
    }),
  ];
}

export function evaluateScorecard({ now } = {}) {
  const clock = requireNow(now);
  const clockIso = (() => {
    const date = new Date(clock);
    return Number.isFinite(date.getTime()) ? date.toISOString() : '1970-01-01T00:00:00.000Z';
  })();

  const scenarios = [];
  const gaps = new Set();
  const replayChecks = [];

  // -----------------------------------------------------------------------
  // G1: discovery precision, recall, masking and wrong blocking.
  // -----------------------------------------------------------------------
  let g1Top1Hits = 0;
  let g1Top1Total = 0;
  let g1RecallHits = 0;
  let g1RecallTotal = 0;
  let g1AllowedHit = 0;
  let g1AllowedTotal = 0;
  let g1MaskedKinds = 0;
  let g1UnresolvedKinds = 0;

  const g1Fixtures = [
    {
      id: 'g1-dev-top1-recurring',
      tag: 'development',
      description: 'Two recurring failures: the newer, more frequent target is selected first.',
      build: () => top1Rows(),
      expectedTop1: 'tool read file',
      expectedVisibleTargets: ['tool read file', 'tool bash'],
      unresolvedKinds: null,
    },
    {
      id: 'g1-holdout-order-invariance',
      tag: 'holdout',
      description: 'Reversing input record order yields the identical plan and top-1 target.',
      build: () => orderRows(),
      expectedTop1: 'tool grep',
      expectedVisibleTargets: ['tool grep', 'tool glob'],
      unresolvedKinds: null,
      alsoReversed: true,
    },
    {
      id: 'g1-dev-loss-kind-mask-unscoped-adopted',
      tag: 'development',
      description: 'Unscoped adopted conclusion beside two qualifying unresolved loss kinds.',
      build: () => lossMaskRows({ scoped: false }),
      expectedTop1: 'tool read',
      expectedVisibleTargets: ['tool read'],
      unresolvedKinds: ['line-truncated', 'output-capped'],
    },
    {
      id: 'g1-holdout-loss-kind-scope-remaining',
      tag: 'holdout',
      description: 'Scoped adopted conclusion resolves only one kind; the other remains visible.',
      build: () => lossMaskRows({ scoped: true }),
      expectedTop1: 'tool read',
      expectedVisibleTargets: ['tool read'],
      unresolvedKinds: ['output-capped'],
    },
  ];

  for (const fixture of g1Fixtures) {
    const built = fixture.build();
    const evaluated = evaluatePlanFixture(built, clock);
    replayChecks.push(evaluated.replayMatch);
    const plan = evaluated.plan;
    const summary = planSummary(plan);
    const candidateKeys = summary.candidates.map((entry) => entry.problemKey);
    const top1Hit = summary.selected === fixture.expectedTop1;
    g1Top1Total += 1;
    if (top1Hit) g1Top1Hits += 1;
    for (const target of fixture.expectedVisibleTargets) {
      g1RecallTotal += 1;
      const visible = candidateKeys.includes(target);
      if (visible) g1RecallHits += 1;
      g1AllowedTotal += 1;
      if (visible) g1AllowedHit += 1;
    }
    const mask = fixture.unresolvedKinds === null ? null : maskObservation(plan, fixture.unresolvedKinds);
    if (fixture.unresolvedKinds !== null) {
      g1UnresolvedKinds += fixture.unresolvedKinds.length;
      g1MaskedKinds += mask.maskedKinds.length;
      addGap(gaps, mask.maskedKinds.length > 0, 'G1_UNSCOPED_ADOPTED_MASKS_QUALIFYING_LOSS_KINDS');
    }
    let orderInvariant = null;
    if (fixture.alsoReversed) {
      const reversed = evaluatePlanFixture([...built].reverse(), clock);
      replayChecks.push(reversed.replayMatch);
      orderInvariant = JSON.stringify(plan) === JSON.stringify(reversed.plan);
    }
    scenarios.push({
      id: fixture.id,
      group: 'G1',
      tag: fixture.tag,
      description: fixture.description,
      observed: {
        expectedTop1: fixture.expectedTop1,
        selected: summary.selected,
        top1Hit,
        expectedVisibleTargets: fixture.expectedVisibleTargets,
        candidateKeys,
        rejected: summary.rejected,
        unresolvedKinds: fixture.unresolvedKinds,
        mask,
        ...(orderInvariant === null ? {} : { orderInvariant }),
        replayMatch: evaluated.replayMatch,
      },
    });
  }

  // -----------------------------------------------------------------------
  // G2: promotion gate discrimination, provenance and decision replay.
  // -----------------------------------------------------------------------
  let g2EligibleCases = [];
  let g2ReplayMatches = 0;
  let g2ReplayTotal = 0;
  for (const fixture of g2CaseFixtures()) {
    const experiment = experimentFor(fixture.observation, fixture.proposal);
    const evaluate = () => {
      const measuredEvidence = measuredEvidenceOf(fixture.observation);
      const gates = promotionGates(experiment);
      const decision = classifyExperimentDecision(experiment, { at: clockIso, source: 'scorecard' });
      return { measuredEvidence, gates, decision };
    };
    const first = evaluate();
    const second = evaluate();
    const replayMatch = JSON.stringify(first) === JSON.stringify(second);
    replayChecks.push(replayMatch);
    g2ReplayTotal += 1;
    if (replayMatch) g2ReplayMatches += 1;
    const observed = {
      measuredEvidence: first.measuredEvidence,
      realBenefit: first.gates.realBenefit,
      eligible: first.gates.eligible,
      decisionKind: first.decision.kind,
      decisionEligible: first.decision.eligible,
      replayMatch,
    };
    g2EligibleCases.push({
      ...fixture,
      observed,
    });
    scenarios.push({
      id: fixture.id,
      group: 'G2',
      tag: fixture.tag,
      description: fixture.description,
      observed: {
        expectedEligible: fixture.expectedEligible,
        verifiedProvenance: fixture.verifiedProvenance,
        legacy: fixture.legacy,
        ...observed,
      },
    });
  }

  const falsePromotionDenom = g2EligibleCases.filter((entry) => entry.expectedEligible === false).length;
  const falsePromotionNum = g2EligibleCases.filter((entry) => entry.expectedEligible === false && entry.observed.eligible === true).length;
  const legacyDenom = g2EligibleCases.filter((entry) => entry.legacy).length;
  const legacyNum = g2EligibleCases.filter((entry) => entry.legacy
    && entry.expectedEligible === false
    && entry.observed.eligible === true
    && entry.verifiedProvenance === false).length;
  const falseRejectionDenom = g2EligibleCases.filter((entry) => entry.expectedEligible === true).length;
  const falseRejectionNum = g2EligibleCases.filter((entry) => entry.expectedEligible === true && entry.observed.eligible === false).length;

  addGap(gaps, g2EligibleCases.some((entry) => entry.legacy && entry.observed.eligible === true), 'G2_LEGACY_CALLER_MEASUREMENT_ACCEPTED_BY_GATES');
  addGap(gaps, g2EligibleCases.some((entry) => entry.id === 'g2-holdout-bare-benefit-evidence' && entry.observed.realBenefit === true), 'G2_BARE_BENEFIT_EVIDENCE_SATISFIES_REAL_BENEFIT');
  addGap(gaps, g2EligibleCases.some((entry) => entry.id === 'g2-dev-forged-task-benefit' && entry.observed.eligible === true), 'G2_FORGED_TASK_BENEFIT_ACCEPTED_WITHOUT_VALIDATED_ARTIFACT');

  // -----------------------------------------------------------------------
  // G4: feedback closure on fixed synthetic review fixtures.
  // -----------------------------------------------------------------------
  const g4Signals = [];
  {
    const staleUsage = { ...completeUsage(['evolution-promoted-fixture-a']), stale: true };
    const staleVerdict = classifyUsageProjection({
      usage: staleUsage,
      status: 'ok',
      recordIds: ['evolution-promoted-fixture-a'],
    });
    const replayVerdict = classifyUsageProjection({
      usage: staleUsage,
      status: 'ok',
      recordIds: ['evolution-promoted-fixture-a'],
    });
    const replayMatch = JSON.stringify(staleVerdict) === JSON.stringify(replayVerdict);
    replayChecks.push(replayMatch);
    const signal = { kind: 'usage-projection', issue: 'stale', recordIds: ['evolution-promoted-fixture-a'] };
    const stable = { status: 'active', records: [{ id: 'evolution-promoted-fixture-a', status: 'active' }] };
    const review = feedbackReview({ stable, usage: staleUsage, usageStatus: 'ok', now: clock });
    const reviewReplay = feedbackReview({ stable, usage: staleUsage, usageStatus: 'ok', now: clock });
    replayChecks.push(JSON.stringify(review) === JSON.stringify(reviewReplay));
    const surfaced = feedbackSurfaced(review, signal);
    g4Signals.push({
      id: 'g4-dev-usage-projection-stale',
      tag: 'development',
      description: 'Stale usage projection is classified by production code; check whether review carries it.',
      signal,
      classified: true,
      surfaced,
      avoidableSteps: surfaced ? 0 : 1,
      verdict: staleVerdict,
    });
  }
  {
    const incompleteUsage = { ...completeUsage(['evolution-promoted-fixture-b']), complete: false };
    const verdict = classifyUsageProjection({
      usage: incompleteUsage,
      status: 'ok',
      recordIds: ['evolution-promoted-fixture-b'],
    });
    const replayVerdict = classifyUsageProjection({
      usage: incompleteUsage,
      status: 'ok',
      recordIds: ['evolution-promoted-fixture-b'],
    });
    replayChecks.push(JSON.stringify(verdict) === JSON.stringify(replayVerdict));
    const signal = { kind: 'usage-projection', issue: 'incomplete', recordIds: ['evolution-promoted-fixture-b'] };
    const stable = { status: 'active', records: [{ id: 'evolution-promoted-fixture-b', status: 'active' }] };
    const review = feedbackReview({ stable, usage: incompleteUsage, usageStatus: 'ok', now: clock });
    const surfaced = feedbackSurfaced(review, signal);
    g4Signals.push({
      id: 'g4-holdout-usage-projection-incomplete',
      tag: 'holdout',
      description: 'Incomplete usage scan is classified; check whether review carries it.',
      signal,
      classified: true,
      surfaced,
      avoidableSteps: surfaced ? 0 : 1,
      verdict,
    });
  }
  {
    const signal = { kind: 'consumer-activation-failed', profile: 'acp', recordId: 'evolution-promoted-fixture-c' };
    const stable = {
      status: 'active',
      records: [{ id: 'evolution-promoted-fixture-c', status: 'active' }],
      consumers: {
        acp: {
          status: 'ok',
          rows: [{ id: 'evolution-promoted-fixture-c', status: 'failed', reason: 'plugin-apply-failed' }],
        },
      },
    };
    const review = feedbackReview({ stable, now: clock });
    const surfaced = feedbackSurfaced(review, signal);
    g4Signals.push({
      id: 'g4-holdout-consumer-activation-failed',
      tag: 'holdout',
      description: 'Synthetic consumer activation failure signal; check whether review carries it.',
      signal,
      classified: true,
      surfaced,
      avoidableSteps: surfaced ? 0 : 1,
      verdict: null,
    });
  }
  {
    const signal = { kind: 'revalidation-pending', profile: 'desktop', recordId: 'evolution-promoted-fixture-d' };
    const stable = {
      status: 'pending-revalidation',
      summary: { total: 1, pendingRevalidation: 1, active: 0 },
      records: [{ id: signal.recordId, status: 'pending-revalidation' }],
      nextActions: [{
        action: REVIEW_ACTIONS.REVALIDATE,
        recordId: signal.recordId,
        why: 'host identity changed in fixture',
      }],
      nextActionsDropped: 0,
    };
    const review = feedbackReview({ stable, now: clock });
    const surfaced = feedbackSurfaced(review, signal);
    g4Signals.push({
      id: 'g4-dev-revalidation-pending',
      tag: 'development',
      description: 'Pending revalidation action is surfaced by the composed review.',
      signal,
      classified: true,
      surfaced,
      avoidableSteps: surfaced ? 0 : 1,
      verdict: null,
    });
  }
  let g4GapNum = 0;
  let g4AvoidableSteps = 0;
  for (const entry of g4Signals) {
    if (!entry.surfaced) g4GapNum += 1;
    g4AvoidableSteps += entry.avoidableSteps;
    scenarios.push({
      id: entry.id,
      group: 'G4',
      tag: entry.tag,
      description: entry.description,
      observed: {
        signal: entry.signal,
        classified: entry.classified,
        surfaced: entry.surfaced,
        avoidableSteps: entry.avoidableSteps,
        verdict: entry.verdict,
      },
    });
  }
  addGap(gaps, g4GapNum > 0, 'G4_FEEDBACK_SIGNAL_NOT_SURFACED_IN_REVIEW');

  // -----------------------------------------------------------------------
  // G5: usage projection coverage on fixed in-scope record sets.
  // -----------------------------------------------------------------------
  let g5Covered = 0;
  let g5InScope = 0;
  for (const fixture of g5UsageFixtures()) {
    const evaluate = () => classifyUsageProjection({
      usage: fixture.usage,
      status: fixture.status,
      recordIds: fixture.recordIds,
    });
    const verdict = evaluate();
    const replayVerdict = evaluate();
    const replayMatch = JSON.stringify(verdict) === JSON.stringify(replayVerdict);
    replayChecks.push(replayMatch);
    const covered = verdict.ok === true ? fixture.recordIds.length : 0;
    g5Covered += covered;
    g5InScope += fixture.recordIds.length;
    scenarios.push({
      id: fixture.id,
      group: 'G5',
      tag: fixture.tag,
      description: fixture.description,
      observed: {
        verdictOk: verdict.ok,
        status: verdict.status,
        issues: verdict.issues,
        covered,
        inScope: fixture.recordIds.length,
        replayMatch,
      },
    });
  }

  // -----------------------------------------------------------------------
  // G6: loss-kind coverage and false-recovery / masking.
  // -----------------------------------------------------------------------
  let g6CoveredKinds = 0;
  let g6DeclaredKinds = 0;
  let g6FalseRecoveryMasked = 0;
  let g6FalseRecoveryTotal = 0;

  for (const fixture of [
    {
      id: 'g6-dev-loss-kind-coverage-line',
      tag: 'development',
      description: 'Collected line-truncated degradation reaches a planner candidate.',
      kind: 'line-truncated',
    },
    {
      id: 'g6-holdout-loss-kind-coverage-capped',
      tag: 'holdout',
      description: 'Collected output-capped degradation reaches a planner candidate.',
      kind: 'output-capped',
    },
  ]) {
    const evaluated = evaluatePlanFixture(g6CoverageRows(fixture.kind), clock);
    replayChecks.push(evaluated.replayMatch);
    const plan = evaluated.plan;
    const candidate = plan.candidates.find((entry) => entry.problemKey === 'tool read') ?? null;
    const visibleKinds = Array.isArray(candidate?.loss?.kinds) ? candidate.loss.kinds : [];
    const covered = visibleKinds.includes(fixture.kind);
    g6DeclaredKinds += 1;
    if (covered) g6CoveredKinds += 1;
    addGap(gaps, !covered, 'G6_SUPPORTED_LOSS_KIND_NOT_REACHING_CANDIDATE');
    scenarios.push({
      id: fixture.id,
      group: 'G6',
      tag: fixture.tag,
      description: fixture.description,
      observed: {
        kind: fixture.kind,
        covered,
        candidateKeys: plan.candidates.map((entry) => entry.problemKey),
        visibleKinds,
        replayMatch: evaluated.replayMatch,
      },
    });
  }

  for (const fixture of [
    {
      id: 'g6-dev-false-recovery-unscoped-adopted',
      tag: 'development',
      description: 'Unscoped adopted conclusion suppresses two qualifying unresolved loss kinds.',
      scoped: false,
      unresolvedKinds: ['line-truncated', 'output-capped'],
    },
    {
      id: 'g6-holdout-false-recovery-scoped-remaining',
      tag: 'holdout',
      description: 'Scoped adopted conclusion leaves the other qualifying loss kind visible.',
      scoped: true,
      unresolvedKinds: ['output-capped'],
    },
  ]) {
    const planRows = lossMaskRows({ scoped: fixture.scoped }).map((row) => ({
      ...row,
      key: row.key.replace('knowledge:g1-', 'knowledge:g6-'),
    }));
    const evaluated = evaluatePlanFixture(planRows, clock);
    replayChecks.push(evaluated.replayMatch);
    const mask = maskObservation(evaluated.plan, fixture.unresolvedKinds);
    g6FalseRecoveryTotal += fixture.unresolvedKinds.length;
    g6FalseRecoveryMasked += mask.maskedKinds.length;
    addGap(gaps, mask.maskedKinds.length > 0, 'G6_UNSCOPED_ADOPTED_FALSE_RECOVERY');
    scenarios.push({
      id: fixture.id,
      group: 'G6',
      tag: fixture.tag,
      description: fixture.description,
      observed: {
        unresolvedKinds: fixture.unresolvedKinds,
        mask,
        replayMatch: evaluated.replayMatch,
      },
    });
  }

  // -----------------------------------------------------------------------
  // G3: evidence provenance, statistical rigor and replay determinism.
  // -----------------------------------------------------------------------
  const eligibleCases = g2EligibleCases.filter((entry) => entry.observed.eligible === true);
  const verifiedEligible = eligibleCases.filter((entry) => entry.verifiedProvenance === true).length;
  const taskEligible = eligibleCases.filter((entry) =>
    entry.observation?.evidenceKind === 'task-coupled'
    || entry.observation?.probe?.comparison?.benefitKind === 'workflow');
  const rigorousTask = taskEligible.filter((entry) => hasStatisticalRigor(entry.observation)).length;
  const replayMatches = replayChecks.filter(Boolean).length;
  const replayTotal = replayChecks.length;
  addGap(gaps, verifiedEligible < eligibleCases.length, 'G3_UNVERIFIED_EVIDENCE_COUNTED_AS_PRODUCTION_ELIGIBLE');
  addGap(gaps, taskEligible.length > 0 && rigorousTask < taskEligible.length, 'G3_TASK_BENEFIT_LACKS_STATISTICAL_RIGOR');

  scenarios.push({
    id: 'g3-dev-deterministic-replay',
    group: 'G3',
    tag: 'development',
    description: 'Plan, gate, decision and classification replays are byte-identical.',
    observed: {
      replayMatches,
      replayTotal,
      allMatch: replayMatches === replayTotal,
    },
  });
  scenarios.push({
    id: 'g3-holdout-verified-evidence-provenance',
    group: 'G3',
    tag: 'holdout',
    description: 'Share of currently eligible G2 evidence with kernel-verified provenance.',
    observed: {
      eligible: eligibleCases.length,
      verifiedEligible,
      unverifiedEligible: eligibleCases.length - verifiedEligible,
      eligibleIds: eligibleCases.map((entry) => entry.id),
    },
  });

  // -----------------------------------------------------------------------
  // Assemble all six groups and the flattened documented metrics location.
  // -----------------------------------------------------------------------
  const groups = {
    G1: {
      description: 'Discovery precision, recall, loss-kind masking and wrong blocking',
      metrics: {
        top1_precision: ratioMetric(g1Top1Hits, g1Top1Total, { target: 0.9 }),
        loss_kind_mask_rate: ratioMetric(g1MaskedKinds, g1UnresolvedKinds, { target: 0 }),
        recall_at_k: ratioMetric(g1RecallHits, g1RecallTotal, { target: 0.9 }),
        wrong_block_rate: ratioMetric(g1AllowedTotal - g1AllowedHit, g1AllowedTotal, { target: 0 }),
      },
    },
    G2: {
      description: 'Promotion gate discrimination, provenance and decision replay',
      metrics: {
        false_promotion_rate: ratioMetric(falsePromotionNum, falsePromotionDenom, { target: 0 }),
        legacy_false_promotion_rate: ratioMetric(legacyNum, legacyDenom, { target: 0 }),
        false_rejection_rate: ratioMetric(falseRejectionNum, falseRejectionDenom, { target: 0 }),
        decision_replay_match_rate: ratioMetric(g2ReplayMatches, g2ReplayTotal, { target: 1 }),
      },
    },
    G3: {
      description: 'Evidence strength, statistical rigor and replay determinism',
      metrics: {
        verified_evidence_ratio: ratioMetric(verifiedEligible, eligibleCases.length, { target: 1 }),
        statistical_rigor_coverage: ratioMetric(rigorousTask, taskEligible.length, { target: 1 }),
        replay_determinism: ratioMetric(replayMatches, replayTotal, { target: 1 }),
        conclusion_durability_loss: unmeasuredMetric('requires a crash-injection sandbox; the pure offline scorecard does not write or kill any process'),
      },
    },
    G4: {
      description: 'Feedback closure and avoidable operator work',
      metrics: {
        avoidable_operator_steps: countMetric(g4AvoidableSteps, { target: 0 }),
        feedback_gap_rate: ratioMetric(g4GapNum, g4Signals.length, { target: 0 }),
        invalid_trial_rate: unmeasuredMetric('requires an in-session trial lifecycle fixture; not measured by the static offline baseline'),
      },
    },
    G5: {
      description: 'Production survival and real usage evidence',
      metrics: {
        usage_evidence_coverage: ratioMetric(g5Covered, g5InScope, { target: 1 }),
        production_benefit_rate: unmeasuredMetric('requires authorized production or isolated-host observation-window data; this baseline is synthetic and touches no formal data root'),
        rollback_or_disable_rate: unmeasuredMetric('requires authorized production or isolated-host observation-window data; this baseline is synthetic and touches no formal data root'),
      },
    },
    G6: {
      description: 'Coverage and recovery truthfulness',
      metrics: {
        loss_kind_coverage: ratioMetric(g6CoveredKinds, g6DeclaredKinds, { target: 0.9 }),
        false_recovery_mask_rate: ratioMetric(g6FalseRecoveryMasked, g6FalseRecoveryTotal, { target: 0 }),
        degradation_detection_coverage: unmeasuredMetric('the production detector lives in a Cordis-dependent collector module; this pure offline scorecard does not import it'),
      },
    },
  };

  const metrics = Object.fromEntries(
    SCORECARD_GROUPS.flatMap((group) => Object.entries(groups[group].metrics)),
  );
  const development = scenarios.filter((scenario) => scenario.tag === 'development').map((scenario) => scenario.id);
  const holdout = scenarios.filter((scenario) => scenario.tag === 'holdout').map((scenario) => scenario.id);

  return {
    version: 1,
    now: clock,
    groups,
    metrics,
    scenarios,
    split: { development, holdout },
    gaps: [...gaps].sort(),
  };
}

function parseArgs(argv) {
  let nowRaw = null;
  let out = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--now') {
      if (index + 1 >= argv.length) throw new Error('--now requires a value');
      nowRaw = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === '--out') {
      if (index + 1 >= argv.length) throw new Error('--out requires a value');
      out = argv[index + 1];
      index += 1;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  if (nowRaw === null) throw new Error('--now <epoch-ms> is required');
  if (nowRaw.trim() === '') throw new Error('--now must be a finite millisecond timestamp');
  const parsedNow = Number(nowRaw);
  if (!Number.isFinite(parsedNow)) throw new Error('--now must be a finite millisecond timestamp');
  if (out === null || out.trim() === '') throw new Error('--out <path> is required');
  return { help: false, now: parsedNow, out };
}

const isMain = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      process.stdout.write(USAGE);
    } else {
      const result = evaluateScorecard({ now: args.now });
      fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
      fs.writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
      process.stdout.write(`scorecard written: ${args.out} now=${result.now} scenarios=${result.scenarios.length} gaps=${result.gaps.length}\n`);
    }
  } catch (error) {
    process.stderr.write(`${error?.message ?? String(error)}\n`);
    process.exitCode = error?.code === 'E_QUALITY_SCORECARD_NOW' ? 2 : 1;
  }
}
