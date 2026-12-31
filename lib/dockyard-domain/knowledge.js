// `hash()` is the only user of `createHash` here, and the one-shot form is the
// documented equivalent of `createHash(algorithm).update(data).digest(encoding)`
// without the intermediate Hash object. `engines` is `^22.19.0 || >=24.0.0`,
// which is well after `crypto.hash` was added (Node 20.12 / 21.7).
import { hash as oneShotDigest } from "node:crypto";

const MAX_TEXT = 240;
// The digest a truncated identity dimension carries, in hex characters.
const IDENTITY_DIGEST_CHARS = 16;
// The recent event ids one knowledge record keeps; see `appendEventIds()`.
const MAX_EVENT_IDS = 256;
// The largest value an accumulator may reach; see `accumulatorSum()`.
const MAX_ACCUMULATOR = Number.MAX_SAFE_INTEGER;
const MAX_RECENT = 8;
const MAX_REFS = 32;
const MAX_METRICS = 32;
// Verification scope attached to a success fact. These are non-identity fields:
// they only say which loss kinds a success fact claims to have verified, under
// the exact three-version applicability it was observed on. Old rows without
// them keep their exact bytes and legacy whole-target resolution.
const LOSS_KIND = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_VERIFIED_LOSS_KINDS = 8;
const MAX_VERIFIED_LOSS_SCOPES = 8;
const VERIFIED_VERSION_BOUND = 64;
const VERIFIED_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// Additive decisive-verdict bookkeeping for experiment conclusions. Neutral or
// unconfirmed conclusions never overwrite these fields, so the substantive
// verdict and its timestamp stay readable after `recentEvidence` eviction and
// neutral writes. Absent on legacy rows, which keep their historical fallback.
const SUBSTANTIVE_CONCLUSION_DECISIONS = new Set(["adopted", "no-benefit", "regression"]);
// A clean-success checkpoint binds the exact failure episode it counts toward.
// Additive metadata like the decisive-verdict fields: absent on legacy rows,
// and never part of the six-dimension identity.
const FAILURE_EVENT_ID = /^[a-f0-9]{64}$/;
function failureEventId(input) {
  return typeof input?.failureId === "string" && FAILURE_EVENT_ID.test(input.failureId)
    ? input.failureId : null;
}
function substantiveConclusionFields(input) {
  if (!input || typeof input !== "object") return null;
  const decision = typeof input.substantiveDecision === "string"
    && SUBSTANTIVE_CONCLUSION_DECISIONS.has(input.substantiveDecision)
    ? input.substantiveDecision : null;
  const at = typeof input.substantiveAt === "string"
    && /^\d{4}-\d{2}-\d{2}T/.test(input.substantiveAt)
    && Number.isFinite(Date.parse(input.substantiveAt))
    ? new Date(input.substantiveAt).toISOString() : null;
  return decision && at ? { decision, at } : null;
}

/** Bounded valid degradation-kind vocabulary, or null for any invalid shape. */
export function normalizeVerifiedLossKinds(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_VERIFIED_LOSS_KINDS) return null;
  const kinds = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !LOSS_KIND.test(entry)) return null;
    if (!kinds.includes(entry)) kinds.push(entry);
  }
  if (kinds.length === 0) return null;
  return kinds.sort();
}

function verifiedVersion(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > VERIFIED_VERSION_BOUND || VERIFIED_CONTROL.test(text)) return null;
  if (text.toLowerCase() === "unknown") return null;
  return text;
}

/** A complete known three-version triple, or null when any part is absent. */
export function normalizeVerifiedApplicability(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const dsh = verifiedVersion(value.dsh);
  const cordis = verifiedVersion(value.cordis);
  const evolution = verifiedVersion(value.evolution);
  return dsh && cordis && evolution ? { dsh, cordis, evolution } : null;
}
const VOLATILE_KEYS = /^(?:id|uuid|eventid|timestamp|recordedat|observedat|startedat|endedat|createdat|updatedat|lastseen|firstseen|generation|generationid|runtimeversion|version|environment|metrics?|beforemetrics|aftermetrics|candidatemetrics|resourceMetrics|score|fitness|confidence|count|occurrencecount|successcount|failurecount|status|state|decision|sequence|duration|latency|cost|tokens?)$/i;
const GENERIC_TYPES = new Set(["event", "record", "unknown", "observation", "diagnosis", "cycle", "runtime"]);
const SUCCESS_STATES = new Set(["success", "succeeded", "stable", "promoted", "validated", "passed", "healthy", "ok", "canary-passed", "promotion-succeeded"]);
const FAILURE_STATES = new Set(["failure", "failed", "error", "rejected", "reverted", "rollback", "rolled-back", "rolled_back", "canary-failed", "promotion-reverted"]);
const ACTIVE_STATES = new Set(["active", "pending", "proposed", "running", "in-progress", "awaiting-confirmation", "awaiting-strategy", "trial", "measuring"]);

function boundedText(value, limit = MAX_TEXT) {
  const text = String(value ?? "").trim();
  return text.length <= limit ? text : codePointPrefix(text, Math.max(0, limit - 1)) + "…";
}

/** The code points in `text`, which is fewer than `text.length` for astral text. */
function codePointLength(text) {
  let length = 0;
  for (const _ of text) length += 1;
  return length;
}

/**
 * The first `count` code points of `text`. A high surrogate is taken together
 * with the unit after it, so a cut can never leave an unpaired high surrogate
 * behind: `boundedText()` slices by UTF-16 unit and can.
 */
function codePointPrefix(text, count) {
  let index = 0;
  let taken = 0;
  while (index < text.length && taken < count) {
    const unit = text.charCodeAt(index);
    index += unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length ? 2 : 1;
    taken += 1;
  }
  return text.slice(0, index);
}

/**
 * The bounded form of one identity dimension.
 *
 * `boundedText()` bounds by UTF-16 code unit: it keeps only the prefix, so two
 * facts that agree up to the bound are one identity, and a cut inside a surrogate
 * pair can leave an unpaired high surrogate behind. This keeps the same prefix -
 * cut on a code point boundary - and appends a digest of the complete text, so
 * the value that is stored and hashed still tells the two apart.
 *
 * A text whose UTF-16 length is at most `limit` is returned unchanged - the same
 * test `boundedText()` uses to skip its cut - so every dimension the old bound
 * never applied to keeps the identity it already had. Every longer text changes
 * identity: one whose code point count is still at most `limit` is kept whole
 * (the old cut is undone), and a longer one is cut to `limit` code points and
 * digested.
 */
function boundedIdentityText(value, limit = MAX_TEXT) {
  // `boundedText()` trims before it bounds, and identity has never been able to
  // distinguish a fact from the same fact with surrounding whitespace. Trimming
  // first keeps that true; without it a short fact with a leading or trailing
  // space would hash differently from the value normalized before this change.
  const text = String(value ?? "").trim();
  if (text.length <= limit) return text;
  if (codePointLength(text) <= limit) return text;
  const keep = Math.max(0, limit - 2 - IDENTITY_DIGEST_CHARS);
  return codePointPrefix(text, keep) + "…#" + hash(text).slice(0, IDENTITY_DIGEST_CHARS);
}

function clone(value) {
  if (value === undefined || value === null) return value;
  try { return structuredClone(value); } catch {
    if (Array.isArray(value)) return value.map(clone);
    if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]));
    return value;
  }
}

/** One accumulator operand: `±Infinity` saturates, `NaN` reads as 0, everything else is clamped. */
function clampAccumulator(value) {
  if (value === Infinity) return MAX_ACCUMULATOR;
  if (value === -Infinity) return -MAX_ACCUMULATOR;
  if (!Number.isFinite(value)) return 0;
  return Math.max(-MAX_ACCUMULATOR, Math.min(MAX_ACCUMULATOR, value));
}

/**
 * A signed accumulator sum. JSON stores a non-finite number as `null`, so a
 * count that reached `Infinity` came back as no count at all; an overflow
 * saturates at the largest safe integer instead, and every value that stays
 * inside that range is summed exactly as before.
 */
function accumulatorSum(base, delta) { return clampAccumulator(clampAccumulator(base) + clampAccumulator(delta)); }

/** A monotone counter: `accumulatorSum()` that never goes below zero. */
function accumulateCount(base, delta) { return Math.max(0, accumulatorSum(base, delta)); }

/** A positive whole number of events, saturated; `fallback` when the value is not one. */
function eventDelta(value, fallback = 1) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), MAX_ACCUMULATOR);
}

function compactValue(value, depth = 0, seen = new WeakSet()) {
  if (value === undefined || value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "function" || depth > 4) return undefined;
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  // `seen` is the current ancestor chain, not every object ever visited: an
  // object leaves the set in `finally` before a sibling path is walked. A shared
  // non-circular reference (a DAG) therefore expands at every position, matching
  // its JSON round trip and keeping one knowledge identity, while a true
  // ancestor cycle still compacts to "[Circular]".
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.slice(0, 32).map((item) => compactValue(item, depth + 1, seen)).filter((item) => item !== undefined);
    // The pairs are collected and defined by `Object.fromEntries()` instead of
    // assigned onto `{}` one at a time. An own key named `__proto__` - which
    // `JSON.parse()` really creates, so a caller's or a reloaded record's payload
    // can carry one - reaches `Object.prototype`'s `__proto__` setter on
    // assignment instead of defining a property, so the key would silently vanish:
    // two facts that differ only in that payload would serialize alike, share one
    // `knowledgeKey` below, and merge as one record. `Object.fromEntries()` defines
    // every key as an own enumerable data property, so the sorted order and the
    // volatile filter stay the only things that decide the output.
    const entries = [];
    for (const key of Object.keys(value).sort()) {
      if (VOLATILE_KEYS.test(key)) continue;
      const next = compactValue(value[key], depth + 1, seen);
      if (next !== undefined) entries.push([key, next]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}

function stableStringify(value) { return JSON.stringify(compactValue(value)) ?? "null"; }
function hash(value) { return oneShotDigest("sha256", typeof value === "string" ? value : stableStringify(value), "hex").slice(0, 32); }

function first(input, keys) {
  for (const key of keys) {
    const value = input?.[key];
    if (value === undefined || value === null || value === "") continue;
    if (typeof value === "object" && !(value instanceof Date) && (Array.isArray(value) ? value.length === 0 : Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length === 0)) continue;
    return value;
  }
  return null;
}

function nested(input, paths) {
  for (const path of paths) {
    let value = input;
    for (const key of path) value = value && typeof value === "object" ? value[key] : undefined;
    if (value !== undefined && value !== null && value !== "") return value;
  }
  return null;
}

function normalizeText(value, { dynamicNumbers = true, digestOverflow = false } = {}) {
  if (value === undefined || value === null) return "";
  let output = typeof value === "string" ? value : JSON.stringify(compactValue(value));
  output = String(output ?? "").normalize("NFKC").toLowerCase();
  output = output.replace(/[’‘]/g, "'").replace(/[“”]/g, '"');
  // The control-character collapse this line used to carry is a subset of the
  // class collapse below too: every code point in `\u0000-\u001f` is outside
  // `\p{L}`, `\p{N}` and the five kept characters. The three passes between them
  // cannot tell a control character from the space it would have become - the two
  // identifier collapses and the digit run match neither in their character
  // classes and treat both as a `\b` boundary - and a space inside a run of
  // disallowed characters does not split that run, so the class collapse sees the
  // same maximal run either way. The phrase replacements run after that collapse,
  // which is what still supplies the space `time\u0000out` needs to become
  // `timeout`.
  // The two identifier collapses spell their upper-case range out instead of
  // relying on the `i` flag: the class accepts exactly the same code points
  // (checked for every Unicode code point) and the flag pair costs ~2.9x more
  // per line here. `\b` is not identical under both spellings in general - `i`
  // with `u` also counts the two code points that case-fold to an ASCII word
  // character (U+017F, U+212A) as word characters - but the NFKC pass above
  // maps both of them to ASCII, so they can never reach this line; the whole
  // argument is verified in scripts/benchmarks/knowledge-identity-cost.mjs.
  output = output.replace(/\b[0-9a-fA-F]{8,}\b/gu, "<id>");
  output = output.replace(/\b[0-9a-fA-F]{4,}-[0-9a-fA-F-]{4,}\b/gu, "<id>");
  if (dynamicNumbers) output = output.replace(/\d+(?:\.\d+)?/g, "<n>");
  // The separator collapse this line used to carry in front of the class
  // collapse is a subset of it: `_`, `/`, `\`, `|` and `:` are not `\p{L}` or
  // `\p{N}` and are outside the five kept characters, and both passes replace a
  // maximal run with one space, so the class collapse produces the same string
  // whether or not the separator pass ran first. Nothing between them can
  // observe the difference, and the phrase replacements below run after both.
  output = output.replace(/[^\p{L}\p{N}<>.'-]+/gu, " ");
  output = output.replace(/\b(?:timed? out|time out|timeout)\b/gu, "timeout");
  output = output.replace(/\b(?:out of memory|out-of-memory|oom)\b/gu, "out-of-memory");
  output = output.replace(/\b(?:rate limit|too many requests)\b/gu, "rate-limit");
  output = output.replace(/\b(?:network error|connection error|connection reset)\b/gu, "network-error");
  output = output.replace(/\b(?:not found|missing)\b/gu, "missing");
  output = output.replace(/\b(?:failed|failure|errors?)\b/gu, "failure");
  // The class collapse above already replaced every maximal run of non-word
  // characters - whitespace included, since `\s` is neither `\p{L}` nor `\p{N}`
  // and is not one of the five kept characters - with a single space, so after
  // it no two whitespace characters are adjacent. The phrase replacements below
  // only remove spaces inside a match (none of their replacements contains
  // one), so they cannot place two side by side either, and both `boundedText()`
  // and `boundedIdentityText()` trim before they bound. Both the collapse and the
  // inner trim are therefore dead.
  //
  // `digestOverflow` is only set by `dimension()`, which hashes the result into
  // a record's identity; every other caller keeps the plain bound, so a metric
  // name or a status is truncated exactly as it was before.
  return digestOverflow ? boundedIdentityText(output) : boundedText(output);
}

function identity(value) { return normalizeText(value, { dynamicNumbers: false }).replace(/\s+/g, "-"); }
function dimension(value, { object = false, numbers = true } = {}) { return value === undefined || value === null || value === "" ? "" : object ? boundedIdentityText(stableStringify(value), 360) : normalizeText(value, { dynamicNumbers: numbers, digestOverflow: true }); }

function normalizedStatus(input) {
  const raw = first(input, ["outcome", "result", "status", "lifecycleState", "decision", "state"]);
  if (raw && typeof raw === "object") return normalizedStatus(raw);
  return normalizeText(raw, { dynamicNumbers: false }).replace(/\s+/g, "-");
}

function outcomeOf(input, status) {
  if (input?.regression === true || status.includes("regress")) return "regression";
  if (input?.success === true || input?.passed === true || SUCCESS_STATES.has(status)) return "success";
  if (input?.success === false || input?.failed === true || input?.error || input?.severity === "error" || input?.severity === "critical" || FAILURE_STATES.has(status)) return "failure";
  return "neutral";
}

function numeric(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function metricValues(input) {
  const sources = [input?.metrics, input?.effectStats?.metrics, input?.beforeMetrics, input?.afterMetrics, input?.candidateMetrics, input?.resourceMetrics];
  const result = {};
  for (const source of sources) {
    if (!source || typeof source !== "object" || Array.isArray(source)) continue;
    for (const [key, value] of Object.entries(source)) {
      const n = numeric(value);
      if (n === null || /(?:count|timestamp|date|id|version|status|score|confidence)/i.test(key)) continue;
      const normalized = identity(key);
      if (normalized && Object.keys(result).length < MAX_METRICS) result[normalized] = n;
    }
  }
  const fitness = numeric(first(input, ["fitnessScore", "fitness", "qualityScore"]));
  if (fitness !== null) result.fitness = fitness;
  return result;
}

function confidenceOf(input, outcome) {
  const value = numeric(first(input, ["outcomeConfidence", "confidence", "certainty"]));
  if (value !== null) return Math.max(0, Math.min(1, value));
  if (outcome === "success") return 1;
  if (outcome === "failure" || outcome === "regression") return 0;
  return 0.5;
}

function occurredAt(input, now) {
  const value = first(input, ["occurredAt", "observedAt", "recordedAt", "diagnosedAt", "promotedAt", "finalizedAt", "startedAt", "timestamp"]);
  if (value instanceof Date) return value.toISOString();
  if (value !== null && Number.isFinite(Date.parse(String(value)))) return new Date(String(value)).toISOString();
  if (now instanceof Date) return now.toISOString();
  if (Number.isFinite(Date.parse(String(now ?? "")))) return new Date(String(now)).toISOString();
  return new Date(0).toISOString();
}

function recoveryOf(input) {
  const value = first(input, ["recoveryProof", "recovery", "rollback", "rollbackPoint", "restored"]);
  if (value === null || value === undefined || value === false) return null;
  const compact = compactValue(value);
  const digest = hash(compact);
  const pointValue = first(value, ["rollbackPoint", "previousRecordId", "recordId", "id"]);
  const statusValue = first(value, ["status", "state", "outcome"]);
  const reasonValue = first(value, ["reason", "message", "cause"]);
  if (!compact || typeof compact !== "object") return { digest, value: boundedText(compact) };
  return {
    digest,
    status: boundedText(statusValue, 80) || null,
    reason: boundedText(reasonValue, 160) || null,
    point: boundedText(pointValue, 160) || null,
    restored: compact.restored === true || compact.registryRestored === true,
  };
}

function contradictionOf(input) {
  return input?.contradicts === true || input?.contradicted === true || input?.correction === true || input?.substantiveCorrection === true || input?.supersedesKnowledgeKey != null || input?.contradictsKnowledgeKey != null;
}

function eventReference(input) {
  const value = first(input, ["eventId", "executionEventId", "bridgeEventId", "canonicalEventId", "observationId", "diagnosisId", "cycleId", "id"]);
  return value === null ? null : String(value);
}
function sourceReference(collection, input) { const value = eventReference(input); return value === null ? null : String(collection) + ":" + value; }

function relationRefs(input) {
  const refs = [];
  for (const [name, keys] of Object.entries({
    experiment: ["experimentId", "sourceExperimentId"],
    proposal: ["proposalId", "sourceProposalId"],
    promotion: ["promotionId", "sourcePromotionId"],
    dependency: ["dependencyId", "dependsOn", "dependency"],
    predecessor: ["predecessor", "parentId", "parentStrategyId"],
    generation: ["generationId", "sourceGenerationId"],
  })) {
    const value = first(input, keys);
    if (value !== null) refs.push(name + ":" + boundedText(typeof value === "object" ? stableStringify(value) : value, 160));
  }
  return refs.slice(0, MAX_REFS);
}

/**
 * The exact string `stableStringify()` produces for the six-dimension
 * projection. `compactValue()` sorts the keys and drops the names its volatile
 * filter matches; none of `failureMode`, `issueType`, `rootCause`, `scope`,
 * `semanticFact` and `strategy` is one of them, and every value is a string
 * `dimension()` has already bounded, so walking the projection again only
 * rebuilds the shape it was just built from. The literal is written in the
 * sorted order `JSON.stringify` needs, so it escapes the same pairs in the same
 * order.
 *
 * Two checks keep that true, and each catches a different failure.
 * `test/dockyard-domain/knowledge-identity-equivalence.test.js` requires the
 * key to be the sorted projection of **this tree's own** `dimensions`, that
 * projection to expose exactly the six names, and this tree's compaction to keep
 * each of them - so a seventh dimension, a rename or a dropped name in this
 * literal, or a dimension name added to the volatile filter fails there. The
 * same file's pinned differentials (`normalizeKnowledgeEvent()` field for field,
 * `knowledgeKeyOf()` / `canonicalKnowledgeKey()` against the frozen release) pin
 * the values, so a change that alters the identity of an existing record fails
 * there.
 */
function identitySerialization(dimensions) {
  return JSON.stringify({
    failureMode: dimensions.failureMode,
    issueType: dimensions.issueType,
    rootCause: dimensions.rootCause,
    scope: dimensions.scope,
    semanticFact: dimensions.semanticFact,
    strategy: dimensions.strategy,
  });
}

/**
 * The identity a record is recorded under. The canonical key is a hash of the
 * six semantic dimensions alone, so a caller that only compares identities
 * (does this row describe the same subject?) does not need the outcome, the
 * metrics, the recovery proof or the reference projection below.
 */
function knowledgeIdentity(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const explicit = first(input, ["knowledgeKey", "canonicalKnowledgeKey", "semanticKey"]);
  const explicitIssue = first(input, ["issueType", "problemType", "failureType"]);
  const pattern = first(input, ["failureMode", "failurePattern", "patternKey", "errorCode", "signature"]);
  const typeValue = explicitIssue ?? first(input, ["type", "eventType", "kind", "domain"]);
  const problem = first(input, ["problem", "problemDescription", "issue", "gap", "capabilityGap", "problemFingerprint"]);
  const cause = first(input, ["rootCause", "rootCauseHypothesis", "suspectedCause", "cause", "diagnosisRootCause"])
    ?? nested(input, [["diagnosis", "rootCause"], ["diagnosis", "rootCauseHypothesis"], ["failure", "rootCause"], ["failure", "cause"]]);
  const strategyKeys = input.strategyKeyGenerated === true
    ? ["strategyName", "candidateStrategy", "solution", "remedy", "resolution", "fix", "change", "mutation", "definition", "manifest"]
    : ["strategyName", "strategy", "strategyKey", "candidateStrategy", "solution", "remedy", "resolution", "fix", "change", "mutation", "definition", "manifest"];
  const strategyValue = first(input, strategyKeys);
  const explicitSemantic = first(input, ["semanticFact", "semantic", "fact"]);
  const semanticValue = explicitSemantic !== null
    ? explicitSemantic
    : (problem ?? first(input, ["message", "errorMessage", "reason"]));
  const scopeValue = first(input, ["componentId", "affectedComponent", "targetComponent", "capabilityId", "moduleId", "candidateGroup", "scope", "stableScope"]);
  const issueType = dimension(typeValue ?? (problem !== null ? "problem" : null));
  const failureMode = dimension(pattern ?? ((!issueType && (input?.error || input?.severity === "error")) ? first(input, ["message", "errorMessage"]) : null));
  const rootCause = dimension(cause);
  const strategy = dimension(strategyValue, { object: typeof strategyValue === "object" });
  const semanticFact = dimension(semanticValue);
  const scope = dimension(scopeValue, { numbers: false });
  const dimensions = { issueType, rootCause, strategy, failureMode, semanticFact, scope };
  const hasUsefulType = issueType && !GENERIC_TYPES.has(issueType);
  // The record is knowledge-bearing when one of the five specific dimensions
  // carries signal, or when the issue type is specific enough to pair with a
  // scope; the canonical key is the hash of those dimensions. Only a record
  // whose dimensions carry no signal at all is decided by the explicit key —
  // which needs its own full text normalization — so that normalization is
  // skipped whenever the condition below already answers the question. Every
  // caller that only compares identities (`knowledgeKeyOf`) therefore reads one
  // less normalized text per scanned row, and the returned key is unchanged: a
  // normalized text can never keep the ":" that the canonical-prefix test
  // below looks for.
  if (rootCause || strategy || failureMode || semanticFact || (hasUsefulType && scope)) {
    return { knowledgeKey: "knowledge:" + hash(identitySerialization(dimensions)), dimensions };
  }
  const explicitKey = explicit === null ? "" : normalizeText(explicit, { dynamicNumbers: false });
  if (!explicitKey) return null;
  return { knowledgeKey: explicitKey.startsWith("knowledge:") ? explicitKey : "knowledge:" + hash(identitySerialization(dimensions)), dimensions };
}

/** Normalize an Evolution record into stable issue/root/strategy/failure semantics. */
export function normalizeKnowledgeEvent(input = {}, { sourceCollection = "event", now = new Date() } = {}) {
  const identity = knowledgeIdentity(input);
  if (!identity) return null;
  const { dimensions } = identity;
  const { issueType, rootCause, strategy, failureMode, semanticFact, scope } = dimensions;
  const status = normalizedStatus(input);
  const outcome = outcomeOf(input, status);
  const source = String(sourceCollection || "event");
  const eventId = first(input, ["eventId", "executionEventId", "bridgeEventId", "canonicalEventId"]);
  const sourceId = eventReference(input);
  const verifiedLossKinds = normalizeVerifiedLossKinds(input.verifiedLossKinds);
  const applicability = normalizeVerifiedApplicability(input.applicability ?? input.verifiedApplicability);
  const substantive = substantiveConclusionFields(input);
  const failureId = failureEventId(input);
  return {
    knowledgeKey: identity.knowledgeKey,
    dimensions,
    issueType: issueType || null,
    problemType: issueType || null,
    rootCause: rootCause || null,
    strategy: strategy || null,
    failureMode: failureMode || null,
    semanticFact: semanticFact || null,
    scope: scope || null,
    sourceCollection: source,
    sourceId: sourceId === null ? null : String(sourceId),
    sourceRef: sourceReference(source, input),
    eventId: eventId === null ? null : String(eventId),
    occurredAt: occurredAt(input, now),
    status: status || null,
    outcome,
    confidence: confidenceOf(input, outcome),
    metrics: metricValues(input),
    fitness: numeric(first(input, ["fitnessScore", "fitness", "qualityScore"])),
    recovery: recoveryOf(input),
    regression: input.regression === true || outcome === "regression",
    contradiction: contradictionOf(input),
    forceRecord: input.forceRecord === true,
    irreplaceableEvidence: input.irreplaceableEvidence === true || input.criticalEvidence === true,
    lineageId: first(input, ["lineageId", "generationId", "sourceGenerationId", "rootLineageId"]),
    relations: relationRefs(input),
    generation: numeric(input.generation),
    delta: eventDelta(input.knowledgeCount ?? input.occurrenceDelta ?? 1),
    ...(verifiedLossKinds ? { verifiedLossKinds } : {}),
    ...(applicability ? { applicability } : {}),
    ...(substantive ? { substantiveDecision: substantive.decision, substantiveAt: substantive.at } : {}),
    ...(failureId ? { failureId } : {}),
  };
}

export function canonicalKnowledgeKey(input = {}, options = {}) {
  if (typeof input === "string" && input.startsWith("knowledge:")) return input;
  if (input?.knowledgeKey && input?.dimensions) return input.knowledgeKey;
  return knowledgeKeyOf(input);
}

/**
 * The canonical key `normalizeKnowledgeEvent` computes for a record, obtained
 * without materialising the outcome, metrics, recovery and reference fields
 * that no identity comparison reads. This is the exact key
 * `normalizeKnowledgeEvent(input).knowledgeKey`, not the stored
 * `input.knowledgeKey`, so a caller that must recompute identity from the
 * record's own fields gets the recomputed value.
 */
export function knowledgeKeyOf(input = {}) {
  return knowledgeIdentity(input)?.knowledgeKey ?? null;
}

function emptyEffectStats() { return { successCount: 0, failureCount: 0, neutralCount: 0, regressionCount: 0, fitnessCount: 0, fitnessSum: 0, fitnessMean: null, bestFitness: null, worstFitness: null, successRate: null, metrics: {} }; }

/**
 * One stored metric accumulator with every field bounded. A row written before
 * the counters saturated can hold a non-finite `sum` or `count`, and JSON would
 * store it back as `null`.
 */
function metricAccumulator(stat, fallback = 0) {
  const source = stat && typeof stat === "object" ? stat : null;
  const last = clampAccumulator(source?.last ?? fallback);
  const count = accumulateCount(0, source?.count);
  const sum = accumulatorSum(0, source?.sum);
  return { count, sum, min: Math.min(clampAccumulator(source?.min ?? last), last), max: Math.max(clampAccumulator(source?.max ?? last), last), last, mean: sum / Math.max(1, count) };
}

function mergeMetricStats(current, values, delta) {
  const output = { ...(current && typeof current === "object" ? current : {}) };
  for (const [key, value] of Object.entries(values ?? {})) {
    const n = numeric(value);
    if (n === null) continue;
    // Only an own accumulator counts as the previous one: `output[key]` would
    // otherwise read `Object.prototype` for a name like `__proto__`.
    const stored = Object.hasOwn(output, key) ? output[key] : undefined;
    const previous = stored && typeof stored === "object" ? metricAccumulator(stored, n) : { count: 0, sum: 0, min: n, max: n, last: n };
    // The metric name comes from the payload, so it can be `__proto__`; a plain
    // assignment would reach the prototype setter and lose the metric.
    Object.defineProperty(output, key, { value: metricAccumulator({ count: accumulateCount(previous.count, delta), sum: accumulatorSum(previous.sum, n * delta), min: Math.min(previous.min, n), max: Math.max(previous.max, n), last: n }, n), enumerable: true, configurable: true, writable: true });
  }
  // Every stored stat, including the ones this event does not measure, is
  // repaired on the way through.
  for (const [key, stat] of Object.entries(output)) {
    if (!stat || typeof stat !== "object") continue;
    Object.defineProperty(output, key, { value: metricAccumulator(stat), enumerable: true, configurable: true, writable: true });
  }
  return Object.fromEntries(Object.keys(output).slice(0, MAX_METRICS).map((key) => [key, output[key]]));
}

function mergeEffects(previous, event, delta) {
  const old = { ...emptyEffectStats(), ...(previous && typeof previous === "object" ? previous : {}) };
  // Repair every counter first: the ones this event does not increment would
  // otherwise carry a legacy non-finite value forward untouched.
  for (const key of ["successCount", "failureCount", "neutralCount", "regressionCount", "fitnessCount"]) old[key] = accumulateCount(old[key], 0);
  old.fitnessSum = accumulatorSum(old.fitnessSum, 0);
  for (const key of ["bestFitness", "worstFitness"]) if (old[key] !== null && old[key] !== undefined) old[key] = clampAccumulator(old[key]);
  if (event.outcome === "success") old.successCount = accumulateCount(old.successCount, delta);
  else if (event.outcome === "failure") old.failureCount = accumulateCount(old.failureCount, delta);
  else old.neutralCount = accumulateCount(old.neutralCount, delta);
  if (event.regression) old.regressionCount = accumulateCount(old.regressionCount, delta);
  if (event.fitness !== null) {
    old.fitnessCount = accumulateCount(old.fitnessCount, delta);
    old.fitnessSum = accumulatorSum(old.fitnessSum, event.fitness * delta);
    old.fitnessMean = old.fitnessSum / Math.max(1, old.fitnessCount);
    old.bestFitness = old.bestFitness === null || old.bestFitness === undefined ? event.fitness : Math.max(clampAccumulator(old.bestFitness), event.fitness);
    old.worstFitness = old.worstFitness === null || old.worstFitness === undefined ? event.fitness : Math.min(clampAccumulator(old.worstFitness), event.fitness);
  }
  const total = old.successCount + old.failureCount;
  old.successRate = total > 0 ? old.successCount / total : null;
  old.metrics = mergeMetricStats(old.metrics, event.metrics, delta);
  return old;
}

function appendBounded(values, value, limit) {
  const list = Array.isArray(values) ? values.filter((item) => item !== undefined && item !== null).map(clone) : [];
  if (value !== undefined && value !== null && !list.some((item) => stableStringify(item) === stableStringify(value))) list.push(clone(value));
  return list.slice(-limit);
}

/**
 * The recent event ids kept on a knowledge record, newest last, plus how many
 * ids the window dropped.
 *
 * This is a bounded replay guard, not the authoritative ledger. The domain
 * store keeps the exact `applied` map it consults before any mutation, and the
 * memory bridge keeps the last 4096 host event ids, so a replay older than this
 * window is recognised before it reaches this merge. If one does reach it,
 * `eventIdsDropped` on the record says the window no longer covers its history
 * instead of the record looking complete.
 */
function appendEventIds(values, value, limit = MAX_EVENT_IDS) {
  const ids = Array.isArray(values) ? values.filter((id) => id !== undefined && id !== null).map(clone) : [];
  if (value !== undefined && value !== null) {
    const id = String(value);
    if (!ids.some((existing) => String(existing) === id)) ids.push(id);
  }
  return { ids: ids.slice(-limit), dropped: Math.max(0, ids.length - limit) };
}
function timeValue(value) { const parsed = Date.parse(String(value ?? "")); return Number.isFinite(parsed) ? parsed : 0; }
function compactEvidence(event) {
  if (!event?.sourceId && !event?.eventId && !event?.sourceRef) return null;
  return { source: event.sourceCollection, id: event.sourceId ?? event.eventId ?? null, at: event.occurredAt, outcome: event.outcome, status: event.status, digest: hash({ dimensions: event.dimensions, outcome: event.outcome, metrics: event.metrics, recovery: event.recovery }) };
}
function trendFor(previous, event, effects) {
  const recent = appendBounded(previous?.recent, { at: event.occurredAt, outcome: event.outcome, confidence: event.confidence, regression: event.regression }, MAX_RECENT);
  const last = recent.at(-1);
  const total = effects.failureCount + effects.successCount;
  return { window: MAX_RECENT, recent, lastOutcome: last?.outcome ?? null, direction: event.regression ? "worsening" : total === 0 || effects.failureCount === 0 ? "stable" : "mixed", failureRate: total > 0 ? effects.failureCount / total : 0, successRate: effects.successRate, regressionCount: effects.regressionCount };
}

/** Merge one event into a bounded canonical accumulator. */
export function mergeKnowledgeEntry(previous, event, { now = new Date() } = {}) {
  if (!event?.knowledgeKey) return previous ? clone(previous) : null;
  const at = event.occurredAt || occurredAt({}, now);
  const delta = eventDelta(event.delta);
  const old = previous && typeof previous === "object" ? previous : null;
  const oldCount = accumulateCount(0, old?.count ?? old?.occurrenceCount ?? 0);
  const nextCount = accumulateCount(oldCount, delta);
  const effects = mergeEffects(old?.effectStats, event, delta);
  const firstSeen = old?.firstSeen && timeValue(old.firstSeen) <= timeValue(at) ? old.firstSeen : at;
  const lastSeen = old?.lastSeen && timeValue(old.lastSeen) >= timeValue(at) ? old.lastSeen : at;
  const sourceCollection = event.sourceCollection || old?.lastSourceCollection || "event";
  const sourceCounts = { ...(old?.sourceCounts && typeof old.sourceCounts === "object" ? old.sourceCounts : {}) };
  // The spread above defines own properties, so only an own key is a previous
  // count; and the name can be `__proto__`, which a plain assignment would hand
  // to the prototype setter instead of defining.
  const sourceCount = Object.hasOwn(sourceCounts, sourceCollection) ? sourceCounts[sourceCollection] : 0;
  Object.defineProperty(sourceCounts, sourceCollection, { value: accumulateCount(sourceCount, delta), enumerable: true, configurable: true, writable: true });
  const lineageRef = event.lineageId === null || event.lineageId === undefined ? null : String(event.lineageId);
  const evidence = compactEvidence(event);
  const eventIdWindow = appendEventIds(old?.eventIds, event.eventId);
  const droppedEventIds = accumulateCount(old?.eventIdsDropped, eventIdWindow.dropped);
  const previousSuccess = old?.lastOutcome === "success" || Number(old?.effectStats?.successCount) > 0;
  const regression = Boolean(event.regression || (previousSuccess && event.outcome === "failure"));
  if (regression && !event.regression) effects.regressionCount = accumulateCount(effects.regressionCount, delta);
  const mergedRelations = (event.relations ?? []).reduce((list, value) => appendBounded(list, value, MAX_REFS), old?.relationRefs);
  // Scoped success facts accumulate per-kind verification epochs on the
  // canonical row. An unscoped success is the historical whole-target
  // resolution and clears any older scope; a failure keeps the fields as
  // historical metadata (the planner's newest-outcome branch still treats it
  // as failure evidence). Rows that never carried a scope keep exact bytes.
  let verifiedScopes = Array.isArray(old?.verifiedLossScopes)
    ? old.verifiedLossScopes.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry)).map(clone).slice(-MAX_VERIFIED_LOSS_SCOPES)
    : (Array.isArray(old?.verifiedLossKinds) && old.verifiedLossKinds.length > 0
      ? [{ kinds: [...old.verifiedLossKinds], applicability: old?.applicability ? clone(old.applicability) : null, at: old.lastSeen ?? at }]
      : []);
  const scopedSuccess = event.outcome === "success"
    && Array.isArray(event.verifiedLossKinds) && event.verifiedLossKinds.length > 0;
  if (event.outcome === "success") {
    if (scopedSuccess) {
      const kinds = [...event.verifiedLossKinds].sort();
      const applicability = event.applicability ? clone(event.applicability) : null;
      const scopeIdentity = (entry) => stableStringify([entry?.kinds ?? [], entry?.applicability ?? null]);
      const incoming = { kinds, applicability, at };
      const identity = scopeIdentity(incoming);
      const existing = verifiedScopes.findIndex((entry) => scopeIdentity(entry) === identity);
      if (existing >= 0) verifiedScopes[existing] = { ...verifiedScopes[existing], ...incoming };
      else verifiedScopes.push(incoming);
      verifiedScopes.sort((left, right) => (timeValue(left?.at) - timeValue(right?.at))
        || (scopeIdentity(left) < scopeIdentity(right) ? -1 : scopeIdentity(left) > scopeIdentity(right) ? 1 : 0));
      if (verifiedScopes.length > MAX_VERIFIED_LOSS_SCOPES) verifiedScopes = verifiedScopes.slice(-MAX_VERIFIED_LOSS_SCOPES);
    } else {
      verifiedScopes = [];
    }
  }
  const verifiedLossKinds = verifiedScopes.flatMap((entry) => Array.isArray(entry.kinds) ? entry.kinds : []).sort()
    .filter((kind, index, list) => list.indexOf(kind) === index);
  const latestScopeApplicability = [...verifiedScopes].reverse().find((entry) => entry?.applicability)?.applicability ?? null;
  const oldSubstantive = substantiveConclusionFields(old);
  const incomingSubstantive = substantiveConclusionFields(event);
  const substantive = incomingSubstantive
    && (!oldSubstantive || timeValue(incomingSubstantive.at) >= timeValue(oldSubstantive.at))
    ? incomingSubstantive : oldSubstantive;
  const next = {
    id: old?.id ?? event.knowledgeKey,
    knowledgeKey: event.knowledgeKey,
    schema: 1,
    canonical: true,
    retention: "CANONICAL_KNOWLEDGE",
    state: (regression || event.contradiction) ? "REGRESSED" : (event.outcome === "success" || old?.state === "KNOWN" ? "KNOWN" : (old?.state ?? "LEARNING")),
    issueType: old?.issueType || event.issueType || null,
    problemType: old?.problemType || event.problemType || null,
    rootCause: old?.rootCause || event.rootCause || null,
    strategy: old?.strategy || event.strategy || null,
    failureMode: old?.failureMode || event.failureMode || null,
    semanticFact: old?.semanticFact || event.semanticFact || null,
    scope: old?.scope || event.scope || null,
    count: nextCount,
    occurrenceCount: nextCount,
    firstSeen,
    lastSeen,
    lastSourceCollection: sourceCollection,
    lastStatus: event.status ?? old?.lastStatus ?? null,
    lastOutcome: event.outcome,
    sourceCounts,
    sourceRefs: appendBounded(old?.sourceRefs, event.sourceRef, MAX_REFS),
    lineageRefs: appendBounded(old?.lineageRefs, lineageRef, MAX_REFS),
    relationRefs: mergedRelations,
    eventIds: eventIdWindow.ids,
    // Only present once the window has dropped an id: a record that has never
    // rolled keeps exactly the bytes it kept before.
    ...(droppedEventIds > 0 ? { eventIdsDropped: droppedEventIds } : {}),
    evidenceCount: accumulateCount(old?.evidenceCount, delta),
    recentEvidence: appendBounded(old?.recentEvidence, evidence, MAX_RECENT),
    confidence: oldCount > 0 ? ((Number(old?.confidence) || 0.5) * oldCount + event.confidence * delta) / Math.max(1, oldCount + delta) : event.confidence,
    effectStats: effects,
    effects: clone(effects),
    successCount: effects.successCount,
    failureCount: effects.failureCount,
    successRate: effects.successRate,
    fitnessMean: effects.fitnessMean,
    regressionCount: effects.regressionCount,
    trend: trendFor(old?.trend, event, effects),
    // A tool recovery row describes the latest recovery fact for the target.
    // An unbound legacy recovery carries no failure identity and must clear an
    // older guarded binding instead of inheriting it: otherwise the newer
    // legacy recovery would keep pointing at the old failure and never resolve
    // the failure it followed. Other fact families keep their accumulated
    // recovery evidence.
    recovery: event.issueType === "tool recovery"
      ? (event.recovery ?? null)
      : (event.recovery ?? old?.recovery ?? null),
    recoveryRefs: appendBounded(old?.recoveryRefs, event.recovery ? (event.sourceRef ?? event.sourceId ?? event.eventId) : null, MAX_REFS),
    contradicted: Boolean(old?.contradicted || event.contradiction),
    contradictionCount: accumulateCount(old?.contradictionCount, event.contradiction ? delta : 0),
    revision: (Number(old?.revision) || 0) + (event.contradiction ? 1 : 0),
    learned: Boolean(old?.learned || event.outcome === "success" || event.sourceCollection === "learnings" || event.sourceCollection === "strategies" || event.sourceCollection === "promotions"),
    updatedAt: lastSeen,
    ...(substantive ? { substantiveDecision: substantive.decision, substantiveAt: substantive.at } : {}),
    ...(event.issueType === "tool outcome" && failureEventId(event)
      ? { failureId: failureEventId(event) } : {}),
    ...(verifiedScopes.length > 0 ? {
      verifiedLossKinds,
      verifiedLossScopes: verifiedScopes,
      ...(latestScopeApplicability ? { applicability: clone(latestScopeApplicability) } : {}),
    } : {}),
  };
  if (event.contradiction) next.lastCorrectionAt = at;
  return next;
}

export function isDuplicateKnowledgeEvent(previous, event) {
  return Boolean(previous && event?.eventId && Array.isArray(previous.eventIds) && previous.eventIds.includes(String(event.eventId)));
}
export function isKnowledgeCritical(event = {}, { collection = event.sourceCollection } = {}) {
  return Boolean(event.forceRecord || event.irreplaceableEvidence || event.regression || event.contradiction || event.recovery || ACTIVE_STATES.has(event.status) || collection === "lineage" || collection === "tombstones");
}
export function sourceRetentionLimit(event = {}, { collection = event.sourceCollection } = {}) {
  if (collection === "lineage") return Number.POSITIVE_INFINITY;
  // Keep a small variant set so canonical winner selection can compare
  // measured strategies; identical replays are folded by the writer.
  if (collection === "strategies" || collection === "promotions") return 2;
  if (collection === "experiments" && event.outcome === "failure") return 3;
  if (collection === "observations" && event.outcome === "failure") return 3;
  if (collection === "observations" && event.recovery) return 1;
  return 1;
}
export function sourceEventReference(collection, input) { return sourceReference(collection, input); }
export function knowledgeDigest(input, options = {}) { const event = input?.knowledgeKey && input?.dimensions ? input : normalizeKnowledgeEvent(input, options); return event ? hash({ key: event.knowledgeKey, outcome: event.outcome, metrics: event.metrics }) : null; }
