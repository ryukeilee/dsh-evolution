/**
 * Kernel-derived evidence scope: a bounded, digest-only description of what a
 * verified measurement actually covered.
 *
 * This module is intentionally host-free (no Node imports, no I/O, no host
 * interfaces) so the orchestrator, the shared-publication contract and the
 * unified read-only review can all use one derivation and one validator. The
 * scope never participates in a gate or a decision: `promotionGates` and
 * `classifyExperimentDecision` derive their verdicts from evidence alone, and
 * this projection only describes the verified source after the verdict.
 */

export const EVIDENCE_SCOPE_VERSION = 1;
export const EVIDENCE_SCOPE_MAX_BOUNDARY = 2000;
export const EVIDENCE_SCOPE_MAX_JSON_CHARS = 16384;
export const EVIDENCE_SCOPE_MAX_TEXT = 120;

export const EVIDENCE_SCOPE_BOUNDARIES = Object.freeze({
  task: '仅适用于声明的代表性任务、模型、宿主与工具面观察；不声称整体生产收益（representative observed scope only; does not claim overall production benefit）。',
  workflow: '仅适用于声明的代表性工作负载、模型、宿主与工具面观察；不声称整体生产收益（representative workflow observation only; does not claim overall production benefit）。',
  tool: '仅适用于声明的单工具工具面代表性前后对照观察；不声称工作流或整体生产收益（representative single-tool probe observation only; does not claim workflow or overall production benefit）。',
  unproven: '尚无经核验的证据来源；不声称代表性观察或整体生产收益（no verified evidence source observed; does not claim representative scope or overall production benefit）。',
});

const DECISION_OUTCOMES = new Set(['benefit', 'no-benefit', 'regression', 'insufficient-evidence', 'unproven']);
const SCOPE_KINDS = new Set(['task-coupled', 'comparative-workload', 'probe-derived', 'unproven']);
const SHA256 = /^[a-f0-9]{64}$/;
const TASK_MODES = new Set(['efficiency', 'repair']);

const COMMON_KEYS = new Set(['version', 'kind', 'proven', 'outcome', 'boundary', 'source']);
const TASK_KEYS = new Set([
  ...COMMON_KEYS,
  'taskId', 'task', 'improvement', 'model', 'host', 'runs', 'sessions',
  'candidateHostSha256', 'benefit', 'regression', 'qualityBenefit',
]);
const TASK_FIELD_KEYS = new Set(['id', 'mode', 'promptSha256', 'expectSha256', 'answersSha256']);
const PROBE_COMMON_KEYS = new Set([
  ...COMMON_KEYS,
  'scenarioId', 'scenarioDigest', 'versions', 'benefitKind', 'sampleDigest',
]);
const WORKLOAD_KEYS = new Set([
  'id', 'kind', 'evidenceKind', 'repetitions', 'sufficient', 'comparable',
  'quality', 'efficiency', 'controlStable', 'durationAcceptable',
  'outputAcceptable', 'steps', 'stepCount',
]);
const WORKLOAD_STEP_KEYS = new Set(['name', 'role', 'absentInBaseline']);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function onlyKeys(value, allowed) {
  return isRecord(value) && Object.keys(value).every((key) => allowed.has(key));
}

function hasKeys(value, keys) {
  return isRecord(value) && keys.every((key) => hasOwn(value, key));
}

function boundedString(value, limit) {
  if (typeof value !== 'string') return null;
  const text = value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 1))}…`;
  return text;
}

function nonEmptyString(value, limit) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  return boundedString(value, limit);
}

function integerInRange(value, min = 0, max = 1_000_000) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function booleanOrNull(value) {
  return typeof value === 'boolean' ? value : null;
}

function projectSampleDigest(value) {
  if (typeof value === 'string') {
    const text = nonEmptyString(value, 256);
    return text ? text : null;
  }
  if (!isRecord(value)) return null;
  const allowed = new Set(['baseline', 'candidate', 'beforeTrialBaseline', 'reference']);
  if (!Object.keys(value).every((key) => allowed.has(key))) return null;
  const out = {};
  for (const key of ['baseline', 'candidate', 'beforeTrialBaseline', 'reference']) {
    if (!hasOwn(value, key) || value[key] === undefined || value[key] === null) continue;
    const text = nonEmptyString(value[key], 256);
    if (!text) return null;
    out[key] = text;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function projectWorkload(probe, observation, comparison) {
  const scenario = isRecord(probe?.scenario) ? probe.scenario : null;
  const workload = isRecord(comparison?.workload) ? comparison.workload : {};
  const scenarioId = nonEmptyString(scenario?.id, 128)
    ?? nonEmptyString(probe?.scenarioId, 128)
    ?? nonEmptyString(observation?.scenarioId, 128)
    ?? 'unknown';
  const steps = Array.isArray(scenario?.steps)
    ? scenario.steps.slice(0, 8).filter(isRecord).map((step) => ({
      name: nonEmptyString(step.name, 128) ?? 'unknown',
      role: step.role === 'control' ? 'control' : 'target',
      ...(step.absentInBaseline === true ? { absentInBaseline: true } : {}),
    }))
    : [];
  const projected = {
    id: scenarioId,
    ...(typeof scenario?.kind === 'string' && scenario.kind !== '' ? { kind: boundedString(scenario.kind, 60) } : {}),
    ...(typeof workload.evidenceKind === 'string' && workload.evidenceKind !== '' ? { evidenceKind: boundedString(workload.evidenceKind, 80) } : {}),
    ...(Number.isInteger(scenario?.repetitions) ? { repetitions: scenario.repetitions } : {}),
    sufficient: workload.sufficient === true,
    comparable: workload.comparable === true,
    quality: workload.quality === true,
    efficiency: workload.efficiency === true,
    controlStable: comparison?.controlStable === true,
    ...(typeof workload.durationAcceptable === 'boolean' ? { durationAcceptable: workload.durationAcceptable } : {}),
    ...(typeof workload.outputAcceptable === 'boolean' ? { outputAcceptable: workload.outputAcceptable } : {}),
    steps,
    stepCount: Array.isArray(scenario?.steps) ? scenario.steps.length : steps.length,
  };
  return projected;
}

/**
 * Derive the scope for a verified task-coupled artifact. Only digest and count
 * fields are copied: the raw prompt, expectation, answers, tool output and chat
 * are never read from or written into the scope.
 */
export function deriveTaskEvidenceScope(observation, { outcome = 'insufficient-evidence' } = {}) {
  if (!isRecord(observation) || observation.taskBenefitVerified !== true || !isRecord(observation.taskBenefit)) return null;
  const artifact = observation.taskBenefit;
  const task = isRecord(artifact.task) ? artifact.task : null;
  const host = isRecord(artifact.host) ? artifact.host : null;
  const runs = isRecord(artifact.runs) ? artifact.runs : null;
  const baseline = isRecord(artifact.baseline) ? artifact.baseline : null;
  const candidate = isRecord(artifact.candidate) ? artifact.candidate : null;
  if (!task || !host || !runs || !baseline || !candidate) return null;
  const taskId = nonEmptyString(artifact.taskId, 128);
  const taskPayload = {
    id: nonEmptyString(task.id, 120),
    mode: TASK_MODES.has(task.mode) ? task.mode : 'efficiency',
    promptSha256: nonEmptyString(task.promptSha256, 64),
    expectSha256: nonEmptyString(task.expectSha256, 64),
    ...(nonEmptyString(task.answersSha256, 64) ? { answersSha256: task.answersSha256 } : {}),
  };
  if (!taskId || !taskPayload.id || !taskPayload.promptSha256 || !taskPayload.expectSha256) return null;
  const scope = {
    version: EVIDENCE_SCOPE_VERSION,
    kind: 'task-coupled',
    source: 'task-coupled',
    proven: outcome === 'benefit',
    outcome,
    boundary: EVIDENCE_SCOPE_BOUNDARIES.task,
    taskId,
    task: taskPayload,
    improvement: nonEmptyString(artifact.improvement, 80) ?? 'tool',
    model: nonEmptyString(artifact.model, 200) ?? 'unknown',
    host: {
      dsh: nonEmptyString(host.dsh, 60) ?? 'unknown',
      cordis: nonEmptyString(host.cordis, 60) ?? 'unknown',
    },
    runs: {
      baseline: integerInRange(runs.baseline, 1) ? runs.baseline : null,
      candidate: integerInRange(runs.candidate, 1) ? runs.candidate : null,
    },
    sessions: {
      baseline: integerInRange(baseline.sessions, 1) ? baseline.sessions : null,
      candidate: integerInRange(candidate.sessions, 1) ? candidate.sessions : null,
    },
    candidateHostSha256: nonEmptyString(artifact.candidateHostSha256, 64),
    benefit: artifact.benefit === true,
    regression: artifact.regression === true,
    ...(typeof artifact.qualityBenefit === 'boolean' ? { qualityBenefit: artifact.qualityBenefit } : {}),
  };
  return validateEvidenceScope(scope).ok ? scope : null;
}

/** Derive the scope for a kernel-verified probe comparison (workflow or single-tool). */
export function deriveProbeEvidenceScope(observation, { outcome = 'insufficient-evidence' } = {}) {
  if (!isRecord(observation) || observation.probeDerived !== true) return null;
  const probe = isRecord(observation.probe) ? observation.probe : null;
  const comparison = isRecord(probe?.comparison) ? probe.comparison : null;
  if (!probe || !comparison) return null;
  const scenario = isRecord(probe.scenario) ? probe.scenario : null;
  const scenarioId = nonEmptyString(scenario?.id, 128)
    ?? nonEmptyString(probe.scenarioId, 128)
    ?? nonEmptyString(observation.scenarioId, 128);
  const scenarioDigest = nonEmptyString(probe.scenarioDigest, 128)
    ?? nonEmptyString(observation.scenarioDigest, 128);
  if (!scenarioId || !scenarioDigest) return null;
  const rawVersions = isRecord(probe.versions) ? probe.versions
    : isRecord(observation.versions) ? observation.versions
      : isRecord(probe.applicability) ? probe.applicability : null;
  const versions = {
    dsh: nonEmptyString(rawVersions?.dsh, 60) ?? nonEmptyString(rawVersions?.host, 60) ?? 'unknown',
    cordis: nonEmptyString(rawVersions?.cordis, 60) ?? 'unknown',
  };
  const workloadPresent = isRecord(comparison.workload);
  const isWorkflow = workloadPresent
    || comparison.benefitKind === 'workflow'
    || comparison.workflowBenefit === true
    || scenario?.kind === 'workflow';
  const benefitKind = nonEmptyString(comparison.benefitKind, 80)
    ?? (isWorkflow ? 'workflow' : 'tool-level');
  const sampleDigest = projectSampleDigest(comparison.sampleDigest ?? probe.sampleDigest ?? observation.sampleDigest);
  if (isWorkflow && !sampleDigest) return null;
  const scope = {
    version: EVIDENCE_SCOPE_VERSION,
    kind: isWorkflow ? 'comparative-workload' : 'probe-derived',
    source: isWorkflow ? 'workflow-probe' : 'tool-probe',
    proven: outcome === 'benefit',
    outcome,
    boundary: isWorkflow ? EVIDENCE_SCOPE_BOUNDARIES.workflow : EVIDENCE_SCOPE_BOUNDARIES.tool,
    scenarioId,
    scenarioDigest,
    versions,
    benefitKind,
    ...(sampleDigest ? { sampleDigest } : {}),
    ...(isWorkflow ? { workload: projectWorkload(probe, observation, comparison) } : {}),
  };
  return validateEvidenceScope(scope).ok ? scope : null;
}

/**
 * Derive one scope from a verified observation. When the observation has no
 * verified source, an existing previous scope is retained (adjusted to the new
 * verdict) so a terminal transition such as rollback/stable commit cannot drop
 * the scope a verified measurement already earned. A caller-supplied observation
 * with no verified source and no previous scope yields `null`.
 */
export function deriveEvidenceScope(observation, { outcome = null, previousScope = null } = {}) {
  const kind = typeof outcome === 'string' && DECISION_OUTCOMES.has(outcome) ? outcome : 'insufficient-evidence';
  const task = deriveTaskEvidenceScope(observation, { outcome: kind });
  if (task) return task;
  const probe = deriveProbeEvidenceScope(observation, { outcome: kind });
  if (probe) return probe;
  return scopeWithOutcome(previousScope, kind);
}

/** Clone a valid scope and make its proven/outcome match the decision verdict. */
export function scopeWithOutcome(scope, outcome) {
  if (!validateEvidenceScope(scope).ok) return null;
  const kind = typeof outcome === 'string' && DECISION_OUTCOMES.has(outcome) ? outcome : 'insufficient-evidence';
  return { ...scope, proven: kind === 'benefit', outcome: kind };
}

/** Attach (or refresh) evidenceScope on a decision object. Never mutates input. */
export function withDecisionEvidenceScope(decision, observation, { previousScope = null } = {}) {
  if (!isRecord(decision)) return decision;
  const scope = deriveEvidenceScope(observation, { outcome: decision.kind, previousScope });
  if (!scope) {
    if (decision.evidenceScope === undefined) return decision;
    const { evidenceScope: _drop, ...rest } = decision;
    return rest;
  }
  return { ...decision, evidenceScope: scope };
}

export function unprovenEvidenceScope() {
  return {
    version: EVIDENCE_SCOPE_VERSION,
    kind: 'unproven',
    source: 'unproven',
    proven: false,
    outcome: 'unproven',
    boundary: EVIDENCE_SCOPE_BOUNDARIES.unproven,
  };
}

function shapeAccepted(scope) {
  const stack = [[scope, 0]];
  let nodes = 0;
  while (stack.length > 0) {
    const [value, depth] = stack.pop();
    if (value === null || typeof value !== 'object') continue;
    if (depth > 8) return false;
    nodes += 1;
    if (nodes > 400) return false;
    const children = Array.isArray(value) ? value : Object.values(value);
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
    for (const child of children) stack.push([child, depth + 1]);
  }
  return true;
}

function validVersions(value) {
  return hasKeys(value, ['dsh', 'cordis'])
    && onlyKeys(value, new Set(['dsh', 'cordis']))
    && Boolean(nonEmptyString(value.dsh, 60))
    && Boolean(nonEmptyString(value.cordis, 60));
}

function validSampleDigest(value) {
  return projectSampleDigest(value) !== null;
}

function validWorkload(value) {
  if (!onlyKeys(value, WORKLOAD_KEYS)) return false;
  if (hasOwn(value, 'id') && !nonEmptyString(value.id, 128)) return false;
  if (hasOwn(value, 'kind') && !nonEmptyString(value.kind, 60)) return false;
  if (hasOwn(value, 'evidenceKind') && !nonEmptyString(value.evidenceKind, 80)) return false;
  if (hasOwn(value, 'repetitions') && !integerInRange(value.repetitions, 0, 1000)) return false;
  if (hasOwn(value, 'stepCount') && !integerInRange(value.stepCount, 0, 1000)) return false;
  for (const key of ['sufficient', 'comparable', 'quality', 'efficiency', 'controlStable', 'durationAcceptable', 'outputAcceptable']) {
    if (hasOwn(value, key) && typeof value[key] !== 'boolean') return false;
  }
  if (hasOwn(value, 'steps')) {
    if (!Array.isArray(value.steps) || value.steps.length > 8) return false;
    for (const step of value.steps) {
      if (!onlyKeys(step, WORKLOAD_STEP_KEYS)) return false;
      if (!nonEmptyString(step.name, 128)) return false;
      if (step.role !== 'target' && step.role !== 'control') return false;
      if (hasOwn(step, 'absentInBaseline') && typeof step.absentInBaseline !== 'boolean') return false;
    }
  }
  return true;
}

/**
 * Strict optional-shape validation for a persisted evidence scope. An absent
 * scope is valid at the record boundary; once present, unknown keys, raw task
 * fields, non-finite values, wrong types or an oversized document are refused.
 * The returned reason never contains the scope's content.
 */
export function validateEvidenceScope(scope) {
  const fail = (reason) => ({ ok: false, reason });
  if (!isRecord(scope)) return fail('scope-not-an-object');
  if (!shapeAccepted(scope)) return fail('scope-shape');
  if (scope.version !== EVIDENCE_SCOPE_VERSION) return fail('scope-version');
  if (!SCOPE_KINDS.has(scope.kind)) return fail('scope-kind');
  if (typeof scope.proven !== 'boolean') return fail('scope-proven');
  if (typeof scope.outcome !== 'string' || !DECISION_OUTCOMES.has(scope.outcome)) return fail('scope-outcome');
  if (scope.proven !== (scope.outcome === 'benefit')) return fail('scope-proven-outcome');
  if (!nonEmptyString(scope.boundary, EVIDENCE_SCOPE_MAX_BOUNDARY)) return fail('scope-boundary');
  if (hasOwn(scope, 'source') && !nonEmptyString(scope.source, 80)) return fail('scope-source');
  let length;
  try { length = JSON.stringify(scope).length; } catch { return fail('scope-json'); }
  if (length > EVIDENCE_SCOPE_MAX_JSON_CHARS) return fail('scope-size');

  if (scope.kind === 'unproven') {
    if (!onlyKeys(scope, COMMON_KEYS)) return fail('scope-keys');
    if (scope.proven !== false || scope.outcome !== 'unproven') return fail('scope-unproven');
    return { ok: true, reason: null };
  }

  if (scope.kind === 'task-coupled') {
    if (!onlyKeys(scope, TASK_KEYS)) return fail('scope-keys');
    if (!hasKeys(scope, ['taskId', 'task', 'improvement', 'model', 'host', 'runs', 'sessions', 'candidateHostSha256', 'benefit', 'regression'])) {
      return fail('scope-task-fields');
    }
    if (!nonEmptyString(scope.taskId, 128)) return fail('scope-task-id');
    if (!onlyKeys(scope.task, TASK_FIELD_KEYS)) return fail('scope-task-keys');
    if (!hasKeys(scope.task, ['id', 'mode', 'promptSha256', 'expectSha256'])) return fail('scope-task-required');
    if (!nonEmptyString(scope.task.id, 120)) return fail('scope-task-id');
    if (!TASK_MODES.has(scope.task.mode)) return fail('scope-task-mode');
    if (typeof scope.task.promptSha256 !== 'string' || !SHA256.test(scope.task.promptSha256)) return fail('scope-task-digest');
    if (typeof scope.task.expectSha256 !== 'string' || !SHA256.test(scope.task.expectSha256)) return fail('scope-task-digest');
    if (hasOwn(scope.task, 'answersSha256')
      && (typeof scope.task.answersSha256 !== 'string' || !SHA256.test(scope.task.answersSha256))) return fail('scope-task-digest');
    if (!nonEmptyString(scope.improvement, 80)) return fail('scope-improvement');
    if (!nonEmptyString(scope.model, 200)) return fail('scope-model');
    if (!validVersions(scope.host)) return fail('scope-host');
    if (!onlyKeys(scope.runs, new Set(['baseline', 'candidate'])) || !hasKeys(scope.runs, ['baseline', 'candidate'])) return fail('scope-runs');
    if (!integerInRange(scope.runs.baseline, 1) || !integerInRange(scope.runs.candidate, 1)) return fail('scope-runs');
    if (!onlyKeys(scope.sessions, new Set(['baseline', 'candidate'])) || !hasKeys(scope.sessions, ['baseline', 'candidate'])) return fail('scope-sessions');
    if (!integerInRange(scope.sessions.baseline, 1) || !integerInRange(scope.sessions.candidate, 1)) return fail('scope-sessions');
    if (typeof scope.candidateHostSha256 !== 'string' || !SHA256.test(scope.candidateHostSha256)) return fail('scope-candidate-host');
    if (typeof scope.benefit !== 'boolean' || typeof scope.regression !== 'boolean') return fail('scope-task-verdict');
    if (hasOwn(scope, 'qualityBenefit') && typeof scope.qualityBenefit !== 'boolean') return fail('scope-quality-benefit');
    return { ok: true, reason: null };
  }

  const probeAllowed = new Set([...PROBE_COMMON_KEYS, ...(scope.kind === 'comparative-workload' ? ['workload'] : [])]);
  if (!onlyKeys(scope, probeAllowed)) return fail('scope-keys');
  if (!hasKeys(scope, ['scenarioId', 'scenarioDigest', 'versions', 'benefitKind'])) return fail('scope-probe-fields');
  if (!nonEmptyString(scope.scenarioId, 128)) return fail('scope-scenario-id');
  if (!nonEmptyString(scope.scenarioDigest, 128)) return fail('scope-scenario-digest');
  if (!validVersions(scope.versions)) return fail('scope-versions');
  if (scope.benefitKind !== null && !nonEmptyString(scope.benefitKind, 80)) return fail('scope-benefit-kind');
  if (hasOwn(scope, 'sampleDigest') && !validSampleDigest(scope.sampleDigest)) return fail('scope-sample-digest');
  if (scope.kind === 'comparative-workload') {
    if (!hasKeys(scope, ['workload', 'sampleDigest'])) return fail('scope-workload-fields');
    if (!validWorkload(scope.workload)) return fail('scope-workload');
  }
  return { ok: true, reason: null };
}

function boundedProjectionText(value, limit) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/** Bounded read-only projection for the unified review output. */
export function projectEvidenceScopeForReview(scope) {
  if (!validateEvidenceScope(scope).ok) return null;
  const text = (value, limit) => boundedProjectionText(value, limit);
  const common = {
    version: EVIDENCE_SCOPE_VERSION,
    kind: scope.kind,
    ...(typeof scope.source === 'string' ? { source: text(scope.source, 40) } : {}),
    proven: scope.proven,
    outcome: scope.outcome,
    boundary: text(scope.boundary, 300),
  };
  if (scope.kind === 'unproven') return common;
  if (scope.kind === 'task-coupled') {
    return {
      ...common,
      taskId: text(scope.taskId, 120),
      task: {
        id: text(scope.task.id, 120),
        mode: text(scope.task.mode, 20),
        promptSha256: text(scope.task.promptSha256, 64),
        expectSha256: text(scope.task.expectSha256, 64),
        ...(typeof scope.task.answersSha256 === 'string' ? { answersSha256: text(scope.task.answersSha256, 64) } : {}),
      },
      improvement: text(scope.improvement, 80),
      model: text(scope.model, 120),
      host: { dsh: text(scope.host.dsh, 60), cordis: text(scope.host.cordis, 60) },
      runs: { baseline: scope.runs.baseline, candidate: scope.runs.candidate },
      sessions: { baseline: scope.sessions.baseline, candidate: scope.sessions.candidate },
      candidateHostSha256: text(scope.candidateHostSha256, 64),
      benefit: scope.benefit,
      regression: scope.regression,
      ...(typeof scope.qualityBenefit === 'boolean' ? { qualityBenefit: scope.qualityBenefit } : {}),
    };
  }
  const projected = {
    ...common,
    scenarioId: text(scope.scenarioId, 120),
    scenarioDigest: text(scope.scenarioDigest, 128),
    versions: { dsh: text(scope.versions.dsh, 60), cordis: text(scope.versions.cordis, 60) },
    benefitKind: scope.benefitKind === null ? null : text(scope.benefitKind, 80),
  };
  if (scope.sampleDigest !== undefined) {
    projected.sampleDigest = typeof scope.sampleDigest === 'string'
      ? text(scope.sampleDigest, 120)
      : Object.fromEntries(Object.entries(scope.sampleDigest).map(([key, value]) => [key, text(value, 120)]));
  }
  if (scope.kind === 'comparative-workload') {
    const workload = scope.workload;
    projected.workload = {
      ...(typeof workload.id === 'string' ? { id: text(workload.id, 120) } : {}),
      ...(typeof workload.kind === 'string' ? { kind: text(workload.kind, 40) } : {}),
      ...(typeof workload.evidenceKind === 'string' ? { evidenceKind: text(workload.evidenceKind, 60) } : {}),
      ...(Number.isInteger(workload.repetitions) ? { repetitions: workload.repetitions } : {}),
      ...(typeof workload.sufficient === 'boolean' ? { sufficient: workload.sufficient } : {}),
      ...(typeof workload.comparable === 'boolean' ? { comparable: workload.comparable } : {}),
      ...(typeof workload.quality === 'boolean' ? { quality: workload.quality } : {}),
      ...(typeof workload.efficiency === 'boolean' ? { efficiency: workload.efficiency } : {}),
      ...(typeof workload.controlStable === 'boolean' ? { controlStable: workload.controlStable } : {}),
      ...(typeof workload.durationAcceptable === 'boolean' ? { durationAcceptable: workload.durationAcceptable } : {}),
      ...(typeof workload.outputAcceptable === 'boolean' ? { outputAcceptable: workload.outputAcceptable } : {}),
      ...(Number.isInteger(workload.stepCount) ? { stepCount: workload.stepCount } : {}),
      ...(Array.isArray(workload.steps)
        ? { steps: workload.steps.slice(0, 8).map((step) => ({
          name: text(step.name, 80),
          role: step.role,
          ...(step.absentInBaseline === true ? { absentInBaseline: true } : {}),
        })) }
        : {}),
    };
  }
  return projected;
}
