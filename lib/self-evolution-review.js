/**
 * Read-only unified review for one explicit self-evolution request.
 *
 * The owner asks for self-evolution in natural language; before any proposal is
 * allowed this module answers two questions from durable facts, without a model,
 * without a timer and without writing anything:
 *
 *   1. Are previously published stable plugins still usable on this host? The
 *      publication index, the verified source bytes, the per-profile consumer
 *      activation records, the operator revocations and the live host identity
 *      are read through `promoted-sharing.js` (the same contract the consumer
 *      and the publisher already share). A record is classified into a closed
 *      status and gets the one next action that is appropriate for it.
 *   2. Is there an evidence-ranked experience target worth a new experiment?
 *      The unified shared experience store is read with the existing bounded
 *      `discover()` window and ranked by the existing pure planner
 *      (`experience-plan.js`). This module does not implement a second planner
 *      or a second experience store.
 *
 * The composition step then orders the actions: a stable-plugin problem that
 * already blocks real use is handled before a new opportunity, and a host-only
 * mismatch is revalidated instead of being turned into a source change. Nothing
 * here starts a Trial, promotes, reverts, mutates the index, writes a task or
 * approves a promotion. The Desktop kernel remains the only execution and
 * promotion authority; the ACP side may call the same review function read-only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SHARED_CONSUMER_PROFILES,
  captureHostFacts,
  completeHostFacts,
  consumerActivationRows,
  consumerNeedsRestart,
  hostCompatible,
  hostDigest,
  hostFactsComplete,
  isDisabledForProfile,
  readConsumerState,
  readDisableState,
  readPromotedPlugin,
  readSharedIndex,
  recordedHostForProfile,
  sharingPaths,
  sharedFailure,
} from './promoted-sharing.js';
import { EXPERIENCE_PLAN_LIMITS, planEvolutionCandidates } from './experience-plan.js';
import {
  USAGE_PROJECTION_COVERAGE,
  USAGE_PROJECTION_ISSUE_TEXT,
  USAGE_PROJECTION_ISSUES,
  classifyUsageProjection,
  shellQuote,
  usageProducerScriptPath,
  usageProjectionRemediation,
} from './capability-usage.js';
import { detectHostIdentity } from './runtime-versions.js';
import { normalizeFocusText } from './error-boundary.js';
import { deriveEvidenceScope, projectEvidenceScopeForReview, unprovenEvidenceScope, validateEvidenceScope } from './evidence-scope.js';

export const SELF_EVOLUTION_REVIEW_LIMITS = Object.freeze({
  maxRecords: 50,
  maxReasons: 6,
  maxText: 240,
  maxActions: 12,
  maxInvalidRecords: 10,
  maxTruncatedSampleIds: 5,
  maxCandidates: EXPERIENCE_PLAN_LIMITS.maxCandidates,
  maxBenefitEvidenceBytes: 2 * 1024 * 1024,
});

/** Benefit provenance is derived from the durable promotion evidence, not claimed. */
export const BENEFIT_PROVENANCE = Object.freeze({
  PAIRED_WORKFLOW: 'paired-workflow',
  CAPABILITY_SELF_TEST: 'capability-self-test',
  UNPROVEN: 'unproven',
  UNKNOWN: 'unknown',
});

/** The closed next-action vocabulary the review may report. */
export const REVIEW_ACTIONS = Object.freeze({
  NONE: 'none',
  REVALIDATE: 'revalidate',
  REPAIR: 'repair-stable',
  RESTART: 'restart-consumer',
  VERIFY_HOST: 'verify-host',
  OPERATOR: 'operator-action',
  RETIRE: 'review-retirement',
  EXPERIENCE: 'experience-candidate',
});

/** A stable-plugin status is the observed fact; the action is the response. */
const RECORD_STATUS = Object.freeze({
  ACTIVE: 'active',
  INACTIVE: 'inactive',
  PENDING_REVALIDATION: 'pending-revalidation',
  INCOMPATIBLE: 'incompatible',
  RESTART_REQUIRED: 'restart-required',
  HOST_UNAVAILABLE: 'host-unavailable',
  VERIFY_HOST: 'verify-host',
  INVALID: 'invalid',
  SOURCE_UNUSABLE: 'source-unusable',
  BLOCKED: 'blocked',
});

const BLOCKING_ACTIONS = new Set([REVIEW_ACTIONS.VERIFY_HOST, REVIEW_ACTIONS.OPERATOR]);
// Bounded visibility window for new work: enough to show the selected target
// and its strongest distinct follow-ups without letting new candidates crowd
// out blocking stable actions or the action cap.
const MAX_EXPERIENCE_ACTIONS = 3;
const STABLE_PRIORITY = Object.freeze({
  [REVIEW_ACTIONS.OPERATOR]: 0,
  [REVIEW_ACTIONS.VERIFY_HOST]: 1,
  [REVIEW_ACTIONS.REVALIDATE]: 2,
  [REVIEW_ACTIONS.REPAIR]: 3,
  [REVIEW_ACTIONS.RESTART]: 4,
  // A retirement review is lower priority than every way a stable record can be
  // made to work again: never recommend removing something that is merely
  // unverified or restartable. It still outranks "no action" and a new
  // experiment, because an unused, self-contained result already occupies the
  // profile without serving a workflow.
  [REVIEW_ACTIONS.RETIRE]: 5,
  [REVIEW_ACTIONS.NONE]: 9,
  [REVIEW_ACTIONS.EXPERIENCE]: 10,
});

function boundedText(value, limit = SELF_EVOLUTION_REVIEW_LIMITS.maxText) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length <= limit ? text : text.slice(0, Math.max(0, limit - 1)) + '…';
}

function boundedStrings(values, limit = SELF_EVOLUTION_REVIEW_LIMITS.maxReasons) {
  const seen = new Set();
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    const text = boundedText(value);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out;
}

function failureProjection(error, reason) {
  const detail = sharedFailure(error, reason);
  return {
    reason: boundedText(detail.reason, 80) || 'review-error',
    errorCode: detail.errorCode,
    errorName: detail.errorName,
    errorDigest: detail.errorDigest,
  };
}

/** The closed value tiers of a published plugin, from installation upward. */
const VALUE_TIER = Object.freeze({
  PRODUCTION_BENEFIT: 'production-benefit',
  EXPERIMENT_BENEFIT: 'experiment-benefit',
  IN_USE: 'in-use',
  INSTALLED_ONLY: 'installed-only',
  UNKNOWN: 'usage-unknown',
});

const VALUE_SUMMARY_KEY = Object.freeze({
  [VALUE_TIER.PRODUCTION_BENEFIT]: 'productionBenefit',
  [VALUE_TIER.EXPERIMENT_BENEFIT]: 'experimentBenefit',
  [VALUE_TIER.IN_USE]: 'inUse',
  [VALUE_TIER.INSTALLED_ONLY]: 'installedOnly',
  [VALUE_TIER.UNKNOWN]: 'unknown',
});

/** A second, independent fact is required before zero usage suggests retirement. */
const CAPABILITY_ASSESSMENT = Object.freeze({
  WORKFLOW_RELEVANT: 'workflow-relevant',
  SELF_CONTAINED: 'self-contained',
  UNKNOWN: 'unknown',
});

const MAX_USAGE_COUNT = 1_000_000_000;

function boundedCount(value) {
  // Do not coerce: Number(null) is 0, which would silently turn an absent count
  // into an explicit zero and unlock a retirement recommendation.
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.min(MAX_USAGE_COUNT, Math.floor(value)) : null;
}

function usageRowFor(usage, recordId) {
  const rows = usage?.records;
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return null;
  const row = rows[recordId];
  return row && typeof row === 'object' && !Array.isArray(row) ? row : null;
}

/**
 * Whether a zero invocation count may be read as "measured zero".
 *
 * An incomplete scan, an ambiguous tool name or a projection older than its
 * age bound cannot answer "no workflow call ever happened": a plugin published
 * after the snapshot is simply absent from it. Those zeros stay unknown so they
 * can never unlock a retirement recommendation; any positive count is still a
 * fact (the calls demonstrably happened) and is reported as such.
 */
function usageZerosTrusted(usage) {
  if (!usage || typeof usage !== 'object') return false;
  // A projection written before the PTC / plaintext-session scan cannot prove
  // a zero: it would have missed those calls. Positive counts stay facts, but
  // a legacy zero waits for the explicit re-scan.
  return usage.coverage === USAGE_PROJECTION_COVERAGE && usage.complete !== false
    && usage.recordsComplete !== false && usage.stale !== true;
}

function productionBenefitOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { evidenced: false, summary: null };
  return {
    evidenced: value.evidenced === true,
    summary: value.evidenced === true ? boundedText(value.summary ?? '', 240) || null : null,
  };
}

/**
 * The adoption facts a paired-session artifact already recorded.
 *
 * `sessionsUsingCandidate` counts sessions where the *model selected* the
 * candidate, which is structurally zero for a context-policy capability: its
 * value is that no selection is needed. `mechanismRan` is the durable evidence
 * that the candidate actually executed on the real task, so it — not the
 * selection count — is what the review may report as adoption.
 */
function taskBenefitAdoption(artifact) {
  if (!artifact || typeof artifact !== 'object') return null;
  const adoption = artifact.adoption;
  if (!adoption || typeof adoption !== 'object' || Array.isArray(adoption)) return null;
  const exercised = boundedCount(adoption.sessionsExercised);
  const selected = boundedCount(adoption.sessionsUsingCandidate);
  // The artifact records `mechanismRan` at the top level. Older sidecars do not
  // carry it, so the writer's own rule is re-applied instead of guessing: a
  // context-policy component ran when it transformed a step in a real session,
  // a tool-form candidate ran only when the model selected it.
  const ran = typeof artifact.mechanismRan === 'boolean'
    ? artifact.mechanismRan
    : artifact.improvement === 'context-policy'
      ? (exercised ?? 0) >= 1
      : (selected ?? 0) >= 1;
  return {
    mechanismRan: ran,
    sessionsExercised: exercised,
    sessionsUsingCandidate: selected,
    improvement: typeof artifact.improvement === 'string' ? boundedText(artifact.improvement, 40) : null,
    complete: artifact.complete === true,
  };
}

/**
 * How the published record's `benefit` decision was actually proven.
 *
 * The unified review used to read `stable.decision === 'benefit'` as
 * "experiment benefit" and stop there. That decision is recorded by every
 * promotion, including one whose probe target was the candidate itself and whose
 * baseline therefore recorded "the tool is absent" as the only improvement —
 * a capability self-test, not a workflow before/after. Reading the durable
 * observation distinguishes the two, so an unused self-tested plugin is not
 * reported as if it had demonstrated value.
 *
 * Bounded and read-only: one evidence sidecar per record, size-capped, and any
 * unreadable or older shape stays `unknown` instead of being inferred.
 */
function benefitProvenanceOf(shared, experimentId) {
  const id = typeof experimentId === 'string' ? experimentId : null;
  if (id === null || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) {
    return { kind: BENEFIT_PROVENANCE.UNKNOWN, basis: null, workflowBenefit: null };
  }
  const file = path.join(shared.dataRoot, 'archive', 'experiments', `${id}.evidence.json`);
  let stat;
  try { stat = fs.statSync(file); } catch { return { kind: BENEFIT_PROVENANCE.UNKNOWN, basis: null, workflowBenefit: null }; }
  if (!stat.isFile() || stat.size > SELF_EVOLUTION_REVIEW_LIMITS.maxBenefitEvidenceBytes) {
    return { kind: BENEFIT_PROVENANCE.UNKNOWN, basis: null, workflowBenefit: null };
  }
  let evidence;
  try { evidence = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
    return { kind: BENEFIT_PROVENANCE.UNKNOWN, basis: null, workflowBenefit: null };
  }
  const observation = evidence?.latestObservation;
  if (!observation || typeof observation !== 'object') {
    return { kind: BENEFIT_PROVENANCE.UNKNOWN, basis: null, workflowBenefit: null };
  }
  const comparison = observation.probe?.comparison;
  const kind = typeof comparison?.benefitKind === 'string' ? comparison.benefitKind : null;
  // A task-coupled artifact is the strongest form: it compared the same real
  // task with and without the candidate. It is recorded on the observation, not
  // on a probe comparison.
  if (observation.taskBenefit?.benefit === true) {
    const artifact = observation.taskBenefit;
    return {
      kind: BENEFIT_PROVENANCE.PAIRED_WORKFLOW,
      basis: boundedText(String(artifact.task?.id ?? observation.observationWindow ?? ''), 120) || null,
      workflowBenefit: true,
      // The same durable artifact answers the adoption question for a
      // capability the model never had to choose: a context-policy plugin
      // changes an existing tool's result, so `sessionsUsingCandidate` is 0 by
      // construction and the mechanism actually running is the real fact.
      adoption: taskBenefitAdoption(artifact),
    };
  }
  // A workflow label only means a paired workflow when the comparison actually
  // carried a workload. A plain probe pair that improved one tool call is a
  // tool-level before/after, not a workflow.
  if (kind === 'workflow' && comparison?.workload && typeof comparison.workload === 'object') {
    return {
      kind: BENEFIT_PROVENANCE.PAIRED_WORKFLOW,
      basis: boundedText(comparison?.workload?.id ?? observation.observationWindow ?? '', 120) || null,
      workflowBenefit: true,
    };
  }
  if (kind === 'tool-improvement') {
    return {
      kind: BENEFIT_PROVENANCE.UNPROVEN,
      basis: boundedText(String(observation.observationWindow ?? ''), 120) || null,
      workflowBenefit: false,
    };
  }
  // The pre-`benefitKind` probe shape still recorded why the baseline target
  // failed. `E_EVOLUTION_PROBE_CAPABILITY_ABSENT` means the candidate was the
  // only thing that changed, which is the definition of a capability self-test.
  // A damaged sidecar field (for example a non-array perStep) is unknown
  // provenance, not a reason to fail the whole review: read only an actual
  // array and let the missing evidence fall through to the unknown/unproven
  // classification below.
  const perStep = Array.isArray(comparison?.before?.perStep) ? comparison.before.perStep : [];
  const baselineCodes = perStep
    .flatMap((step) => Array.isArray(step?.codes) ? step.codes : []);
  const selfTest = kind === 'capability-self-test'
    || baselineCodes.includes('E_EVOLUTION_PROBE_CAPABILITY_ABSENT')
    || /absent before the trial/i.test(String(observation.benefitEvidence ?? ''));
  if (selfTest) {
    return {
      kind: BENEFIT_PROVENANCE.CAPABILITY_SELF_TEST,
      basis: boundedText(String(observation.observationWindow ?? ''), 120) || null,
      workflowBenefit: false,
    };
  }
  // A pre-`benefitKind` comparison whose target step is an existing tool that
  // really ran and failed is a workflow before/after, even without the label.
  const measuredTarget = comparison?.workload && perStep.some((step) =>
    step?.role === 'target' && Array.isArray(step.codes) && step.codes.length > 0);
  if (measuredTarget) {
    return {
      kind: BENEFIT_PROVENANCE.PAIRED_WORKFLOW,
      basis: boundedText(observation.observationWindow ?? '', 120) || null,
      workflowBenefit: true,
    };
  }
  return {
    kind: BENEFIT_PROVENANCE.UNPROVEN,
    basis: boundedText(String(observation.observationWindow ?? ''), 120) || null,
    workflowBenefit: false,
  };
}

/** Bounded read-only projection of one record's optional evidence scope. */
function reviewSidecarEvidence(shared, experimentId) {
  const id = typeof experimentId === 'string' ? experimentId : null;
  if (id === null || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id)) return null;
  const file = path.join(shared.dataRoot, 'archive', 'experiments', `${id}.evidence.json`);
  let stat;
  try { stat = fs.statSync(file); } catch { return null; }
  if (!stat.isFile() || stat.size > SELF_EVOLUTION_REVIEW_LIMITS.maxBenefitEvidenceBytes) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function evidenceScopeForReview(shared, record) {
  const published = record?.evidenceScope !== undefined && validateEvidenceScope(record.evidenceScope).ok
    ? projectEvidenceScopeForReview(record.evidenceScope)
    : null;
  if (published) return published;
  const sidecar = reviewSidecarEvidence(shared, record?.experimentId);
  if (sidecar && typeof sidecar === 'object' && !Array.isArray(sidecar)) {
    const decision = sidecar.decision && typeof sidecar.decision === 'object' && !Array.isArray(sidecar.decision)
      ? sidecar.decision : null;
    if (decision?.evidenceScope !== undefined && validateEvidenceScope(decision.evidenceScope).ok) {
      const projected = projectEvidenceScopeForReview(decision.evidenceScope);
      if (projected) return projected;
    }
    const observation = sidecar.latestObservation;
    if (observation && typeof observation === 'object' && !Array.isArray(observation)) {
      const outcome = typeof decision?.kind === 'string' ? decision.kind : 'insufficient-evidence';
      const derived = deriveEvidenceScope(observation, { outcome });
      const projected = derived ? projectEvidenceScopeForReview(derived) : null;
      if (projected) return projected;
    }
  }
  return projectEvidenceScopeForReview(unprovenEvidenceScope()) ?? unprovenEvidenceScope();
}

/** Classify one plugin from facts already durably held in the review inputs. */
function valueOf(record, verdicts, usageRow, usageSource, provenance = { kind: BENEFIT_PROVENANCE.UNKNOWN, basis: null, workflowBenefit: null }, zerosTrusted = false, allDisabled = false) {
  const installed = verdicts.some((row) => row.status === 'active');
  // Every published record passed a promotion gate. Whether that gate saw a
  // workflow before/after or only the candidate's own samples is a separate,
  // durable fact; the promotion decision alone does not answer it.
  const recordedBenefit = record.stable?.decision === 'benefit';
  // Only a durable paired comparison satisfies the experiment-benefit rung.
  // The promotion decision alone is not evidence of a workflow improvement, and
  // an unreadable sidecar must not be upgraded into one: "the review cannot
  // disprove it" is not proof.
  const experimentBenefit = recordedBenefit && provenance.kind === BENEFIT_PROVENANCE.PAIRED_WORKFLOW;
  const provenanceReasons = provenance.kind === BENEFIT_PROVENANCE.CAPABILITY_SELF_TEST
    ? ['the recorded benefit came from a capability self-test: the baseline step was the candidate itself, so no workflow before/after was compared']
    : provenance.kind === BENEFIT_PROVENANCE.UNPROVEN
      ? ['no paired workflow comparison is recorded for this promotion; the benefit basis is caller-supplied evidence only']
      : provenance.kind === BENEFIT_PROVENANCE.UNKNOWN
        ? ['no readable promotion evidence sidecar for this record, so the benefit basis is unknown; the recorded benefit decision proves nothing about a workflow']
        : [];
  if (!usageRow) {
    return {
      tier: VALUE_TIER.UNKNOWN,
      installed,
      invoked: null,
      workflowInvocations: null,
      verificationInvocations: null,
      unattributedInvocations: null,
      capabilityAssessment: CAPABILITY_ASSESSMENT.UNKNOWN,
      experimentBenefit,
      benefitProvenance: provenance.kind,
      benefitBasis: provenance.basis,
      productionBenefit: false,
      productionEvidence: null,
      usageSource: null,
      reasons: boundedStrings(['no usage evidence was supplied for this plugin', ...provenanceReasons]),
    };
  }
  // A missing or unusable count is unknown, not zero. Turning it into zero
  // would let a half-filled usage row recommend retirement for a plugin whose
  // usage was never measured.
  const workflowInvocations = boundedCount(usageRow.workflowInvocations);
  const verificationInvocations = boundedCount(usageRow.verificationInvocations);
  const unattributedInvocations = usageRow.unattributedInvocations === undefined
    ? 0 : boundedCount(usageRow.unattributedInvocations);
  // A fully revoked record cannot also carry an unqualified "production
  // benefit is evidenced" claim: that would make the same payload read as both
  // unknown and proven. The historical fact stays in the usage row; the value
  // classification must be internally consistent.
  const production = allDisabled ? { evidenced: false, summary: null } : productionBenefitOf(usageRow.productionBenefit);
  const assessment = Object.values(CAPABILITY_ASSESSMENT).includes(usageRow.capabilityAssessment)
    ? usageRow.capabilityAssessment : CAPABILITY_ASSESSMENT.UNKNOWN;
  // A capability that registers no tool cannot be counted by tool calls at all.
  // That is "not applicable", not "unknown": the projection read its source
  // and the record has no call surface, so the count says nothing about whether
  // the capability ran. It stays `invoked: null` (never a measured zero, so it
  // can never unlock a retirement recommendation) whatever number a persisted
  // projection carries for it.
  const noToolSurface = usageRow.measurement === 'no-tool-surface';
  const adoption = provenance.adoption ?? null;
  // A zero only means "measured zero" when the projection covers every session,
  // the tool name was unambiguous and the snapshot is current. An unresolved
  // call (open lifecycle call in a truncated log) is neither usage nor
  // verification, so it keeps the count unknown rather than zero.
  const invoked = noToolSurface ? null
    : workflowInvocations === null ? null
      : workflowInvocations > 0 ? true
        : !zerosTrusted ? null
          : unattributedInvocations === null || unattributedInvocations > 0 ? null : false;
  const reasons = [
    noToolSurface
      ? 'the capability registers no tool, so a workflow call count does not apply to it; its adoption is reported by the paired workflow evidence'
      : invoked === null
      ? workflowInvocations !== null && workflowInvocations === 0 && !zerosTrusted
        ? 'no workflow invocation is recorded, but the usage projection is incomplete or stale, so zero cannot be treated as measured'
        : workflowInvocations !== null && workflowInvocations === 0 && unattributedInvocations !== null && unattributedInvocations > 0
          ? unattributedInvocations + ' call(s) could not be attributed (the enclosing promotion call never returned)'
          : 'workflow invocation count is not usable in the supplied evidence'
      : workflowInvocations + ' workflow invocation(s) recorded in persisted sessions',
  ];
  if (verificationInvocations > 0) reasons.push(verificationInvocations + ' verification invocation(s) are not usage');
  // The recorded decision is only "experiment benefit" when a workflow
  // comparison produced it; a self-test-only record says so explicitly instead
  // of borrowing the promotion decision as evidence of value.
  if (experimentBenefit) reasons.push('a paired workflow comparison is recorded for this promotion');
  else if (recordedBenefit) reasons.push('the promotion decision records benefit, but its basis is not a workflow comparison');
  if (noToolSurface && adoption && adoption.mechanismRan === true) {
    const sessions = adoption.sessionsExercised === null ? null : adoption.sessionsExercised;
    reasons.push('the paired workflow evidence reports the mechanism ran in '
      + (sessions === null ? 'the recorded number of sessions' : sessions + ' session(s)')
      + ', with the model selecting it in ' + (adoption.sessionsUsingCandidate ?? 0) + ' session(s)');
  } else if (noToolSurface) {
    reasons.push('no paired workflow evidence records the mechanism running, so the capability is mounted but its effect is unproven');
  }
  if (production.evidenced) reasons.push('production benefit is explicitly evidenced: ' + (production.summary ?? 'see source'));
  // Every published record carries an experiment benefit, so usage is the more
  // informative rung here: an unused plugin is reported as experiment-benefit,
  // one that actually runs in sessions as in-use. A count that does not apply
  // (no tool surface) is not a missing measurement, so a proven workflow benefit
  // is reported as such instead of being hidden behind `usage-unknown`.
  const observedTier = production.evidenced ? VALUE_TIER.PRODUCTION_BENEFIT
    : noToolSurface
      ? experimentBenefit ? VALUE_TIER.EXPERIMENT_BENEFIT : installed ? VALUE_TIER.INSTALLED_ONLY : VALUE_TIER.UNKNOWN
      : invoked === null ? VALUE_TIER.UNKNOWN
        : invoked ? VALUE_TIER.IN_USE
          : experimentBenefit ? VALUE_TIER.EXPERIMENT_BENEFIT
            : installed ? VALUE_TIER.INSTALLED_ONLY : VALUE_TIER.UNKNOWN;
  // An explicitly revoked record is out of the reuse chain. Historical counts
  // remain facts and are still reported, but they cannot prove *current* reuse;
  // reporting in-use / production-benefit for a fully revoked record would
  // inflate the value summary and hide the restart action the owner still owes.
  // `allDisabled` comes from the revocation table, not from consumer state: a
  // stale or absent consumer row must not narrow or widen the revocation scope.
  const tier = allDisabled ? VALUE_TIER.UNKNOWN : observedTier;
  if (allDisabled) reasons.push('the record was revoked on every approved profile; recorded invocations are historical and do not prove current reuse');
  return {
    tier,
    installed,
    invoked,
    measurement: noToolSurface ? 'no-tool-surface' : null,
    adoption,
    workflowInvocations,
    verificationInvocations,
    unattributedInvocations,
    capabilityAssessment: assessment,
    experimentBenefit,
    benefitProvenance: provenance.kind,
    benefitBasis: provenance.basis,
    productionBenefit: production.evidenced,
    productionEvidence: production.summary,
    usageSource: typeof usageSource === 'string' ? boundedText(usageSource, 80) || null : null,
    reasons: boundedStrings([...reasons, ...provenanceReasons]),
  };
}

/** A bounded, reversible recommendation. The review never disables anything. */
function retirementFor(record, value, { dataRoot = null, home = null } = {}) {
  // Zero invocations alone is never a verdict: success counters are not durable
  // and a young plugin may simply not have been chosen yet. Require an explicit,
  // usable zero, a second fact — a self-contained capability whose inputs are
  // caller-supplied — and the absence of any evidenced production benefit.
  if (!value.installed || value.invoked !== false || value.productionBenefit) return null;
  if (value.capabilityAssessment !== CAPABILITY_ASSESSMENT.SELF_CONTAINED) return null;
  const script = scriptPath();
  const rootOptions = `${typeof home === 'string' && home !== '' ? ` --home ${shellQuote(home)}` : ''}`
    + `${typeof dataRoot === 'string' && dataRoot !== '' ? ` --data-root ${shellQuote(dataRoot)}` : ''}`;
  return {
    recordId: record.id,
    pluginName: record.pluginName,
    profiles: [...record.approvedProfiles],
    tier: value.tier,
    reasons: boundedStrings([
      'no persisted workflow invocation recorded',
      'capability is self-contained: its inputs are caller-supplied and it has no independent data source',
      value.benefitProvenance === BENEFIT_PROVENANCE.PAIRED_WORKFLOW
        ? 'a paired workflow comparison is recorded, but no workflow invocation followed'
        : 'the recorded benefit is not a workflow comparison (' + value.benefitProvenance + ')',
    ]),
    evidence: {
      workflowInvocations: value.workflowInvocations,
      verificationInvocations: value.verificationInvocations,
      unattributedInvocations: value.unattributedInvocations,
      experimentBenefit: value.experimentBenefit,
      benefitProvenance: value.benefitProvenance,
      productionBenefit: false,
    },
    suggestion: 'review with the owner; if confirmed, disable with the shared-plugins CLI (reversible with enable). Do not delete the publication record or the experience history.',
    ...(script ? { commands: record.approvedProfiles.slice(0, 4).map((profile) =>
      `node ${shellQuote(script)} disable --profile ${JSON.stringify(profile)}`
      + ` --plugin ${JSON.stringify(record.id)}${rootOptions}`) } : {}),
    requiresOwnerAuthorization: true,
    reversible: true,
  };
}

/** The evolution package's own version for the conclusion applicability triple. */
export function evolutionPackageVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
    return typeof manifest?.version === 'string' && manifest.version.trim() !== '' ? manifest.version.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Capture the live host identity through the official package service.
 *
 * This is the same `PluginPackages.packageOf` reader the consumer and the
 * Desktop publisher use; a host that does not expose it records null, which
 * keeps the affected record unverified instead of assuming compatibility.
 */
export function captureReviewHost(ctx, profile = null) {
  let packageOf;
  try {
    const packages = typeof ctx?.get === 'function' ? ctx.get('pluginPackages') : null;
    if (typeof packages?.packageOf === 'function') packageOf = (name, baseUrl) => packages.packageOf(name, baseUrl);
  } catch {
    packageOf = undefined;
  }
  let resolvedProfile = profile;
  if (!resolvedProfile) {
    try { resolvedProfile = typeof ctx?.get === 'function' ? ctx.get('profileContext')?.name ?? null : null; } catch { resolvedProfile = null; }
  }
  const host = captureHostFacts({ packageOf, profile: resolvedProfile, baseUrl: typeof ctx?.baseUrl === 'string' ? ctx.baseUrl : undefined });
  // The ACP profile can boot without the official package service that
  // captureHostFacts uses. Fall back to the exact process/package identity
  // (the same shared rule the cross-entry consumer uses) so a real host is
  // still classified instead of every record becoming unverified.
  if (hostFactsComplete(host)) return host;
  let detected = null;
  try { detected = detectHostIdentity(); } catch { detected = null; }
  return completeHostFacts(host, detected);
}

/** The applicability triple used by the experience planner, with explicit unknowns. */
export function reviewApplicability(versions = {}) {
  const read = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : 'unknown');
  return {
    dsh: read(versions.dsh),
    cordis: read(versions.cordis),
    evolution: read(versions.evolution),
  };
}

export function reviewApplicabilityKnown(applicability = {}) {
  return [applicability.dsh, applicability.cordis, applicability.evolution]
    .every((value) => typeof value === 'string' && value !== '' && value.toLowerCase() !== 'unknown');
}

function sharedPathsFor(paths = {}) {
  const requested = paths.dataRoot || paths.presetDir;
  if (typeof requested !== 'string' || requested.trim() === '') throw new Error('Self-evolution review requires a data root');
  const dataRoot = path.resolve(requested);
  return {
    dataRoot,
    pluginRoot: typeof paths.pluginRoot === 'string' ? path.resolve(paths.pluginRoot) : path.join(dataRoot, 'promoted'),
  };
}

function recordAction(status) {
  switch (status) {
    case RECORD_STATUS.PENDING_REVALIDATION: return REVIEW_ACTIONS.REVALIDATE;
    case RECORD_STATUS.INCOMPATIBLE: return REVIEW_ACTIONS.REPAIR;
    case RECORD_STATUS.RESTART_REQUIRED:
    case RECORD_STATUS.HOST_UNAVAILABLE: return REVIEW_ACTIONS.RESTART;
    case RECORD_STATUS.VERIFY_HOST: return REVIEW_ACTIONS.VERIFY_HOST;
    case RECORD_STATUS.INVALID:
    case RECORD_STATUS.SOURCE_UNUSABLE:
    case RECORD_STATUS.BLOCKED: return REVIEW_ACTIONS.OPERATOR;
    default: return null;
  }
}

function profileVerdict(row, { profile, hostDigest: currentDigest, restartPending, stateStatus, recordHost, consumerHost, reviewHost, supersededProfile = false }) {
  // A consumer that never started (`absent`) mounts the current index on its
  // next start, so a restart is the honest instruction there. A damaged state
  // file (`invalid` / `unreadable`) is the opposite case: the consumer's first
  // step claims that exact file and refuses to overwrite it, so a restart keeps
  // failing on the same bytes forever. That is reported as its own verdict and
  // answered by the operator action `consumer-state-damaged`, never by a
  // restart prompt that cannot converge.
  if (stateStatus === 'invalid' || stateStatus === 'unreadable') {
    return { profile, status: 'consumer-state-damaged', reason: 'consumer-state-' + stateStatus, current: false };
  }
  if (stateStatus !== 'ok') return { profile, status: 'unverified', reason: 'consumer-state-' + stateStatus, current: false };
  if (row === null || row === undefined) return { profile, status: 'unverified', reason: 'no-activation-record', current: false };
  const status = typeof row.status === 'string' ? row.status : 'unknown';
  const reason = typeof row.reason === 'string' ? row.reason : null;
  const current = typeof row.hostDigest === 'string' && row.hostDigest === currentDigest;
  // A stale failure or incompatibility row written by a consumer running a
  // different host is not repaired by restarting that consumer: it will
  // re-evaluate under the same old host and refuse the record again. Only a new
  // revalidation on that host can clear it. Require two known DSH identities so
  // a missing host fact degrades conservatively without a fabricated mismatch.
  const hostVerdict = recordHost && typeof recordHost === 'object'
    && consumerHost && typeof consumerHost === 'object'
    && typeof recordHost.dsh === 'string' && typeof consumerHost.dsh === 'string'
    ? hostCompatible(recordHost, consumerHost) : null;
  // A consumer state carries the host from its LAST start. After an adopted
  // revalidation the record and the live host already agree, while that state
  // still names the old host. Treating the stale row as a live mismatch asks for
  // another revalidation that the runner will refuse ("nothing to revalidate")
  // and blocks the restart that would actually clear it. The live review host is
  // the authority for whether the record is compatible now; the consumer host
  // remains useful only as a displayed fact and as a fallback when no live host
  // was supplied (older callers).
  const reviewVerdict = recordHost && typeof recordHost === 'object'
    && reviewHost && typeof reviewHost === 'object'
    && typeof recordHost.dsh === 'string' && typeof reviewHost.dsh === 'string'
    ? hostCompatible(recordHost, reviewHost) : null;
  const knownHostMismatch = hostVerdict !== null && hostVerdict.ok !== true;
  // A consumer on a compatible patch of the same host (e.g. Cordis 4.1.1 vs
  // 4.1.0) has a different exact hostDigest but will fail the same way after a
  // restart: it remembers failures by that exact digest. Such a failure is a
  // real apply failure on this host, not a stale row fixed by restarting.
  const hostFamilyCompatible = hostVerdict !== null && hostVerdict.ok === true;
  switch (status) {
    case 'active':
      return { profile, status: restartPending ? 'restart-required' : 'active', reason: restartPending ? 'index-changed-since-consumer-start' : null, current };
    case 'failed':
      if (reason === 'include-unavailable' || reason === 'include-refresh-failed') return { profile, status: 'host-unavailable', reason, current };
      if (knownHostMismatch) return { profile, status: 'pending-revalidation', reason: hostVerdict.reason, current };
      return current || hostFamilyCompatible
        ? { profile, status: 'apply-failed', reason: reason || 'previous-failure', current }
        : { profile, status: 'stale-failure', reason: reason || 'previous-failure', current };
    case 'skipped-incompatible':
      if (knownHostMismatch) return { profile, status: 'pending-revalidation', reason: hostVerdict.reason, current };
      return current || hostFamilyCompatible
        ? { profile, status: 'incompatible', reason: reason || 'missing-host-capability', current }
        : { profile, status: 'stale-incompatible', reason: reason || 'missing-host-capability', current };
    case 'skipped-invalid':
      return { profile, status: 'invalid', reason: reason || 'record-invalid', current };
    case 'pending-revalidation': {
      // A restart only helps when the record is already compatible with the
      // LIVE host. The consumer's stored host is the one from its previous
      // start: after an adopted revalidation it can still name the old host,
      // and restarting is exactly how it picks up the new one. When the live
      // host itself disagrees with the record, only a new revalidation can
      // clear the mismatch.
      // A restart only helps when the consumer has NOT yet observed the current
      // index: then its next start re-evaluates under the live host. A consumer
      // that already read the current generation and still reports pending on a
      // different host has a genuine per-profile mismatch whose revalidation
      // evidence must come from that host.
      const restartHelps = restartPending === true && (reviewVerdict ?? hostVerdict)?.ok === true;
      const mismatchReason = restartHelps ? null : ((reviewVerdict ?? hostVerdict)?.reason || 'host-version-mismatch');
      return { profile, status: restartHelps ? 'stale-revalidation' : 'pending-revalidation', reason: reason && reason !== 'host-version-mismatch' ? reason : mismatchReason, current };
    }
    case 'skipped-unapproved':
      // The caller iterates the record's current approvedProfiles, so this
      // profile is approved now and the row predates the approval: one restart
      // mounts it. Treating it as unapproved would report active/inactive with
      // no action and hide the needed restart.
      return { profile, status: 'restart-required', reason: reason || 'eligibility-changed-since-consumer-start', current };
    case 'disabled':
      // The caller already applied the current revocation table, so an
      // operator-disabled row here predates a restored eligibility and needs a
      // restart. "already-mounted" (the module URL is mounted by this profile
      // already) and "publisher-profile" are properties that survive a restart,
      // so they stay inactive instead of becoming a restart loop.
      // `superseded-by` is a settled operator decision, not a stale row: the
      // consumer re-evaluates it every start and restores this record on its own
      // if the replacement stops being eligible. Reporting restart-required here
      // would produce a permanent, misleading restart prompt after a clean switch.
      if (reason === 'already-mounted' || reason === 'publisher-profile'
        || (reason === 'superseded-by' && supersededProfile)) {
        return { profile, status: 'disabled', reason, current };
      }
      return { profile, status: 'restart-required', reason: reason || 'eligibility-changed-since-consumer-start', current };
    case 'pending-restart':
      return { profile, status: 'restart-required', reason: reason || 'operator-reset', current };
    default:
      return { profile, status: 'unverified', reason: 'consumer-' + boundedText(status, 40), current };
  }
}

function aggregateRecordStatus(verdicts, approvedProfiles) {
  const withStatus = (name) => verdicts.filter((row) => row.status === name);
  if (withStatus('invalid').length > 0) return RECORD_STATUS.INVALID;
  if (withStatus('apply-failed').length > 0 || withStatus('incompatible').length > 0) return RECORD_STATUS.INCOMPATIBLE;
  if (withStatus('host-unavailable').length > 0) return RECORD_STATUS.HOST_UNAVAILABLE;
  // A damaged consumer state blocks the record for its own reason: no restart
  // and no repair makes that profile mount until the operator repairs the file,
  // so it must not be folded into the restart-required fallbacks below. The
  // blocking operator action that names the file is emitted separately.
  if (withStatus('consumer-state-damaged').length > 0) return RECORD_STATUS.BLOCKED;
  // A profile that has not been revalidated on its own host cannot be fixed by
  // restarting it, so revalidation outranks the restart-required fallbacks.
  if (withStatus('pending-revalidation').length > 0) return RECORD_STATUS.PENDING_REVALIDATION;
  // Profiles the operator explicitly disabled (or that are not approved) are
  // not expected to activate; a record that is active everywhere else needs no
  // action. Requiring every approved profile here would turn a deliberate
  // revocation into a false restart/revalidation.
  const expected = verdicts.filter((row) => row.status !== 'disabled' && row.status !== 'unapproved');
  const active = withStatus('active');
  if (expected.length > 0 && active.length === expected.length) return RECORD_STATUS.ACTIVE;
  if (withStatus('restart-required').length > 0) return RECORD_STATUS.RESTART_REQUIRED;
  if (expected.length === 0) return RECORD_STATUS.INACTIVE;
  return RECORD_STATUS.RESTART_REQUIRED;
}

function describeHostFacts(host) {
  if (!host || typeof host !== 'object') return 'unknown host';
  const parts = ['DSH ' + boundedText(String(host.dsh ?? 'unknown'), 40)];
  for (const name of ['cordis', 'include', 'node']) {
    if (host[name] != null) parts.push(name[0].toUpperCase() + name.slice(1) + ' ' + boundedText(String(host[name]), 40));
  }
  return parts.join(', ');
}

function revalidationInstruction(record, scriptPath, cause) {
  return {
    action: REVIEW_ACTIONS.REVALIDATE,
    recordId: record.id,
    why: 'The record was verified on DSH ' + boundedText(String(record.host?.dsh ?? 'unknown'), 80) + '; ' + cause + '; verify it on a real isolated host instead of assuming compatibility.',
    evidence: 'A real isolated-host cross-entry verification report for this exact plugin id and sourceSha256 on the current host.',
    command: 'node ' + JSON.stringify(scriptPath) + ' revalidate --evidence <evidence.json>',
    forbidden: ['edit or regenerate the promoted plugin source', 'weaken the recorded host identity'],
  };
}

function scriptPath() {
  try {
    const file = fileURLToPath(new URL('../scripts/shared-plugins.mjs', import.meta.url));
    return fs.existsSync(file) ? file : null;
  } catch {
    return null;
  }
}

export const USAGE_PROJECTION_ACTION_PREFIX = 'usage-projection-';

/**
 * The one bounded owner-facing action for an unusable usage projection.
 *
 * This is a supplement, not a verdict: it never changes a record's status,
 * never produces a retirement candidate and never disables anything. It carries
 * the exact producer command and the `--assessments` input the owner must
 * supply, so the gap is executable instead of an unreadable evidence field.
 */
function usageProjectionAction(usage, usageStatus, { recordIds = null, dataRoot = null, home = null, indexStatus = null } = {}) {
  const verdict = classifyUsageProjection({ usage, status: usageStatus, recordIds });
  if (verdict.ok) return null;
  // The command stays copyable, but a missing/unreadable index must be restored
  // first: otherwise the producer replaces the damaged file with a projection
  // that is definitionally incomplete, and the hint never converges.
  const noRecords = Array.isArray(recordIds) && recordIds.length === 0;
  const prerequisite = indexStatus === 'absent'
    ? 'Restore the shared publication index before re-running the producer: with no index it can only write another incomplete projection; if this entry is intentionally Desktop-only, remove the residual usage.json instead.'
    : indexStatus !== null && indexStatus !== 'ok'
      ? 'Restore the unreadable publication index before re-running the producer; otherwise the scan cannot cover published records.'
    : noRecords
      ? 'No published record is in scope; removing the residual usage.json is the convergent alternative to a scan that has no sessions to cover.'
      : null;
  const why = [
    ...verdict.issues.map((issue) => USAGE_PROJECTION_ISSUE_TEXT[issue] ?? issue),
    prerequisite,
    verdict.detail ? 'reader detail: ' + verdict.detail : null,
    verdict.primary === USAGE_PROJECTION_ISSUES.ABSENT && Array.isArray(recordIds) && recordIds.length > 0
      ? `all ${recordIds.length} published record(s) in scope are unmeasured (no projection exists for this data root)`
      : verdict.missingRecordCount ? `${verdict.missingRecordCount} published record(s) are absent from the projection` : null,
    'zero invocations for the affected records cannot be treated as measured while this gap remains; already recorded positive counts stay facts, and this never authorizes a retirement',
  ].filter(Boolean).join('; ');
  return {
    action: REVIEW_ACTIONS.OPERATOR,
    code: USAGE_PROJECTION_ACTION_PREFIX + verdict.primary,
    recordId: null,
    why: boundedText(why, 600),
    issues: verdict.issues,
    status: verdict.status,
    ...(verdict.missingRecordCount ? { missingRecordCount: verdict.missingRecordCount } : {}),
    ...(prerequisite ? { prerequisite } : {}),
    requiresOwnerAction: true,
    ...usageProjectionRemediation({ scriptPath: usageProducerScriptPath(), dataRoot, home }),
  };
}

/**
 * Priority order shared by the durable review and the composed decision.
 * `operator-action` and `verify-host` must never be dropped by the action cap
 * just because a lower-priority record appears earlier in the index.
 */
function actionPriority(action) {
  // The projection supplement is ordered after every blocking stable action and
  // repair, but before restart / retirement / new work: a page of restart
  // suggestions must not crowd out the one hint that tells the owner how to
  // obtain the missing evidence. Real blockers and bounded-read notices (both
  // at priority 0) still win the cap, so this never evicts them.
  if (typeof action?.code === 'string' && action.code.startsWith(USAGE_PROJECTION_ACTION_PREFIX)) return 3.5;
  return STABLE_PRIORITY[action?.action] ?? 8;
}

export function orderStableActions(actions = []) {
  return [...(Array.isArray(actions) ? actions : [])].sort((left, right) => {
    const byPriority = actionPriority(left) - actionPriority(right);
    if (byPriority !== 0) return byPriority;
    const leftId = String(left?.recordId ?? '');
    const rightId = String(right?.recordId ?? '');
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
}

/** One bounded, ordered action projection shared by every review outcome. */
export function boundedReviewActions(actions = []) {
  const ordered = orderStableActions(actions);
  let nextActions = ordered.slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxActions);
  // A page of malformed records can fill every operator slot. The bounded-read
  // notices are the only facts that say the review is incomplete, so reserve
  // bounded slots for them instead of letting them fall off.
  const notices = ordered.filter((row) => row.code === 'review-record-cap' || row.code === 'consumer-rows-truncated');
  const supplements = ordered.filter((row) => typeof row.code === 'string' && row.code.startsWith(USAGE_PROJECTION_ACTION_PREFIX));
  // Both the bounded-read notices and the usage supplement are facts that say
  // the review is incomplete and how to repair it. Reserve one bounded slot for
  // each instead of letting a page of higher-priority actions hide them.
  const reserved = [...notices, ...supplements];
  const missing = reserved.filter((row) => !nextActions.includes(row));
  if (missing.length > 0) {
    // Rebuild from all reserved rows, not just the ones past the cap: dropping
    // an already-present notice while adding a missing one would hide a fact
    // that was previously reported. When nothing is missing keep the ordered
    // slice untouched so priority is preserved.
    const kept = nextActions.filter((row) => !reserved.includes(row));
    const room = Math.max(0, SELF_EVOLUTION_REVIEW_LIMITS.maxActions - reserved.length);
    nextActions = [...kept.slice(0, room), ...reserved];
  }
  return { nextActions, nextActionsDropped: ordered.length - nextActions.length };
}
/**
 * Read and classify every published stable plugin against one live host.
 *
 * The function never throws for an unreadable index, revocation table or
 * source: those are facts the review reports (with a closed reason), because a
 * self-evolution request must not fail merely because one durable record is
 * damaged. Only a missing data root is a caller error.
 */
export async function readPublishedPluginReview({ paths, host, usage = null, usageStatus = null, home = null } = {}) {
  const shared = sharedPathsFor(paths);
  const summary = {
    total: 0, active: 0, pendingRevalidation: 0, incompatible: 0, restartRequired: 0,
    hostUnavailable: 0, inactive: 0, invalid: 0, sourceUnusable: 0, blocked: 0, verifyHost: 0,
  };
  const valueSummary = {
    productionBenefit: 0, experimentBenefit: 0, inUse: 0, installedOnly: 0, unknown: 0,
    retirementCandidates: 0,
  };
  const retirementCandidates = [];
  const index = await readSharedIndex(shared);
  const disable = await readDisableState(shared);
  const consumers = {};
  for (const profile of SHARED_CONSUMER_PROFILES) {
    try {
      consumers[profile] = await readConsumerState(shared, profile);
    } catch (error) {
      consumers[profile] = { status: 'unreadable', state: null, error: failureProjection(error, 'consumer-state-unreadable') };
    }
  }
  const base = {
    kind: 'dsh-evolution-self-evolution-review',
    readOnly: true,
    indexStatus: index.status,
    indexUpdatedAt: index.updatedAt ?? null,
    disableStatus: disable.status,
    indexRecordCount: Array.isArray(index.records) ? index.records.length : 0,
    truncated: Boolean(Array.isArray(index.records) && index.records.length > SELF_EVOLUTION_REVIEW_LIMITS.maxRecords),
    host: host && typeof host === 'object' ? {
      profile: typeof host.profile === 'string' ? host.profile : null,
      dsh: typeof host.dsh === 'string' ? host.dsh : null,
      cordis: typeof host.cordis === 'string' ? host.cordis : null,
      include: typeof host.include === 'string' ? host.include : null,
      node: typeof host.node === 'string' ? host.node : null,
    } : null,
    records: [],
    // Provenance of the optional, read-only usage projection. No scan is started
    // here: without it every record is honestly reported as `usage-unknown`.
    usageEvidence: {
      source: typeof usage?.source === 'string' ? boundedText(usage.source, 80) || null : null,
      capturedAt: typeof usage?.capturedAt === 'string' ? boundedText(usage.capturedAt, 40) || null : null,
      status: typeof usageStatus === 'string' ? boundedText(usageStatus, 40)
        : typeof usage?.status === 'string' ? boundedText(usage.status, 40) : null,
      complete: usage ? usage.complete !== false : null,
      recordsComplete: usage ? usage.recordsComplete !== false : null,
      stale: usage ? usage.stale === true : null,
      recordCount: usage?.records && typeof usage.records === 'object' && !Array.isArray(usage.records)
        ? Object.keys(usage.records).length : 0,
    },
    retirementCandidates,
    invalidRecords: (Array.isArray(index.invalid) ? index.invalid : []).slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxInvalidRecords).map((row) => ({
      index: Number.isInteger(row?.index) ? row.index : null,
      id: typeof row?.id === 'string' ? boundedText(row.id, 120) : null,
      reason: boundedText(row?.reason, 80) || 'invalid-record',
    })),
    consumers: Object.fromEntries(SHARED_CONSUMER_PROFILES.map((profile) => {
      const state = consumers[profile];
      // The projection below is bounded, but the row count is not: a consumer
      // can report more activation rows than this review reads. Keep the true
      // count so an unread row (for example an orphan active mount doctor names)
      // cannot be mistaken for a complete, healthy review. Malformed entries
      // (null rows, arrays, missing ids) are discarded by the shared predicate
      // before any count or projection dereferences them.
      const allRows = consumerActivationRows(state.state);
      return [profile, {
        status: state.status,
        updatedAt: typeof state.state?.updatedAt === 'string' ? boundedText(state.state.updatedAt, 40) : null,
        observedIndexUpdatedAt: typeof state.state?.observedIndexUpdatedAt === 'string' ? boundedText(state.state.observedIndexUpdatedAt, 40) : null,
        needsRestart: Boolean(state.state) && consumerNeedsRestart(index.updatedAt, state.state),
        rowCount: allRows.length,
        rowsTruncated: allRows.length > SELF_EVOLUTION_REVIEW_LIMITS.maxRecords,
        rows: allRows.slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxRecords).map((row) => ({
          id: typeof row.id === 'string' ? row.id : null,
          status: typeof row.status === 'string' ? row.status : null,
          reason: typeof row.reason === 'string' ? boundedText(row.reason, 80) : null,
          activatedAt: typeof row.activatedAt === 'string' ? row.activatedAt : null,
        })),
      }];
    })),
    summary,
    nextActions: [],
    nextActionsDropped: 0,
  };

  // A missing, stale, legacy-coverage or incomplete projection is a durable,
  // owner-facing gap: without it the review can only report `usage-unknown`.
  // One bounded action carries the exact producer command and the required
  // assessment input. It never relaxes a retirement gate or disables anything.
  // Omit it only when there is nothing published AND no projection to repair:
  // an existing damaged / stale / partially covering file is still a real gap
  // even when the publication index is absent or empty, and doctor reports the
  // same scene as degraded.
  const hasRecords = Array.isArray(index.records) && index.records.length > 0;
  const projectionMissing = usageStatus === 'absent'
    || (usageStatus === null && (usage === null || usage === undefined));
  if (hasRecords || !projectionMissing) {
    const supplement = usageProjectionAction(usage, usageStatus, {
      recordIds: hasRecords ? index.records.map((record) => record?.id) : [],
      dataRoot: shared.dataRoot,
      // A caller that resolved the runtime home passes it explicitly; the
      // remediation always carries a concrete --home even when it only knows
      // the data root.
      home: home ?? (typeof paths.dshHome === 'string' && paths.dshHome !== '' ? paths.dshHome : null),
      indexStatus: index.status,
    });
    if (supplement) base.nextActions.push(supplement);
  }

  // A consumer can report more activation rows than the bounded projection
  // above evaluates. Never invent a per-row status for the unread tail: emit
  // one bounded owner-facing notice per affected profile and point at the
  // doctor's promotion.sharing check, which reads every row.
  const consumerRowsTruncated = SHARED_CONSUMER_PROFILES.filter((profile) => base.consumers[profile]?.rowsTruncated === true);
  base.consumerRowsTruncated = consumerRowsTruncated;
  for (const profile of consumerRowsTruncated) {
    const rowCount = base.consumers[profile].rowCount;
    base.nextActions.push({
      action: REVIEW_ACTIONS.OPERATOR,
      code: 'consumer-rows-truncated',
      profile,
      recordId: null,
      why: boundedText(`consumer ${profile} reports ${rowCount} activation rows; only the first ${SELF_EVOLUTION_REVIEW_LIMITS.maxRecords} are evaluated and ${rowCount - SELF_EVOLUTION_REVIEW_LIMITS.maxRecords} row(s) are not evaluated, so an orphan active mount can hide here; the doctor promotion.sharing check reads every row`),
    });
  }

  // A publication index can be structurally valid while one of its records
  // fails validation. Consumers reject that row as `skipped-invalid`; hiding it
  // would let the review claim `active/no-action` while a published plugin is
  // actually unusable. Count it and surface one bounded operator action per
  // damaged row (the list itself is capped by the output budget below).
  if (index.status === 'ok' && Array.isArray(index.invalid) && index.invalid.length > 0) {
    summary.invalid = index.invalid.length;
    for (const invalid of index.invalid) {
      base.nextActions.push({
        action: REVIEW_ACTIONS.OPERATOR,
        code: 'invalid-record',
        recordId: typeof invalid?.id === 'string' ? boundedText(invalid.id, 120) : null,
        why: 'a published record failed validation: ' + (boundedText(invalid?.reason, 80) || 'invalid-record'),
      });
    }
  }

  // A readable index can still drop one record or unapprove one profile while
  // the consumer keeps that plugin mounted. Derive the orphan rows from the
  // bounded consumer projection the same way doctor does; a restart is the only
  // way to unload them, so neither surface may call this scene healthy.
  const indexRecords = Array.isArray(index.records) ? index.records : [];
  const orphanMounts = [];
  for (const profile of SHARED_CONSUMER_PROFILES) {
    for (const row of base.consumers[profile]?.rows ?? []) {
      if (orphanMounts.length >= SELF_EVOLUTION_REVIEW_LIMITS.maxRecords) break;
      if (row?.status !== 'active' || typeof row.id !== 'string' || row.id === '') continue;
      const record = indexRecords.find((entry) => entry?.id === row.id);
      if (record && Array.isArray(record.approvedProfiles) && record.approvedProfiles.includes(profile)) continue;
      orphanMounts.push({
        profile,
        id: boundedText(row.id, 120),
        reason: record ? 'profile-not-approved' : 'record-missing',
      });
    }
  }
  base.orphanMounts = orphanMounts;
  for (const orphan of orphanMounts) {
    base.nextActions.push({
      action: REVIEW_ACTIONS.RESTART,
      recordId: orphan.id,
      profiles: [orphan.profile],
      // composeSelfEvolutionReview dedups on action + recordId + profile + code;
      // keep one distinct entry per orphaned profile so no mount is lost.
      profile: orphan.profile,
      code: 'orphan-active-mount',
      why: `the publication index no longer includes ${orphan.id} for ${orphan.profile}, but that consumer still reports it active; restart ${orphan.profile} to unload it`,
    });
  }

  if (index.status === 'absent' && orphanMounts.length === 0) {
    return { ...base, status: 'absent', reason: 'no published stable plugin' };
  }
  if (index.status === 'absent') {
    return {
      ...base,
      status: 'restart-required',
      reason: 'orphan-active-mount',
      ...boundedReviewActions(base.nextActions),
    };
  }
  if (index.status === 'invalid' || index.status === 'unreadable') {
    // Both durable facts are broken at once: keep the blocking index action and
    // the usage supplement instead of letting the earlier return discard it.
    // Doctor reports the same projection as degraded, so the two read-only
    // surfaces must not disagree here.
    const indexOperator = {
      action: REVIEW_ACTIONS.OPERATOR,
      recordId: null,
      why: 'The shared publication index is ' + index.status + '; consumers refuse every record until it is restored or removed.',
    };
    return {
      ...base,
      status: 'blocked',
      reason: 'publication-index-unreadable',
      summary: { ...summary, blocked: 1 },
      ...boundedReviewActions([indexOperator, ...base.nextActions]),
    };
  }

  // A damaged revocation table is a safety condition even when the index has
  // no valid records to evaluate: consumers fail closed before any mount, and a
  // future publication would be refused until the table is repaired. Doctor
  // reports the same scene as blocked, so an empty index cannot compose to
  // no-action while the safety table is unreadable.
  if (index.records.length === 0 && (disable.status === 'invalid' || disable.status === 'unreadable')) {
    const operator = {
      action: REVIEW_ACTIONS.OPERATOR,
      code: 'revocation-table-unreadable',
      recordId: null,
      why: 'The per-profile revocation table is ' + disable.status + '; consumers refuse every record until it is repaired.',
    };
    const kept = base.nextActions.slice(0, Math.max(0, SELF_EVOLUTION_REVIEW_LIMITS.maxActions - 1));
    return {
      ...base,
      status: 'blocked',
      reason: 'revocation-table-unreadable',
      summary: { ...summary, blocked: 1 },
      nextActions: [...kept, operator],
      nextActionsDropped: Math.max(0, base.nextActions.length - kept.length),
    };
  }

  // The bounded scan never invents a per-record status for rows it did not read.
  // It does emit one owner-facing, blocking action so a broken plugin past the
  // cap cannot be mistaken for a complete clean review. Only the count and a
  // bounded sample of omitted ids are read - the omitted rows are not scanned.
  if (base.truncated && index.status === 'ok') {
    const omittedCount = index.records.length - SELF_EVOLUTION_REVIEW_LIMITS.maxRecords;
    const sample = index.records
      .slice(SELF_EVOLUTION_REVIEW_LIMITS.maxRecords, SELF_EVOLUTION_REVIEW_LIMITS.maxRecords + SELF_EVOLUTION_REVIEW_LIMITS.maxTruncatedSampleIds)
      .map((row) => (typeof row?.id === 'string' ? boundedText(row.id, 120) : null))
      .filter(Boolean);
    const sampleText = sample.length > 0
      ? ` (${sample.join(', ')}${omittedCount > sample.length ? ', …' : ''})`
      : '';
    base.nextActions.push({
      action: REVIEW_ACTIONS.OPERATOR,
      code: 'review-record-cap',
      recordId: null,
      why: `${omittedCount} published record(s) past the ${SELF_EVOLUTION_REVIEW_LIMITS.maxRecords}-record cap were not evaluated${sampleText}; this review is incomplete.`,
    });
  }

  // A consumer state that exists but cannot be parsed or read is not repaired by
  // a restart: the consumer's very first step claims exactly that file and
  // refuses to overwrite a damaged one, and the operator `reset` refuses it too.
  // Only the owner can restore it from a valid backup or decide how to dispose
  // of it, so the review names the exact file instead of promising a restart
  // that cannot happen. A damaged state for a profile with no approved,
  // non-revoked record is historical (no mount is expected there) and stays
  // silent, exactly like the doctor's `promotion.sharing` check.
  for (const profile of SHARED_CONSUMER_PROFILES) {
    const stateStatus = consumers[profile]?.status;
    if (stateStatus !== 'invalid' && stateStatus !== 'unreadable') continue;
    const evaluated = (Array.isArray(index.records) ? index.records : []).some((record) => Array.isArray(record?.approvedProfiles)
      && record.approvedProfiles.includes(profile)
      && !(disable.status === 'ok' && isDisabledForProfile(disable, record.id, profile)));
    if (!evaluated) continue;
    const file = sharingPaths(shared).statePath(profile);
    base.nextActions.push({
      action: REVIEW_ACTIONS.OPERATOR,
      code: 'consumer-state-damaged',
      profile,
      recordId: null,
      file,
      requiresOwnerAction: true,
      why: boundedText(`the ${profile} consumer state ${file} is ${stateStatus} and a restart cannot repair it: the consumer refuses to overwrite a damaged state file, so ${profile} keeps refusing every published record until the operator inspects that file and restores a valid backup, or explicitly decides how to dispose of it`, 600),
    });
  }

  const currentDigest = host && typeof host === 'object' ? hostDigest(host) : null;
  const zerosTrusted = usageZerosTrusted(usage);
  const hostKnown = Boolean(host) && ['dsh', 'cordis', 'include', 'node']
    .every((key) => typeof host[key] === 'string' && host[key].trim() !== '');
  const resolvedScriptPath = scriptPath();
  const records = [];
  for (const record of index.records.slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxRecords)) {
    const reasons = [];
    let source = 'verified';
    if (typeof record.sourceSha256 !== 'string') {
      source = 'source-unusable';
      reasons.push('published record has no source digest');
    } else {
      try {
        const plugin = await readPromotedPlugin(shared, { pluginName: record.pluginName, moduleUrl: record.moduleUrl, entry: record.entry });
        if (plugin.sourceSha256 !== record.sourceSha256) { source = 'source-digest-mismatch'; reasons.push('plugin bytes differ from the published source digest'); }
        else if (plugin.manifestSha256 !== record.manifestSha256) { source = 'manifest-digest-mismatch'; reasons.push('plugin manifest differs from the published manifest digest'); }
      } catch (error) {
        source = 'source-unusable';
        reasons.push('plugin source is unusable: ' + failureProjection(error, 'source-unusable').reason);
      }
    }

    // One record can carry a different verified host identity per consumer
    // profile: an ACP-only revalidation must not stand in for Web. The
    // record-level verdict is the conjunction of those identities, and only a
    // record whose every approved profile mismatches the live host is answered
    // by "revalidate the record". A subset is answered by the per-profile rows
    // below, which name exactly the profiles that still need evidence. Legacy
    // records answer the same thing for every profile.
    const profileHostVerdicts = record.approvedProfiles
      .map((profile) => ({ profile, verdict: hostCompatible(recordedHostForProfile(record, profile), host) }));
    const mismatchedHostProfiles = profileHostVerdicts.filter((row) => row.verdict.ok === false);
    const hostVerdict = mismatchedHostProfiles.length === 0
      ? { ok: true, reason: null }
      : { ok: false, reason: mismatchedHostProfiles[0].verdict.reason };
    const everyProfileMismatched = mismatchedHostProfiles.length > 0
      && mismatchedHostProfiles.length === profileHostVerdicts.length;
    let status;
    let action = null;
    const verdicts = [];
    const allDisabled = disable.status === 'ok'
      && record.approvedProfiles.length > 0
      && record.approvedProfiles.every((profile) => isDisabledForProfile(disable, record.id, profile));
    if (source !== 'verified') {
      status = RECORD_STATUS.SOURCE_UNUSABLE;
      action = REVIEW_ACTIONS.OPERATOR;
    } else if (allDisabled) {
      // An explicit operator revocation for every approved profile is not a
      // blocker by itself. A consumer that still reports the record as active
      // has not picked up the revocation, so it needs a restart to unmount it.
      const stillMounted = record.approvedProfiles.filter((profile) => consumerActivationRows(consumers[profile]?.state)
        .some((row) => row.id === record.id && row.status === 'active'));
      if (stillMounted.length > 0) {
        status = RECORD_STATUS.RESTART_REQUIRED;
        action = REVIEW_ACTIONS.RESTART;
        reasons.push(stillMounted.map((profile) => profile + ': still mounted after revocation').join('; '));
      } else {
        status = RECORD_STATUS.INACTIVE;
        action = null;
      }
      for (const profile of record.approvedProfiles) {
        verdicts.push({ profile, status: stillMounted.includes(profile) ? 'restart-required' : 'disabled',
          reason: stillMounted.includes(profile) ? 'active-after-revocation' : 'operator-disabled', current: true });
      }
    } else if (disable.status === 'invalid' || disable.status === 'unreadable') {
      // Consumer evaluation fails closed on the revocation table before it
      // even reads the record's host, so a host mismatch cannot turn this into
      // "revalidate": the only actionable fact is the damaged safety table.
      // Doctor reports the same scene as blocked; keep the precedence here.
      status = RECORD_STATUS.BLOCKED;
      action = REVIEW_ACTIONS.OPERATOR;
      reasons.push('the per-profile revocation table is ' + disable.status + '; consumers refuse every record');
    } else if (!hostKnown) {
      status = RECORD_STATUS.VERIFY_HOST;
      action = REVIEW_ACTIONS.VERIFY_HOST;
      reasons.push('the live host identity is unavailable so compatibility cannot be proven');
    } else if (everyProfileMismatched) {
      status = RECORD_STATUS.PENDING_REVALIDATION;
      action = REVIEW_ACTIONS.REVALIDATE;
      reasons.push('recorded host does not match the live host (' + hostVerdict.reason + ')');
    } else {
      for (const profile of record.approvedProfiles) {
        const state = consumers[profile] ?? { status: 'unreadable', state: null };
        if (isDisabledForProfile(disable, record.id, profile)) {
          // A single revoked profile still needs its mount dropped when that
          // consumer has not yet observed the revocation.
          const stillMounted = consumerActivationRows(state.state).some((entry) => entry.id === record.id && entry.status === 'active');
          verdicts.push({ profile, status: stillMounted ? 'restart-required' : 'disabled',
            reason: stillMounted ? 'active-after-revocation' : 'operator-disabled', current: true });
          continue;
        }
        const row = state.status === 'ok'
          ? consumerActivationRows(state.state).find((entry) => entry.id === record.id) ?? null
          : null;
        verdicts.push(profileVerdict(row, {
          profile,
          hostDigest: currentDigest,
          restartPending: state.status === 'ok' && consumerNeedsRestart(index.updatedAt, state.state),
          stateStatus: state.status,
          recordHost: recordedHostForProfile(record, profile),
          consumerHost: state.state?.host ?? null,
          reviewHost: host,
          supersededProfile: Boolean(record.supersededBy?.[profile]),
        }));
      }
      status = aggregateRecordStatus(verdicts, record.approvedProfiles);
      action = recordAction(status);
      for (const verdict of verdicts) {
        if (verdict.reason && verdict.status !== 'active' && verdict.status !== 'unapproved' && verdict.status !== 'disabled') {
          reasons.push(verdict.profile + ': ' + verdict.status + ' (' + verdict.reason + ')');
        }
      }
    }

    // A pending-revalidation profile can coexist with a different aggregate
    // action (for example one profile needs a source repair while another is
    // still on an old host). Emitting only the aggregate action silently drops
    // the revalidation instruction, so after the first repair is applied the
    // second profile still refuses to mount with no owner-facing next step.
    const mismatched = verdicts.filter((row) => row.status === 'pending-revalidation');
    const consumerHostFacts = (profile) => {
      const host = consumers[profile]?.state?.host;
      if (!host || typeof host !== 'object') return null;
      return {
        dsh: boundedText(host.dsh, 40) || null,
        cordis: boundedText(host.cordis, 40) || null,
        include: boundedText(host.include, 40) || null,
        node: boundedText(host.node, 40) || null,
      };
    };
    const pushRevalidationInstruction = (rows) => {
      // Name the real cause. A record-level mismatch is about this host; a
      // per-profile pending row on an otherwise matching record means a
      // consumer last booted on another host, which a restart cannot fix by
      // itself. In that case the action must name the profile and the host its
      // evidence has to come from, instead of repeating "the current host".
      const splitHosts = !everyProfileMismatched && rows.length > 0;
      const verifiedIdentity = rows.length === 1 ? recordedHostForProfile(record, rows[0].profile) : record.host;
      const cause = everyProfileMismatched
        ? 'the live host does not match (' + boundedText(String(hostVerdict.reason ?? 'host-mismatch'), 80) + ')'
        : splitHosts
          ? 'consumer ' + rows.map((row) => row.profile + ' runs ' + describeHostFacts(consumerHostFacts(row.profile))).join(', ') + ' instead of the verified ' + describeHostFacts(verifiedIdentity)
          : 'a consumer host does not match';
      const instruction = revalidationInstruction(record, resolvedScriptPath, boundedText(cause, 220));
      if (splitHosts) {
        instruction.profiles = rows.map((row) => row.profile);
        instruction.consumerHosts = Object.fromEntries(rows.map((row) => [row.profile, consumerHostFacts(row.profile)]));
        instruction.prerequisite = 'A restart alone cannot clear this: align the named consumer with ' + describeHostFacts(verifiedIdentity) + '. Only if it must keep a different host, verify these exact bytes on that host; entries still on another host then report pending-revalidation.';
        instruction.evidence = 'A real isolated-host cross-entry verification report for this exact plugin id and sourceSha256 on the host facts named by consumerHosts; adopting it makes entries still on another host pending until they are aligned.';
      }
      if (resolvedScriptPath === null) delete instruction.command;
      base.nextActions.push(instruction);
    };
    if (action === REVIEW_ACTIONS.REVALIDATE) {
      pushRevalidationInstruction(mismatched);
    } else if (action && action !== REVIEW_ACTIONS.NONE) {
      // The aggregate action for a blocked record names the exact damaged
      // consumer state files, so the operator instruction is executable from the
      // record itself and not only from the per-profile action below.
      const damagedFiles = verdicts
        .filter((verdict) => verdict.status === 'consumer-state-damaged')
        .map((verdict) => sharingPaths(shared).statePath(verdict.profile));
      base.nextActions.push({
        action,
        recordId: record.id,
        why: reasons[0] ?? 'stable plugin is ' + status,
        ...(damagedFiles.length > 0 ? { files: damagedFiles } : {}),
        ...(status === RECORD_STATUS.INCOMPATIBLE ? { rootCauseHint: 'read the consumer failure reason and the recorded experience before proposing the smallest fix' } : {}),
      });
      if (mismatched.length > 0) pushRevalidationInstruction(mismatched);
      // A record can need a source repair for one profile while another profile
      // merely needs a restart after an adopted revalidation. The aggregate
      // action is the repair; without a profile-named follow-up the owner fixes
      // the source and the second profile still refuses to mount.
      const restartProfiles = action === REVIEW_ACTIONS.RESTART ? []
        : verdicts.filter((row) => row.status === 'stale-revalidation' || row.status === 'restart-required').map((row) => row.profile);
      if (restartProfiles.length > 0) {
        base.nextActions.push({
          action: REVIEW_ACTIONS.RESTART,
          recordId: record.id,
          profiles: restartProfiles,
          why: 'restart the consumer profiles whose activation row predates the now-compatible record',
        });
      }
    }

    const value = valueOf(record, verdicts, usageRowFor(usage, record.id), usage?.source, benefitProvenanceOf(shared, record.experimentId), zerosTrusted, allDisabled);
    const resolvedHome = typeof home === 'string' && home !== ''
      ? home
      : (typeof paths.dshHome === 'string' && paths.dshHome !== '' ? paths.dshHome : null);
    const retirement = retirementFor(record, value, { dataRoot: shared.dataRoot, home: resolvedHome });
    if (retirement) {
      retirementCandidates.push(retirement);
      valueSummary.retirementCandidates += 1;
      // The usage verdict is only useful if it reaches the ordered decision:
      // report it as a bounded, owner-only and reversible next action. The
      // review never disables anything itself.
      base.nextActions.push({
        action: REVIEW_ACTIONS.RETIRE,
        recordId: record.id,
        why: 'no persisted workflow invocation and no evidenced production benefit are recorded for this self-contained published plugin',
        evidence: retirement.evidence,
        profiles: [...retirement.profiles],
        ...(retirement.commands ? { commands: retirement.commands } : {}),
        requiresOwnerAuthorization: true,
        reversible: true,
      });
    }
    const valueBucket = VALUE_SUMMARY_KEY[value.tier];
    if (valueBucket) valueSummary[valueBucket] += 1;

    records.push({
      id: record.id,
      experimentId: record.experimentId,
      pluginName: record.pluginName,
      approvedProfiles: [...record.approvedProfiles],
      status,
      action,
      source,
      value,
      ...(retirement ? { retirement: { candidate: true, requiresOwnerAuthorization: true, reversible: true } } : {}),
      hostCompatible: hostVerdict.ok,
      hostReason: hostVerdict.reason,
      revalidationGenerations: Array.isArray(record.revalidation) ? record.revalidation.length : 0,
      publishedAt: typeof record.publishedAt === 'string' ? boundedText(record.publishedAt, 40) : null,
      host: record.host ? {
        dsh: record.host.dsh ?? null,
        cordis: record.host.cordis ?? null,
        include: record.host.include ?? null,
        node: record.host.node ?? null,
        verifiedAt: record.host.verifiedAt ?? null,
      } : null,
      profiles: verdicts.map((row) => ({ ...row, reason: typeof row.reason === 'string' ? boundedText(row.reason, 80) : row.reason })),
      reasons: boundedStrings(reasons),
      evidenceScope: evidenceScopeForReview(shared, record),
    });
    summary.total += 1;
    const bucket = {
      [RECORD_STATUS.ACTIVE]: 'active',
      [RECORD_STATUS.INACTIVE]: 'inactive',
      [RECORD_STATUS.PENDING_REVALIDATION]: 'pendingRevalidation',
      [RECORD_STATUS.INCOMPATIBLE]: 'incompatible',
      [RECORD_STATUS.RESTART_REQUIRED]: 'restartRequired',
      [RECORD_STATUS.HOST_UNAVAILABLE]: 'hostUnavailable',
      [RECORD_STATUS.INVALID]: 'invalid',
      [RECORD_STATUS.SOURCE_UNUSABLE]: 'sourceUnusable',
      [RECORD_STATUS.BLOCKED]: 'blocked',
      [RECORD_STATUS.VERIFY_HOST]: 'verifyHost',
    }[status];
    if (bucket) summary[bucket] += 1;
  }

  const statusFromSummary = summary.blocked > 0 || summary.sourceUnusable > 0 || summary.invalid > 0
    ? 'blocked'
    : summary.pendingRevalidation > 0
      ? 'pending-revalidation'
      : summary.incompatible > 0
        ? 'incompatible'
        : summary.restartRequired > 0 || summary.hostUnavailable > 0
          ? 'restart-required'
          : summary.verifyHost > 0
            ? 'verify-host'
            : summary.total > 0 && summary.active === summary.total
              ? 'active'
              : 'inactive';
  const status = orphanMounts.length > 0
    && !['blocked', 'pending-revalidation', 'incompatible'].includes(statusFromSummary)
    ? 'restart-required'
    : statusFromSummary;
  return {
    ...base,
    status,
    records,
    valueSummary,
    retirementCandidates: retirementCandidates.slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxRecords),
    ...boundedReviewActions(base.nextActions),
    summary,
  };
}

/**
 * Read the bounded experience plan for a review.
 *
 * `store` is the existing unified shared experience store (`discover()`);
 * `failureMemory` stays the caller's projection of the local durable failure
 * memory. The ranking is the one existing pure planner, so ACP and Desktop
 * cannot disagree about which target has the strongest evidence.
 */
export function reviewExperience({
  store = null,
  failureMemory = [],
  versions = {},
  focus,
  minOccurrences,
  limit,
  now = Date.now(),
} = {}) {
  const applicability = reviewApplicability(versions);
  const errors = [];
  let knowledge = [];
  let truncated = false;
  const normalizedFocus = normalizeFocusText(focus);
  if (store && typeof store.discover === 'function') {
    try {
      const discovered = store.discover({
        window: EXPERIENCE_PLAN_LIMITS.maxConsidered,
        ...(normalizedFocus ? { focus: normalizedFocus } : {}),
      });
      knowledge = Array.isArray(discovered?.records) ? discovered.records : [];
      truncated = discovered?.truncated === true;
    } catch (error) {
      errors.push(failureProjection(error, 'shared-experience-unreadable'));
    }
  } else {
    errors.push({ reason: 'shared-experience-store-unavailable', errorCode: 'E_EVOLUTION_PLAN_NO_SHARED_STORE' });
  }
  const requestedLimit = Number(limit);
  const maxCandidates = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.min(EXPERIENCE_PLAN_LIMITS.maxCandidates, Math.floor(requestedLimit))
    : SELF_EVOLUTION_REVIEW_LIMITS.maxCandidates;
  const requestedMinimum = Number(minOccurrences);
  const floor = Number.isFinite(requestedMinimum) && requestedMinimum > 0
    ? Math.max(EXPERIENCE_PLAN_LIMITS.minOccurrences, Math.floor(requestedMinimum))
    : EXPERIENCE_PLAN_LIMITS.minOccurrences;
  let planned;
  try {
    planned = planEvolutionCandidates(
      { knowledge, failureMemory: Array.isArray(failureMemory) ? failureMemory : [], versions: applicability },
      { minOccurrences: floor, maxCandidates, focus: normalizedFocus, now },
    );
  } catch (error) {
    return {
      available: false,
      applicability,
      applicabilityVerified: reviewApplicabilityKnown(applicability),
      selected: null,
      candidates: [],
      none: { reason: 'plan-unavailable', considered: 0, detail: failureProjection(error, 'plan-unavailable').reason },
      rejected: [],
      sources: { shared: knowledge.length, failureMemory: 0, truncated },
      errors: [...errors, failureProjection(error, 'plan-unavailable')],
    };
  }
  let none = planned.none ?? null;
  // An empty plan caused by an unreachable store is not the same fact as
  // "history has no failure signal"; report the store itself as the reason.
  // Both ways of being unreachable matter: no store object was supplied, and a
  // store that threw while reading. The orchestrator's plan() classifies both
  // through the same `shared-knowledge` source, so this read-only surface must
  // not claim "no failure signal" in either case.
  const storeUnavailable = errors.some((entry) => entry.reason === 'shared-experience-store-unavailable'
    || entry.reason === 'shared-experience-unreadable');
  if (none && none.reason === 'no-failure-signal' && knowledge.length === 0 && storeUnavailable) {
    none = { reason: 'store-unavailable', considered: 0, detail: 'the unified experience store is unavailable and local failure memory did not supply a candidate' };
  }
  // The same honesty rule applies to a withheld discovery window: an older
  // problem outside the bounded read is not "no failure signal".
  if (none && none.reason === 'no-failure-signal' && truncated) {
    none = { ...none, reason: 'discovery-window-truncated', detail: 'the bounded discovery window withheld older facts; filtering the records already read cannot recover them, so this is not evidence of no failure signal' };
  }
  return {
    available: errors.length === 0 || knowledge.length > 0,
    applicability,
    applicabilityVerified: reviewApplicabilityKnown(applicability),
    selected: planned.selected ?? null,
    candidates: planned.candidates ?? [],
    none,
    rejected: planned.rejected ?? [],
    sources: {
      shared: knowledge.length,
      failureMemory: Array.isArray(failureMemory) ? failureMemory.length : 0,
      truncated,
    },
    errors,
  };
}

const PRODUCTION_SIGNAL_USAGE_STATES = new Set([
  'absent', 'invalid', 'legacy-coverage', 'stale', 'incomplete', 'complete',
]);
const PRODUCTION_SIGNALS_MAX_BYTES = 64 * 1024;

const CONSUMER_SIGNAL_STATUS = Object.freeze({
  failed: 'apply-failed',
  'skipped-incompatible': 'incompatible',
  'skipped-invalid': 'invalid',
  'pending-revalidation': 'pending-revalidation',
  'pending-restart': 'restart-required',
  'skipped-unapproved': 'restart-required',
});

function productionUsageSignal(usage, usageStatus, recordIds) {
  const classified = classifyUsageProjection({ usage, status: usageStatus, recordIds });
  let state = classified.ok === true ? 'complete' : classified.primary;
  if (!PRODUCTION_SIGNAL_USAGE_STATES.has(state)) state = 'invalid';
  // `absent` is a state, not an extra issue code: no projection is reported
  // without fabricating a stale/incomplete finding from nothing.
  const issues = state === 'absent'
    ? []
    : [...new Set(Array.isArray(classified.issues) ? classified.issues : [])]
      .filter((issue) => PRODUCTION_SIGNAL_USAGE_STATES.has(issue)
        && issue !== 'absent' && issue !== 'complete');
  return { state, issues };
}

function consumerSignalStatus(value) {
  const raw = boundedText(typeof value === 'string' ? value : '', 40).toLowerCase();
  if (!raw) return null;
  return CONSUMER_SIGNAL_STATUS[raw] ?? raw;
}

function consumerSignalSummary(stable) {
  const entries = [];
  const seen = new Set();
  const push = (profileValue, statusValue) => {
    const profile = boundedText(typeof profileValue === 'string' ? profileValue : '', 80);
    const status = consumerSignalStatus(statusValue);
    if (!profile || !status) return;
    const key = profile + '\u0000' + status;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ profile, status });
  };
  const consumers = stable?.consumers && typeof stable.consumers === 'object' && !Array.isArray(stable.consumers)
    ? stable.consumers : null;
  const omittedProfile = (profile) => {
    if (!consumers) return false;
    const entry = Object.hasOwn(consumers, profile) ? consumers[profile] : null;
    return Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) && entry.status === 'absent');
  };
  if (consumers) {
    for (const [profile, entry] of Object.entries(consumers)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (entry.status === 'absent') continue;
      if (entry.status === 'invalid' || entry.status === 'unreadable') push(profile, entry.status);
      for (const row of Array.isArray(entry.rows) ? entry.rows.slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxRecords) : []) {
        if (!row || typeof row !== 'object') continue;
        push(profile, row.status);
      }
    }
  }
  for (const record of Array.isArray(stable?.records) ? stable.records.slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxRecords) : []) {
    if (!record || typeof record !== 'object') continue;
    for (const row of Array.isArray(record.profiles) ? record.profiles : []) {
      if (!row || typeof row !== 'object' || typeof row.profile !== 'string') continue;
      if (omittedProfile(row.profile)) continue;
      push(row.profile, row.status);
    }
  }
  entries.sort((left, right) => (left.profile < right.profile ? -1 : left.profile > right.profile ? 1 : 0)
    || (left.status < right.status ? -1 : left.status > right.status ? 1 : 0));
  return entries.slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxRecords);
}

function revalidationPendingSignal(stable) {
  let pending = stable?.summary?.pendingRevalidation;
  if (!Number.isInteger(pending) || pending < 0) {
    pending = Array.isArray(stable?.records)
      ? stable.records.filter((record) => record?.status === 'pending-revalidation').length
      : 0;
  }
  if (!Number.isInteger(pending) || pending < 0) pending = 0;
  return pending;
}

/**
 * Read-only, bounded production signals shared by Desktop and ACP review.
 * `signals` is the compact summary (usage state + issues, consumer status
 * pairs, pending revalidation); `productionSignals` keeps the detailed bounded
 * shape (usage state, per-profile consumer rows, revalidation count, storage).
 */
function composeProductionSignals({ stable = null, usage = null, usageStatus = null, storage = null } = {}) {
  const recordIds = Array.isArray(stable?.records)
    ? stable.records
      .map((record) => (typeof record?.id === 'string' ? record.id : null))
      .filter((id) => typeof id === 'string')
    : [];
  const usageSignal = productionUsageSignal(usage, usageStatus, recordIds);
  const consumerEntries = [];
  const consumers = stable?.consumers && typeof stable.consumers === 'object' && !Array.isArray(stable.consumers)
    ? stable.consumers : {};
  for (const [rawProfile, entry] of Object.entries(consumers)) {
    if (consumerEntries.length >= SELF_EVOLUTION_REVIEW_LIMITS.maxRecords) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.status === 'absent') continue;
    const profile = boundedText(rawProfile, 80);
    if (!profile || consumerEntries.some(([existing]) => existing === profile)) continue;
    const rows = (Array.isArray(entry.rows) ? entry.rows : [])
      .slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxRecords)
      .map((row) => ({
        id: typeof row?.id === 'string' ? boundedText(row.id, 120) : null,
        status: typeof row?.status === 'string' ? boundedText(row.status, 40) : null,
        reason: typeof row?.reason === 'string' ? boundedText(row.reason, 80) : null,
      }));
    consumerEntries.push([profile, {
      status: typeof entry.status === 'string' ? boundedText(entry.status, 40) : null,
      needsRestart: entry.needsRestart === true,
      rows,
    }]);
  }
  const pending = revalidationPendingSignal(stable);
  const storageSignal = storage && typeof storage === 'object' && !Array.isArray(storage)
    ? storage
    : { conclusionIndex: 'unknown', recommendation: 'conclusion index status is unknown; no action taken' };
  let productionSignals = {
    usage: { state: usageSignal.state },
    consumers: Object.fromEntries(consumerEntries),
    revalidation: { pending },
    storage: storageSignal,
  };
  let consumerRows = consumerEntries;
  while (Buffer.byteLength(JSON.stringify(productionSignals), 'utf8') > PRODUCTION_SIGNALS_MAX_BYTES) {
    let trimmed = false;
    for (let index = 0; index < consumerRows.length; index += 1) {
      const [profile, entry] = consumerRows[index];
      if (entry.rows.length === 0) continue;
      consumerRows = consumerRows.map((pair, position) => position === index
        ? [profile, { ...entry, rows: entry.rows.slice(0, -1) }]
        : pair);
      trimmed = true;
      break;
    }
    if (!trimmed) break;
    productionSignals = { ...productionSignals, consumers: Object.fromEntries(consumerRows) };
  }
  return {
    signals: {
      usage: { state: usageSignal.state, issues: [...usageSignal.issues] },
      consumers: consumerSignalSummary(stable),
      revalidation: { pending },
    },
    productionSignals,
  };
}

/**
 * Compose the ordered review: blocking stable-plugin actions first, then the
 * cheapest compatible recovery, then new experience-backed work, and finally an
 * explicit no-action result. The returned document is lossless JSON and bounded.
 */
export function composeSelfEvolutionReview({
  stable,
  experience = null,
  versions = {},
  usage = null,
  usageStatus = null,
  storage = null,
} = {}) {
  const actions = [];
  // Insertion order is kept outside the action rows so experience candidates
  // stay in planner order without leaking a bookkeeping field into the output.
  const sequence = new Map();
  const push = (action) => {
    if (!action || typeof action !== 'object') return;
    const key = String(action.action) + '\u0000' + String(action.recordId ?? '') + '\u0000' + String(action.problemKey ?? '')
      + '\u0000' + String(action.profile ?? '') + '\u0000' + String(action.code ?? '');
    if (actions.some((row) => row.key === key)) return;
    const row = { ...action, key };
    actions.push(row);
    sequence.set(row, actions.length - 1);
  };
  for (const action of Array.isArray(stable?.nextActions) ? stable.nextActions : []) push(action);
  const stableUnavailable = !stable || stable.status === 'unavailable';
  if (stableUnavailable) {
    push({
      action: REVIEW_ACTIONS.OPERATOR,
      why: 'The stable-plugin review could not run; treat the audit as incomplete and read the error evidence before acting.',
    });
  }
  // The projection supplement is an operator hint, not a broken stable record:
  // it must not turn an otherwise clean review into "blocking", and it must not
  // fabricate a blockedBy reference on an unrelated experience candidate. It
  // keeps its operator-action kind and its place in the ordered action list.
  const blocking = actions.filter((action) =>
    !(typeof action?.code === 'string' && action.code.startsWith(USAGE_PROJECTION_ACTION_PREFIX))
    && (BLOCKING_ACTIONS.has(action.action) || action.action === REVIEW_ACTIONS.REVALIDATE || action.action === REVIEW_ACTIONS.REPAIR));
  const experienceAvailable = experience !== null && experience !== undefined && experience.available !== false;
  const blockedBy = blocking.length > 0
    ? blocking.slice(0, 3).map((row) => row.recordId ?? row.problemKey ?? row.action)
    : null;
  let hiddenExperienceCandidates = 0;
  if (experience?.selected) {
    // The first visible candidate is the planner's selected target; distinct
    // follow-up candidate keys from the same plan keep their planner order up
    // to the bounded window. Duplicates never consume a slot.
    const visible = [experience.selected];
    const seenProblemKeys = new Set([experience.selected.problemKey]);
    for (const candidate of Array.isArray(experience.candidates) ? experience.candidates : []) {
      if (!candidate || typeof candidate !== 'object') continue;
      if (seenProblemKeys.has(candidate.problemKey)) continue;
      seenProblemKeys.add(candidate.problemKey);
      if (visible.length < MAX_EXPERIENCE_ACTIONS) visible.push(candidate);
      else hiddenExperienceCandidates += 1;
    }
    for (const candidate of visible) {
      // The planner's form is part of the action, not prose: a consumer that
      // starts an experiment from this review must not silently fall back to a
      // new tool when the evidence calls for changing the existing result path.
      const form = candidate.improvement === 'tool' || candidate.improvement === 'context-policy' ? candidate.improvement : null;
      const recoveryTools = form === 'context-policy' && Array.isArray(candidate.baselinePath?.recoveryTools)
        ? candidate.baselinePath.recoveryTools.slice(0, 3).map((tool) => boundedText(tool, 80)).filter(Boolean)
        : [];
      // A tool scope can carry several losses; the action names each one's own
      // cost so a capability that already solved one kind is not read as solving
      // the other. Bounded and copied from the planner, never recomputed here.
      const lossKinds = Array.isArray(candidate.loss?.breakdown)
        ? candidate.loss.breakdown.slice(0, 3).map((row) => ({
          kind: boundedText(row.kind, 80),
          occurrences: Number.isInteger(row.occurrences) ? row.occurrences : 0,
          recoveryCalls: Number.isInteger(row.recoveryCalls) ? row.recoveryCalls : 0,
          recoveryTools: (Array.isArray(row.recoveryTools) ? row.recoveryTools : [])
            .slice(0, 3).map((tool) => boundedText(tool, 80)).filter(Boolean),
        }))
        : [];
      const occurrences = Number.isInteger(candidate.occurrences) ? candidate.occurrences : 0;
      push({
        action: REVIEW_ACTIONS.EXPERIENCE,
        problemKey: candidate.problemKey,
        why: occurrences + ' recorded occurrence(s); expected: ' + boundedText(candidate.expectedImprovement, 160),
        requiresNewHypothesis: candidate.requiresNewHypothesis === true,
        ...(form ? { improvement: form } : {}),
        ...(form && candidate.verificationKind ? { verificationKind: boundedText(candidate.verificationKind, 40) } : {}),
        ...(recoveryTools.length > 0 ? { baselineRecoveryTools: recoveryTools } : {}),
        ...(lossKinds.length > 0 ? { lossKinds } : {}),
        ...(candidate.mixedOrigin === true ? { mixedOrigin: true } : {}),
        ...(blockedBy ? { blockedBy: [...blockedBy] } : {}),
      });
    }
  }
  const orderedActions = actions.sort((left, right) => {
    const leftPriority = actionPriority(left);
    const rightPriority = actionPriority(right);
    if (leftPriority !== rightPriority) return leftPriority - rightPriority;
    // Experience candidates share one priority; keep the planner's candidate
    // order instead of re-sorting them by problemKey.
    if (left.action === REVIEW_ACTIONS.EXPERIENCE && right.action === REVIEW_ACTIONS.EXPERIENCE) {
      return (sequence.get(left) ?? 0) - (sequence.get(right) ?? 0);
    }
    const leftId = String(left.recordId ?? left.problemKey ?? '');
    const rightId = String(right.recordId ?? right.problemKey ?? '');
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
  const boundedActions = orderedActions.slice(0, SELF_EVOLUTION_REVIEW_LIMITS.maxActions).map(({ key, ...action }) => action);
  // The composition layer can be the first place the action list overflows:
  // stable actions are already bounded upstream, but merging them with the
  // experience candidate (and the unavailable notice) can exceed the cap. Count
  // only what this layer dropped (including experience candidates beyond the
  // visible window that never became actions); upstream stable drops stay under
  // stable.
  const nextActionsDropped = Math.max(0, orderedActions.length - boundedActions.length)
    + hiddenExperienceCandidates;
  const primary = boundedActions[0]?.action ?? REVIEW_ACTIONS.NONE;
  const { signals, productionSignals } = composeProductionSignals({ stable, usage, usageStatus, storage });
  return {
    kind: primary === REVIEW_ACTIONS.NONE ? 'no-action' : primary,
    primary,
    hasBlockingStableIssue: blocking.length > 0,
    nextActions: boundedActions,
    nextActionsDropped,
    signals,
    productionSignals,
    stable: stable ? {
      status: stable.status ?? 'unknown',
      summary: stable.summary ?? null,
      valueSummary: stable.valueSummary ?? null,
      retirementCandidates: Array.isArray(stable.retirementCandidates) ? stable.retirementCandidates.length : 0,
      nextActions: Array.isArray(stable.nextActions) ? stable.nextActions.length : 0,
      nextActionsDropped: Number.isInteger(stable.nextActionsDropped) ? stable.nextActionsDropped : 0,
      consumerRowsTruncated: Array.isArray(stable.consumerRowsTruncated)
        ? stable.consumerRowsTruncated.slice(0, SHARED_CONSUMER_PROFILES.length) : [],
    } : null,
    experience: experience ? {
      available: experienceAvailable,
      selected: experience.selected
        ? {
          problemKey: experience.selected.problemKey,
          occurrences: experience.selected.occurrences,
          requiresNewHypothesis: experience.selected.requiresNewHypothesis === true,
          provenIneffective: Array.isArray(experience.selected.provenIneffective) ? experience.selected.provenIneffective.length : 0,
        }
        : null,
      none: experience.none ?? null,
      candidateCount: Array.isArray(experience.candidates) ? experience.candidates.length : 0,
      errors: Array.isArray(experience.errors) ? experience.errors.slice(0, 3) : [],
    } : null,
    versions: reviewApplicability(versions),
    applicabilityVerified: reviewApplicabilityKnown(reviewApplicability(versions)),
    incomplete: stableUnavailable || (experience !== null && experience !== undefined && experience.available === false)
      || nextActionsDropped > 0
      || (Number.isInteger(stable?.nextActionsDropped) && stable.nextActionsDropped > 0)
      || stable?.truncated === true
      // A consumer with more activation rows than the review reads can hide a
      // problem in the unread tail; the doctor's promotion.sharing check reads
      // every row, while this review must stay explicitly incomplete.
      || (Array.isArray(stable?.consumerRowsTruncated) && stable.consumerRowsTruncated.length > 0)
      // A bounded discovery window that withheld older facts is not a complete
      // review, even when every row we did read looked conclusive.
      || experience?.sources?.truncated === true,
    readOnly: true,
  };
}
