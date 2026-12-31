/**
 * On-demand experience recall for the explicit evolution path.
 *
 * Daily operation already accumulates durable experience with no model in the
 * loop: `ctx.on("agent/error")` / `ctx.on("tools/result")` record failures into
 * the domain observation store, the authenticated event bridge replays every
 * proposal/trial/measure/promotion fact into `evolution memory`, and
 * `dockyard-domain/knowledge.js` folds those facts into bounded canonical
 * knowledge rows (`state`, `lastOutcome`, `effectStats`, `trend`, evidence).
 *
 * What was missing is consumption: a new proposal started from zero every time,
 * so the same target could be proposed and trialled again after it had already
 * been resolved or had already failed. This module is the bounded, model-free
 * read side. It is called only by the explicit proposal action
 * (`evolution_propose`, and `evolution_history` with a query); the autonomous
 * observer reaches the same entry point when it files a proposal, so there is
 * no timer, poll loop, or background model turn that reads history by itself.
 *
 * Every limit is explicit and enforced here, not by the caller:
 *   - `maxConsidered` bounds how much history is projected and text-matched by
 *     the ordinary scan. An exact `knowledgeKey` hit is also honoured outside
 *     that window, and such a row is still projected and matched like any
 *     other, so `maxConsidered` is not a hard bound on the work done. A row the
 *     window skipped makes the result `truncated`, because a window that
 *     withheld history must not read as a complete answer,
 *   - `maxRecords` bounds what one source contributes after matching. An exact
 *     key replay is ordered ahead of ordinary text matches, so it is reserved a
 *     slot inside that cap; the cap itself still applies, and an exact replay
 *     beyond `maxRecords` is truncated like any other record,
 *   - `maxEntries` bounds each returned group,
 *   - `maxText` / `maxEvidenceRefs` bound each field and its provenance.
 *
 * The records a source hands to `finalizeExperienceRecall` are read back
 * through the known projection fields and clamped to the declared bounds, so a
 * third-party `domainStorage.recall()` cannot widen the six content fields,
 * `state`, `lastOutcome`, the counts, the dates, the evidence refs, the bounded
 * recovery status/tool or the bounded metric projection, cannot keep an
 * undeclared field, and cannot contribute more than `maxRecords` distinct
 * facts. `source` and a string `key` are the exception: both identity
 * fields are carried through unchanged, so their size is bounded by the source
 * that supplied them, not by this module. A source's `error` is free text from
 * that source too, so it crosses the safe-error boundary before it reaches
 * `unavailable`: only a redacted, 64-character summary survives there, and the
 * classified `errorCode` / `errorCategory` / `errorDigest` are reported
 * separately in `sourceErrors`, so two different failures stay distinguishable
 * after redaction. The two collectors here already emit
 * that exact shape, so their output is unchanged by the rebuild.
 *
 * Ranking uses one score, `scoreOf(record, coverage)`: a bounded relevance-and-
 * evidence-quality value built from the four `SCORE_WEIGHTS` terms (match
 * coverage, recorded success, measured fitness, evidence magnitude). Its
 * maximum is the sum of those weights (0.95), not 1. The score is a pure
 * function of the record and its match coverage — it reads no clock and no
 * other record — and the same value is used for the per-source `maxRecords`
 * retention and for the final ordering, so a source's retained set is exactly
 * its own top-`maxRecords` under the comparator the final answer uses. Recency
 * is not a score term: it only orders records that are otherwise equal
 * (`lastSeen` descending).
 *
 * The result is advisory. It never blocks a proposal, never grants promotion
 * authority, and never manufactures a decision the recorded evidence does not
 * support: `advice` only restates what the bounded records already show. The
 * read is read-only in the other direction too: `finalizeExperienceRecall`
 * never writes to the records a source handed over — it rebuilds copies.
 *
 * Two records collapse into one fact only when their group, their normalised
 * six-field description, their whole recorded outcome/measurement set
 * (`lastOutcome`, `occurrences`, `regressionCount`, `successCount`,
 * `failureCount`, `successRate`, `fitnessMean`) and their bounded recovery
 * evidence (`recoveryStatus`, `recoveryTool`, `metrics`) all agree. `duplicate`
 * describes one exact `knowledgeKey` replay: `occurrences` is the highest
 * recorded count among the snapshots of that key, never their sum, while
 * `firstSeen` is the earliest and `lastSeen` / `state` / `outcome` come from
 * the newest snapshot. `truncated` covers every reason history was withheld —
 * the returned groups being smaller than the distinct set, any source dropping
 * a candidate (`sources[].dropped`) before it reached the final stage, and a
 * source's own window (`sources[].truncated`, including the `maxConsidered`
 * scan window and the outer `shared-experience.recall()` SQL window).
 */
import { canonicalKnowledgeKey, normalizeVerifiedApplicability, normalizeVerifiedLossKinds } from "./dockyard-domain/knowledge.js";
import { canonicalProblemKey } from "./experience-plan.js";
// `error-boundary.js` owns the credential and error boundary shared with the
// kernel. A failing source reports its own error text and
// `finalizeExperienceRecall` is also called directly with third-party
// `domainStorage.recall()` output, so the text has to cross the same boundary
// here rather than at one caller. Importing the boundary instead of the
// orchestrator keeps this module (and the lightweight experience entry) out of
// the kernel module graph.
import { safeErrorDto } from "./error-boundary.js";

/** Frozen output contract: the whole recall must fit a bounded context window. */
export const EXPERIENCE_RECALL_LIMITS = Object.freeze({
  maxEntries: 3,
  maxRecords: 12,
  maxText: 160,
  maxEvidenceRefs: 2,
  maxConsidered: 2000,
  maxAdvice: 3,
  maxTokens: 48,
  maxRefLength: 96,
});

/**
 * A record is relevant when it is the exact recorded identity, when it carries
 * every token of the requested subject (target), or when it shares at least
 * `MIN_OVERLAP` tokens with most of the query. The subject rule is what keeps a
 * generic shared token such as `plugin` or `component` from matching an
 * unrelated target.
 */
const MIN_OVERLAP = 2;
const MIN_COVERAGE = 0.5;
const SUBJECT_COVERAGE = 0.9;

/** Chinese text is not token-separated by punctuation, so keep CJK ranges. */
const TOKEN_SPLIT = /[^a-z0-9\u3400-\u9fff]+/u;

function text(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try { return JSON.stringify(value) ?? ""; } catch { return String(value); }
}

function bounded(value, limit = EXPERIENCE_RECALL_LIMITS.maxText) {
  const normalized = text(value).trim();
  return normalized.length <= limit ? normalized : normalized.slice(0, Math.max(0, limit - 1)) + "…";
}

/**
 * The safe-error DTO for one failing source, always computed here from the text
 * the source supplied. A source object is data — it reaches this module as a
 * plain object from a third-party `domainStorage.recall()` — so any
 * `errorDetail` field it carries is forgeable and is deliberately not read. The
 * one DTO computed over an *original* message (not over the redacted summary)
 * is made by the orchestrator inside its own catch and appended to
 * `sourceErrors` there, never injected through the source.
 */
function errorDetailOf(entry) {
  return safeErrorDto(text(entry.error), "recall");
}

function tokens(value, limit = EXPERIENCE_RECALL_LIMITS.maxTokens) {
  const found = new Set();
  const visit = (entry) => {
    if (Array.isArray(entry)) { for (const item of entry) visit(item); return; }
    if (entry === undefined || entry === null) return;
    for (const token of text(entry).normalize("NFKC").toLowerCase().split(TOKEN_SPLIT)) {
      if (token.length > 1 && found.size < limit * 4) found.add(token);
    }
  };
  visit(value);
  return [...found].slice(0, limit);
}

function integer(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function finite(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function clamp01(value) { return Math.min(1, Math.max(0, value)); }

function epoch(value) {
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function isoOrNull(value) {
  const parsed = epoch(value);
  return parsed > 0 ? new Date(parsed).toISOString() : null;
}

function limitsOf(options = {}) {
  const limits = options.limits && typeof options.limits === "object" ? options.limits : options;
  const pick = (key) => {
    const value = Number(limits?.[key]);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : EXPERIENCE_RECALL_LIMITS[key];
  };
  return {
    maxEntries: Math.min(EXPERIENCE_RECALL_LIMITS.maxEntries, pick("maxEntries")),
    maxRecords: Math.min(EXPERIENCE_RECALL_LIMITS.maxRecords, pick("maxRecords")),
    maxText: Math.min(EXPERIENCE_RECALL_LIMITS.maxText, pick("maxText")),
    maxEvidenceRefs: Math.min(EXPERIENCE_RECALL_LIMITS.maxEvidenceRefs, pick("maxEvidenceRefs")),
    maxConsidered: Math.min(EXPERIENCE_RECALL_LIMITS.maxConsidered, pick("maxConsidered")),
    maxAdvice: EXPERIENCE_RECALL_LIMITS.maxAdvice,
  };
}

/**
 * A stable semantic query for one evolution request. `knowledgeKey` is built
 * the same way the proposal fact was folded into canonical knowledge, so an
 * exact replay of an already-recorded problem is detected by identity rather
 * than by fuzzy text overlap.
 */
export function buildExperienceQuery(input = {}) {
  const source = input && typeof input === "object" ? input : { problem: input };
  const problem = text(source.problem ?? source.why ?? source.reason ?? source.goal ?? source.message ?? source.query);
  const target = text(source.target ?? source.componentId ?? source.capabilityId ?? source.affectedComponent ?? source.scope);
  const strategy = source.strategy ?? source.candidateStrategy ?? source.solution ?? source.approach;
  const failureMode = text(source.failureMode ?? source.failurePattern ?? source.errorCode ?? source.signature);
  const rootCause = text(source.rootCause ?? source.rootCauseHypothesis ?? source.cause);
  const impactScope = Array.isArray(source.impactScope) ? source.impactScope : [];
  const successMetrics = Array.isArray(source.successMetrics) ? source.successMetrics : [];
  // The bridge records a proposal as `{ problem: target, capabilityId: target }`,
  // so the query must use the target as the problem subject to hit that key.
  const subject = target || problem;
  return {
    problem: bounded(problem),
    target: bounded(target),
    tokens: tokens([problem, target, impactScope, successMetrics, strategy, failureMode, rootCause]),
    subjectTokens: tokens(subject, 8),
    knowledgeKey: subject ? canonicalKnowledgeKey({ problem: subject, target: subject, capabilityId: subject }) : null,
  };
}

function evidenceRefs(entry, limit) {
  const collected = [];
  const push = (value) => {
    const next = bounded(value, EXPERIENCE_RECALL_LIMITS.maxRefLength);
    if (next && !collected.includes(next)) collected.push(next);
  };
  for (const ref of Array.isArray(entry?.sourceRefs) ? entry.sourceRefs : []) push(ref);
  for (const id of Array.isArray(entry?.eventIds) ? entry.eventIds : []) push(id);
  for (const item of Array.isArray(entry?.recentEvidence) ? entry.recentEvidence : []) {
    if (item && typeof item === "object") push(`${item.source ?? "event"}:${item.id ?? "?"}@${item.at ?? "?"}`);
    else push(item);
  }
  return collected.slice(0, limit);
}

function baseRecord(source) {
  return {
    source,
    key: null,
    problem: "",
    scope: "",
    issueType: "",
    strategy: "",
    failureMode: "",
    rootCause: "",
    recoveryStatus: "",
    recoveryTool: "",
    state: "",
    lastOutcome: "",
    decision: "",
    successCount: 0,
    failureCount: 0,
    successRate: null,
    fitnessMean: null,
    regressionCount: 0,
    occurrences: 1,
    firstSeen: null,
    lastSeen: null,
    evidenceRefs: [],
    prevention: "",
  };
}

/** Project one canonical knowledge row into a bounded experience record. */
// A canonical conclusion row keeps immutable failure counters even when a later
// neutral verdict overwrites `lastStatus` (knowledge.js merges counters
// monotonically but takes the newest status). Consumers must not read that
// overwritten status as the authoritative verdict: a measured no-benefit or
// regression stays proven until new evidence under a different hypothesis
// supersedes it. Only experiment-conclusion rows use this projection; ordinary
// failure facts keep their stored status unchanged.
const NEUTRAL_CONCLUSION_STATUSES = new Set(["", "insufficient-evidence", "reverted-unconfirmed"]);
const SUBSTANTIVE_CONCLUSION_DECISIONS = new Set(["adopted", "no-benefit", "regression"]);
export function effectiveConclusionDecision(entry) {
  const status = typeof entry?.lastStatus === "string" ? entry.lastStatus : "";
  if (!NEUTRAL_CONCLUSION_STATUSES.has(status)) return status;
  // Additive decisive-verdict fields (new conclusion rows): a neutral write
  // must not erase the substantive verdict or let an older verdict revive.
  const substantive = typeof entry?.substantiveDecision === "string"
    && SUBSTANTIVE_CONCLUSION_DECISIONS.has(entry.substantiveDecision)
    && Number.isFinite(Date.parse(String(entry?.substantiveAt ?? "")))
    ? entry.substantiveDecision : null;
  if (substantive !== null) return substantive;
  // Legacy rows without the additive fields keep the historical fallback.
  // Counters are cumulative and cannot by themselves order two conclusions. A
  // later `adopted` verdict sets the canonical state to KNOWN; a later neutral
  // fact keeps that state. Restoring a negative from older counters would then
  // resurrect a verdict the owner has already superseded by adoption.
  if (entry?.state === "KNOWN" || entry?.lastOutcome === "success") return status;
  if (entry?.state === "REGRESSED" || integer(entry?.regressionCount) > 0
    || integer(entry?.effectStats?.regressionCount) > 0) return "regression";
  if (integer(entry?.effectStats?.failureCount) > 0 || integer(entry?.failureCount) > 0) return "no-benefit";
  return status;
}

/** Effective time of a substantive conclusion verdict. The persisted decisive
 * timestamp survives recentEvidence eviction and neutral lastSeen updates on
 * the same canonical row; legacy rows fall back to matching recent evidence. */
export function conclusionEffectiveAt(entry, decision = effectiveConclusionDecision(entry)) {
  if (!SUBSTANTIVE_CONCLUSION_DECISIONS.has(decision)) return null;
  if (entry?.substantiveDecision === decision) {
    const decisiveAt = Date.parse(String(entry?.substantiveAt ?? ""));
    if (Number.isFinite(decisiveAt) && decisiveAt > 0) return new Date(decisiveAt).toISOString();
  }
  const accepted = decision === "adopted"
    ? new Set(["adopted"])
    : new Set(["no-benefit", "regression"]);
  let latest = 0;
  const evidence = Array.isArray(entry?.recentEvidence) ? entry.recentEvidence : [];
  for (const item of evidence) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (!accepted.has(item.status)) continue;
    const at = Date.parse(String(item.at ?? ""));
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  if (latest > 0) return new Date(latest).toISOString();
  const fallback = Date.parse(String(entry?.lastSeen ?? ""));
  return Number.isFinite(fallback) && fallback > 0 ? new Date(fallback).toISOString() : null;
}

export function knowledgeExperienceRecord(entry, limits = EXPERIENCE_RECALL_LIMITS) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const dims = entry.dimensions && typeof entry.dimensions === "object" ? entry.dimensions : {};
  const effects = entry.effectStats && typeof entry.effectStats === "object" ? entry.effectStats : {};
  const successCount = integer(effects.successCount ?? entry.successCount);
  const failureCount = integer(effects.failureCount ?? entry.failureCount);
  const record = baseRecord("knowledge");
  record.key = typeof entry.knowledgeKey === "string" && entry.knowledgeKey ? entry.knowledgeKey : null;
  record.problem = bounded(entry.semanticFact ?? dims.semanticFact ?? "", limits.maxText);
  record.scope = bounded(dims.scope ?? entry.scope ?? "", limits.maxText);
  record.issueType = bounded(dims.issueType ?? entry.issueType ?? "", limits.maxText);
  record.strategy = bounded(dims.strategy ?? entry.strategy ?? "", limits.maxText);
  record.failureMode = bounded(dims.failureMode ?? entry.failureMode ?? "", limits.maxText);
  record.rootCause = bounded(dims.rootCause ?? entry.rootCause ?? "", limits.maxText);
  // A non-error degradation carries how the workflow recovered. Only the
  // bounded status/reason are projected; the recovery object itself may hold
  // arbitrary caller data.
  const recovery = entry.recovery && typeof entry.recovery === "object" && !Array.isArray(entry.recovery) ? entry.recovery : null;
  record.recoveryStatus = bounded(recovery?.status ?? "", 40);
  record.recoveryTool = bounded(recovery?.reason ?? "", 120);
  record.state = bounded(entry.state ?? "", 40);
  record.lastOutcome = bounded(entry.lastOutcome ?? "", 40);
  record.decision = record.issueType === "experiment-conclusion"
    ? bounded(effectiveConclusionDecision(entry), 40)
    : bounded(entry.lastStatus ?? "", 40);
  if (record.issueType === "experiment-conclusion") {
    const effectiveAt = conclusionEffectiveAt(entry, record.decision);
    if (effectiveAt) record.effectiveAt = effectiveAt;
  }
  // Cross-instance tool recovery identity: a tool failure row projects its
  // latest committed failure event (and the row's commit revision), while a
  // guarded tool recovery projects the exact failure fact it resolves. Legacy
  // records keep their historical shape and time-only resolution rule.
  if (record.issueType === "tool failure") {
    const eventIds = Array.isArray(entry.eventIds) ? entry.eventIds : [];
    const latest = eventIds.at(-1);
    if (typeof latest === "string" && /^[a-f0-9]{64}$/.test(latest)) record.latestEventId = latest;
    const order = integer(entry.commitOrder);
    if (order > 0) record.commitOrder = order;
  } else if (record.issueType === "tool recovery"
    && entry.recovery && typeof entry.recovery === "object"
    && entry.recovery.status === "resolved-failure"
    && typeof entry.recovery.point === "string"
    && /^[a-f0-9]{64}$/.test(entry.recovery.point)) {
    record.resolvedFailureId = entry.recovery.point;
  } else if (record.issueType === "tool outcome"
    && typeof entry.failureId === "string"
    && /^[a-f0-9]{64}$/.test(entry.failureId)) {
    record.failureId = entry.failureId;
  }
  record.successCount = successCount;
  record.failureCount = failureCount;
  record.successRate = finite(effects.successRate ?? entry.successRate);
  record.fitnessMean = finite(entry.fitnessMean ?? effects.fitnessMean);
  record.regressionCount = integer(entry.regressionCount ?? effects.regressionCount);
  record.occurrences = Math.max(integer(entry.occurrenceCount ?? entry.count), successCount + failureCount, 1);
  // Bounded numeric metric stats (sum/count/last) the planner uses for a real
  // denominator. Only the accumulator scalars are projected, never the whole
  // stored object, and the count is capped.
  record.metrics = projectedMetrics(entry.effectStats?.metrics);
  // Bounded success-verification scope. Only rows that actually carried the
  // field grow these keys; legacy rows keep their exact projection.
  const verifiedLossKinds = normalizeVerifiedLossKinds(entry.verifiedLossKinds);
  if (verifiedLossKinds) record.verifiedLossKinds = verifiedLossKinds;
  if (Array.isArray(entry.verifiedLossScopes)) {
    const scopes = [];
    for (const scope of entry.verifiedLossScopes) {
      if (!scope || typeof scope !== "object" || Array.isArray(scope)) continue;
      const kinds = normalizeVerifiedLossKinds(scope.kinds);
      if (!kinds) continue;
      const applicability = normalizeVerifiedApplicability(scope.applicability);
      const at = isoOrNull(scope.at);
      scopes.push({ kinds, ...(applicability ? { applicability } : {}), ...(at ? { at } : {}) });
      if (scopes.length >= 8) break;
    }
    if (scopes.length > 0) record.verifiedLossScopes = scopes;
  }
  const applicability = normalizeVerifiedApplicability(entry.applicability);
  if (applicability) record.applicability = applicability;
  record.firstSeen = isoOrNull(entry.firstSeen);
  record.lastSeen = isoOrNull(entry.lastSeen ?? entry.updatedAt);
  record.evidenceRefs = evidenceRefs(entry, limits.maxEvidenceRefs);
  const signal = record.key || record.problem || record.scope || record.strategy || record.failureMode || record.rootCause;
  return signal ? record : null;
}

// A task-coupled conclusion projects up to eight bounded session deltas,
// matching the write-side CONCLUSION_METRICS_LIMIT (the probe path projects
// two), so the read window must cover all of them.
const MAX_PROJECTED_METRICS = 8;
const MAX_PROJECTED_METRIC_KEY = 64;
function isPlainRecord(value) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch { return false; }
}
function ownMetricValue(stat, field, normalize) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(stat, field);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return null;
    return normalize(descriptor.value);
  } catch { return null; }
}
function ownMetricEntries(value) {
  let keys;
  try { keys = Object.keys(value); } catch { return []; }
  // Sort before the cap so an object with more metrics than the projection
  // keeps the same deterministic subset regardless of key insertion order.
  const entries = [];
  for (const key of keys.sort().slice(0, MAX_PROJECTED_METRICS)) {
    let descriptor;
    try { descriptor = Object.getOwnPropertyDescriptor(value, key); } catch { continue; }
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value")) continue;
    entries.push([key, descriptor.value]);
  }
  return entries;
}
function projectedMetrics(value) {
  if (!isPlainRecord(value)) return {};
  const entries = [];
  for (const [rawKey, stat] of ownMetricEntries(value)) {
    if (!isPlainRecord(stat)) continue;
    const key = bounded(rawKey, MAX_PROJECTED_METRIC_KEY);
    if (!key) continue;
    const sum = ownMetricValue(stat, "sum", finite);
    const count = ownMetricValue(stat, "count", integer);
    const last = ownMetricValue(stat, "last", finite);
    if (sum === null && count === null && last === null) continue;
    // The metric name is payload data and may be an own `__proto__`; only
    // Object.fromEntries defines it as an own property instead of reaching the
    // prototype setter (invariant 12).
    entries.push([key, { ...(sum === null ? {} : { sum }), ...(count === null ? {} : { count }), ...(last === null ? {} : { last }) }]);
  }
  return Object.fromEntries(entries.slice(0, MAX_PROJECTED_METRICS));
}

/**
 * Project one durable failure-memory entry. The local memory records *why* an
 * autonomous experiment was not repeated (`problem`, `result.category`,
 * `prevention`), which is exactly the negative evidence a new proposal needs.
 */
export function failureMemoryExperienceRecord(entry, limits = EXPERIENCE_RECALL_LIMITS) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const result = entry.result && typeof entry.result === "object" ? entry.result : { state: entry.result };
  const experiment = entry.experiment && typeof entry.experiment === "object" ? entry.experiment : {};
  const resolved = entry.status === "resolved";
  const record = baseRecord("failure-memory");
  record.key = typeof entry.signature === "string" && entry.signature ? entry.signature : null;
  record.problem = bounded(entry.problem === "unknown" ? "" : entry.problem, limits.maxText);
  // `patternKey` is an internal telemetry hash (sha256 of the observed failure
  // signature), not a problem identity. Using it as the scope made planning
  // emit 64-hex pseudo-problems that crowded real candidates out of the bounded
  // top-N. The declared target is the identity; older fixtures store a readable
  // pattern key, which is still a better identity than the free-text problem.
  // `contentIdentity()` canonicalizes the scope before grouping, so raw and
  // normalized spellings describe one fact here and in the planner.
  const readablePattern = typeof experiment.patternKey === "string"
    && !/^[a-f0-9]{64}$/.test(experiment.patternKey) ? experiment.patternKey : null;
  record.scope = bounded(experiment.target ?? readablePattern ?? entry.problem ?? "", limits.maxText);
  // A failure-memory entry records why an approach must not be repeated, not a
  // reusable strategy: classifying it as a candidate would invent authority
  // the entry never carried.
  record.strategy = "";
  record.failureMode = bounded(result.category ?? result.state ?? "", limits.maxText);
  record.rootCause = bounded(result.rootCauseHypothesis ?? "", limits.maxText);
  record.prevention = bounded(entry.prevention === "unknown" ? "" : entry.prevention, limits.maxText);
  record.state = resolved ? "RESOLVED" : "ACTIVE";
  record.lastOutcome = resolved ? "success" : "failure";
  record.decision = resolved ? "" : "failed";
  record.successCount = resolved ? 1 : 0;
  record.failureCount = resolved ? 0 : Math.max(1, integer(entry.count));
  record.successRate = resolved ? 1 : 0;
  record.occurrences = Math.max(1, integer(entry.count));
  record.firstSeen = isoOrNull(entry.firstSeenAt);
  record.lastSeen = isoOrNull(entry.lastSeenAt ?? entry.firstSeenAt);
  record.evidenceRefs = [];
  const signal = record.problem || record.scope || record.failureMode || record.prevention;
  return signal ? record : null;
}

function matchOf(record, query) {
  const exact = Boolean(query.knowledgeKey && record.key === query.knowledgeKey);
  const recordTokens = tokens([record.problem, record.scope, record.strategy, record.failureMode, record.rootCause, record.prevention]);
  const wanted = new Set(recordTokens);
  let overlap = 0;
  for (const token of query.tokens) if (wanted.has(token)) overlap += 1;
  const overlapCoverage = query.tokens.length === 0 || recordTokens.length === 0
    ? 0
    : clamp01(overlap / Math.min(query.tokens.length, recordTokens.length));
  const subjectHit = query.subjectTokens.length > 0 && query.subjectTokens.every((token) => wanted.has(token));
  const matched = exact || subjectHit || (overlap >= MIN_OVERLAP && overlapCoverage >= MIN_COVERAGE);
  const coverage = exact ? 1 : subjectHit ? Math.max(overlapCoverage, SUBJECT_COVERAGE) : overlapCoverage;
  return { matched, coverage, exact, subjectHit };
}

/** The four quality terms of the recall score; their sum (0.95) is its maximum. */
const SCORE_WEIGHTS = Object.freeze({ coverage: 0.40, success: 0.25, fitness: 0.20, evidence: 0.10 });

function successOf(record) {
  if (record.successRate !== null) return clamp01(record.successRate);
  if (record.successCount > 0 && record.failureCount === 0) return 1;
  if (record.successCount === 0 && record.failureCount > 0) return 0;
  return 0.5;
}

/**
 * Pure relevance-and-evidence score of one record and its match coverage. It
 * reads nothing outside the record, so a record scores the same whether it is
 * finalized alone or merged with newer sources; recency is a comparator
 * tie-break, never a score term.
 */
function scoreOf(record, coverage) {
  const evidence = clamp01(record.occurrences / 3);
  const fitness = record.fitnessMean === null ? 0.5 : clamp01(record.fitnessMean);
  const raw = SCORE_WEIGHTS.coverage * coverage
    + SCORE_WEIGHTS.success * successOf(record)
    + SCORE_WEIGHTS.fitness * fitness
    + SCORE_WEIGHTS.evidence * evidence;
  return Math.round(clamp01(raw) * 10_000) / 10_000;
}

/**
 * The six bounded fields that describe the fact a record carries. Two records
 * from different sources describe the same fact only when all six agree, so
 * this is what content dedupe compares.
 */
const CONTENT_FIELDS = Object.freeze(["problem", "scope", "strategy", "failureMode", "rootCause", "prevention"]);
/** NUL (`\u0000`), used only as a delimiter inside the three identities below. */
const IDENTITY_SEPARATOR = "\u0000";

/**
 * Locale-independent total order over one record. `localeCompare` orders
 * strings by the runtime's default locale, so it cannot be the tie-break of a
 * deterministic ranking; this is compared with plain `<` / `>` on code units.
 *
 * The key encodes every field the recall reports — the six content fields, the
 * key, the match `coverage`, the source name, the outcome/measurement set, both
 * dates, the bounded evidence refs and the bounded recovery evidence — each
 * length-prefixed in a fixed order.
 * Two records that differ anywhere in the reported output therefore never
 * compare equal, so no ordering decision can fall back to the order the sources
 * were merged in. `score` and `exact` are deliberately absent: the comparator
 * resolves both before it ever consults this key, so neither can reach it as a
 * tie. The source name is part of the key, so two otherwise identical records
 * still have a fixed order. The report now carries `issueType`, so it takes part
 * as the last tie-break: it sits at the end so that records differing in any
 * term above keep exactly the order they had before it was added, and only a
 * tie that would otherwise fall back to merge order is decided by it.
 */
function lengthPrefixed(value) {
  const string = text(value);
  return `${string.length}${IDENTITY_SEPARATOR}${string}`;
}

/**
 * Deterministic identity of the bounded metric projection. Key order in the
 * source object is not part of the fact; keys are sorted so two snapshots
 * with the same values in a different order collapse. An absent or empty
 * metric set has the empty identity, matching records that never carried one.
 */
function metricsIdentity(value) {
  if (!isPlainRecord(value)) return "";
  const keys = Object.keys(value).sort();
  if (keys.length === 0) return "";
  return JSON.stringify(keys.map((key) => {
    const stat = isPlainRecord(value[key]) ? value[key] : {};
    return [
      key,
      Object.hasOwn(stat, "sum") ? stat.sum : null,
      Object.hasOwn(stat, "count") ? stat.count : null,
      Object.hasOwn(stat, "last") ? stat.last : null,
    ];
  }));
}

/** Deterministic identity of the bounded verification scope fields. */
function verificationIdentity(record) {
  const kinds = Array.isArray(record.verifiedLossKinds) ? record.verifiedLossKinds : [];
  const scopes = Array.isArray(record.verifiedLossScopes) ? record.verifiedLossScopes : [];
  const applicability = isPlainRecord(record.applicability) ? record.applicability : null;
  if (kinds.length === 0 && scopes.length === 0 && applicability === null) return "";
  return JSON.stringify({ kinds, scopes, applicability });
}

function orderingKey(record) {
  const refs = (Array.isArray(record.evidenceRefs) ? record.evidenceRefs : []).map(lengthPrefixed).join("");
  return [
    record.key ?? "",
    record.coverage ?? "",
    record.source ?? "",
    ...CONTENT_FIELDS.map((field) => record[field] ?? ""),
    record.state ?? "",
    record.decision ?? "",
    record.lastOutcome ?? "",
    record.successCount,
    record.failureCount,
    record.successRate,
    record.fitnessMean,
    record.regressionCount,
    record.occurrences,
    record.firstSeen ?? "",
    record.lastSeen ?? "",
    refs,
    record.issueType ?? "",
    record.recoveryStatus ?? "",
    record.recoveryTool ?? "",
    metricsIdentity(record.metrics),
    verificationIdentity(record),
  ].map(lengthPrefixed).join(IDENTITY_SEPARATOR);
}

function compareOrderingKeys(left, right) {
  const leftKey = orderingKey(left);
  const rightKey = orderingKey(right);
  return leftKey === rightKey ? 0 : leftKey < rightKey ? -1 : 1;
}

/**
 * The one deterministic candidate order, used everywhere records are ranked:
 * an exact `knowledgeKey` replay first, then the highest `scoreOf` value, then
 * the most recent record, then the full `orderingKey` above. Every term is a
 * property of the records themselves, not of the order the sources were merged
 * in.
 */
/**
 * The single deterministic candidate comparator. When `keyOf` is supplied it
 * lazily returns the per-sort cached `orderingKey()` of a record; the comparator
 * then uses those instead of rebuilding the key on every comparison. Without
 * `keyOf` the original comparison is unchanged, so there is still exactly one
 * definition of the ordering rule.
 */
function compareCandidates(left, right, keyOf) {
  const exact = (left.exact ? 1 : 0) - (right.exact ? 1 : 0);
  if (exact !== 0) return -exact;
  const score = (finite(right.score) ?? 0) - (finite(left.score) ?? 0);
  if (score !== 0) return score;
  const recency = epoch(right.lastSeen) - epoch(left.lastSeen);
  if (recency !== 0) return recency;
  if (keyOf) {
    const leftKey = keyOf(left);
    const rightKey = keyOf(right);
    return leftKey === rightKey ? 0 : leftKey < rightKey ? -1 : 1;
  }
  return compareOrderingKeys(left, right);
}

/**
 * Sort with `compareCandidates`' exact order. `orderingKey()` is a pure
 * projection of a record and `Array.sort()` does not mutate its elements, so a
 * cached key is byte-for-byte the value the comparator would have built. The
 * cache is lazy - only a record that actually reaches the final tie-break gets
 * a key - and per-sort, so a source with no or a single candidate does zero key
 * builds, exactly like the baseline. It is not a cross-call cache of a
 * historical derived value.
 */
function sortCandidates(records) {
  // Fewer than two records cannot compare, so the baseline did zero work here.
  // Return before allocating anything, making the sparse path exactly the same
  // work as the baseline rather than merely the same result.
  if (records.length < 2) return records;
  const keys = new Map();
  const keyOf = (record) => {
    let key = keys.get(record);
    if (key === undefined) { key = orderingKey(record); keys.set(record, key); }
    return key;
  };
  return records.sort((left, right) => compareCandidates(left, right, keyOf));
}

/**
 * Normalized content identity of a record: NFKC, lowercase, trim. The join is
 * length-prefixed, so a separator inside a field can never be mistaken for a
 * field boundary.
 */
function contentIdentity(record) {
  return CONTENT_FIELDS
    .map((field) => text(field === "scope" ? canonicalProblemKey(record[field]) : record[field]).normalize("NFKC").toLowerCase().trim())
    .map((value) => `${value.length}${IDENTITY_SEPARATOR}${value}`)
    .join(IDENTITY_SEPARATOR);
}

/**
 * Identity of the *fact* a record carries: its group (`kindOf`, empty for a
 * neutral record), the normalised six-field description, the whole recorded
 * outcome/measurement set (`lastOutcome`, `occurrences`, `regressionCount`,
 * `successCount`, `failureCount`, `successRate`, `fitnessMean`) and the
 * bounded recovery evidence (`recoveryStatus`, `recoveryTool`, `metrics`). A
 * record whose outcome, measurement or recovery evidence differs is a
 * different observation even when its description is identical, and must never
 * be merged away. This is the one identity both the per-source retention and
 * the cross-source merge collapse by.
 */
function factIdentity(record) {
  return [
    kindOf(record) ?? "",
    contentIdentity(record),
    text(record.lastOutcome),
    String(integer(record.occurrences)),
    String(integer(record.regressionCount)),
    String(integer(record.successCount)),
    String(integer(record.failureCount)),
    text(record.successRate ?? ""),
    text(record.fitnessMean ?? ""),
    text(record.recoveryStatus ?? ""),
    text(record.recoveryTool ?? ""),
    metricsIdentity(record.metrics),
    verificationIdentity(record),
  ].map((value) => `${value.length}${IDENTITY_SEPARATOR}${value}`).join(IDENTITY_SEPARATOR);
}

/**
 * Collapse records that carry the same fact, keeping the first one in
 * comparator order. The survivor carries the union of the group's evidence
 * refs (survivor first, deduplicated, still inside `maxEvidenceRefs`) and the
 * earliest non-empty `firstSeen` of the group, so a newer snapshot cannot hide
 * when the fact was first seen; when the group has none, the survivor keeps its
 * own value. Collapsing runs before `maxRecords` retention, so a duplicate can
 * never consume a slot that would otherwise hold a distinct record. `records`
 * must already be sorted by `compareCandidates`.
 */
function collapseFacts(records, maxEvidenceRefs) {
  const groups = new Map();
  for (const record of records) {
    const identity = factIdentity(record);
    const group = groups.get(identity);
    if (group) { group.push(record); continue; }
    groups.set(identity, [record]);
  }
  const kept = [];
  let duplicates = 0;
  for (const group of groups.values()) {
    if (group.length === 1) { kept.push(group[0]); continue; }
    const survivor = { ...group[0] };
    const refs = [];
    for (const record of group) {
      for (const ref of Array.isArray(record.evidenceRefs) ? record.evidenceRefs : []) {
        if (!refs.includes(ref)) refs.push(ref);
      }
    }
    survivor.evidenceRefs = refs.slice(0, maxEvidenceRefs);
    // Ordering is by parsed epoch, not by string comparison: every non-null
    // value here already passed `isoOrNull`, and an extended-year ISO string is
    // wider (`"+010000-..."` is 27 characters against the usual 24) and would
    // win a lexicographic sort with its leading `+`. The first non-empty value
    // by parsed epoch is the earliest snapshot of this fact.
    const firstSeen = group.map((record) => record.firstSeen).filter(Boolean)
      .sort((left, right) => epoch(left) - epoch(right))[0];
    if (firstSeen) survivor.firstSeen = firstSeen;
    duplicates += group.length - 1;
    kept.push(survivor);
  }
  return { records: kept, duplicates };
}

/**
 * Keep one source inside `maxRecords`, giving an exact-key replay its reserved
 * slot first and spending the remaining capacity on the best ordinary matches.
 * The cap still applies to exact replays: when more than `maxRecords` exact
 * matches exist, only the first `maxRecords` survive. The retained list is
 * re-sorted so the returned order is still the deterministic candidate order.
 */
function retainMatches(scored, maxRecords) {
  if (scored.length <= maxRecords) return scored;
  const retained = scored.filter((record) => record.exact).slice(0, maxRecords);
  for (const record of scored) {
    if (retained.length >= maxRecords) break;
    if (record.exact) continue;
    retained.push(record);
  }
  return sortCandidates(retained);
}

function match(records, query, limits) {
  const matched = [];
  for (const record of records) {
    const result = matchOf(record, query);
    if (!result.matched) continue;
    matched.push({ record, ...result });
  }
  const scored = matched.map((item) => {
    const projected = { ...item.record, coverage: Math.round(item.coverage * 10_000) / 10_000, exact: item.exact };
    projected.score = scoreOf(projected, projected.coverage);
    return projected;
  });
  sortCandidates(scored);
  // Collapse identical facts before the cap, so the retained set is the top
  // `maxRecords` distinct facts under the comparator the final answer uses.
  const collapsed = collapseFacts(scored, limits.maxEvidenceRefs);
  const retained = retainMatches(collapsed.records, limits.maxRecords);
  // What this source matched but did not keep: the distinct facts its
  // `maxRecords` cap removed. `finalize` reports these as `sources[].dropped`.
  return { records: retained, duplicates: collapsed.duplicates, dropped: collapsed.records.length - retained.length };
}

/**
 * Rebuild one candidate from the known projection fields and give it the three
 * fields the comparator needs, without writing anything onto the caller's
 * record. Unknown fields of a hand-supplied record are dropped, every field is
 * clamped to the declared bounds, and a record that already carries `coverage`,
 * `exact` or `score` keeps it; a record from another `domainStorage.recall()`
 * implementation that carries none is scored from its own text match instead
 * of being treated as irrelevant. The collectors emit exactly this shape, so
 * their records pass through unchanged.
 */
function boundedEvidenceRefs(value, limit) {
  if (!Array.isArray(value)) return [];
  const collected = [];
  for (const ref of value) {
    const next = bounded(ref, EXPERIENCE_RECALL_LIMITS.maxRefLength);
    if (next && !collected.includes(next)) collected.push(next);
  }
  return collected.slice(0, limit);
}

function scoredCandidate(record, query, limits = EXPERIENCE_RECALL_LIMITS) {
  const copy = baseRecord(text(record.source));
  copy.key = typeof record.key === "string" && record.key ? record.key : null;
  for (const field of CONTENT_FIELDS) copy[field] = bounded(record[field], limits.maxText);
  copy.recoveryStatus = bounded(record.recoveryStatus, 40);
  copy.recoveryTool = bounded(record.recoveryTool, 120);
  copy.state = bounded(record.state, 40);
  copy.lastOutcome = bounded(record.lastOutcome, 40);
  copy.decision = bounded(record.decision, 40);
  copy.issueType = bounded(record.issueType, 40);
  copy.successCount = integer(record.successCount);
  copy.failureCount = integer(record.failureCount);
  copy.successRate = finite(record.successRate);
  copy.fitnessMean = finite(record.fitnessMean);
  copy.regressionCount = integer(record.regressionCount);
  copy.occurrences = Math.max(1, integer(record.occurrences));
  // Keep the bounded projection only when the source carried the field, so
  // records without metrics keep their exact previous output shape. Read the
  // field through its descriptor too: an accessor cannot escape as a throw.
  if (Object.hasOwn(record, "metrics")) {
    let metricsValue = null;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(record, "metrics");
      if (descriptor && Object.hasOwn(descriptor, "value")) metricsValue = descriptor.value;
    } catch { metricsValue = null; }
    const projected = projectedMetrics(metricsValue);
    // An empty projection is omitted so records with `metrics: {}` and records
    // without the field produce the same output and collapse without order
    // dependence.
    if (Object.keys(projected).length > 0) copy.metrics = projected;
  }
  if (Object.hasOwn(record, "verifiedLossKinds")) {
    let value = null;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(record, "verifiedLossKinds");
      if (descriptor && Object.hasOwn(descriptor, "value")) value = descriptor.value;
    } catch { value = null; }
    const kinds = normalizeVerifiedLossKinds(value);
    if (kinds) copy.verifiedLossKinds = kinds;
  }
  if (Object.hasOwn(record, "verifiedLossScopes")) {
    let value = null;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(record, "verifiedLossScopes");
      if (descriptor && Object.hasOwn(descriptor, "value")) value = descriptor.value;
    } catch { value = null; }
    if (Array.isArray(value)) {
      const scopes = [];
      for (const scope of value) {
        if (!scope || typeof scope !== "object" || Array.isArray(scope)) continue;
        const kinds = normalizeVerifiedLossKinds(scope.kinds);
        if (!kinds) continue;
        const applicability = normalizeVerifiedApplicability(scope.applicability);
        const at = isoOrNull(scope.at);
        scopes.push({ kinds, ...(applicability ? { applicability } : {}), ...(at ? { at } : {}) });
        if (scopes.length >= 8) break;
      }
      if (scopes.length > 0) copy.verifiedLossScopes = scopes;
    }
  }
  if (Object.hasOwn(record, "applicability")) {
    let value = null;
    try {
      const descriptor = Object.getOwnPropertyDescriptor(record, "applicability");
      if (descriptor && Object.hasOwn(descriptor, "value")) value = descriptor.value;
    } catch { value = null; }
    const applicability = normalizeVerifiedApplicability(value);
    if (applicability) copy.applicability = applicability;
  }
  copy.firstSeen = isoOrNull(record.firstSeen);
  copy.lastSeen = isoOrNull(record.lastSeen);
  copy.evidenceRefs = boundedEvidenceRefs(record.evidenceRefs, limits.maxEvidenceRefs);
  copy.coverage = finite(record.coverage) ?? Math.round(matchOf(copy, query).coverage * 10_000) / 10_000;
  copy.exact = typeof record.exact === "boolean"
    ? record.exact
    : Boolean(query.knowledgeKey && copy.key === query.knowledgeKey);
  copy.score = finite(record.score) ?? scoreOf(copy, copy.coverage);
  return copy;
}

function source(rows, name, query, limits, mapper) {
  // A source may hand over a windowed scan instead of every row: `total` is how
  // many rows the complete view holds, `exact(index)` answers whether the row at
  // that position stores the queried canonical key, and `row(index)` returns the
  // row for the positions this collector actually looks at. `historyScan()`
  // produces exactly that, so both answers are the ones a complete array would
  // have given while the history outside the window stays unmaterialised.
  const scan = rows && !Array.isArray(rows) && typeof rows.row === "function" && typeof rows.exact === "function" ? rows : null;
  const list = Array.isArray(rows) ? rows : [];
  const total = scan ? Math.max(0, Number(scan.total) || 0) : list.length;
  const start = Math.max(0, total - limits.maxConsidered);
  // Tokenizing every historical row would make an explicit proposal pay for
  // the whole archive, so only the newest `maxConsidered` rows are projected.
  // An exact key hit is projected and matched too, but it is retained even
  // outside that window: an old replay of the same target must not become
  // invisible just because many unrelated rows were recorded after it. That is
  // why `maxConsidered` bounds the ordinary scan, not the work done.
  const records = [];
  // Rows this window withheld from the ordinary scan. `maxConsidered` is a
  // truncation of the same kind as `maxRecords` and the outer SQL window: the
  // caller is told history was omitted instead of receiving a complete-looking
  // answer built from a prefix of it. A row the exact-key lookup restores is not
  // withheld, so a narrow window around a known key still reports nothing lost.
  let withheld = 0;
  for (let index = 0; index < total; index += 1) {
    const keyHit = Boolean(query.knowledgeKey
      && (scan ? scan.exact(index) : list[index] && typeof list[index] === "object" && list[index].knowledgeKey === query.knowledgeKey));
    if (index < start && !keyHit) { withheld += 1; continue; }
    const record = mapper(scan ? scan.row(index) : list[index], limits);
    if (record) records.push(record);
  }
  const matched = match(records, query, limits);
  return {
    source: name,
    considered: total - start,
    scanned: total,
    duplicates: matched.duplicates,
    // Candidates this source matched but its `maxRecords` cap did not keep.
    dropped: matched.dropped,
    // Rows the `maxConsidered` window skipped before they could be matched.
    // `finalizeExperienceRecall` already carries a source's own `truncated`
    // into the final verdict, so this needs no second signal.
    truncated: withheld > 0,
    records: matched.records,
  };
}

/** Bounded, ranked knowledge matches from canonical domain knowledge rows. */
export function collectKnowledgeExperience(entries, input = {}, options = {}) {
  const limits = limitsOf(options);
  return source(entries, "knowledge", buildExperienceQuery(input), limits, knowledgeExperienceRecord);
}

/** Bounded, ranked matches from the durable local failure memory. */
export function collectFailureMemoryExperience(entries, input = {}, options = {}) {
  const limits = limitsOf(options);
  return source(entries, "failure-memory", buildExperienceQuery(input), limits, failureMemoryExperienceRecord);
}

function kindOf(record) {
  // A regression is accumulated in its own counter, so a row whose only durable
  // lesson is a canary/failure regression has both successCount and
  // failureCount at zero. Checking the counts first dropped that row from recall
  // entirely, hiding the one fact that should stop the next experiment.
  if (isRegression(record)) return "failed";
  // The two tool facts the planner classifies separately must be classified the
  // same way here, or one store answers two different things:
  //   - `tool degradation` is a neutral loss (a truncated read), neither a
  //     failed attempt nor a success. Its counters are both zero, so the count
  //     tests below dropped it and recall reported "nothing to act on" for a
  //     target whose only recorded history is the data it lost.
  //   - `tool recovery` is a durable success fact with no strategy, so it must
  //     not answer "prefer reusing it over a new experiment": there is nothing
  //     to reuse, and the losses it follows have to stay actionable. The
  //     planner keeps the same row out of `resolved` for the same reason.
  const issueType = String(record.issueType ?? "").toLowerCase();
  if (issueType === "tool degradation") return "failed";
  if (issueType === "tool recovery") return null;
  const success = record.successCount > 0;
  const failure = record.failureCount > 0;
  if (!success && !failure) return null;
  const rate = successOf(record);
  if (success && record.strategy && rate >= 0.5) return "candidate";
  if (success && rate >= 0.5) return "resolved";
  if (failure) return "failed";
  return null;
}

function isRegression(record) {
  return record.state === "REGRESSED" || (record.lastOutcome ?? record.outcome) === "regression";
}

/**
 * Report one exact `knowledgeKey` replay from the retained records, before the
 * final cross-source merge (a source's own collapsing already happened inside
 * its collector). Every exact record is a snapshot of the same recorded key,
 * so `occurrences` is the highest recorded occurrence count among them — never
 * the sum, which would count the same recorded events once per snapshot.
 * `firstSeen` is the earliest snapshot by parsed epoch (never by string sort, so
 * an extended-year ISO string cannot win); `lastSeen`, `state` and `outcome`
 * come from the newest one.
 */
function duplicateOf(records, query) {
  if (!query.knowledgeKey) return null;
  const exact = records.filter((record) => record.exact);
  if (exact.length === 0) return null;
  const occurrences = exact.reduce((highest, record) => Math.max(highest, Math.max(1, record.occurrences)), 0);
  // Selected by parsed epoch, for the same reason as in `collapseFacts`.
  const firstSeen = exact.map((record) => record.firstSeen).filter(Boolean)
    .sort((left, right) => epoch(left) - epoch(right))[0] ?? null;
  const latest = [...exact].sort((left, right) => epoch(right.lastSeen) - epoch(left.lastSeen)
    || compareOrderingKeys(left, right))[0];
  return {
    key: query.knowledgeKey,
    occurrences,
    firstSeen,
    lastSeen: latest?.lastSeen ?? null,
    state: latest?.state ?? null,
    outcome: latest?.lastOutcome ?? null,
  };
}

function adviceFor({ duplicate, resolved, failures, candidates }) {
  const advice = [];
  if (duplicate) {
    advice.push(isRegression(duplicate)
      ? `duplicate: ${duplicate.key} has a recorded regression; require new evidence before repeating it.`
      : `duplicate: ${duplicate.key} is already recorded ${duplicate.occurrences}x (last outcome ${duplicate.outcome ?? "unknown"}); reuse the recorded result instead of re-running it.`);
  }
  if (resolved[0]) {
    advice.push(`resolved: "${resolved[0].problem || resolved[0].scope}" already has recorded success (successRate ${resolved[0].successRate ?? "unknown"}); prefer reusing it over a new experiment.`);
  }
  if (failures[0]) {
    const informative = failures.find((record) => record.rootCause || record.problem || record.prevention) ?? failures[0];
    // A recorded loss is unresolved work, but the call itself succeeded. Saying
    // "prior attempts did not succeed" about a truncated read tells the reader
    // the wrong thing about what to fix.
    const loss = String(informative.issueType ?? "").toLowerCase() === "tool degradation";
    advice.push(loss
      ? `loss: ${informative.occurrences ?? 1} recorded non-error loss(es) on "${informative.scope || informative.problem}" (${informative.failureMode || "degradation"}); the call succeeded while data was lost, so this is unresolved work, not a clean result.`
      : `failed: prior attempts did not succeed (${informative.failureMode || informative.rootCause || informative.problem || informative.scope}); require a new hypothesis with new evidence before repeating.`);
  }
  if (candidates[0]) {
    advice.push(`candidate: a measured strategy exists with successRate ${candidates[0].successRate ?? "unknown"}; evaluate reusing it before inventing another.`);
  }
  return advice.slice(0, EXPERIENCE_RECALL_LIMITS.maxAdvice);
}

/**
 * Merge per-source matches into one bounded recall. Sources that failed to
 * read are reported in `unavailable` (redacted, see the module header) and in
 * `sourceErrors` with their classified fingerprint, instead of being silently
 * treated as "no history", so an absent store cannot be mistaken for an empty
 * one.
 *
 * The records a source hands over are never written to: every one is rebuilt
 * from the known projection fields and clamped to the declared bounds (see
 * `scoredCandidate`), so finalizing the same collector output twice, or
 * finalizing frozen records, is safe, cannot change a result that was already
 * returned, and cannot let a third-party source widen the rebuilt fields
 * (`source` and a string `key` are carried through; see the module header).
 * Each source is sorted, collapsed and capped to `maxRecords` on its own
 * before the merge,
 * and everything it dropped is reported in `sources[].dropped` and makes
 * `truncated` true.
 */
export function finalizeExperienceRecall(input = {}, sources = [], options = {}) {
  const limits = limitsOf(options);
  const query = buildExperienceQuery(input);
  const list = Array.isArray(sources) ? sources : [];
  const records = [];
  const summary = [];
  const unavailable = [];
  const sourceErrors = [];
  let collapsedInSources = 0;
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.error) {
      // The source's own error text is untrusted free text: it crosses the
      // safe-error boundary before it is bounded, because bounding first would
      // keep the first 63 characters of whatever the source chose to put there
      // (including a credential).
      const detail = errorDetailOf(entry);
      unavailable.push(`${entry.source ?? "source"}:${bounded(detail.errorSummary, 64)}`);
      sourceErrors.push({
        source: entry.source ?? "unknown",
        errorCode: detail.errorCode ?? null,
        errorCategory: detail.errorCategory,
        errorDigest: detail.errorDigest,
        errorSummary: bounded(detail.errorSummary, EXPERIENCE_RECALL_LIMITS.maxText),
      });
    }
    const rows = Array.isArray(entry.records) ? entry.records : [];
    const scored = [];
    for (const record of rows) {
      if (!record || typeof record !== "object" || Array.isArray(record)) continue;
      scored.push(scoredCandidate(record, query, limits));
    }
    sortCandidates(scored);
    // The collector already collapsed and capped its own output; a third-party
    // `domainStorage.recall()` may hand over an uncollapsed, unbounded set, so
    // apply the same identity and cap here and report what that cost.
    const collapsed = collapseFacts(scored, limits.maxEvidenceRefs);
    const retained = retainMatches(collapsed.records, limits.maxRecords);
    const dropped = collapsed.records.length - retained.length;
    for (const record of retained) records.push(record);
    summary.push({
      source: entry.source ?? "unknown",
      considered: integer(entry.considered),
      scanned: Math.max(integer(entry.scanned), integer(entry.considered)),
      matched: rows.length,
      duplicates: integer(entry.duplicates) + collapsed.duplicates,
      dropped: integer(entry.dropped) + dropped,
      // A source may have withheld rows behind its own window before we ever
      // saw it (`shared-experience.recall()` reports this). Carry it into the
      // final verdict so a bounded empty answer does not look complete.
      truncated: Boolean(entry.truncated),
      available: !entry.error,
    });
    collapsedInSources += integer(entry.duplicates) + collapsed.duplicates;
  }
  sortCandidates(records);
  // The duplicate report reads the retained records before the final
  // cross-source merge — a source's own collapsing already happened inside its
  // collector — so an exact replay is still reported when an identical-content
  // record exists in another source.
  const duplicate = duplicateOf(records, query);
  // The same fact can reach this point from two sources (folded into canonical
  // knowledge and recorded in local durable failure memory). Collapse it with
  // the identity the collector uses, keep the first in comparator order, and
  // report every collapsed record — in-source and cross-source — additively.
  const collapsed = collapseFacts(records, limits.maxEvidenceRefs);
  const distinct = collapsed.records;
  const groups = { resolved: [], failures: [], candidates: [] };
  let returned = 0;
  for (const record of distinct) {
    const kind = kindOf(record);
    if (!kind) continue;
    const bucket = kind === "resolved" ? groups.resolved : kind === "candidate" ? groups.candidates : groups.failures;
    if (bucket.length >= limits.maxEntries) continue;
    bucket.push(record);
    returned += 1;
  }
  // History is truncated when the returned groups are smaller than the
  // distinct set, and also when any source dropped a candidate it had matched
  // (its own `maxRecords` retention, or a collector's, in `sources[].dropped`).
  // Neutral (non-actionable) records do not consume a returned slot, so they
  // must not make a complete result look truncated. Count only the records that
  // `kindOf` can actually place in a returned bucket.
  const actionableDistinct = distinct.filter((record) => Boolean(kindOf(record))).length;
  const truncated = actionableDistinct > returned
    || summary.some((entry) => entry.dropped > 0 || entry.truncated);
  return {
    query: { problem: query.problem, target: query.target, tokens: query.tokens.length },
    resolved: groups.resolved,
    failures: groups.failures,
    candidates: groups.candidates,
    duplicate,
    advice: adviceFor({ duplicate, resolved: groups.resolved, failures: groups.failures, candidates: groups.candidates }),
    counts: { matched: distinct.length, returned, duplicates: collapsedInSources + collapsed.duplicates },
    sources: summary,
    unavailable,
    sourceErrors,
    truncated,
    limits: {
      maxEntries: limits.maxEntries,
      maxRecords: limits.maxRecords,
      maxText: limits.maxText,
      maxEvidenceRefs: limits.maxEvidenceRefs,
      maxConsidered: limits.maxConsidered,
    },
  };
}

/** Exact-key identity a proposal/query would be recorded under. */
export function experienceKnowledgeKey(input = {}) {
  return buildExperienceQuery(input).knowledgeKey;
}
