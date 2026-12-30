// Extracted domain algorithms; no legacy runtime imports. See domain-extraction-report.md.
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { appendFile, copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { ValidationError } from "./errors.js";
import { redactCredentialShapes } from "../error-boundary.js";
import { normalizeComponentDefinition } from "./manifest.js";
import { inspectArchiveIntegrity } from "../archive-stage.js";
import { canonicalKnowledgeKey, isDuplicateKnowledgeEvent, isKnowledgeCritical, knowledgeKeyOf, mergeKnowledgeEntry, normalizeKnowledgeEvent, sourceEventReference, sourceRetentionLimit } from "./knowledge.js";
function clone(value) {
  if (value === undefined || value === null) return value;
  try {
    return structuredClone(value);
  } catch {
    if (Array.isArray(value)) return value.map(clone);
    if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clone(entry)]));
    return typeof value === "function" ? undefined : value;
  }
}

function stableMemoryValue(value) {
  if (Array.isArray(value)) return value.map(stableMemoryValue);
  if (!value || typeof value !== "object") return value === undefined ? null : value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableMemoryValue(value[key])]));
}

function memoryStateFingerprint(value) {
  return createHash("sha256").update(JSON.stringify(stableMemoryValue(value ?? {}))).digest("hex");
}

function readonlyProjection(value, label = "evolution state") {
  const error = () => {
    const failure = new Error(`E_MUTATION_AUTHORITY_REQUIRED: ${label} projection is read-only`);
    failure.code = "E_MUTATION_AUTHORITY_REQUIRED";
    return failure;
  };
  const seen = new WeakMap();
  const protect = (entry) => {
    if (!entry || typeof entry !== "object") return entry;
    if (entry instanceof Date) return new Date(entry.getTime());
    if (seen.has(entry)) return seen.get(entry);
    const target = Array.isArray(entry) ? [] : {};
    const projection = new Proxy(target, {
      set() { throw error(); },
      defineProperty() { throw error(); },
      deleteProperty() { throw error(); },
    });
    seen.set(entry, projection);
    for (const key of Reflect.ownKeys(entry)) {
      if (Array.isArray(target) && key === "length") continue;
      const descriptor = Object.getOwnPropertyDescriptor(entry, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value")) continue;
      Object.defineProperty(target, key, {
        value: protect(descriptor.value), enumerable: descriptor.enumerable,
        configurable: true, writable: true,
      });
    }
    return projection;
  };
  return protect(value);
}

function timestamp(clock) {
  const value = typeof clock === "function" ? clock() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function id(prefix) {
  return `${prefix}:${Date.now().toString(36)}:${randomUUID()}`;
}

const SENSITIVE_KEY_PARTS = Object.freeze([
  "accesstoken", "refreshtoken", "token", "secret", "credential", "credentialref", "apikey", "password", "privatekey",
]);

/**
 * `isSensitiveKey()` is a pure function of its key string, and `redact()` asks
 * it about the same small set of field names (plus the empty array key) on
 * every record it walks. Remembering the answer removes a normalization and a
 * nine-needle scan from that per-field hot path.
 *
 * Separators are removed before the comparison, so `apiKey`, `api_key` and
 * `api-key` are one key name - the same normalization `observation.js` and
 * `governance/helpers.js` use. Without it the needles only matched the one
 * spelling each is written in, and a record that carried a credential under
 * another spelling was persisted with it intact.
 *
 * The cache is bounded because keys come from the payload being redacted and a
 * caller can supply arbitrarily many distinct ones; FIFO eviction keeps the
 * resident set at `SENSITIVE_KEY_CACHE_MAX` entries. Only primitive strings are
 * cached: `String(key)` on a non-string can run user code or be stateful, so
 * those inputs keep the original compute-every-time path and the exact answer
 * they had before. A `Map` is used rather than an object so keys such as
 * `__proto__` stay ordinary entries, and a cache value is always a boolean
 * (never `undefined`), so a hit can be detected with `!== undefined`.
 *
 * A key is remembered only when it is short enough to be a field name. The
 * entry count alone is not a memory bound: the map stores the caller's string,
 * and a payload can carry a few hundred distinct multi-hundred-kilobyte names.
 * Those are classified on the compute path and never retained; a real schema
 * name is far below `SENSITIVE_KEY_CACHE_KEY_MAX`, so the hit rate is
 * unaffected while the worst-case retained bytes stay
 * `SENSITIVE_KEY_CACHE_MAX * SENSITIVE_KEY_CACHE_KEY_MAX` characters.
 */
const SENSITIVE_KEY_CACHE_MAX = 512;
const SENSITIVE_KEY_CACHE_KEY_MAX = 128;
const sensitiveKeyCache = new Map();

function isSensitiveKey(key) {
  if (typeof key !== "string") {
    const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
    return SENSITIVE_KEY_PARTS.some((needle) => normalized.includes(needle));
  }
  const cacheable = key.length <= SENSITIVE_KEY_CACHE_KEY_MAX;
  if (cacheable) {
    const cached = sensitiveKeyCache.get(key);
    if (cached !== undefined) return cached;
  }
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");
  const sensitive = SENSITIVE_KEY_PARTS.some((needle) => normalized.includes(needle));
  if (!cacheable) return sensitive;
  if (sensitiveKeyCache.size >= SENSITIVE_KEY_CACHE_MAX) {
    sensitiveKeyCache.delete(sensitiveKeyCache.keys().next().value);
  }
  sensitiveKeyCache.set(key, sensitive);
  return sensitive;
}

function redact(value, key = "", seen = new WeakSet()) {
  if (isSensitiveKey(key)) return undefined;
  if (value === undefined || value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "function") return undefined;
  if (typeof value !== "object") return String(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return { name: value.name, message: redactCredentialShapes(value.message), code: value.code };
  }
  if (seen.has(value)) return "[Circular]";
  // `seen` is the current ancestor chain, not every object ever visited: an
  // object leaves the set in `finally` before a sibling path is walked, so a
  // shared non-circular reference (a DAG) expands at every position and only a
  // true ancestor cycle becomes "[Circular]".
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => redact(entry, "", seen)).filter((entry) => entry !== undefined);
    // The pairs are collected and defined with `Object.fromEntries()`: an own key
    // named `__proto__` (which `JSON.parse` really creates) must become an own
    // data property, while `output[entryKey] = normalized` would reach
    // `Object.prototype`'s `__proto__` setter, silently drop the key and make the
    // payload the output's prototype.
    const entries = [];
    for (const [entryKey, entry] of Object.entries(value)) {
      const normalized = redact(entry, entryKey, seen);
      if (normalized !== undefined) entries.push([entryKey, normalized]);
    }
    return Object.fromEntries(entries);
  } finally {
    seen.delete(value);
  }
}

function safeRecord(value = {}) {
  const normalized = redact(value);
  if (normalized === undefined) return {};
  if (normalized && typeof normalized === "object" && !Array.isArray(normalized)) return normalized;
  return { value: normalized };
}

function safeDeclarativeValue(value) {
  if (value === undefined || value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value) || (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)) {
    return redact(value);
  }
  return undefined;
}

const EXECUTABLE_COMPONENT_FIELDS = Object.freeze([
  "activate", "deactivate", "healthCheck", "snapshot", "restore", "replace", "provide",
]);

function hasExecutableComponentRuntime(definition = {}) {
  if (EXECUTABLE_COMPONENT_FIELDS.some((field) => typeof definition[field] === "function")) return true;
  if (definition.instance !== undefined && definition.instance !== null) return true;
  const seen = new WeakSet();
  const containsFunction = (value) => {
    if (typeof value === "function") return true;
    if (!value || typeof value !== "object") return false;
    if (seen.has(value)) return false;
    seen.add(value);
    return Object.values(value).some(containsFunction);
  };
  if (containsFunction(definition.value)) return true;
  return (Array.isArray(definition.effects) ? definition.effects : [definition.effects])
    .filter(Boolean)
    .some((effect) => ["before", "apply", "action", "verify", "after", "rollback", "dispose"]
      .some((field) => typeof effect?.[field] === "function"));
}

function resolverKeyFor(definition = {}) {
  return definition.resolverKey
    ?? definition.resolver
    ?? definition.metadata?.resolverKey
    ?? definition.metadata?.resolver
    ?? null;
}

function requiresComponentResolver(definition = {}) {
  return Boolean(definition.requiresResolver || resolverKeyFor(definition) || hasExecutableComponentRuntime(definition));
}

/** Persist only a component manifest; executable hooks and runtime instances stay process-local. */
function durableComponentDefinition(definition = {}) {
  const normalized = normalizeComponentDefinition(definition);
  const {
    activate,
    deactivate,
    healthCheck,
    snapshot,
    restore,
    replace,
    provide,
    instance,
    value,
    health,
    ...manifest
  } = normalized;
  const lifecycle = { ...(manifest.lifecycle ?? {}) };
  for (const field of EXECUTABLE_COMPONENT_FIELDS) delete lifecycle[field];
  const declarativeValue = safeDeclarativeValue(value);
  return safeRecord({
    ...manifest,
    lifecycle,
    resolverKey: resolverKeyFor(normalized),
    requiresResolver: requiresComponentResolver(definition),
    configuration: safeRecord(normalized.configuration),
    policy: safeRecord(normalized.policy),
    ...(declarativeValue === undefined ? {} : { value: declarativeValue }),
  });
}

function definitionFingerprint(definition = {}) {
  return JSON.stringify(durableComponentDefinition(definition));
}

function componentManifestFor(definition = {}) {
  const durable = durableComponentDefinition(definition);
  return safeRecord({
    id: durable.id,
    kind: durable.kind,
    name: durable.name,
    identity: durable.identity,
    version: durable.version,
    capabilities: durable.capabilities,
    provides: durable.provides,
    requires: durable.requires,
    lifecycle: durable.lifecycle,
    durable: true,
    temporary: false,
    disabled: durable.disabled,
    resolverKey: durable.resolverKey,
    requiresResolver: durable.requiresResolver,
    contract: durable.contract,
    metadata: durable.metadata,
  });
}

function strategyTokens(value) {
  const text = typeof value === "string" ? value : JSON.stringify(redact(value ?? {}));
  return new Set(String(text ?? "").toLowerCase().split(/[^a-z0-9一-龥]+/u).map((token) => token.trim()).filter((token) => token.length >= 2));
}
function strategySimilarity(left, right) {
  const a = strategyTokens(left);
  const b = strategyTokens(right);
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) if (b.has(token)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}
function strategyConfidence(entry) {
  const value = Number(entry.outcomeConfidence ?? entry.confidence ?? (entry.status === "promoted" ? 1 : 0));
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}
function strategyRecency(entry, now = Date.now()) {
  const time = Date.parse(entry.recordedAt ?? entry.promotedAt ?? entry.createdAt ?? "");
  if (!Number.isFinite(time)) return 0.5;
  const ageDays = Math.max(0, (now - time) / 86_400_000);
  return Math.max(0, Math.min(1, Math.exp(-ageDays / 90)));
}

// Autonomous supervisor snapshots are an observation cache, not the
// canonical Evolution journal. Their durable sources are cycles, lineage,
// strategies, and strategyMutations. Keep only the control pointer and
// bounded evidence here so a full cycle report is not duplicated in RAM and
// then copied into every aggregate runtime snapshot.
function compactAutonomousEvidence(value = {}) {
  if (!value || typeof value !== "object") return null;
  const latest = value.latest && typeof value.latest === "object" ? value.latest : null;
  const strategy = latest?.strategy && typeof latest.strategy === "object" ? latest.strategy : null;
  const candidate = latest?.candidate && typeof latest.candidate === "object" ? latest.candidate : null;
  const failureIsolation = latest?.failureIsolation && typeof latest.failureIsolation === "object" ? latest.failureIsolation : null;
  return {
    id: latest?.id ?? latest?.cycleId ?? null,
    cycleId: latest?.cycleId ?? null,
    generation: latest?.generation ?? null,
    status: latest?.status ?? null,
    decision: latest?.decision ?? null,
    fitness: latest?.fitness ?? null,
    timeout: latest?.timeout ?? false,
    strategy: strategy ? {
      id: strategy.id ?? strategy.strategyId ?? strategy.strategyKey ?? null,
      strategyKey: strategy.strategyKey ?? null,
      name: strategy.name ?? null,
    } : null,
    candidate: candidate ? {
      id: candidate.id ?? candidate.componentId ?? null,
      componentId: candidate.componentId ?? candidate.id ?? null,
      version: candidate.version ?? null,
      status: candidate.status ?? null,
    } : null,
    metrics: safeRecord(latest?.metrics ?? {}),
    resourceMetrics: safeRecord(latest?.resourceMetrics ?? {}),
    failureIsolation: failureIsolation ? {
      isolated: failureIsolation.isolated ?? false,
      errorContained: failureIsolation.errorContained ?? true,
      registryRestored: failureIsolation.registryRestored ?? true,
      registryCorruption: failureIsolation.registryCorruption ?? false,
      registryCorruptionDetected: failureIsolation.registryCorruptionDetected ?? false,
      orphanCount: failureIsolation.orphanCount ?? 0,
      detectedOrphanComponents: failureIsolation.detectedOrphanComponents ?? 0,
      detectedOrphanEffects: failureIsolation.detectedOrphanEffects ?? 0,
      memoryPollution: failureIsolation.memoryPollution ?? false,
    } : null,
  };
}

function compactAutonomousState(value = {}) {
  const source = safeRecord(value);
  for (const key of ["supervisor", "trialSupervisor"]) {
    const current = source[key];
    if (!current || typeof current !== "object") continue;
    const decisions = Array.isArray(current.decisions)
      ? current.decisions.slice(-20).map((entry) => safeRecord({
        action: entry?.action ?? null,
        reason: entry?.reason ?? null,
        trigger: entry?.trigger ?? null,
        sampleCount: entry?.sampleCount ?? null,
        decidedAt: entry?.decidedAt ?? null,
      }))
      : [];
    const tree = Array.isArray(current.strategyEvolutionTree) ? current.strategyEvolutionTree : [];
    const latestMutation = tree.at(-1);
    source[key] = {
      status: current.status ?? null,
      running: current.running ?? false,
      mode: current.mode ?? null,
      bounded: current.bounded ?? true,
      intervalMs: current.intervalMs ?? null,
      cycleTimeoutMs: current.cycleTimeoutMs ?? null,
      maxCycles: current.maxCycles ?? null,
      historyCount: current.historyCount ?? 0,
      generationCount: current.generationCount ?? 0,
      consecutiveFailures: current.consecutiveFailures ?? 0,
      regressions: current.regressions ?? 0,
      crashes: current.crashes ?? 0,
      circuitOpen: current.circuitOpen ?? false,
      stopRequested: current.stopRequested ?? false,
      stopReason: current.stopReason ?? null,
      startedAt: current.startedAt ?? null,
      endedAt: current.endedAt ?? null,
      lastSuccessAt: current.lastSuccessAt ?? null,
      lastError: current.lastError ?? null,
      decisions,
      latest: compactAutonomousEvidence(current),
      strategyEvolutionTreeCount: tree.length || Number(current.strategyEvolutionTreeCount) || 0,
      latestStrategyMutationId: latestMutation?.id ?? current.latestStrategyMutationId ?? null,
    };
  }
  return source;
}

const MEMORY_TOMBSTONE = "__evolutionTombstone";
const MEMORY_CONSOLIDATED = "__evolutionConsolidated";
// The JSONL record separator, as the byte an append must land after.
const NEWLINE_BYTE = 0x0a;
// At most this many cold-archive faults are remembered per collection.
const ARCHIVE_FAULT_LIMIT = 16;
// Faults a scan reported over bytes that could not become records. `torn-tail`
// is the active file's incomplete final line - an append that did not finish,
// which the next append quarantines and repairs - and stays out of this set
// because a restart after an interrupted append is expected to leave one.
const HARD_ARCHIVE_FAULTS = new Set(["invalid-line", "unusable-line", "unreadable", "missing-segment"]);
const DEFAULT_ARCHIVE_TARGET_BYTES = 8 * 1024 * 1024;
const DEFAULT_ARCHIVE_HARD_CEILING_BYTES = 16 * 1024 * 1024;
// Rows of canonical knowledge that stay in the hot window of a file-backed
// store. This is deliberately smaller than `maxEntries` (the non-archive bound):
// every durable commit writes the whole aggregate - and an archive-changing
// transaction writes it twice, once in the pending record and once as the
// committed document - so a 1,000-row knowledge window is most of a multi-MB
// payload per observation, while the cold archive already holds the complete
// history and every read merges through it. `maxEntries` still caps the window
// when it is configured smaller than this bound, and the non-archive bound is
// unchanged for stores without a durable archive.
const KNOWLEDGE_HOT_ENTRIES = 200;
// Rows of a cold archive the parse cache keeps parsed. The cache always keeps
// the ordered key table (so an append, a knowledge lookup and a `query` never
// walk the archive again) and materialises a row outside this window from its
// own line. The window is what makes the reads that ask for trailing history
// cheap without retaining the whole archive: `historyWindow` returns at most 50
// rows, and the experience recall's ordinary scan is bounded by its own
// `maxConsidered` (2,000). Both caps apply, so a collection whose rows are large
// cannot turn the window into a second copy of its archive.
const ARCHIVE_ROW_WINDOW_ROWS = 2048;
const ARCHIVE_ROW_WINDOW_BYTES = 4 * 1024 * 1024;
// Bytes one archive scan reads at a time. A scan needs every line of a file as
// text and one digest of the file's decoded content; reading the file into one
// string to get them costs an allocation per byte, and the whole-file read is
// not something a caller can avoid after it started. One chunk per read keeps
// the peak bounded by this constant plus the longest line.
const ARCHIVE_SCAN_CHUNK_BYTES = 1024 * 1024;
const RETIREMENT_STATES = new Set([
  "REJECTED", "FAILED", "REVERTED", "ROLLED_BACK", "ROLLBACK",
  "SUPERSEDED", "DUPLICATE", "REDUNDANT", "CONSOLIDATED", "TOMBSTONE",
]);
const ACTIVE_STATES = new Set([
  "ACTIVE", "RUNNING", "PENDING", "PROPOSED", "CANDIDATE", "TESTED",
  "AWAITING_CONFIRMATION", "EXPERIMENTAL", "CANARY", "PROVISIONAL",
  "IN_PROGRESS", "OBSERVING",
]);
const RETAINED_JOURNAL_COLLECTIONS = new Set(["journal", "selections"]);
const EXECUTION_BRIDGE_EVENT_TYPES = new Set([
  "proposal-created",
  "trial-completed",
  "measurement-completed",
  "experiment-rejected",
  "failure-learned",
  "promotion-succeeded",
  "promotion-reverted",
  "canary-passed",
  "canary-failed",
]);

function lifecycleState(entry = {}) {
  const value = entry.lifecycleState ?? entry.lifecycle ?? entry.retentionState ?? entry.status ?? entry.decision ?? "";
  return String(value).trim().toUpperCase().replace(/[ -]+/g, "_");
}

function semanticCapability(collection, entry = {}) {
  const explicit = entry.capabilityId ?? entry.capability ?? entry.capabilityKey;
  if (explicit !== undefined && explicit !== null && String(explicit).trim()) return String(explicit);
  if (entry.lineageId !== undefined && entry.lineageId !== null && String(entry.lineageId).trim()) return "lineage:" + String(entry.lineageId);
  const target = entry.targetComponent ?? entry.componentId ?? entry.patternKey ?? entry.target?.id ?? entry.target ?? entry.problem ?? entry.type ?? "unknown";
  return collection + ":" + (normalizePatternText(target).slice(0, 160) || "unknown");
}

function semanticFingerprint(collection, entry = {}) {
  const payload = {
    collection,
    capability: semanticCapability(collection, entry),
    lineageId: entry.lineageId ?? null,
    patternKey: normalizePatternText(entry.patternKey ?? entry.signature ?? entry.type ?? ""),
    problem: normalizePatternText(entry.problem ?? entry.message ?? entry.rootCause ?? ""),
    decision: lifecycleState(entry),
    change: redact(entry.change ?? entry.mutation ?? {}),
    failureConditions: redact(entry.failureConditions ?? entry.failureCondition ?? {}),
  };
  return "fp:" + createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function problemFingerprint(entry = {}) {
  const payload = {
    patternKey: normalizePatternText(entry.patternKey ?? entry.signature ?? entry.type ?? ""),
    problem: normalizePatternText(entry.problem ?? entry.message ?? entry.rootCause ?? ""),
    componentId: entry.componentId ?? entry.targetComponent ?? entry.capabilityId ?? null,
    environment: redact(entry.environment ?? entry.context ?? {}),
    runtimeVersion: entry.runtimeVersion ?? entry.version ?? null,
  };
  return "problem:" + createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function candidateFingerprint(entry = {}, resolvedProblem = null) {
  const payload = {
    problemFingerprint: resolvedProblem ?? entry.problemFingerprint ?? problemFingerprint(entry),
    change: redact(entry.change ?? entry.mutation ?? entry.component ?? entry.definition ?? {}),
    strategy: redact(entry.strategy ?? entry.strategyKey ?? null),
    target: entry.targetComponent ?? entry.componentId ?? entry.target ?? null,
    metrics: redact(entry.metrics ?? entry.expectedImprovement ?? {}),
    runtimeVersion: entry.runtimeVersion ?? entry.version ?? null,
    environment: redact(entry.environment ?? entry.context ?? {}),
    previousResult: redact(entry.previousResult ?? entry.previousOutcome ?? entry.outcome ?? null),
  };
  return "candidate:" + createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function stableCanonicalEvidence(entry = {}) {
  const evidence = entry.evidence && typeof entry.evidence === "object" ? entry.evidence : {};
  const stability = entry.stability && typeof entry.stability === "object" ? entry.stability : {};
  // Real promote-path strategies carry their evaluation nested under
  // evidence.evaluation ({ eligible, evaluation: { validationRuns, ... } });
  // reading it here keeps canonical derivation grounded in actual promotion
  // evidence instead of requiring producers to flatten their payloads.
  const nestedEvaluation = evidence.evaluation && typeof evidence.evaluation === "object" ? evidence.evaluation : {};
  const nestedRuns = Number(nestedEvaluation.evaluation?.validationRuns ?? nestedEvaluation.validationRuns ?? 0);
  const promotionVerified = evidence.promotionId != null
    && nestedEvaluation.eligible === true
    && Number.isFinite(nestedRuns) && nestedRuns >= 1;
  const runs = Number(entry.validationRuns ?? evidence.validationRuns ?? stability.validationRuns ?? stability.samples ?? 0);
  const regressionPassed = entry.regressionPassed ?? evidence.regressionPassed ?? stability.regressionPassed;
  return entry.canonical === true
    || lifecycleState(entry) === "CANONICAL"
    || entry.stabilityVerified === true
    || stability.verified === true
    || promotionVerified
    || (regressionPassed === true && Number.isFinite(runs) && runs >= 1);
}

function compactCycleRecord(entry = {}) {
  const observations = Array.isArray(entry.observations) ? entry.observations : [];
  const stages = Array.isArray(entry.stages) ? entry.stages : [];
  return safeRecord({
    id: entry.id ?? entry.cycleId ?? id("cycle"),
    cycleId: entry.cycleId ?? entry.id ?? null,
    generation: entry.generation ?? null,
    generationId: entry.generationId ?? null,
    lineageId: entry.lineageId ?? null,
    parentVersion: entry.parentVersion ?? null,
    startedAt: entry.startedAt ?? null,
    endedAt: entry.endedAt ?? null,
    recordedAt: entry.recordedAt ?? null,
    status: entry.status ?? "observed",
    decision: entry.decision ?? null,
    retention: "CONSOLIDATED",
    [MEMORY_CONSOLIDATED]: 1,
    fingerprint: semanticFingerprint("cycles", entry),
    cycleCount: 1,
    noChangeCount: 1,
    healthSummary: safeRecord(entry.healthSummary ?? entry.health ?? {}),
    metricsSummary: safeRecord(entry.metricsSummary ?? entry.metrics ?? {}),
    observationCount: observations.length,
    diagnosisCount: Array.isArray(entry.diagnoses) ? entry.diagnoses.length : 0,
    gapCount: Array.isArray(entry.gaps) ? entry.gaps.length : 0,
    componentIds: [...new Set(observations.map((value) => value?.componentId).filter(Boolean))].slice(0, 64),
    patternFingerprints: [...new Set(observations.map((value) => value?.patternKey ?? value?.type).filter(Boolean))].slice(0, 64),
    stageNames: [...new Set(stages.map((value) => value?.stage).filter(Boolean))].slice(0, 32),
  });
}

function compactObservationRecord(entry = {}) {
  const metrics = entry.metrics && typeof entry.metrics === "object" ? entry.metrics : {};
  return safeRecord({
    id: entry.id ?? id("observation"),
    observedAt: entry.observedAt ?? null,
    recordedAt: entry.recordedAt ?? null,
    type: entry.type ?? null,
    source: entry.source ?? null,
    domain: entry.domain ?? null,
    componentId: entry.componentId ?? null,
    patternKey: entry.patternKey ?? null,
    severity: entry.severity ?? null,
    errorCode: entry.errorCode ?? null,
    impact: entry.impact ?? null,
    retention: "CONSOLIDATED",
    [MEMORY_CONSOLIDATED]: 1,
    fingerprint: semanticFingerprint("observations", entry),
    metrics: safeRecord({
      successRate: metrics.successRate ?? null,
      errorRate: metrics.errorRate ?? null,
      failureCount: metrics.failureCount ?? null,
      usageCount: metrics.usageCount ?? null,
      brokenDependencies: metrics.brokenDependencies ?? null,
    }),
  });
}

function observationAggregationKey(entry = {}) {
  return JSON.stringify([
    entry.componentId ?? entry.affectedComponent ?? null,
    entry.patternKey ?? null,
    entry.type ?? null,
    entry.errorCode ?? null,
    entry.severity ?? null,
    entry.problem ?? null,
  ]);
}

function compactObservationAggregate(entries = []) {
  const ordered = [...entries].sort((left, right) => observationTime(left.observedAt ?? left.recordedAt) - observationTime(right.observedAt ?? right.recordedAt));
  const first = ordered[0] ?? {};
  const last = ordered.at(-1) ?? first;
  const representatives = [first, ordered[Math.floor((ordered.length - 1) / 2)], last]
    .filter((entry, index, values) => entry && values.findIndex((candidate) => candidate?.id === entry.id) === index)
    .slice(0, 3)
    .map((entry) => safeRecord({
      id: entry.id ?? null,
      observedAt: entry.observedAt ?? entry.recordedAt ?? null,
      message: entry.message ?? null,
      errorCode: entry.errorCode ?? null,
      metrics: entry.metrics ?? {},
    }));
  return safeRecord({
    ...compactObservationRecord(first),
    id: "observation-group:" + hashText(observationAggregationKey(first)),
    retention: "AGGREGATED",
    count: ordered.length,
    firstSeen: first.observedAt ?? first.recordedAt ?? null,
    lastSeen: last.observedAt ?? last.recordedAt ?? null,
    representativeSamples: representatives,
    relatedProposal: last.relatedProposal ?? last.proposalId ?? null,
    manualOutcome: last.manualOutcome ?? last.outcome ?? null,
    resolvedBy: last.resolvedBy ?? null,
    metricsSummary: safeRecord({ first: first.metrics ?? {}, last: last.metrics ?? {} }),
    [MEMORY_CONSOLIDATED]: 1,
  });
}

function isConsolidatableCycle(entry = {}) {
  if (lifecycleState(entry) !== "OBSERVED") return false;
  if (entry.candidate || entry.proposal || entry.result || entry.generation !== null && entry.generation !== undefined || entry.generationId || entry.lineageId) return false;
  const meaningfulStages = new Set([
    "component-proposal", "experiment-component", "lifecycle-validation",
    "measurement", "selection", "promotion-rejection",
  ]);
  return !(Array.isArray(entry.stages) && entry.stages.some((stage) => meaningfulStages.has(stage?.stage)));
}

function isConsolidatableObservation(collection, entry = {}, referencedIds = new Set()) {
  if (collection !== "observations" || !entry.id) return false;
  return String(entry.type ?? "").toLowerCase() === "component/observation"
    && String(entry.severity ?? "info").toLowerCase() === "info"
    && !entry.errorCode
    && !entry.problem
    && !entry.rootCause;
}

function isTerminalRetirement(entry = {}) {
  return RETIREMENT_STATES.has(lifecycleState(entry));
}

function isActiveExperiment(entry = {}) {
  const state = lifecycleState(entry);
  return ACTIVE_STATES.has(state) || (state === "PROMOTED" && entry.stabilityVerified !== true && entry.canonical !== true);
}

// ---------------------------------------------------------------------------
// Housekeeping helpers: pure, deterministic, zero LLM/token, local code only
// ---------------------------------------------------------------------------
// These predicates are the single source of truth for what belongs in the hot
// pool. They use only local lifecycle fields and never call any LLM/provider.
// ---------------------------------------------------------------------------

function isHousekeepingObsolete(entry = {}) {
  const state = lifecycleState(entry);
  const lowerStatus = String(entry.status ?? "").toLowerCase();
  return state === "OBSOLETE"
    || state === "REVERTED"
    || String(entry.retirementState ?? "").toUpperCase() === "OBSOLETE"
    || String(entry.auditClassification ?? "").toUpperCase() === "OBSOLETE"
    || lowerStatus === "obsolete"
    || lowerStatus === "reverted"
    || entry[MEMORY_TOMBSTONE] === 1;
}

function isHousekeepingPromoted(entry = {}) {
  const state = lifecycleState(entry);
  const lowerStatus = String(entry.status ?? "").toLowerCase();
  return state === "PROMOTED"
    || lowerStatus === "promoted"
    || entry.canonical === true
    || entry.stabilityVerified === true;
}

function isHousekeepingNeedsEvidence(entry = {}) {
  const state = lifecycleState(entry);
  return state === "NEEDS_EVIDENCE"
    || String(entry.status ?? "").toLowerCase() === "needs_evidence"
    || entry.needsEvidence === true;
}

function isHousekeepingTerminal(entry = {}) {
  return isTerminalRetirement(entry) || isHousekeepingObsolete(entry) || isHousekeepingPromoted(entry);
}

function isHousekeepingHotPoolCandidate(entry = {}) {
  if (!entry || typeof entry !== "object") return false;
  if (isHousekeepingObsolete(entry)) return false;
  if (isHousekeepingPromoted(entry)) return false;
  if (isTerminalRetirement(entry)) return false;
  const state = lifecycleState(entry);
  if (["REJECTED", "FAILED", "ROLLED_BACK", "ROLLBACK", "SUPERSEDED", "DUPLICATE", "REDUNDANT", "CONSOLIDATED", "TOMBSTONE"].includes(state)) return false;
  if (ACTIVE_STATES.has(state)) return true;
  if (["CANDIDATE", "PROPOSED", "AWAITING_CONFIRMATION", "DETECTED", "NEEDS_EVIDENCE", "BLOCKED_FAILED_HISTORY", "BLOCKED_HIGH_RISK", "BLOCKED_POLICY", "BLOCKED", "DETECTED"].includes(state)) return true;
  return !["OBSOLETE", "REVERTED", "PROMOTED"].includes(state);
}

function referencedIds(records = []) {
  const ids = new Set();
  const visit = (value, key = "") => {
    if (!value || typeof value !== "object") {
      if (typeof value === "string" && (key === "id" || /(?:^|[A-Z])(?:id|version|experiment|promotion|proposal|generation|parent|source)/i.test(key))) ids.add(value);
      return;
    }
    if (Array.isArray(value)) { for (const item of value) visit(item, key); return; }
    for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
  };
  for (const record of records) visit(record);
  return ids;
}

function tombstoneFor(collection, entry, { reason, replacedBy = null } = {}) {
  const fingerprint = entry.fingerprint ?? semanticFingerprint(collection, entry);
  const signature = entry.signature ?? entry.patternKey ?? entry.problem ?? entry.rootCause ?? null;
  return safeRecord({
    id: "tombstone:" + fingerprint,
    [MEMORY_TOMBSTONE]: 1,
    state: "TOMBSTONE",
    retention: "TOMBSTONE",
    fingerprint,
    problemFingerprint: entry.problemFingerprint ?? problemFingerprint(entry),
    candidateFingerprint: entry.candidateFingerprint ?? candidateFingerprint(entry),
    capability: semanticCapability(collection, entry),
    lineageId: entry.lineageId ?? null,
    sourceCollection: collection,
    reason: reason ?? (lifecycleState(entry).toLowerCase() || "retired"),
    replacedBy,
    recordId: entry.id ?? null,
    signature,
    dontRepeat: entry.dontRepeat !== false && (entry.status === "failure" || entry.decision === "failure" || Boolean(signature)),
    rootCause: entry.rootCause ?? entry.failureConditions ?? null,
    strategyKey: entry.strategyKey ?? null,
    sourceExperimentId: entry.sourceExperimentId ?? entry.experimentId ?? null,
    sourceGenerationId: entry.sourceGenerationId ?? entry.generationId ?? null,
    fitnessScore: entry.fitnessScore ?? entry.fitness ?? null,
    firstSeen: entry.recordedAt ?? entry.startedAt ?? null,
    lastSeen: entry.recordedAt ?? entry.endedAt ?? null,
    recordIds: entry.id ? [entry.id] : [],
    count: 1,
  });
}

// Order-preserving removal of the given records in one pass.
function removeRecordsInPlace(arr, removed) {
  if (removed.size === 0) return;
  let write = 0;
  for (let read = 0; read < arr.length; read += 1) {
    const entry = arr[read];
    if (removed.has(entry)) continue;
    arr[write] = entry;
    write += 1;
  }
  arr.length = write;
}

// Index keys for one tombstone, with `===` semantics: NaN never matches itself
// under `===`, so it must never become a Set member either.
function addTombstoneIndexKeys(index, tombstone) {
  if (tombstone.recordId === tombstone.recordId) index.ids.add(tombstone.recordId);
  if (tombstone.fingerprint === tombstone.fingerprint) index.fingerprints.add(tombstone.fingerprint);
  const candidate = tombstone.candidateFingerprint ?? tombstone.fingerprint;
  if (candidate) index.candidateFingerprints.add(candidate);
}

function archiveByteLength(value) {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value));
}

function archivePayloadHash(value) {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

function boundedText(value, maxBytes = 4096) {
  const text = typeof value === "string" ? value : JSON.stringify(redact(value ?? null));
  const limit = Math.max(0, Number(maxBytes) || 0);
  if (limit === 0) return "";
  if (Buffer.byteLength(text) <= limit) return text;
  const suffix = "…[truncated]";
  if (Buffer.byteLength(suffix) >= limit) return suffix.slice(0, limit);
  let output = text;
  while (output && Buffer.byteLength(output + suffix) > limit) output = output.slice(0, -1);
  return output + suffix;
}

/**
 * A single record must never be allowed to defeat the segment ceiling.  The
 * complete payload is intentionally not copied to a second archive: the
 * durable record keeps identity, fingerprints and a bounded knowledge summary
 * so restore/audit can still answer decision questions without retaining raw
 * telemetry.
 */
function boundedArchiveEntry(collection, entry, hardCeiling) {
  const raw = JSON.stringify(entry);
  if (archiveByteLength(raw) <= hardCeiling) return { entry, raw };
  const summary = safeRecord({
    id: entry?.id ?? id("archive-record"),
    type: entry?.type ?? null,
    status: entry?.status ?? entry?.decision ?? null,
    lifecycleState: entry?.lifecycleState ?? entry?.retentionState ?? null,
    problem: entry?.problem ?? null,
    patternKey: entry?.patternKey ?? null,
    signature: entry?.signature ?? null,
    problemFingerprint: entry?.problemFingerprint ?? null,
    candidateFingerprint: entry?.candidateFingerprint ?? entry?.fingerprint ?? null,
    candidateGroup: entry?.candidateGroup ?? null,
    componentId: entry?.componentId ?? entry?.targetComponent ?? null,
    lineageId: entry?.lineageId ?? null,
    experimentId: entry?.experimentId ?? entry?.sourceExperimentId ?? null,
    promotionId: entry?.promotionId ?? null,
    reason: entry?.reason ?? entry?.rootCause ?? entry?.lastDecision ?? null,
    metricsSummary: entry?.metrics ?? entry?.metricsSummary ?? null,
    outcome: entry?.outcome ?? entry?.finalResult?.status ?? null,
    replacedBy: entry?.replacedBy ?? null,
    retention: "EXTERNALIZED",
    [MEMORY_CONSOLIDATED]: 1,
    payloadHash: archivePayloadHash(raw),
    payloadBytes: Buffer.byteLength(raw),
    summary: boundedText({
      evidence: entry?.evidence,
      diagnosis: entry?.diagnosis,
      change: entry?.change,
      finalResult: entry?.finalResult,
    }),
  });
  let serialized = JSON.stringify(summary);
  if (archiveByteLength(serialized) > hardCeiling) {
    const minimal = {
      id: summary.id,
      type: summary.type,
      status: summary.status,
      problemFingerprint: summary.problemFingerprint,
      candidateFingerprint: summary.candidateFingerprint,
      fingerprint: summary.candidateFingerprint,
      retention: "EXTERNALIZED",
      [MEMORY_CONSOLIDATED]: 1,
      payloadHash: summary.payloadHash,
      payloadBytes: summary.payloadBytes,
      summary: "",
    };
    const fixedBytes = archiveByteLength(minimal);
    minimal.summary = boundedText(summary.summary, Math.max(0, hardCeiling - fixedBytes));
    serialized = JSON.stringify(minimal);
    // A very small configured ceiling can still be smaller than the fixed
    // identity fields. Trim the optional fields before falling back to the
    // smallest valid externalized marker.
    if (archiveByteLength(serialized) > hardCeiling) {
      const marker = { id: boundedText(summary.id, Math.max(16, Math.floor(hardCeiling / 3))), retention: "EXTERNALIZED", payloadHash: summary.payloadHash };
      serialized = JSON.stringify(marker);
      if (archiveByteLength(serialized) > hardCeiling) serialized = JSON.stringify({ retention: "EXTERNALIZED", payloadHash: String(summary.payloadHash).slice(0, 16) });
    }
  }
  return { entry: JSON.parse(serialized), raw: serialized };
}

/**
 * Process-local memo for the recovery scan `#reconcileArchiveIndex()` performs on
 * an active archive file.
 *
 * The scan has to run for every file whose bytes this process has not read yet:
 * it rebuilds the persisted index after a crash, so it may not be skipped or
 * trusted by size. What it does not have to do is run twice for the same
 * unchanged bytes. A staged domain mutation loads the live tree through a
 * hard-linked mirror and then loads the committed tree again, so one write
 * reconciles the same active archives once per memory instance.
 *
 * An entry records the file identity observed while scanning - device, inode,
 * byte size and mtime at nanosecond precision, the same identity
 * `archive-stage.js` uses to decide whether two directory entries are the same
 * file - plus its own copy of the active keys and the index entry. A file this
 * process did not scan is never hit, and every way the plugin mutates an archive
 * changes that identity: appends grow the size, and sealing, compaction and
 * installation replace the inode. A rolled-back compaction renames the original
 * inode back, whose recorded identity still describes its bytes. The map is
 * bounded; eviction only costs a rescan.
 *
 * An entry also carries the number of records the scan parsed, because the
 * index facts a scan builds can be continued after an append this process
 * performed itself: the staged transaction reads the mirror, appends to a
 * private copy, and installs that same inode into the live tree, so the write
 * this process already accounted for is exactly the file the committed tree
 * holds. `#continueActiveArchiveEntry()` derives the entry from those facts
 * using the same rules as `#foldArchiveFacts()`, and a seed is only published
 * after the transaction committed and the live file still has the identity the
 * append produced. A file that grew without that proof is never answered from
 * this memo.
 */
const ARCHIVE_SCAN_MEMO_LIMIT = 32;
const archiveScanMemo = new Map();

/**
 * The key carries the collection and the file name as well as the file
 * identity: the entry it answers with names its own collection and file
 * (`segmentId`, `recordType`, `file`), and two active archives are only ever the
 * same inode under a different name or collection if something outside this
 * plugin hard-linked them. The staged mirror shares both, which is what makes
 * the repeated load hit.
 */
function archiveScanKey(collection, file, info) { return `${collection}\u0000${file.split("/").at(-1)}\u0000${info.dev}\u0000${info.ino}`; }

/** The identity components a scan memo is keyed and validated by. */
function archiveScanIdentity(info) {
  return { dev: String(info.dev), ino: String(info.ino), size: String(info.size), mtimeNs: String(info.mtimeNs) };
}

/** True when two identities describe the same bytes for memo purposes. */
function sameArchiveScanIdentity(left, right) {
  return Boolean(left && right)
    && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeNs === right.mtimeNs;
}

/**
 * Drop every memo entry for one active-archive name. Called when this process
 * replaces the active file (seal, quarantine repair, compaction) so an inode
 * the old entry named cannot answer for a later file that reuses the number.
 */
function forgetArchiveScans(collection, file) {
  const prefix = `${collection}\u0000${file.split("/").at(-1)}\u0000`;
  for (const key of [...archiveScanMemo.keys()]) {
    if (key.startsWith(prefix)) archiveScanMemo.delete(key);
  }
}

function recallArchiveScan(collection, file, info) {
  const key = archiveScanKey(collection, file, info);
  const memo = archiveScanMemo.get(key);
  if (!memo || memo.size !== Number(info.size) || memo.mtimeNs !== String(info.mtimeNs)) return null;
  // Keep the most recently reused files last in the eviction order.
  archiveScanMemo.delete(key);
  archiveScanMemo.set(key, memo);
  return memo;
}

function rememberArchiveScan(collection, file, info, entry, activeKeys, parsed) {
  const key = archiveScanKey(collection, file, info);
  archiveScanMemo.delete(key);
  // The memo owns deep copies of everything it records: the instance that
  // produced the scan keeps appending to its own key set and keeps its own
  // entry, and the entry can carry an object-valued timestamp from the archive
  // row, so a shallow copy would not isolate it. What the memo answers with is
  // exactly what a fresh scan of those bytes would have built.
  archiveScanMemo.set(key, {
    size: Number(info.size), mtimeNs: String(info.mtimeNs),
    entry: clone(entry), activeKeys: new Set(activeKeys),
    ...(Number.isSafeInteger(parsed) && parsed >= 0 ? { parsed } : {}),
  });
  while (archiveScanMemo.size > ARCHIVE_SCAN_MEMO_LIMIT) archiveScanMemo.delete(archiveScanMemo.keys().next().value);
}

/**
 * The id a bridge marker window entry is compared by, or `null` when that id is
 * not decided by the entry's own data.
 *
 * `#bridgeApplied()` compares `String(entry?.eventId ?? entry)`. For a plain
 * object with an own data property `eventId` holding a string that expression is
 * the property itself, so the whole window can be indexed once instead of
 * re-deriving the answer per lookup. (Enumerable or not, an own data property is
 * what the expression reads; only an accessor or an absent property changes it.) Everything else can run code or
 * answer from outside the entry, and each of those would make an index answer
 * something the expression has not been asked yet:
 *
 *   - a bare string is not its own id in that expression: `entry.eventId` reads
 *     `String.prototype.eventId`, so a `String.prototype.eventId` defined after
 *     the index was built would change the answer;
 *   - an accessor, an inherited or `undefined` `eventId`, an array, a nested
 *     value or a non-plain prototype either runs code or falls back to
 *     `String(entry)`.
 *
 * Those windows keep the untouched linear scan.
 */
function bridgeWindowId(entry) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null;
  const prototype = Object.getPrototypeOf(entry);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const descriptor = Object.getOwnPropertyDescriptor(entry, "eventId");
  if (descriptor === undefined || descriptor.get !== undefined || descriptor.set !== undefined) return null;
  return typeof descriptor.value === "string" ? descriptor.value : null;
}

/** The bridge marker window answers set membership over its last 4096 entries. */
const BRIDGE_MARKER_WINDOW = 4096;

/** Durable, redacted memory for proposals, experiments, failures, and promotions. */
export class EvolutionMemory {
  #data;
  // Cache for `#bridgeApplied()`: the window array it describes and the marker
  // ids in it (`null` when this window cannot be indexed). See `#bridgeApplied`.
  #bridgeWindow;
  // The growable native array the private replay working copy appends bridge
  // markers to when it opted out of rebuilding a frozen successor per record;
  // `null` everywhere else. This instance only ever appends to it or replaces it
  // wholesale with the retained suffix (see `#markBridgeApplied()`); nothing
  // rewrites an element in place, which is what the port's length+tail
  // certificate relies on. See `snapshot()`.
  #bridgeDeferredWindow = null;
  // Whether this instance has appended to `#bridgeDeferredWindow` since load.
  #bridgeDeferredAppended = false;
  // The scan facts an append can continue from, per collection: the identity
  // of the active file the facts describe and the number of records they
  // parsed. Set by `#reconcileActiveArchive()` (fresh scan or memo hit) and by
  // the paths that deliberately replace the active file. See
  // `#recordActiveArchiveWrite()`.
  #archiveScanBases = new Map();
  // The exact entries an append this instance performed can publish to the
  // process-local scan memo once the transaction commits. Only a staged
  // instance seeds these: `publishArchiveScanSeeds()` proves the installed
  // live file still has the identity the append produced before publishing.
  #archiveScanSeeds = new Map();
  #replayArchiveBatch = null;
  // Collections whose durable cold metadata predates the published `count`
  // field; a replacement of an already archived row must still look it up
  // until a completed archive write publishes the count.
  #archiveMetadataWithoutCount = new Set();

  constructor({ stateStore = null, key = "evolution", clock = () => new Date(), maxEntries = 1000, hotCycles = 50, hotEntries = 50, archiveMaxBytes = DEFAULT_ARCHIVE_TARGET_BYTES, absoluteMaxSegmentBytes = DEFAULT_ARCHIVE_HARD_CEILING_BYTES, compactionTriggerBytes = 48 * 1024 * 1024, compactionMinIntervalMs = 10 * 60_000, eventBridgePath = null, transaction = null, mutationAuthority = null, archiveWriteGuard = null, deferLoadArchiveWrites = false, archiveReadCache = null, coalesceMeasurementMarkerPersist = false, deferArchiveIndexWrites = false, deferBridgeWindowRebuild = false } = {}) {
    if (transaction !== null && typeof transaction.persist !== "function") throw new TypeError("transaction.persist must be a function");
    if (archiveWriteGuard !== null && typeof archiveWriteGuard !== "function") throw new TypeError("archiveWriteGuard must be a function");
    if (stateStore && (typeof stateStore.load !== "function" || !(typeof stateStore.update === "function" || typeof stateStore.save === "function"))) throw new TypeError("stateStore requires load and update or save");
    this.transaction = transaction;
    this.stateStore = stateStore;
    // Only domain-storage's staged replay working copy opts into marker coalescing.
    this.coalesceMeasurementMarkerPersist = coalesceMeasurementMarkerPersist === true;
    // Only the same working copy opts into deferring its archive index document.
    // See `flushDeferredArchiveIndex()` for why that is safe there and only there.
    this.deferArchiveIndexWrites = deferArchiveIndexWrites === true;
    // Only the same working copy opts into growing the bridge marker window in
    // place instead of rebuilding a frozen successor for every absorbed record.
    // See `#markBridgeApplied()` for the save-time certificate that carries it.
    this.deferBridgeWindowRebuild = deferBridgeWindowRebuild === true;
    // Host hook: a file-backed store that stages the archive elsewhere needs
    // the chance to hand this instance a private copy before an in-place write
    // so the live tree is never modified before the transaction commits.
    this.archiveWriteGuard = archiveWriteGuard;
    this.key = key;
    this.clock = clock;
    this.maxEntries = Math.max(1, Number(maxEntries) || 1000);
    // Cold-tier archive for durable records. Inactive unless the state store
    // is file-backed: an in-memory test store has no durable place where a
    // cold record could live, so its historical maxEntries contract remains.
    this.hotCycles = Math.max(1, Number(hotCycles) || 50);
    this.hotEntries = Math.max(1, Math.min(this.maxEntries, Number(hotEntries) || 50));
    this.archiveFile = this.stateStore?.filePath ? `${this.stateStore.filePath}.cycles-archive.jsonl` : null;
    this.absoluteMaxSegmentBytes = Math.max(256, Number(absoluteMaxSegmentBytes) || DEFAULT_ARCHIVE_HARD_CEILING_BYTES);
    this.archiveMaxBytes = Math.min(this.absoluteMaxSegmentBytes, Math.max(256, Number(archiveMaxBytes) || DEFAULT_ARCHIVE_TARGET_BYTES));
    this.archiveIndexFile = this.archiveFile ? `${this.stateStore.filePath}.evolution-archive-index.json` : null;
    this.archiveIndexWriting = Promise.resolve();
    // Set when a deferred append owes the index document a write.
    this.archiveIndexDue = false;
    this.archiveIndexReady = false;
    this.archiveIndexOperations = 0;
    this.archiveIndexEntries = new Map();
    this.archiveActiveKeys = new Map();
    this.archiveNextSegment = new Map();
    this.archiveKnown = new Map();
    this.archiveTombstones = new Map();
    this.archiveWriting = Promise.resolve();
    // Keys whose archived copy is stale: an archive write for them failed while
    // the hot window kept the newer value, so the next eviction has to write
    // them even though the archive already owns their key. This describes the
    // hot window, not the file, so `#readArchiveSync` never touches it.
    this.archiveStale = new Map();
    // Directories this instance has already created. `mkdirSync(recursive)` on
    // an existing directory is a syscall that answers a question this instance
    // has already answered; it is re-asked after any write it was needed for
    // fails. See `#archiveEntries`.
    this.archiveDirectoriesReady = new Set();
    // Bytes this collection's active file gained when a complete unterminated
    // tail needed its missing separator before an append. The cached parse no
    // longer covers the file after that byte, so the append cannot continue the
    // scan facts; the incremental entry below still has to count it.
    this.archiveTailSeparatorBytes = new Map();
    // Faults this process observed on cold archive bytes and cold archive
    // writes, keyed by collection. See `archiveIntegrity()`.
    this.archiveFaults = new Map();
    // A staged successor may reuse parsed bytes, never the predecessor's mutable
    // map. Faults carry absolute paths, so a new instance must observe them at
    // its own path. Every reused entry still passes #archiveReadParts on read.
    this.archiveReadCache = new Map([...(archiveReadCache ?? [])]
      .filter(([, cached]) => cached.digests && !cached.faults.length)
      .map(([collection, cached]) => [collection, { ...cached, inherited: true }]));
    // A live (unstaged) load must not append to live archive files: the caller
    // asks for that with this flag and the over-limit records stay in the hot
    // projection until the next staged mutation archives them in its own
    // transaction. Off by default, so an ordinary load keeps evicting.
    this.deferLoadArchiveWrites = deferLoadArchiveWrites === true;
    this.compacting = false;
    // Semantic-GC insurance trigger: periodic schedulers ask maintenance()
    // and it compacts only once total cold-tier bytes cross this ceiling.
    // Rotation keeps each active file small; this bounds their total.
    this.compactionTriggerBytes = Math.max(1024, Number(compactionTriggerBytes) || 48 * 1024 * 1024);
    this.compactionMinIntervalMs = Math.max(0, Number(compactionMinIntervalMs) || 10 * 60_000);
    this.eventBridgePath = eventBridgePath || (this.stateStore?.filePath ? join(dirname(this.stateStore.filePath), "evolution-events.jsonl") : null);
    this.lastMaintenanceAt = null;
    this.lastMaintenanceResult = null;
    this.#data = {
      schema: 4,
      observations: [],
      diagnoses: [],
      gaps: [],
      candidates: [],
      proposals: [],
      experiments: [],
      experimentRecords: [],
      journal: [],
      selections: [],
      promotions: [],
      outcomes: [],
      cycles: [],
      lineage: [],
      learnings: [],
      strategies: [],
      strategyMutations: [],
      // Canonical knowledge is the bounded semantic accumulator. Raw collections
      // remain addressable only when they carry independent recovery or audit
      // value; repeated events update this row instead of appending history.
      knowledge: [],
      // Canonical pointers are per capability/lineage. They never replace the
      // underlying verified implementation; tombstones carry only retired
      // fingerprints and blocking/provenance facts.
      canonical: [],
      tombstones: [],
      provenance: null,
      eventBridge: { schema: 1, applied: [] },
      coldArchives: {},
      autonomous: {
        mode: "advisory",
        updatedAt: null,
      },
    };
    this.loaded = false;
    this.loading = null;
    this.saving = Promise.resolve();
    // Serialize semantic upserts with source writes. This prevents concurrent
    // observations from both reading the same pre-merge knowledge row.
    this.mutationQueue = Promise.resolve();
    this.mutationAuthority = mutationAuthority;
    // One archive listing per collection, kept only while the segment directory
    // it was read from is still the same directory with the same entries.
    this.archiveListings = new Map();
  }

  get data() { return readonlyProjection(this.#data, "evolution memory"); }

  /** True when a hot projection must be separated from the complete view. */
  get hasColdHistory() {
    return Object.entries(this.#data.coldArchives ?? {}).some(([collection, entry]) => {
      const count = Number(entry?.count);
      if (count > 0) return true;
      if (entry && Object.hasOwn(entry, "count")) return false;
      const archive = this.#archivePath(collection);
      if (!archive) return false;
      return this.#archiveFiles(collection).some((file) => {
        try { return statSync(file).size > 0; } catch { return false; }
      });
    });
  }

  setMutationAuthority(authority) {
    if (this.mutationAuthority && authority !== this.mutationAuthority) {
      const error = new Error("Evolution memory mutation authority cannot be detached or replaced");
      error.code = "E_MUTATION_AUTHORITY_REQUIRED";
      throw error;
    }
    this.mutationAuthority = authority ?? null;
    return this;
  }

  #assertMutation(operation) {
    if (typeof this.mutationAuthority?.assertMutation !== "function") {
      const error = new Error("E_MUTATION_AUTHORITY_REQUIRED: explicit domain authority is required");
      error.code = "E_MUTATION_AUTHORITY_REQUIRED";
      throw error;
    }
    this.mutationAuthority.assertMutation(operation);
  }

  /** Ask the host for an isolated copy of a file about to be written in place. */
  async #beforeArchiveWrite(file) {
    if (typeof this.archiveWriteGuard === "function") await this.archiveWriteGuard(file);
  }

  /**
   * Load the durable state and, unless the caller asks otherwise, return the
   * hot projection of it.
   *
   * The projection is the *returned* value, never a side effect of loading:
   * every reader in this package either consumes it or discards it, and both
   * call sites that discard it (the domain port's `createMemory()` and the
   * observation store's observation-window read) pay for a deep clone of every
   * collection only to drop it. `{ snapshot: false }` still performs the whole
   * load - state-store read, archive index reconciliation, eviction and
   * archival - and skips only the closing `snapshot()`, which clones state that
   * loading has already finished mutating and cannot mutate again.
   */
  async load({ snapshot = true } = {}) {
    if (this.loaded) return snapshot ? this.snapshot() : undefined;
    if (this.loading) {
      // A concurrent load shares the one loading run; the first caller's
      // projection is handed on, which is what `return this.loading` gave back.
      const shared = await this.loading;
      return snapshot ? (shared ?? this.snapshot()) : undefined;
    }
    this.loading = (async () => {
      if (typeof this.stateStore?.load === "function") {
        const state = await this.stateStore.load({ resolveSnapshot: false });
        const stored = state?.[this.key];
        if (stored && typeof stored === "object") {
          this.#data = {
          ...this.#data,
            ...stored,
            schema: Math.max(4, Number(stored.schema) || this.#data.schema),
            observations: Array.isArray(stored.observations) ? stored.observations : [],
            diagnoses: Array.isArray(stored.diagnoses) ? stored.diagnoses : [],
            gaps: Array.isArray(stored.gaps) ? stored.gaps : [],
            candidates: Array.isArray(stored.candidates) ? stored.candidates : [],
            proposals: Array.isArray(stored.proposals) ? stored.proposals : [],
            experiments: Array.isArray(stored.experiments) ? stored.experiments : [],
            experimentRecords: Array.isArray(stored.experimentRecords) ? stored.experimentRecords : [],
            journal: Array.isArray(stored.journal) ? stored.journal : [],
            selections: Array.isArray(stored.selections) ? stored.selections : [],
            promotions: Array.isArray(stored.promotions) ? stored.promotions : [],
            outcomes: Array.isArray(stored.outcomes) ? stored.outcomes : [],
            cycles: Array.isArray(stored.cycles) ? stored.cycles : [],
            lineage: Array.isArray(stored.lineage) ? stored.lineage : [],
            learnings: Array.isArray(stored.learnings) ? stored.learnings : [],
            strategies: Array.isArray(stored.strategies) ? stored.strategies : [],
            strategyMutations: Array.isArray(stored.strategyMutations) ? stored.strategyMutations : [],
            knowledge: Array.isArray(stored.knowledge) ? stored.knowledge : [],
            canonical: Array.isArray(stored.canonical) ? stored.canonical : [],
            tombstones: Array.isArray(stored.tombstones) ? stored.tombstones : [],
            provenance: stored.provenance && typeof stored.provenance === "object" ? stored.provenance : null,
            eventBridge: stored.eventBridge && typeof stored.eventBridge === "object"
              ? { schema: 1, applied: Array.isArray(stored.eventBridge.applied) ? stored.eventBridge.applied : [] }
              : { schema: 1, applied: [] },
            autonomous: stored.autonomous && typeof stored.autonomous === "object"
              ? compactAutonomousState({ ...this.#data.autonomous, ...stored.autonomous })
              : this.#data.autonomous,
          };
        }
      }
      if (this.archiveFile) {
        // Legacy state files may contain absolute archive paths from an older
        // profile. Rebase metadata using directory stats only; do not parse
        // cold records during startup. The archive remains the source of truth
        // and is hydrated lazily by history()/fullSnapshot().
        const metadata = { ...(this.#data.coldArchives ?? {}) };
        for (const collection of this.#collections()) {
          const path = this.#archivePath(collection);
          const previous = metadata[collection];
          if (previous && typeof previous === "object") {
            if (Object.hasOwn(previous, "count")) this.#archiveMetadataWithoutCount.delete(collection);
            else this.#archiveMetadataWithoutCount.add(collection);
          } else this.#archiveMetadataWithoutCount.delete(collection);
          const present = (() => {
            try { return statSync(path).isFile(); } catch { return false; }
          })();
          let segments = [];
          try { segments = this.#archiveFiles(collection).filter((file) => file !== path); } catch {}
          if (!previous && !present && segments.length === 0) continue;
          metadata[collection] = {
            ...(previous ?? {}),
            schema: 2,
            file: path,
            activeFile: path,
            segments,
            maxActiveBytes: this.archiveMaxBytes,
            absoluteMaxSegmentBytes: this.absoluteMaxSegmentBytes,
            indexFile: this.archiveIndexFile,
          };
        }
        this.#data.coldArchives = metadata;
        await this.#reconcileArchiveIndex();
      }
      this.#freezeBridgeMarkers();
      for (const collection of this.#collections()) {
        const limit = this.#hotLimit(collection);
        if (this.archiveFile && this.#data[collection].length > limit) {
          // A deferred load leaves the excess in the hot projection instead of
          // appending to a live archive file outside any staged transaction.
          if (this.deferLoadArchiveWrites) continue;
          const evicted = this.#data[collection].slice(0, -limit);
          // The state file is still authoritative until the next successful
          // partition commit. Archive first; if archival fails, keep every
          // record in RAM rather than silently truncating evolution history.
          if (await this.#archiveEntries(collection, evicted)) this.#data[collection].splice(0, evicted.length);
        } else if (!this.archiveFile) {
          this.#data[collection] = this.#data[collection].slice(-this.maxEntries);
        }
      }
      this.loaded = true;
      return snapshot ? this.snapshot() : undefined;
    })();
    try { return await this.loading; } finally { this.loading = null; }
  }

  /**
   * Freeze the bridge marker window's entries, so the port's transaction store
   * can tell an immutable marker from one it must judge again on every save
   * (`assertStagedTransactionSave` in `domain-storage.js`). Nothing writes into
   * an existing marker: `#markBridgeApplied()` appends a new one and drops the
   * window's head, and `#bridgeApplied()` only reads them. The freeze here is
   * shallow, and it is not by itself a promise about the values inside a marker:
   * the store only reuses a marker whose own fields are all primitive, and keeps
   * judging any other window in full on every save.
   *
   * The private port hook also freezes the owned array's membership, so a save
   * certificate can cover its already-judged markers. The staged replay working
   * copy instead keeps a growable array and reports each append; see
   * `#markBridgeApplied()`. Ordinary stores keep the same mutable arrays. Only
   * `load()` calls this. A window installed by `restore()` or `reconcile()`
   * keeps its markers as they are, which costs the store nothing but the
   * re-serialization it did before (that window cannot be memoized) and cannot
   * make it accept something the whole-document check would reject.
   */
  #freezeBridgeMarkers() {
    const window = this.#data.eventBridge?.applied;
    if (!Array.isArray(window)) return;
    for (const marker of window) {
      if (!marker || typeof marker !== "object" || Array.isArray(marker) || Object.isFrozen(marker)) continue;
      Object.freeze(marker);
    }
    const changed = this.transaction?.bridgeWindowChanged;
    if (typeof changed !== "function") return;
    if (this.deferBridgeWindowRebuild && Object.getPrototypeOf(window) === Array.prototype
      && Object.getOwnPropertyDescriptor(window, "toJSON") === undefined) {
      // The replay working copy saves once per absorbed record and appends one
      // marker for each of them. Rebuilding a frozen 4,096-entry successor for
      // every record is the cost this mode removes: it keeps a growable native
      // array, reports each append (with its exact length and tail marker)
      // through the port hook before the save, and reduces the window to its
      // bounded form once, in `snapshot()`. The markers above are still frozen,
      // so the save certificate judges each one once; membership is not claimed
      // immutable, and `assertStagedTransactionSave()` re-verifies the reported
      // length and tail marker on every save.
      const growable = window.slice();
      this.#data.eventBridge = { schema: 1, applied: growable };
      this.#bridgeDeferredWindow = growable;
      this.#bridgeDeferredAppended = false;
      changed(null, growable, null);
      return;
    }
    Object.freeze(window);
    changed(null, window, null);
  }

  #collections() {
    return ["observations", "diagnoses", "gaps", "candidates", "proposals", "experiments", "experimentRecords", "journal", "selections", "promotions", "outcomes", "cycles", "lineage", "learnings", "strategies", "strategyMutations", "knowledge", "tombstones"];
  }

  #hotLimit(collection) { return collection === "cycles" ? this.hotCycles : collection === "knowledge" ? Math.min(this.maxEntries, KNOWLEDGE_HOT_ENTRIES) : this.hotEntries; }

  #archivePath(collection) {
    if (!this.archiveFile) return null;
    return collection === "cycles" ? this.archiveFile : `${this.stateStore.filePath}.${collection}-archive.jsonl`;
  }

  #archiveKey(entry) {
    if (entry && typeof entry === "object" && entry.id !== undefined && entry.id !== null) return "id:" + String(entry.id);
    try { return "value:" + JSON.stringify(entry); } catch { return "value:" + String(entry); }
  }

  #archiveSegmentDirectory(collection) {
    const path = this.#archivePath(collection);
    return path ? path + ".segments" : null;
  }

  /**
   * Every file this collection's archive consists of, in read order: the sealed
   * segments of its segment directory and then the active file.
   *
   * One transaction asks for this listing several times - the index load, the
   * index reconciliation, the cold-history question, the byte count - and the
   * listing is a `readdir` plus a sort of every segment. Both are held for the
   * collection while the directory they describe is provably unchanged: the
   * recorded identity is the directory's own (an entry created, renamed or
   * removed changes its mtime; a replacement changes its inode), and this
   * instance drops the entry as soon as it rotates or rewrites one itself, so a
   * filesystem with coarse timestamps cannot leave its own rotation invisible
   * here. The array is shared between callers and must not be mutated.
   *
   * A collection that never sealed has no segment directory, and most collections
   * never seal. That answer is remembered for this instance instead of asking the
   * filesystem on every call: the directory is the only thing that can change it,
   * this plugin creates one only by rotating (`#sealArchive`) or by replacing a
   * whole layout (`#rewriteArchives`), and both drop the entry. A directory that
   * appears from outside this instance is therefore seen by the next instance
   * rather than by this one, which is the boundary the staged transaction already
   * rests on: the data root is exclusively this port's.
   */
  #archiveFiles(collection) {
    const path = this.#archivePath(collection);
    if (!path) return [];
    const directory = this.#archiveSegmentDirectory(collection);
    const cached = this.archiveListings.get(collection);
    // The entry is only about `path`: a state store that moves (the recovery and
    // restore paths rebase it) names different files under the same collection.
    const usable = cached?.path === path ? cached : null;
    if (usable?.absent === true) return usable.files;
    let identity = null;
    try {
      const info = statSync(directory, { bigint: true });
      identity = `${info.dev}\u0000${info.ino}\u0000${info.mtimeNs}`;
    } catch (error) {
      this.archiveListings.delete(collection);
      if (error?.code !== 'ENOENT') throw error;
    }
    if (identity === null) {
      const files = [path];
      this.archiveListings.set(collection, { path, absent: true, files });
      return files;
    }
    if (usable?.identity === identity) return usable.files;
    let names = null;
    try {
      names = readdirSync(directory).filter((name) => /^segment-[0-9]+\.jsonl$/.test(name)).sort();
    } catch (error) {
      this.archiveListings.delete(collection);
      if (error?.code !== 'ENOENT') throw error;
    }
    if (names === null) return [path];
    // Preserve the first occurrence and exact order with an identical result;
    // indexOf made listing many segments quadratic in the number of files.
    const files = [...new Set([...names.map((name) => join(directory, name)), path])];
    this.archiveListings.set(collection, { path, identity, files });
    return files;
  }

  #isTombstone(entry, collection = null) { return collection !== "tombstones" && Boolean(entry && typeof entry === "object" && entry[MEMORY_TOMBSTONE] === 1); }

  /**
   * Cold-archive faults this process observed, keyed by collection:
   * `torn-tail` is the incomplete final line of an active archive file, which
   * the next append quarantines and repairs; `invalid-line` and `unreadable`
   * are bytes a scan could not turn into records, so the logical history is
   * missing records the file still holds; `deferred-write` is an archive write
   * that failed while the caller kept the record in the hot window instead of
   * dropping it. A completed write to the same archive clears its
   * `deferred-write` fault. Empty when every observed read and write completed.
   */
  archiveIntegrity() {
    const inspected = this.archiveIndexFile ? inspectArchiveIntegrity({
      stateFile: this.stateStore.filePath,
      indexFile: this.archiveIndexFile,
      scanContents: false,
    }) : null;
    return this.#archiveFaultProjection(inspected);
  }

  #archiveFaultProjection(inspected) {
    const faults = new Map([...this.archiveFaults].map(([collection, entries]) => [collection, entries.map((fault) => ({ ...fault }))]));
    for (const finding of inspected?.findings ?? []) {
      if (!["archive-invalid-line", "archive-torn-tail", "archive-unusable-line", "archive-file-unreadable", "archive-segment-directory-unreadable", "archive-index-target-missing", "archive-loss-evidence", "archive-target-undetermined", "archive-quarantine-unreadable"].includes(finding.code)) continue;
      const kind = finding.code === "archive-loss-evidence" || finding.code === "archive-index-target-missing"
        ? "missing-segment"
        : finding.code === "archive-target-undetermined" ? "missing-segment-undetermined"
          : finding.code.startsWith("archive-") ? finding.code.slice("archive-".length) : null;
      if (!kind || !finding.collection) continue;
      const entries = faults.get(finding.collection) ?? [];
      const file = finding.path ?? finding.file ?? this.#archivePath(finding.collection);
      const fileName = (value) => typeof value === "string" ? value.split(/[\\/]/).at(-1) : "";
      const identity = `${kind}\u0000${fileName(file)}\u0000${finding.line ?? ""}`;
      const existing = entries.findIndex((entry) => `${entry.kind}\u0000${fileName(entry.file)}\u0000${entry.line ?? ""}` === identity);
      if (existing >= 0) {
        if (kind === "missing-segment" || kind === "missing-segment-undetermined") {
          entries[existing] = { ...entries[existing], status: finding.status, expected: finding.expected, evidence: finding.evidence };
        }
      } else {
        entries.push({ ...finding, file, kind });
        faults.set(finding.collection, entries);
      }
    }
    return Object.fromEntries([...faults].map(([collection, entries]) => [collection, entries.map((fault) => ({ ...fault }))]));
  }

  #noteArchiveFault(collection, fault) {
    const faults = this.archiveFaults.get(collection) ?? [];
    const identity = (entry) => `${entry.kind}\u0000${entry.file}\u0000${entry.line ?? ""}`;
    const observed = { ...fault, at: timestamp(this.clock) };
    const index = faults.findIndex((entry) => identity(entry) === identity(observed));
    if (index < 0) faults.push(observed);
    else faults[index] = observed;
    // A missing sealed segment is durable loss evidence, not an operational
    // sample. Keep it until the exact recorded bytes are proven restored; the
    // generic cap applies only to ordinary read/write faults.
    let ordinaryFaults = 0;
    for (const entry of faults) if (entry.kind !== "missing-segment") ordinaryFaults += 1;
    while (ordinaryFaults > ARCHIVE_FAULT_LIMIT) {
      const oldestOrdinary = faults.findIndex((entry) => entry.kind !== "missing-segment");
      if (oldestOrdinary < 0) break;
      faults.splice(oldestOrdinary, 1);
      ordinaryFaults -= 1;
    }
    this.archiveFaults.set(collection, faults);
  }

  #clearArchiveWriteFaults(collection) {
    const faults = this.archiveFaults.get(collection);
    if (!faults?.some((fault) => fault.kind === "deferred-write")) return;
    const kept = faults.filter((fault) => fault.kind !== "deferred-write");
    if (kept.length) this.archiveFaults.set(collection, kept);
    else this.archiveFaults.delete(collection);
  }

  /**
   * Remember that the archive's copy of one key is older than the hot row. The
   * key is not known to the archive until a completed append writes it again,
   * so evictions and housekeeping keep the row that carries the newer value.
   */
  #markArchiveStale(collection, key) {
    const keys = this.archiveStale.get(collection) ?? new Set();
    keys.add(key);
    this.archiveKnown.get(collection)?.delete(key);
    this.archiveStale.set(collection, keys);
  }

  /** A key written by a completed append no longer has a stale archive copy. */
  #resolveArchiveStale(collection, entries) {
    const keys = this.archiveStale.get(collection);
    if (!keys?.size) return;
    for (const entry of entries) keys.delete(this.#archiveKey(entry));
    if (!keys.size) this.archiveStale.delete(collection);
  }

  /**
   * The identity of every file `#readArchiveSync` reads for one collection, in
   * read order: device, inode, byte size and nanosecond mtime - the same
   * identity `archive-stage.js` and `archiveScanMemo` use to decide whether two
   * directory entries are the same bytes. Every way this plugin changes an
   * archive changes one of those fields: an append grows the size, sealing,
   * compaction and quarantine repair replace the inode, and a write from
   * outside this instance changes at least the mtime.
   *
   * Returns null when a listed file cannot be stat'ed or is not a regular file.
   * The caller then reads plainly, which is the path that reports an unreadable
   * archive as a fault.
   */
  #archiveReadParts(collection) {
    const files = this.#archiveFiles(collection);
    const parts = [];
    for (const file of files) {
      let info;
      try { info = statSync(file, { bigint: true }); } catch { return null; }
      if (!info.isFile()) return null;
      parts.push({ name: file.split("/").at(-1), dev: String(info.dev), ino: String(info.ino), size: String(info.size), mtimeNs: String(info.mtimeNs) });
    }
    return { files, parts, identity: this.#archiveReadIdentity(parts) };
  }

  #archiveReadIdentity(parts) {
    return parts.map((part) => `${part.name}\u0000${part.dev}\u0000${part.ino}\u0000${part.size}\u0000${part.mtimeNs}`).join("\u0001");
  }

  /** `archiveKnown` for one scan: every key the files hold except the stale ones. */
  #archiveKnownFrom(collection, positions) {
    const known = new Set(positions.keys());
    const stale = this.archiveStale.get(collection);
    if (stale?.size) for (const key of stale) known.delete(key);
    return known;
  }

  /**
   * The parse of one collection's cold archive files, keyed by
   * `#archiveReadIdentity`.
   *
   * Reading these files is how a caller learns what the archive holds, so the
   * answer is only reused for bytes this process has already parsed *and* whose
   * identity is unchanged. It is a cache of the file, never an index of it: a
   * miss runs the ordinary scan, an identity this method cannot build is a miss,
   * and the entry is dropped whenever an append cannot be carried forward
   * exactly.
   *
   * What an entry holds is an *ordered key table* plus the rows of the newest
   * positions (`ARCHIVE_ROW_WINDOW_ROWS` / `ARCHIVE_ROW_WINDOW_BYTES`). A row
   * outside that window is rebuilt from its own line on demand - every entry
   * records, per position, the file and byte range the value was parsed from -
   * so the retained heap is the table plus a bounded window instead of every
   * parsed record the archive ever held. The table is what keeps the frequent
   * readers cheap: an append asks whether a key is already archived, a
   * knowledge-bearing write asks which rows carry one canonical key, and a
   * `query` asks for the newest rows. None of those needs the whole history
   * materialised, and the two read paths that do (`history`, `fullSnapshot`, and
   * the maintenance plans) materialise it from the files instead of from here.
   *
   * The table is bounded by the cold tier's record count, not by its bytes: the
   * key, its canonical knowledge key and a line locator per position. The window
   * is bounded by both caps, so a collection whose rows are large cannot turn
   * the window into a second copy of its archive.
   */
  #archiveReadCacheFor(collection) {
    return this.archiveReadCache.get(collection) ?? null;
  }

  /**
   * Take a validated parse into this instance.
   *
   * Everything a reader mutates - `archiveKnown`, `archiveTombstones`,
   * `archiveStale` - is rebuilt per instance from the entry, and the entry
   * itself is read-only apart from three fields whose values cannot change what
   * a reader sees: `inherited` (whether this instance still has to read the
   * bytes before trusting it), `locators.files` (rebased onto this instance's
   * archive paths, which is what a staged mirror changes) and `derivedKeys` (a
   * memo of the canonical key one position's row derives, a pure function of
   * that row).
   *
   * The faults the scan observed are reported again, so a repeated read
   * describes them the same way a rescan does.
   */
  #adoptArchiveRead(collection, state) {
    for (const fault of state.faults) this.#noteArchiveFault(collection, fault);
    this.archiveKnown.set(collection, this.#archiveKnownFrom(collection, state.positions));
    this.archiveTombstones.set(collection, new Set(state.tombstones));
    return state;
  }

  /**
   * The identity of one archive file as it is at this moment, in exactly the
   * form `#archiveReadParts` records: name, device, inode, byte size and
   * nanosecond mtime. `null` when the file cannot be stat'ed or is not a regular
   * file, which every caller reads as "no identity this process can prove".
   */
  #archiveAppendIdentity(file) {
    let info;
    try { info = statSync(file, { bigint: true }); } catch { return null; }
    if (!info.isFile()) return null;
    return { name: file.split("/").at(-1), dev: String(info.dev), ino: String(info.ino), size: String(info.size), mtimeNs: String(info.mtimeNs) };
  }

  /**
   * Carry lines this instance just appended to the active archive file into that
   * collection's cached parse, instead of invalidating it.
   *
   * This is safe only under the facts this method checks. The active file has to
   * be the last file in the read order, so an append adds records behind every
   * record the scan already placed (first positions and latest-value-wins are
   * what a rescan would compute), and `before` - the identity of the file taken
   * *before* the appended bytes were written - has to equal, field for field,
   * the identity the cache recorded for those bytes. Only the pre-append
   * identity describes the bytes the cached parse holds; an identity read after
   * the append cannot vouch for them, because a same-length rewrite by another
   * writer leaves the size alone and moves only the mtime. Whenever it is not
   * exactly equal - including a mtime that moved - the entry is dropped and the
   * next read scans the file again. The same holds for a truncated or replaced
   * file, an unexpected inode, and a line that does not parse.
   *
   * Returns the identity the file has after the completed append when the
   * carried parse covers exactly those bytes, and `null` when the cache was
   * dropped instead. `#recordActiveArchiveWrite()` uses that identity to seed
   * the scan memo for the committed file, so it must describe the bytes the
   * caller's entry facts now describe.
   */
  #extendArchiveReadCache(collection, file, appended, before) {
    const cached = this.#archiveReadCacheFor(collection);
    if (!cached) return null;
    const last = cached.parts.at(-1);
    if (!last || last.name !== file.split("/").at(-1)) { this.archiveReadCache.delete(collection); return null; }
    if (!before) { this.archiveReadCache.delete(collection); return null; }
    let appendedBytes = 0;
    for (const { line } of appended) appendedBytes += Buffer.byteLength(line) + 1;
    // A staged transaction privatizes the live file before writing it, so the
    // path this instance appends to holds the same bytes under a new inode. The
    // cached parse is still valid for those bytes only if they are provably the
    // bytes it parsed, so the identity is re-proved by the content digest of the
    // prefix that was just appended to - never by size and device alone, which a
    // rewrite can reproduce. `last` keeps describing the bytes the parse holds
    // even when the file that holds them was replaced underneath it.
    if (before.dev !== last.dev || before.ino !== last.ino || before.size !== last.size || before.mtimeNs !== last.mtimeNs) {
      if (before.dev !== last.dev || Number(before.size) !== Number(last.size)) { this.archiveReadCache.delete(collection); return null; }
      let proof;
      try { proof = this.#archivePrefixDigest(file, Number(before.size), appendedBytes); }
      catch { this.archiveReadCache.delete(collection); return null; }
      if (proof !== cached.digests.get(last.name)) { this.archiveReadCache.delete(collection); return null; }
    }
    if (!cached.liveDigest || cached.liveDigest.name !== last.name) { this.archiveReadCache.delete(collection); return null; }
    // The predecessor can still serve reads while this staged write is pending
    // or fails. Copy every mutable container of the shared parse before
    // extending it; the rows themselves and the memo of canonical keys are
    // read-only values.
    const positions = new Map(cached.positions);
    const keys = [...cached.keys];
    const storedKeys = [...cached.storedKeys];
    const derivedKeys = [...cached.derivedKeys];
    const tombstones = new Set(cached.tombstones);
    const ordinal = [...cached.locators.ordinal];
    const start = [...cached.locators.start];
    const length = [...cached.locators.length];
    const fileOrdinal = cached.locators.files.length - 1;
    const updated = new Map();
    let offset = Number(before.size);
    for (const { line } of appended) {
      let value;
      try { value = JSON.parse(line); } catch { this.archiveReadCache.delete(collection); return null; }
      if (!value || typeof value !== "object") continue;
      const key = this.#archiveKey(value);
      const lineBytes = Buffer.byteLength(line);
      const stored = this.#storedKnowledgeKey(value);
      let position = positions.get(key);
      if (position === undefined) {
        position = keys.length;
        positions.set(key, position);
        keys.push(key);
        storedKeys.push(stored);
        derivedKeys.push(this.#derivedKnowledgeKey(collection, value, stored));
      } else {
        storedKeys[position] = stored;
        derivedKeys[position] = this.#derivedKnowledgeKey(collection, value, stored);
      }
      updated.set(position, value);
      ordinal[position] = fileOrdinal; start[position] = offset; length[position] = lineBytes;
      if (this.#isTombstone(value, collection)) tombstones.add(key);
      else tombstones.delete(key);
      offset += lineBytes + 1;
    }
    // The appended bytes are on disk now, so the cached parse holds exactly the
    // bytes the pre-append identity described plus these lines. The entry is
    // kept only while the file still holds exactly that: a file that grew by
    // anything else, or that is no longer the same entry, describes bytes this
    // parse does not cover. The identity recorded here is the identity of the
    // bytes the parse now holds, not a fact used to decide the carry-forward
    // above, which only the pre-append identity can decide.
    const after = this.#archiveAppendIdentity(file);
    if (!after || after.dev !== before.dev || after.ino !== before.ino || Number(after.size) !== Number(before.size) + appendedBytes) {
      this.archiveReadCache.delete(collection);
      return null;
    }
    // The digest of the appended file is the digest of the bytes the parse now
    // holds: the predecessor's rolling state continued over exactly the lines
    // that were just written. It is what lets the successor transaction trust
    // this parse instead of scanning the whole archive again, and it stays a
    // content proof: a same-length rewrite by another writer produces different
    // bytes, so the successor's own read no longer matches and it rescans.
    const liveDigestHash = cached.liveDigest.hash.copy();
    for (const { line } of appended) liveDigestHash.update(line, "utf8").update("\n", "utf8");
    const digests = new Map(cached.digests);
    digests.set(last.name, liveDigestHash.copy().digest("hex"));
    const parts = [...cached.parts.slice(0, -1), after];
    const locators = { files: cached.locators.files, ordinal: Uint16Array.from(ordinal), start: Float64Array.from(start), length: Uint32Array.from(length) };
    this.archiveReadCache.set(collection, {
      ...cached,
      parts,
      identity: this.#archiveReadIdentity(parts),
      positions, keys, storedKeys, derivedKeys, tombstones, locators, digests,
      liveDigest: { name: last.name, hash: liveDigestHash },
      ...this.#archiveRowWindow(keys, tombstones, locators, (position) => {
        const row = updated.get(position);
        if (row !== undefined) return row;
        return position >= cached.windowFrom ? cached.window[position - cached.windowFrom] : undefined;
      }),
    });
    return after;
  }

  /**
   * The SHA-256 of one archive file's first `bytes` raw bytes, or `null` when the
   * file is not exactly `bytes + appended` long.
   *
   * This proves a staged transaction's privatized copy still holds the bytes the
   * cached parse covered, so it runs on the write path of every archived record.
   * Only the prefix is hashed and only one chunk is held at a time; the length is
   * judged from what the read consumed, exactly as the whole-file read judged it.
   */
  #archivePrefixDigest(file, bytes, appended) {
    const expected = bytes + appended;
    const fd = openSync(file, "r");
    try {
      const chunk = Buffer.allocUnsafe(Math.min(ARCHIVE_SCAN_CHUNK_BYTES, Math.max(1, expected)));
      const hash = createHash("sha256");
      let position = 0;
      // One byte past the expected length is enough to know the file is longer,
      // so a file that grew is refused without reading the rest of it.
      while (position <= expected) {
        const read = readSync(fd, chunk, 0, Math.min(chunk.length, expected + 1 - position), position);
        if (read <= 0) break;
        const covered = Math.min(read, Math.max(0, bytes - position));
        if (covered > 0) hash.update(chunk.subarray(0, covered));
        position += read;
      }
      if (position !== expected) return null;
      return hash.digest("hex");
    } finally { closeSync(fd); }
  }

  /** The row's own canonical key, in the shape `#sourceMatches` compares first. */
  #storedKnowledgeKey(value) {
    return typeof value?.knowledgeKey === "string" ? value.knowledgeKey : null;
  }

  /**
   * The canonical key a row's dimensions hash to, for the second half of the
   * comparison `#sourceMatches` performs. A row this plugin wrote carries the
   * key it derived, so one string is stored for both halves; only a row whose
   * stored key disagrees with its dimensions needs both kept. The knowledge
   * accumulator and the tombstone table are never a source of a knowledge
   * event, so they never pay for this.
   */
  #derivedKnowledgeKey(collection, value, stored) {
    if (collection === "knowledge") return stored;
    const derived = knowledgeKeyOf(value);
    return derived === stored ? stored : derived;
  }

  /**
   * The rows the cache keeps: the newest positions, up to both caps.
   *
   * The caps describe the rows a reader asks for without walking the whole
   * archive - `historyWindow` returns at most 50 trailing rows and the
   * experience recall's ordinary scan is bounded by its own `maxConsidered` -
   * and the byte cap is what keeps a collection whose rows are large from
   * turning this window into a second copy of its archive. A position inside
   * the range that this instance cannot supply stays a hole, and a read of it
   * falls back to the line locator.
   */
  #archiveRowWindow(keys, tombstones, locators, rowAt) {
    let from = keys.length;
    let count = 0;
    let size = 0;
    while (from > 0) {
      const position = from - 1;
      if (tombstones.has(keys[position])) { from -= 1; continue; }
      const lineBytes = Number(locators.length[position]) || 0;
      if (count + 1 > ARCHIVE_ROW_WINDOW_ROWS) break;
      if (size + lineBytes > ARCHIVE_ROW_WINDOW_BYTES) break;
      count += 1;
      size += lineBytes;
      from -= 1;
    }
    const window = new Array(keys.length - from);
    for (let position = from; position < keys.length; position += 1) {
      if (tombstones.has(keys[position])) continue;
      const row = rowAt(position);
      if (row !== undefined) window[position - from] = row;
    }
    return { windowFrom: from, window };
  }

  /**
   * The parse of exactly the bytes on disk, or null when the collection has no
   * archive file. See `#archiveReadCacheFor` for what an entry holds.
   *
   * A miss runs the ordinary scan; an identity this method cannot build is a
   * miss as well, because there is then nothing a later read could be compared
   * against. A successor instance inherits the table, never the predecessor's
   * mutable state: each one performs the reads its own first scan would have
   * made (including EACCES/EIO) and compares the content digest, so an in-place
   * rewrite whose size and mtime were restored is still a miss.
   */
  #archiveRead(collection) {
    const located = this.#archiveReadParts(collection);
    const files = located?.files ?? this.#archiveFiles(collection);
    if (!files.length) {
      this.archiveReadCache.delete(collection);
      this.archiveKnown.set(collection, new Set());
      this.archiveTombstones.set(collection, new Set());
      return null;
    }
    const cached = this.#archiveReadCacheFor(collection);
    let reads = null;
    if (located && cached && cached.identity === located.identity) {
      if (!cached.inherited) return this.#adoptArchiveRead(collection, cached);
      // File identity proves which bytes were parsed, not that this new path is
      // still readable. Each successor performs the reads its own first scan
      // would have made (including EACCES/EIO); only parsing is reused. Keep the
      // read results on failure so the ordinary scanner observes each attempt
      // exactly once and reports faults at this instance's absolute paths. A
      // digest that no longer matches costs a second read of that file - the scan
      // reads it again rather than keeping its bytes - which only happens to
      // bytes that changed under this process and would have been re-parsed.
      reads = new Map(files.map((file) => {
        try { return [file, { digest: this.#archiveFileDigest(file) }]; }
        catch (error) { return [file, { error }]; }
      }));
      // Reading and comparing the bytes' digest is what preserves the boundary
      // a fresh parse has: filesystem identity alone cannot authorize the
      // handoff, because an in-place rewrite can restore size and mtime.
      if (this.#archiveReadsCarry(cached, files, reads) && this.#archiveReadParts(collection)?.identity === located.identity) {
        cached.inherited = false;
        // Rebase the absolute paths this instance reads; the locator object is
        // replaced rather than mutated because the predecessor still holds the
        // entry this one was copied from, and its reads stay on its own tree.
        cached.locators = { ...cached.locators, files };
        return this.#adoptArchiveRead(collection, cached);
      }
    }
    const entry = this.#scanArchiveRead(collection, files, reads);
    if (located) this.archiveReadCache.set(collection, { ...entry, parts: located.parts, identity: located.identity, inherited: false });
    return this.#adoptArchiveRead(collection, entry);
  }

  /** True when every file still holds the bytes the cached parse covered. */
  #archiveReadsCarry(state, files, reads) {
    for (const file of files) {
      const read = reads.get(file);
      if (!read || read.error) return false;
      if (state.digests.get(file.split("/").at(-1)) !== read.digest) return false;
    }
    return true;
  }

  /**
   * The digest of one archive file's decoded content, in exactly the form
   * `#scanArchiveFiles` records it, read in bounded chunks.
   */
  #archiveFileDigest(file) {
    const hash = createHash("sha256");
    this.#walkArchiveLines(file, hash, null);
    return hash.digest("hex");
  }

  /**
   * Walk one archive file's lines with bounded reads.
   *
   * A newline is never part of a multi-byte UTF-8 sequence, so decoding the bytes
   * up to each newline produces exactly the line text splitting the decoded file
   * on `"\n"` produced, and folding those texts and their separators into `hash`
   * in the same order produces exactly the digest of that whole decoded file.
   * `onLine(text, lineNumber, terminated, rawBytes)` sees every line of the file,
   * blank ones included, because the line number and the byte offset a locator
   * records both count them; `terminated` is false only for a tail the file was
   * cut inside of, and `rawBytes` is the line's length in the file, which is not
   * the length of its decoded text when the bytes are not valid UTF-8.
   *
   * Throws when the file cannot be read: a partial read never reaches a caller as
   * if it were the file.
   */
  #walkArchiveLines(file, hash, onLine) {
    const fd = openSync(file, "r");
    try {
      let carry = null;
      let line = 0;
      for (;;) {
        // While a line spans reads, ask for as much as it already holds: the copy
        // that completes such a line is then proportional to the bytes it holds
        // instead of to the number of reads it took, and nothing else changes.
        const want = carry ? Math.min(ARCHIVE_SCAN_CHUNK_BYTES * 16, Math.max(ARCHIVE_SCAN_CHUNK_BYTES, carry.length)) : ARCHIVE_SCAN_CHUNK_BYTES;
        // One fresh chunk per read: `carry` may still be a view of the previous
        // one, and reading into it again would overwrite the bytes it holds.
        const chunk = Buffer.allocUnsafe(want);
        const read = readSync(fd, chunk, 0, chunk.length, null);
        if (read <= 0) break;
        const buffer = carry ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
        const lastBreak = buffer.lastIndexOf(NEWLINE_BYTE);
        if (lastBreak < 0) { carry = buffer; continue; }
        // The complete lines of this read are decoded once: one hash update for
        // the text they form, and each line taken out of it as a slice. Decoding
        // a line on its own would copy it and encode it again, which costs more
        // than the bounded chunk it saves.
        const bytes = buffer.subarray(0, lastBreak + 1);
        // A valid UTF-8 block hashes to the same bytes whether it is passed as
        // the buffer or decoded and re-encoded, so the digest-only caller can
        // hash the bytes directly. Invalid UTF-8 still takes the decoded form:
        // its replacement characters are part of the historical digest.
        const text = onLine || !hash || !isUtf8(bytes) ? bytes.toString("utf8") : null;
        if (hash) {
          if (text === null) hash.update(bytes);
          else hash.update(text, "utf8");
        }
        // The digest-only caller (`#archiveFileDigest`) has no line consumer, and
        // the hash above already covers exactly the text those lines would be cut
        // from. Cutting them apart would only compute a line number, a slice and
        // a raw length that nobody reads; skipping it leaves the bytes read, the
        // digest input and every read error exactly as they were.
        if (onLine) {
          // Decoded text is not a byte-for-byte view of `buffer` when the bytes are
          // not valid UTF-8: one replacement character is three bytes where the
          // bytes it replaced were fewer, and a replacement never makes the text
          // shorter. So a read whose decoded byte length equals its byte count has
          // per-line decoded lengths that are its raw lengths; any other read takes
          // the raw bounds from the bytes themselves.
          const exact = Buffer.byteLength(text) === lastBreak + 1;
          let rawFrom = 0;
          let from = 0;
          for (;;) {
            const index = text.indexOf("\n", from);
            if (index < 0) break;
            const lineText = text.slice(from, index);
            let rawBytes;
            if (exact) rawBytes = Buffer.byteLength(lineText);
            else {
              const rawEnd = buffer.indexOf(NEWLINE_BYTE, rawFrom);
              rawBytes = rawEnd - rawFrom;
              rawFrom = rawEnd + 1;
            }
            onLine(lineText, ++line, true, rawBytes);
            from = index + 1;
          }
        }
        carry = lastBreak + 1 === buffer.length ? null : buffer.subarray(lastBreak + 1);
      }
      if (carry) {
        const text = carry.toString("utf8");
        hash?.update(text, "utf8");
        onLine?.(text, line + 1, false, carry.length);
      }
    } finally { closeSync(fd); }
  }

  /**
   * Parse one collection's archive files into a cache entry.
   *
   * The parse keeps what the cache entry holds and nothing else: the ordered key
   * table, the faults, the content digests, the line locators, and the parsed
   * rows of the newest positions (`#archiveRowWindow`). A row outside that window
   * is not retained, and a caller that needs complete history reads it from its
   * own line (§`#archiveRowsFrom`); `collectRows` is the one exception, and only
   * the recovery read in `#readArchiveSync` asks for it.
   *
   * Every position records the file and byte range its value was parsed from, so
   * a row outside the window can be read back without walking the archive again.
   * That range is in the file's own bytes, not in the length of the decoded line:
   * a line holding bytes that are not valid UTF-8 decodes to more bytes than it
   * holds, and a locator built from the decoded length would read a different
   * range back. The window's byte cap uses the same raw length, so it counts what
   * the archive actually spends on the row.
   *
   * A file whose walk fails part-way is retried without: the rows it produced
   * before the failure are dropped and its `unreadable` fault is reported, which
   * is exactly what a single failed whole-file read produced.
   */
  #scanArchiveRead(collection, files, reads = null, options = {}) {
    // Files the last attempt could not walk, with the fault each one reports. The
    // retry skips them and pushes their fault where that file's lines would have
    // been, so the faults keep the read order a single pass produces.
    const skipped = new Map();
    for (;;) {
      const scanned = this.#scanArchiveFiles(collection, files, reads, options, skipped);
      if (!scanned.failure) {
        const { failure, ...entry } = scanned;
        return entry;
      }
      skipped.set(scanned.failure.file, scanned.failure.fault);
    }
  }

  #scanArchiveFiles(collection, files, reads, { collectRows = false } = {}, skipped = new Map()) {
    const positions = new Map();
    const keys = [];
    const storedKeys = [];
    const derivedKeys = [];
    const rows = collectRows ? [] : null;
    // Positions whose row this scan still holds. Only the trailing positions can
    // reach the retained window, so the scan keeps those (bounded by both caps)
    // and lets `#fillArchiveWindow` read anything it trimmed back from its line.
    const retained = new Map();
    const tombstones = new Set();
    const faults = [];
    const digests = new Map();
    const ordinal = [];
    const start = [];
    const length = [];
    let retainFrom = 0;
    let retainedBytes = 0;
    let liveDigest = null;
    const activeFile = this.#archivePath(collection);
    for (let fileOrdinal = 0; fileOrdinal < files.length; fileOrdinal += 1) {
      const file = files[fileOrdinal];
      if (skipped.has(file)) { faults.push(skipped.get(file)); continue; }
      const hash = createHash("sha256");
      const name = file.split("/").at(-1);
      let offset = 0;
      try {
        const carried = reads?.get(file);
        if (carried?.error) throw carried.error;
        this.#walkArchiveLines(file, hash, (text, lineNumber, terminated, rawBytes) => {
          const lineStart = offset;
          offset += rawBytes + 1;
          if (!text.trim()) return;
          let value;
          try { value = JSON.parse(text); } catch {
            // A line that does not parse is a fault, and the only line that can be
            // a torn tail is an unterminated tail of the active file. The fault
            // reports the decoded text's byte length, as it always has.
            faults.push({ file, line: lineNumber, kind: terminated || file !== activeFile ? "invalid-line" : "torn-tail", bytes: Buffer.byteLength(text) });
            return;
          }
          if (!value || typeof value !== "object") return;
          const key = this.#archiveKey(value);
          const stored = this.#storedKnowledgeKey(value);
          const previousBytes = length[positions.get(key)] ?? 0;
          let position = positions.get(key);
          if (position === undefined) {
            position = keys.length;
            positions.set(key, position);
            keys.push(key);
            storedKeys.push(stored);
            derivedKeys.push(this.#derivedKnowledgeKey(collection, value, stored));
            if (rows) rows.push(value);
          } else {
            // Latest value wins while the first position remains stable across
            // legacy files, sealed segments, and a torn active tail.
            storedKeys[position] = stored;
            derivedKeys[position] = this.#derivedKnowledgeKey(collection, value, stored);
            if (rows) rows[position] = value;
          }
          ordinal[position] = fileOrdinal; start[position] = lineStart; length[position] = rawBytes;
          if (this.#isTombstone(value, collection)) tombstones.add(key);
          else tombstones.delete(key);
          // Keep the row while its position can still fall inside the window.
          if (position >= retainFrom) {
            retained.set(position, value);
            retainedBytes += rawBytes - previousBytes;
            while (retained.size > ARCHIVE_ROW_WINDOW_ROWS || retainedBytes > ARCHIVE_ROW_WINDOW_BYTES) {
              retained.delete(retainFrom);
              retainedBytes -= length[retainFrom] ?? 0;
              retainFrom += 1;
            }
          }
        });
      } catch (error) {
        // A file that cannot be read is reported instead of read as an empty
        // archive. Only the active file may be absent, and that is not a fault.
        if (error?.code === "ENOENT" && file === activeFile) continue;
        return { failure: { file, fault: { file, line: null, kind: "unreadable", code: error?.code ?? null } } };
      }
      digests.set(name, hash.copy().digest("hex"));
      // Appends only ever grow the last file in read order, so that is the one
      // file whose digest an append can continue instead of recompute.
      if (fileOrdinal === files.length - 1) liveDigest = { name, hash };
    }
    const locators = { files, ordinal: Uint32Array.from(ordinal), start: Float64Array.from(start), length: Uint32Array.from(length) };
    const entry = {
      positions, keys, storedKeys, derivedKeys, tombstones, faults, digests, liveDigest, locators,
      ...this.#archiveRowWindow(keys, tombstones, locators, (position) => retained.get(position)),
    };
    // The window is decided from the whole table, so a row the retained positions
    // did not cover (a byte-capped window, or one whose trailing positions are
    // partly tombstones) is read back here rather than left for the next reader.
    this.#fillArchiveWindow(collection, entry);
    if (rows) {
      const visible = [];
      for (let position = 0; position < keys.length; position += 1) {
        if (collection !== "tombstones" && tombstones.has(keys[position])) continue;
        visible.push(rows[position]);
      }
      entry.rows = visible;
    }
    return entry;
  }

  /**
   * Read the positions a scan's retained rows did not cover.
   *
   * The scan keeps the parsed rows of the newest positions up to both window
   * caps, so the window it computes is normally complete. Trimming cannot know
   * how many of the trailing positions are tombstones, and the byte cap can trim
   * a position the final window still wants, so a position inside the range can
   * be missing. It is read back from its own line - the same read a later caller
   * performs - and a position that cannot be read back stays a hole for that
   * caller's own recovery: two reads of one archive must not be mixed into one
   * answer here either.
   */
  #fillArchiveWindow(collection, entry) {
    const { windowFrom, window } = entry;
    for (let position = windowFrom; position < entry.keys.length; position += 1) {
      const offset = position - windowFrom;
      if (window[offset] !== undefined) continue;
      if (collection !== "tombstones" && entry.tombstones.has(entry.keys[position])) continue;
      try { window[offset] = this.#archiveRowAt(collection, entry, position, null, true); } catch { /* the next reader recovers */ }
    }
  }

  /**
   * The row one cached position holds: from the retained window when this
   * instance kept it, otherwise from its own line.
   *
   * The locator belongs to the identity the entry was validated against, so a
   * file that changed under it is never served from a stale offset: a read that
   * cannot reproduce the row - the line no longer parses, or it parses to a
   * different key - drops the entry and answers from a fresh parse, which is
   * exactly what a caller that found no cached parse would have done. A second
   * failure is a real inconsistency between two reads of the same archive, so it
   * is reported instead of guessed around.
   */
  #archiveRowAt(collection, state, position, buffers = null, retried = false) {
    const offset = position - state.windowFrom;
    if (offset >= 0 && offset < state.window.length) {
      const retained = state.window[offset];
      if (retained !== undefined) return retained;
    }
    const key = state.keys[position];
    const file = state.locators.files[state.locators.ordinal[position]];
    const from = Number(state.locators.start[position]);
    const bytes = Number(state.locators.length[position]);
    let value = null;
    try {
      let text;
      if (buffers) {
        // A complete read opens each file once instead of once per row.
        if (!buffers.has(file)) {
          try { buffers.set(file, readFileSync(file)); } catch { buffers.set(file, null); }
        }
        const buffer = buffers.get(file);
        text = buffer ? buffer.toString("utf8", from, from + bytes) : null;
      } else {
        const fd = openSync(file, "r");
        try {
          const target = Buffer.allocUnsafe(bytes + 1);
          const read = readSync(fd, target, 0, target.length, from);
          text = target.toString("utf8", 0, read);
        } finally { closeSync(fd); }
      }
      if (text !== null) {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object" && this.#archiveKey(parsed) === key) value = parsed;
      }
    } catch { value = null; }
    if (value !== null) return value;
    if (!retried) {
      // The bytes no longer describe the position the table recorded: the file
      // was replaced or rewritten under a validated identity. Never guess - read
      // the collection again and answer from the fresh parse, which is what a
      // caller that found no cached parse would have done.
      this.archiveReadCache.delete(collection);
      const fresh = this.#archiveRead(collection);
      const resolved = fresh?.positions.get(key);
      if (fresh && resolved !== undefined) return this.#archiveRowAt(collection, fresh, resolved, null, true);
    }
    throw new ValidationError("Cold archive no longer holds a cached row", { collection, key: key.slice(0, 160) });
  }

  /** Every archived row of one adopted parse, in the order a fresh scan places it. */
  #archiveRowsFrom(collection, state) {
    const rows = [];
    const buffers = new Map();
    for (let position = 0; position < state.keys.length; position += 1) {
      const key = state.keys[position];
      if (collection !== "tombstones" && state.tombstones.has(key)) continue;
      rows.push(this.#archiveRowAt(collection, state, position, buffers, true));
    }
    return rows;
  }

  /**
   * Complete archived history.
   *
   * `history`, `fullSnapshot`, `restore` and the maintenance plans need every
   * record, so this is the one read that materialises all of it. It still comes
   * from the same table: the retained window is shared and each remaining row is
   * read from its own line, with every file opened once. The table is refreshed
   * only when its bytes cannot be reproduced, because two views of one archive
   * must never be mixed.
   */
  #readArchiveSync(collection) {
    const state = this.#archiveRead(collection);
    if (!state) return [];
    try {
      return this.#archiveRowsFrom(collection, state);
    } catch {
      // The table cannot reproduce a row from its own line, so the answer comes
      // from the rows one scan just parsed: `collectRows` keeps the values while
      // the files are read and no locator is trusted twice.
      const located = this.#archiveReadParts(collection);
      const files = located?.files ?? this.#archiveFiles(collection);
      const { rows, ...entry } = this.#scanArchiveRead(collection, files, null, { collectRows: true });
      if (located) this.archiveReadCache.set(collection, { ...entry, parts: located.parts, identity: located.identity, inherited: false });
      this.#adoptArchiveRead(collection, entry);
      return rows;
    }
  }

  #setArchiveMetadata(collection, known, tombstones) {
    const path = this.#archivePath(collection);
    if (!path) return;
    const segments = this.#archiveFiles(collection).filter((file) => file !== path);
    const count = Math.max(0, known.size - tombstones.size);
    this.#archiveMetadataWithoutCount.delete(collection);
    this.#data.coldArchives = {
      ...(this.#data.coldArchives ?? {}),
      [collection]: {
        schema: 2,
        count,
        file: path,
        activeFile: path,
        segments,
        maxActiveBytes: this.archiveMaxBytes,
        absoluteMaxSegmentBytes: this.absoluteMaxSegmentBytes,
        indexFile: this.archiveIndexFile,
      },
    };
  }

  /**
   * The facts one archive file's records give the index.
   *
   * The index records counts, the first and last record, the keys a file holds
   * and - for a sealed segment - a content digest. None of that needs the parsed
   * records to stay, so a file is walked once and folded into these fields: no
   * line array and no record array are built, and the entry is built from them.
   * `digest` holds the file's content digest when one was asked for, and
   * `objectKeys` the keys of its object records when an active key set was.
   */
  #archiveFacts() {
    return { first: null, last: null, parsed: 0, keys: new Set(), objectKeys: null, physicalCount: 0, byteSize: 0, compactedCount: 0, loserSummaryCount: 0, winnerCount: 0, digest: null };
  }

  /** Fold one line of a file - blank or terminated - into that file's facts. */
  #foldArchiveFacts(facts, text, terminated) {
    facts.byteSize += Buffer.byteLength(text) + (terminated ? 1 : 0);
    if (!text) return;
    facts.physicalCount += 1;
    let value;
    try { value = JSON.parse(text); } catch { return; /* a torn line is not logical knowledge */ }
    if (facts.parsed === 0) facts.first = value;
    facts.parsed += 1;
    facts.last = value;
    const key = this.#archiveKey(value);
    facts.keys.add(key);
    if (facts.objectKeys && value && typeof value === "object") facts.objectKeys.add(key);
    if (value?.[MEMORY_CONSOLIDATED] === 1 || value?.retention === "CONSOLIDATED" || value?.retention === "EXTERNALIZED") facts.compactedCount += 1;
    if (value?.[MEMORY_TOMBSTONE] === 1 || value?.retention === "TOMBSTONE" || value?.state === "TOMBSTONE" || value?.reason === "superseded") facts.loserSummaryCount += 1;
    if (value?.state === "CANONICAL" || value?.lifecycleState === "CANONICAL" || value?.canonical === true) facts.winnerCount += 1;
  }

  /** The facts of one file's text, folded without splitting it into lines. */
  #archiveFactsFromText(raw, { activeKeys = false, digest = false } = {}) {
    const facts = this.#archiveFacts();
    if (activeKeys) facts.objectKeys = new Set();
    let from = 0;
    for (let index = raw.indexOf("\n"); index >= 0; index = raw.indexOf("\n", from)) {
      this.#foldArchiveFacts(facts, raw.slice(from, index), true);
      from = index + 1;
    }
    this.#foldArchiveFacts(facts, raw.slice(from), false);
    if (digest) facts.digest = createHash("sha256").update(raw).digest("hex");
    return facts;
  }

  /** The facts of one archive file, from bounded reads. */
  #archiveFactsFromFile(file, { activeKeys = false, digest = false } = {}) {
    const facts = this.#archiveFacts();
    if (activeKeys) facts.objectKeys = new Set();
    const hash = digest ? createHash("sha256") : null;
    this.#walkArchiveLines(file, hash, (text, _line, terminated) => this.#foldArchiveFacts(facts, text, terminated));
    if (hash) facts.digest = hash.digest("hex");
    return facts;
  }

  #indexEntryFromFacts(collection, file, facts, { sealed = file !== this.#archivePath(collection), updatedAt = timestamp(this.clock) } = {}) {
    const { first, last } = facts;
    const fileName = file.split("/").at(-1);
    return {
      segmentId: sealed
        ? `segment:${collection}:${/^segment-([0-9]+)\.jsonl$/.exec(fileName)?.[1] ?? fileName}`
        : `active:${collection}`,
      collection,
      recordType: collection,
      file: fileName,
      firstTimestamp: first?.recordedAt ?? first?.observedAt ?? first?.startedAt ?? null,
      lastTimestamp: last?.recordedAt ?? last?.observedAt ?? last?.endedAt ?? null,
      logicalCount: facts.keys.size,
      physicalCount: facts.physicalCount,
      byteSize: facts.byteSize,
      sha256: sealed ? facts.digest : null,
      hashAlgorithm: "sha256",
      checksumState: sealed ? "final" : "provisional",
      sealed,
      retentionClass: facts.compactedCount || facts.loserSummaryCount ? "knowledge" : "raw",
      winnerCount: facts.winnerCount,
      loserSummaryCount: facts.loserSummaryCount,
      compactedCount: facts.compactedCount,
      createdAt: first?.recordedAt ?? first?.observedAt ?? first?.startedAt ?? null,
      updatedAt,
    };
  }

  /**
   * Read the persisted index. An entry is kept in the shape it was loaded with:
   * an older document may name only the file, and `#reconcileArchiveIndex()`
   * then sees the missing `collection` in the same comparison that reports any
   * other stale field, so the repair is decided by the entry itself rather than
   * by the clock.
   */
  async #loadArchiveIndex() {
    if (!this.archiveIndexFile) return false;
    let document;
    try { document = JSON.parse(await readFile(this.archiveIndexFile, "utf8")); } catch { return false; }
    if (!document || !Array.isArray(document.segments)) return false;
    const entries = new Map();
    // A staged domain mutation loads this index twice. Enumerate each
    // collection once per load, rather than twice per indexed segment.
    // Keep this lookup local so later loads still see rotations and repairs.
    const collections = this.#collections();
    const filesByCollection = new Map();
    const filesFor = (collection) => {
      if (!filesByCollection.has(collection)) {
        filesByCollection.set(collection, new Map(this.#archiveFiles(collection)
          .map((file) => [file.split("/").at(-1), file])));
      }
      return filesByCollection.get(collection);
    };
    for (const item of document.segments) {
      if (!item || typeof item !== "object" || typeof item.file !== "string") continue;
      const candidates = item.collection ? [item.collection] : collections;
      const collection = candidates.find((candidate) => collections.includes(candidate)
        && filesFor(candidate).has(item.file));
      if (!collection) continue;
      const file = filesFor(collection).get(item.file);
      if (file) entries.set(file, item);
    }
    this.archiveIndexEntries = entries;
    this.archiveIndexReady = true;
    return true;
  }

  async #writeArchiveIndexDocument() {
    if (!this.archiveIndexFile) return;
    const actual = [];
    for (const collection of this.#collections()) {
      for (const file of this.#archiveFiles(collection)) {
        try { if (!statSync(file).isFile()) continue; } catch { continue; }
        const entry = this.archiveIndexEntries.get(file);
        if (entry) actual.push({ ...entry, collection, file: file.split("/").at(-1) });
      }
    }
    const present = new Set(actual.map((entry) => `${entry.collection}\u0000${entry.file}`));
    for (const [file, entry] of this.archiveIndexEntries) {
      let exists = false;
      try { exists = statSync(file).isFile(); } catch {}
      const collection = entry?.collection;
      const name = entry?.file ?? file.split("/").at(-1);
      if (!exists && collection && !present.has(`${collection}\u0000${name}`)) {
        actual.push({ ...entry, collection, file: name });
        present.add(`${collection}\u0000${name}`);
      }
    }
    const body = { schemaVersion: 1, updatedAt: timestamp(this.clock), segments: actual };
    const integrityFaults = this.#durableArchiveIntegrityFaults();
    if (integrityFaults.length) body.integrityFaults = integrityFaults;
    const document = JSON.stringify(body);
    const temporary = `${this.archiveIndexFile}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.archiveIndexFile), { recursive: true, mode: 0o700 });
    await writeFile(temporary, document, { mode: 0o600 });
    await rename(temporary, this.archiveIndexFile);
    this.archiveIndexReady = true;
  }

  #durableArchiveIntegrityFaults() {
    const projected = [];
    const validStatuses = new Set(["missing", "replacement-unproven", "incomplete-transition"]);
    for (const [collection, faults] of this.archiveFaults) {
      for (const fault of faults) {
        if (fault.kind !== "missing-segment") continue;
        const file = typeof fault.file === "string" ? fault.file.split(/[\\/]/).at(-1) : "";
        if (!/^segment-[0-9]+\.jsonl$/.test(file)) continue;
        const expected = fault.expected && typeof fault.expected === "object" ? fault.expected : {};
        const byteSize = Number.isSafeInteger(expected.byteSize) && expected.byteSize >= 0 ? expected.byteSize : null;
        const sha256 = typeof expected.sha256 === "string" && /^[0-9a-f]{64}$/.test(expected.sha256)
          ? expected.sha256
          : null;
        projected.push({
          collection,
          file,
          expected: { byteSize, sha256 },
          kind: "missing-segment",
          status: validStatuses.has(fault.status) ? fault.status : "missing",
        });
      }
    }
    const compareText = (left, right) => left < right ? -1 : left > right ? 1 : 0;
    return projected.sort((left, right) => compareText(left.collection, right.collection)
      || compareText(left.file, right.file)
      || compareText(left.kind, right.kind)
      || compareText(left.status, right.status)
      || compareText(JSON.stringify(left.expected), JSON.stringify(right.expected)));
  }

  async #writeArchiveIndexIncremental() {
    if (!this.archiveIndexFile) return;
    // A deferred instance does not publish: it is domain-storage's staged replay
    // working copy, and the only readers of the index document it holds are the
    // load, compaction, retention-rewrite and consistency paths, none of which a
    // replay batch reaches. Every appending path therefore only records that the
    // document is owed, and `mutate()` collects that debt once before it turns
    // the stage into files. See `flushDeferredArchiveIndex()`.
    if (this.deferArchiveIndexWrites) { this.archiveIndexDue = true; return; }
    const write = async () => this.#writeArchiveIndexDocument();
    const queued = this.archiveIndexWriting.then(write, write);
    this.archiveIndexWriting = queued.catch(() => {});
    await queued;
  }

  /**
   * Write the archive index document the deferred appends owe, at most once.
   *
   * `deferArchiveIndexWrites` exists for one instance only: the staged replay
   * working copy `domain-storage` builds inside a domain transaction. That copy
   * never publishes - the transaction reads its archive tree by content after
   * `work()` returns - so the intermediate index documents it used to rewrite
   * after every archived record were read by nothing and then replaced. Each of
   * them cost a directory listing per collection, a stat per archive file, a
   * serialisation of the whole document, a temporary write and a rename, and a
   * replay archives one record per event.
   *
   * Deferring changes nothing the transaction publishes: the write this method
   * performs produces the same document the last per-record write produced,
   * apart from `updatedAt`, which `#writeArchiveIndexDocument()` always stamps
   * from the clock. The file it replaces is created through the same temporary
   * plus rename, and `changedArchiveFiles()` still sees it because the flush runs
   * before the transaction lists its changes.
   *
   * One behaviour does differ, deliberately: a failing index write used to be
   * caught by `#archiveEntries()`, which kept that record in the hot window and
   * recorded a `deferred-write` fault. The debt is now paid once, so its failure
   * rejects the transaction instead, before anything is staged for publication.
   * That is the stricter of the two outcomes - an index this process could not
   * write is not published as if it had been - and the next replay pass retries
   * it as a whole.
   */
  async flushDeferredArchiveIndex() {
    if (!this.deferArchiveIndexWrites || !this.archiveIndexDue) return false;
    this.archiveIndexDue = false;
    const write = async () => this.#writeArchiveIndexDocument();
    const queued = this.archiveIndexWriting.then(write, write);
    this.archiveIndexWriting = queued.catch(() => {});
    await queued;
    return true;
  }

  /**
   * Publish the scan facts of active archives this instance appended to, once
   * the surrounding domain transaction has installed those bytes at the live
   * path.
   *
   * Only `domain-storage` calls this, after `installPending()` (or the
   * single-write commit) succeeded and before `hydrate()` loads the committed
   * tree. The seed is used only when the live file still has exactly the
   * identity the completed append produced: the install publishes the verified
   * staged inode with `link` plus `rename`, so a matching identity is proof
   * that the bytes this instance folded into the entry are the bytes the
   * committed tree holds. A copy fallback, a seal, a rollback or anything else
   * that replaced the inode drops the seed and leaves the committed load to
   * scan the file as it always did. A failure to stat one file is not an error
   * for the caller: dropping that seed only costs the scan it would replace.
   *
   * The method never throws and always clears the private seeds, so a
   * post-commit observation cannot turn into a transaction failure.
   */
  publishArchiveScanSeeds(liveStateFile) {
    if (typeof liveStateFile !== "string") { this.#archiveScanSeeds.clear(); return false; }
    if (!this.#archiveScanSeeds.size) return false;
    try {
      for (const [collection, seed] of this.#archiveScanSeeds) {
        const file = `${liveStateFile}.${collection}-archive.jsonl`;
        let info;
        try { info = statSync(file, { bigint: true }); } catch { continue; }
        if (!info.isFile()) continue;
        if (!sameArchiveScanIdentity(seed.identity, archiveScanIdentity(info))) continue;
        rememberArchiveScan(collection, file, info, seed.entry, seed.activeKeys, seed.parsed);
      }
    } catch { /* a seed that cannot be proven is only a rescan */ }
    finally { this.#archiveScanSeeds.clear(); }
    return true;
  }

  /**
   * The index entry of an active archive, reusing the process-local scan memo
   * when this process already scanned exactly these bytes. The scan itself
   * stays the recovery surface: it runs for every file whose identity this
   * process has not recorded (see `archiveScanMemo`).
   */
  async #reconcileActiveArchive(collection, file) {
    const info = await stat(file, { bigint: true });
    const identity = archiveScanIdentity(info);
    const memo = recallArchiveScan(collection, file, info);
    if (memo) {
      // Only the clock field differs from a fresh scan of these bytes, and the
      // copy keeps this instance's entry detached from the memo's.
      const entry = clone(memo.entry);
      entry.updatedAt = timestamp(this.clock);
      this.archiveActiveKeys.set(collection, new Set(memo.activeKeys));
      if (Number.isSafeInteger(memo.parsed) && memo.parsed >= 0) {
        this.#archiveScanBases.set(collection, { identity, parsed: memo.parsed });
      } else this.#archiveScanBases.delete(collection);
      return entry;
    }
    let facts = this.#archiveFacts();
    try { facts = this.#archiveFactsFromFile(file, { activeKeys: true }); } catch (error) { if (error?.code !== "ENOENT") throw error; }
    const rebuilt = this.#indexEntryFromFacts(collection, file, facts, { sealed: false });
    this.archiveActiveKeys.set(collection, facts.objectKeys);
    this.#archiveScanBases.set(collection, { identity, parsed: facts.parsed });
    rememberArchiveScan(collection, file, info, rebuilt, facts.objectKeys, facts.parsed);
    return rebuilt;
  }

  #assertArchiveIndexClassifiable(integrity) {
    if (!integrity
      || (!["invalid", "unreadable"].includes(integrity.index.state)
        && !integrity.findings.some((finding) => ["archive-integrity-evidence-unusable", "archive-integrity-evidence-invalid"].includes(finding.code)))) return;
    const findings = integrity.findings.map((finding) => finding.code).join(",");
    const error = new Error(`E_ARCHIVE_INDEX_STATE_UNKNOWN: the archive index cannot be classified safely (${integrity.index.state}; ${findings})`);
    error.code = "E_ARCHIVE_INDEX_STATE_UNKNOWN";
    throw error;
  }

  async #reconcileArchiveIndex() {
    if (!this.archiveIndexFile) return;
    const before = inspectArchiveIntegrity({
      stateFile: this.stateStore.filePath,
      indexFile: this.archiveIndexFile,
      scanContents: false,
    });
    const inTransition = before.transitions.pendingInstall !== false
      || before.transitions.compaction.length > 0
      || before.transitions.kind === "transition-state-unknown";
    this.#assertArchiveIndexClassifiable(before);
    const loaded = await this.#loadArchiveIndex();
    let changed = !loaded;
    // Expectations proven by a durable fault: the bytes at that name are the
    // pre-fault bytes, so the index entry may be rebuilt from them even though
    // its recorded size differs. This is the only case where a size mismatch
    // is repaired; see the sealed-segment loop below.
    const restoredExpectations = new Map();
    if (inTransition) {
      for (const missing of before.missingIndexTargets) {
        if (missing.indexEntry?.sealed === true) this.archiveIndexEntries.set(missing.path, missing.indexEntry);
      }
    } else {
      for (const persisted of before.persistedFaults) {
        const faults = this.archiveFaults.get(persisted.collection) ?? [];
        if (!faults.some((fault) => fault.kind === "missing-segment" && fault.file === persisted.file)) {
          this.#noteArchiveFault(persisted.collection, {
            kind: "missing-segment", collection: persisted.collection, file: persisted.file,
            expected: persisted.expected, indexEntry: persisted.indexEntry,
            status: persisted.status, evidence: persisted.evidence,
          });
        }
        if (persisted.status !== "restored-bytes-proven") continue;
        const restoredFaults = this.archiveFaults.get(persisted.collection) ?? [];
        const index = restoredFaults.findIndex((fault) => fault.kind === "missing-segment" && fault.file === persisted.file);
        if (index >= 0) {
          const [recovered] = restoredFaults.splice(index, 1);
          if (restoredFaults.length) this.archiveFaults.set(persisted.collection, restoredFaults);
          else this.archiveFaults.delete(persisted.collection);
          if (recovered.indexEntry && typeof recovered.indexEntry === "object") {
            const restoredPath = join(this.#archiveSegmentDirectory(recovered.collection), recovered.file);
            this.archiveIndexEntries.set(restoredPath, recovered.indexEntry);
          } else {
            restoredExpectations.set(persisted.path, persisted.expected);
          }
          changed = true;
        }
      }
      for (const missing of before.missingIndexTargets) {
        if (missing.status !== "missing" || missing.indexEntry?.sealed !== true) continue;
        const faults = this.archiveFaults.get(missing.collection) ?? [];
        const existing = faults.find((fault) => fault.kind === "missing-segment" && fault.file === missing.file);
        if (!existing) {
          this.#noteArchiveFault(missing.collection, {
            kind: "missing-segment",
            collection: missing.collection,
            file: missing.file,
            expected: missing.expected,
            indexEntry: missing.indexEntry,
          });
        }
        const missingPath = missing.path;
        if (this.archiveIndexEntries.delete(missingPath)) changed = true;
        changed = true;
      }
    }
    const actualFiles = new Set();
    // The classification above already walked this exact tree: `files` holds one
    // record per archive file it could stat, with the byte size it read. Asking
    // the filesystem again for the same two facts (`isFile()`, `size`) was one
    // thread-pool round trip per archive file per load - a second traversal of a
    // tree the same load had just crossed, and the largest per-segment cost left
    // on the staged and hydrated loads of a transaction with a long sealed
    // history. A file the classification could not stat is still probed below, so
    // the error behaviour for an absent or unreadable archive file is unchanged.
    const inspected = new Map((before.files ?? []).map(entry => [entry.path, entry]));
    for (const collection of this.#collections()) {
      const archivePath = this.#archivePath(collection);
      for (const file of this.#archiveFiles(collection)) {
        const seen = inspected.get(file);
        let size = seen ? Number(seen.byteSize) : 0;
        if (!seen) {
          let info;
          try { info = await stat(file); } catch (error) { if (error?.code === "ENOENT") continue; throw error; }
          if (!info.isFile()) continue;
          size = info.size;
        }
        actualFiles.add(file);
        const sealed = file !== archivePath;
        const current = this.archiveIndexEntries.get(file);
        if (!sealed) {
          // An append lands before the index document that describes it, so a
          // crash can leave the file ahead of its entry. Parsing the active file
          // on every load is therefore the recovery, not a validation: a torn
          // tail is quarantined and reported, never dropped. Skipping it would
          // need the index to be authoritative about bytes written after it.
          // Active files are the bounded recovery surface after an append/index crash.
          const rebuilt = await this.#reconcileActiveArchive(collection, file);
          if (!sameIndexEntry(current, rebuilt)) changed = true;
          this.archiveIndexEntries.set(file, rebuilt);
          continue;
        }
        const proven = restoredExpectations.get(file);
        if (proven) {
          // The durable fault proved these are the pre-fault bytes, and the
          // entry in place can still describe a later rotation that reused the
          // name. Rebuild from the proven bytes so the expectation that returns
          // is the recorded one; a re-read that no longer matches leaves the
          // entry alone so the inspector keeps reporting the conflict.
          const rebuilt = this.#indexEntryFromFacts(collection, file, this.#archiveFactsFromFile(file, { digest: true }), { sealed: true });
          if (rebuilt.sha256 === proven?.sha256 && rebuilt.byteSize === proven?.byteSize) {
            this.archiveIndexEntries.set(file, rebuilt);
            changed = true;
          }
          continue;
        }
        // A sealed segment is written under a temporary name, renamed into place
        // and never appended to again, so this rebuild accepts its index entry
        // whenever the recorded byte size is still the file's size, without
        // reading or re-hashing the bytes. A change that keeps the size is
        // therefore invisible at load; `verifyConsistency()` is the operation
        // that re-reads and re-hashes every sealed segment and reports a digest
        // mismatch as `checksum`.
        const expectedByteSize = current?.byteSize;
        const hasUsableExpected = current?.sealed === true
          && current.checksumState === "final"
          && typeof current.sha256 === "string"
          && /^[0-9a-f]{64}$/.test(current.sha256)
          && Number.isSafeInteger(current.byteSize)
          && expectedByteSize >= 0;
        if (hasUsableExpected && Number(expectedByteSize) === size) {
          // The bytes are the ones this entry describes, so nothing is re-read
          // or re-hashed. The entry still has to carry the fields this
          // implementation writes for them: a document from an older version may
          // name only the file, and leaving that shape in place would never be
          // normalized now that an unchanged load no longer rewrites the index.
          const name = file.split("/").at(-1);
          if (current.collection === collection && current.file === name) continue;
          this.archiveIndexEntries.set(file, { ...current, collection, file: name });
          changed = true;
          continue;
        }
        if (hasUsableExpected) {
          // A complete expected checksum is evidence, not a cache hint. A size
          // mismatch must stay visible to the integrity inspector; rebuilding
          // this entry from the changed bytes would erase that evidence.
          continue;
        }
        // Only an unindexed or mismatched sealed file is read and re-hashed.
        this.archiveIndexEntries.set(file, this.#indexEntryFromFacts(collection, file, this.#archiveFactsFromFile(file, { digest: true }), { sealed: true }));
        changed = true;
      }
    }
    for (const file of this.archiveIndexEntries.keys()) {
      if (!actualFiles.has(file)) {
        const current = this.archiveIndexEntries.get(file);
        const recordedFault = (this.archiveFaults.get(current?.collection) ?? [])
          .some((fault) => fault.kind === "missing-segment" && fault.file === file.split("/").at(-1));
        if (!inTransition && current?.sealed === true && !recordedFault) {
          this.archiveIndexEntries.delete(file);
          changed = true;
        }
      }
    }
    // Do not materialize an empty index on every fresh state-store startup.
    // The first archive append creates it; avoiding this write also keeps a
    // background memory load from racing temporary-directory cleanup when no
    // cold records exist yet.
    if (changed && (loaded || actualFiles.size > 0 || this.archiveIndexEntries.size > 0)) {
      await this.#writeArchiveIndexDocument();
    }
    this.archiveIndexReady = true;
  }

  #recordActiveArchiveWrite(collection, records, before = null) {
    if (!records.length) return;
    const file = this.#archivePath(collection);
    if (!file) return;
    const current = this.archiveIndexEntries.get(file) ?? this.#indexEntryFromFacts(collection, file, this.#archiveFacts(), { sealed: false });
    const keys = this.archiveActiveKeys.get(collection) ?? new Set();
    // The appended lines are on disk now, so the cached parse of these files can
    // carry them instead of being thrown away - but only under the identity the
    // file had before this append: see `#extendArchiveReadCache`.
    const base = this.#archiveScanBases.get(collection);
    const cached = this.#archiveReadCacheFor(collection);
    // The facts this append continues are the ones the load scanned only when
    // both describe the same bytes: the base was recorded with the active
    // file's identity, and the cached parse still describes that identity.
    // `#extendArchiveReadCache()` below then proves the privatized copy the
    // append writes to still holds that prefix (or that the file was not
    // privatized at all), so the continued entry and the cached parse agree.
    const carried = base && cached?.parts?.length
      && sameArchiveScanIdentity(base.identity, cached.parts.at(-1));
    const after = this.#extendArchiveReadCache(collection, file, records, before);
    const separatorBytes = this.archiveTailSeparatorBytes.get(collection) ?? 0;
    this.archiveTailSeparatorBytes.delete(collection);
    let entry;
    // The exact continuation is what a committed transaction will publish for
    // its following load. A direct (unstaged) writer keeps the released
    // incremental entry: it has no install to prove and no committed load to
    // seed, and the next ordinary load already rebuilds the entry from bytes.
    if (carried && after && this.archiveWriteGuard !== null) {
      entry = this.#continueActiveArchiveEntry(collection, file, current, records, keys, base, after);
      const parsed = base.parsed + records.length;
      const identity = { dev: after.dev, ino: after.ino, size: after.size, mtimeNs: after.mtimeNs };
      this.#archiveScanBases.set(collection, { identity, parsed });
      // A staged instance records the exact entry the committed file deserves.
      // `publishArchiveScanSeeds()` only moves it into the process-local memo
      // after the transaction installed this inode at the live path.
      this.#archiveScanSeeds.set(collection, { identity, entry, activeKeys: keys, parsed });
    } else {
      entry = this.#incrementActiveArchiveEntry(collection, file, current, records, keys, separatorBytes);
      this.#archiveScanBases.delete(collection);
      this.#archiveScanSeeds.delete(collection);
    }
    this.archiveActiveKeys.set(collection, keys);
    this.archiveIndexEntries.set(file, entry);
  }

  /**
   * Continue the index facts of an active archive with lines this instance just
   * appended, using the rules `#foldArchiveFacts()` uses for a fresh scan.
   *
   * `base.parsed` is the number of records the scanned bytes held. A file whose
   * first record carries no timestamp keeps a null `firstTimestamp` even after a
   * later append that does carry one - the scan never looks past the first
   * parsed line, so this must not either. `byteSize` is taken from the identity
   * the completed append produced rather than accumulated from line lengths:
   * that count includes the separator a complete unterminated tail needed
   * before the payload could be appended. The counts are folded from the
   * appended values and `retentionClass` is derived from them exactly as the
   * scan derives it.
   */
  #continueActiveArchiveEntry(collection, file, current, records, keys, base, after) {
    let logicalCount = Number(current.logicalCount) || 0;
    let winnerCount = Number(current.winnerCount) || 0;
    let loserSummaryCount = Number(current.loserSummaryCount) || 0;
    let compactedCount = Number(current.compactedCount) || 0;
    for (const { entry } of records) {
      const key = this.#archiveKey(entry);
      if (!keys.has(key)) { keys.add(key); logicalCount += 1; }
      if (entry?.[MEMORY_CONSOLIDATED] === 1 || entry?.retention === "CONSOLIDATED" || entry?.retention === "EXTERNALIZED") compactedCount += 1;
      if (entry?.[MEMORY_TOMBSTONE] === 1 || entry?.retention === "TOMBSTONE" || entry?.state === "TOMBSTONE" || entry?.reason === "superseded") loserSummaryCount += 1;
      if (entry?.state === "CANONICAL" || entry?.lifecycleState === "CANONICAL" || entry?.canonical === true) winnerCount += 1;
    }
    const first = records[0]?.entry;
    const last = records.at(-1)?.entry;
    const firstAt = first?.recordedAt ?? first?.observedAt ?? first?.startedAt ?? null;
    const lastAt = last?.recordedAt ?? last?.observedAt ?? last?.endedAt ?? null;
    const firstOfFile = base.parsed === 0;
    return {
      ...current,
      segmentId: `active:${collection}`,
      collection,
      recordType: collection,
      file: file.split("/").at(-1),
      firstTimestamp: firstOfFile ? firstAt : current.firstTimestamp ?? null,
      lastTimestamp: lastAt,
      logicalCount,
      physicalCount: (Number(current.physicalCount) || 0) + records.length,
      byteSize: Number(after.size),
      sha256: null,
      hashAlgorithm: "sha256",
      checksumState: "provisional",
      sealed: false,
      retentionClass: compactedCount || loserSummaryCount ? "knowledge" : "raw",
      winnerCount,
      loserSummaryCount,
      compactedCount,
      createdAt: firstOfFile ? firstAt : current.createdAt ?? null,
      updatedAt: timestamp(this.clock),
    };
  }

  /** The released incremental entry update, kept for appends whose scan facts
   *  this instance cannot prove describe the same bytes. */
  #incrementActiveArchiveEntry(collection, file, current, records, keys, separatorBytes = 0) {
    let logicalCount = Number(current.logicalCount) || 0;
    let physicalCount = Number(current.physicalCount) || 0;
    let firstTimestamp = current.firstTimestamp ?? null;
    let lastTimestamp = current.lastTimestamp ?? null;
    let createdAt = current.createdAt ?? null;
    let byteSize = (Number(current.byteSize) || 0) + separatorBytes;
    for (const { entry, line } of records) {
      const key = this.#archiveKey(entry);
      if (!keys.has(key)) { keys.add(key); logicalCount += 1; }
      physicalCount += 1;
      byteSize += Buffer.byteLength(line) + 1;
      const at = entry?.recordedAt ?? entry?.observedAt ?? entry?.startedAt ?? null;
      if (firstTimestamp === null && at !== null) firstTimestamp = at;
      if (at !== null) lastTimestamp = at;
      if (createdAt === null && at !== null) createdAt = at;
    }
    return {
      ...current,
      segmentId: `active:${collection}`,
      collection,
      recordType: collection,
      file: file.split("/").at(-1),
      firstTimestamp,
      lastTimestamp,
      logicalCount,
      physicalCount,
      byteSize,
      sha256: null,
      hashAlgorithm: "sha256",
      checksumState: "provisional",
      sealed: false,
      createdAt,
      updatedAt: timestamp(this.clock),
    };
  }

  async #writeArchiveIndex() {
    if (!this.archiveIndexFile) return;
    const write = async () => {
      const entries = new Map();
      this.archiveActiveKeys = new Map();
      this.#archiveScanSeeds.clear();
      this.#archiveScanBases.clear();
      for (const collection of this.#collections()) {
        for (const file of this.#archiveFiles(collection)) {
          const sealed = file !== this.#archivePath(collection);
          let facts;
          try { facts = this.#archiveFactsFromFile(file, { digest: sealed, activeKeys: !sealed }); } catch { continue; }
          entries.set(file, this.#indexEntryFromFacts(collection, file, facts, { sealed }));
          if (!sealed) {
            this.archiveActiveKeys.set(collection, facts.objectKeys);
            const info = this.#archiveAppendIdentity(file);
            if (info) this.#archiveScanBases.set(collection, { identity: archiveScanIdentity(info), parsed: facts.parsed });
            else this.#archiveScanBases.delete(collection);
          }
        }
      }
      this.archiveIndexEntries = entries;
      await this.#writeArchiveIndexDocument();
    };
    const queued = this.archiveIndexWriting.then(write, write);
    this.archiveIndexWriting = queued.catch(() => {});
    await queued;
  }

  async #sealArchive(collection, { force = false } = {}) {
    const path = this.#archivePath(collection);
    if (!path) return false;
    let bytes;
    try { bytes = (await stat(path)).size; } catch { return false; }
    if (bytes === 0 || (!force && bytes <= this.archiveMaxBytes)) return false;
    const directory = this.#archiveSegmentDirectory(collection);
    const temporary = join(directory, ".segment-" + randomUUID() + ".tmp");
    let segment = null;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      let next = this.archiveNextSegment.get(collection);
      if (!next) {
        next = 1;
        try {
          const names = await readdir(directory);
          for (const name of names) {
            const match = /^segment-([0-9]+)\.jsonl$/.exec(name);
            if (match) next = Math.max(next, Number(match[1]) + 1);
          }
        } catch {}
      }
      this.archiveNextSegment.set(collection, next + 1);
      segment = join(directory, "segment-" + String(next).padStart(12, "0") + ".jsonl");
      const raw = await readFile(path, "utf8");
      await this.#beforeArchiveWrite(path);
      // The segment itself goes through the same guard: a staged view borrows this
      // directory (one link instead of one entry per sealed segment), so the write
      // below would otherwise create the new segment in the live tree, where a
      // crash before the commit would leave it beside the active file that still
      // holds the same records. The guard materializes the directory first, and a
      // name that is not staged yet needs no private copy of its own.
      await this.#beforeArchiveWrite(temporary);
      await writeFile(temporary, raw, { mode: 0o600 });
      await rename(temporary, segment);
      // This instance just added an entry to the directory: the listing it may
      // have cached no longer describes it, whatever the directory stamp says.
      this.archiveListings.delete(collection);
      await writeFile(path, "", { mode: 0o600 });
      this.archiveIndexEntries.set(segment, this.#indexEntryFromFacts(collection, segment, this.#archiveFactsFromText(raw, { digest: true }), { sealed: true }));
      this.archiveIndexEntries.set(path, this.#indexEntryFromFacts(collection, path, this.#archiveFacts(), { sealed: false }));
      this.archiveActiveKeys.set(collection, new Set());
      // The active file was replaced in place: the memo entry for the inode the
      // append just wrote now describes a sealed segment under another name, and
      // the empty file that remains is a different set of facts. Drop both.
      forgetArchiveScans(collection, path);
      this.#archiveScanSeeds.delete(collection);
      const emptyIdentity = this.#archiveAppendIdentity(path);
      if (emptyIdentity) this.#archiveScanBases.set(collection, { identity: archiveScanIdentity(emptyIdentity), parsed: 0 });
      else this.#archiveScanBases.delete(collection);
      this.#setArchiveMetadata(collection, this.archiveKnown.get(collection) ?? new Set(), this.archiveTombstones.get(collection) ?? new Set());
      return true;
    } catch {
      if (temporary) await rm(temporary, { force: true }).catch(() => {});
      return false;
    }
  }

  async #rotateArchiveIfNeeded(collection) {
    return this.#sealArchive(collection, { force: false });
  }

  /**
   * True when an active archive file ends inside a record instead of at the
   * newline that terminates it. Appending there would concatenate the new
   * record into the fragment's line, which no reader can parse, so the caller
   * must repair the file first.
   *
   * `size` is the byte count the caller already read from the file's identity.
   */
  #activeTailIsTorn(path, size) {
    if (!(size > 0)) return false;
    const handle = openSync(path, "r");
    try {
      const last = Buffer.alloc(1);
      const bytesRead = readSync(handle, last, 0, 1, size - 1);
      return bytesRead === 1 && last[0] !== NEWLINE_BYTE;
    } finally { closeSync(handle); }
  }

  /**
   * Whether the active archive's unterminated final line is already a complete
   * record. An external writer that does not terminate its last line leaves one:
   * the reader parses it, so it must not be treated as a fragment and moved into
   * the quarantine file, which would drop it from `history()` while keeping its
   * bytes. Such a line only lacks the separator, and appending one byte supplies
   * it without rewriting or removing anything.
   */
  async #activeTailIsComplete(path) {
    let raw;
    try { raw = await readFile(path); } catch { return false; }
    const breakAt = raw.lastIndexOf(NEWLINE_BYTE);
    const fragment = breakAt === -1 ? raw : raw.subarray(breakAt + 1);
    if (!fragment.length) return false;
    try {
      const value = JSON.parse(fragment.toString("utf8"));
      return Boolean(value) && typeof value === "object";
    } catch { return false; }
  }

  /**
   * The append-only audit file that keeps the incomplete final lines removed
   * from one collection's active archive, one fragment per line and every byte
   * as it was written. It is named like an archive file because that is what
   * makes the durability machinery keep it: a staged transaction installs it
   * with the rest of the tree, and compaction - which rebuilds only the active
   * file and the segment directory - never touches it. No collection claims it,
   * so nothing reads it as an archive; the doctor's archive scan lists it, and
   * the one unparsable line is exactly the fragment it preserves.
   */
  #archiveQuarantinePath(collection) {
    const path = this.#archivePath(collection);
    return path ? `${path.slice(0, -"-archive.jsonl".length)}quarantine-archive.jsonl` : null;
  }

  /**
   * Preserve the incomplete final line of an active archive byte for byte in
   * that collection's quarantine file, then rewrite the active file with its
   * complete lines. The fragment is never parsed as a record and never deleted:
   * an operator can still read it from the quarantine file. The fragment is
   * appended before the active file is replaced, so a failure or a crash in
   * between cannot lose bytes no reader has seen.
   */
  async #quarantineTornTail(collection, path) {
    const raw = await readFile(path);
    const breakAt = raw.lastIndexOf(NEWLINE_BYTE);
    const fragment = breakAt === -1 ? raw : raw.subarray(breakAt + 1);
    const complete = breakAt === -1 ? Buffer.alloc(0) : raw.subarray(0, breakAt + 1);
    const quarantine = this.#archiveQuarantinePath(collection);
    // Both writes are in-place writes to a file the staged view may share with
    // the live tree, so both take the guard that hands this transaction its own
    // copy first.
    await this.#beforeArchiveWrite(path);
    await this.#beforeArchiveWrite(quarantine);
    // Append-only: the newline added after each fragment is the only byte this
    // file contributes, and an earlier fragment is never overwritten.
    await appendFile(quarantine, Buffer.concat([fragment, Buffer.from("\n")]), { mode: 0o600 });
    let rewritten = `${path}.${randomUUID()}.repair`;
    try {
      await writeFile(rewritten, complete, { mode: 0o600 });
      await rename(rewritten, path);
      rewritten = null;
    } finally {
      if (rewritten) await rm(rewritten, { force: true }).catch(() => {});
    }
    return { file: quarantine, bytes: fragment.length, kept: complete.toString("utf8") };
  }

  /**
   * Append bytes to an archive file, creating its directory when this instance has
   * not created it yet.
   *
   * `mkdirSync(recursive)` on a directory that already exists is still a syscall
   * that answers a question this instance has already answered, and a cold
   * absorption asks it once per archived record. The memo is only a skip: a
   * directory that disappeared anyway (`ENOENT` from the append) is re-created and
   * the append retried once, which is exactly what the unconditional `mkdir`
   * before every append did.
   */
  async #appendArchiveBytes(directory, path, payload) {
    if (!this.archiveDirectoriesReady.has(directory)) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      this.archiveDirectoriesReady.add(directory);
    }
    try { await appendFile(path, payload, { mode: 0o600 }); }
    catch (error) {
      if (error?.code !== 'ENOENT' || !this.archiveDirectoriesReady.delete(directory)) throw error;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      this.archiveDirectoriesReady.add(directory);
      await appendFile(path, payload, { mode: 0o600 });
    }
  }

  async #archiveEntries(collection, entries, { replaceExisting = false } = {}) {
    const run = async () => {
      const path = this.#archivePath(collection);
      if (!path || !entries?.length) return Boolean(path);
      // A separator byte belongs only to the append attempt that wrote it.
      this.archiveTailSeparatorBytes.delete(collection);
      const directory = dirname(path);
      // The key table is what decides which entries the archive already owns and
      // whether an entry is byte-identical to the value it would replace. A
      // replacement therefore no longer reads the complete archive: only the
      // values it actually replaces are materialised, each from its own line.
      if (!this.archiveKnown.has(collection)) this.#archiveRead(collection);
      const state = this.#archiveReadCacheFor(collection);
      // A collection whose files cannot even be stat'ed has no table, and then a
      // complete read is the only way to know the values it holds.
      const existing = state ? [] : (replaceExisting ? this.#readArchiveSync(collection) : []);
      const existingByKey = new Map(existing.map((entry) => [this.#archiveKey(entry), entry]));
      const previousOf = (key) => {
        // A value this batch already decided on wins, exactly as the map it used
        // to be read from did; after that a replacement compares the archived
        // value, and a plain append compares none - what it always did.
        if (existingByKey.has(key)) return existingByKey.get(key);
        if (!replaceExisting || !state) return undefined;
        const position = state.positions.get(key);
        return position === undefined ? undefined : this.#archiveRowAt(collection, state, position);
      };
      // The live tables are used in place: the contents they are left with are
      // exactly what the previous version produced by handing out copies, so
      // every reader (`#setArchiveMetadata`, `#append`'s archived-key check,
      // `compact`) sees the same keys at the same points. A copy per attempt is
      // quadratic in the archive: the table grows with every archived record
      // (20,000 keys at 20,000 records), and it was copied up to four times per
      // appended row only to be able to restore contents that `addedKnown` and
      // `toggledTombstones` restore exactly, at the cost of this attempt's own
      // entries.
      const known = this.archiveKnown.get(collection) ?? new Set(existingByKey.keys());
      const tombstones = this.archiveTombstones.get(collection) ?? new Set();
      const addedKnown = [];
      const toggledTombstones = [];
      // A key the archive already owns is skipped: its archived value is the
      // record. A key marked stale is the exception - the archive holds an
      // older value and this append is the update that reaches it.
      const stale = this.archiveStale.get(collection) ?? null;
      const fresh = [];
      for (const entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        const key = this.#archiveKey(entry);
        if (known.has(key) && !replaceExisting && !stale?.has(key)) continue;
        const previous = previousOf(key);
        try { if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(entry)) continue; } catch {}
        if (!known.has(key)) { known.add(key); addedKnown.push(key); }
        existingByKey.set(key, entry);
        const retired = this.#isTombstone(entry, collection);
        if (tombstones.has(key) !== retired) {
          toggledTombstones.push([key, !retired]);
          if (retired) tombstones.add(key);
          else tombstones.delete(key);
        }
        fresh.push(entry);
      }
      this.archiveKnown.set(collection, known);
      this.archiveTombstones.set(collection, tombstones);
      if (!fresh.length) {
        this.#setArchiveMetadata(collection, known, tombstones);
        return true;
      }
      try {
        // One `stat` answers what two separate stats asked before: how large the
        // active file is, and how large the byte the torn-tail probe reads is.
        const identity = this.#archiveAppendIdentity(path);
        // Chunk before writing. The old migration path serialized the whole
        // evicted batch first, which is the direct cause of the historical
        // 55MiB observations segment. A line larger than the target is still
        // legal, but remains bounded by absoluteMaxSegmentBytes.
        let activeBytes = identity === null ? 0 : Number(identity.size);
        // A torn active tail is repaired before anything is appended: the
        // fragment moves to a quarantine file and the active file keeps only
        // complete lines, so every new record starts on a line of its own.
        // Without this the new record and the fragment form one unparseable
        // line, the reader drops it, and the caller removes the record from its
        // hot window once this returns true - the record would then be gone
        // from the hot projection and the archive at the same time.
        if (activeBytes > 0 && this.#activeTailIsTorn(path, activeBytes)) {
          if (await this.#activeTailIsComplete(path)) {
            // The unterminated line is already a record, so it is kept and only
            // the separator it is missing is added; quarantining it would remove
            // a readable record from the history.
            await this.#beforeArchiveWrite(path);
            await this.#appendArchiveBytes(directory, path, "\n");
            activeBytes += 1;
            this.archiveTailSeparatorBytes.set(collection, (this.archiveTailSeparatorBytes.get(collection) ?? 0) + 1);
          } else {
            const repaired = await this.#quarantineTornTail(collection, path);
            activeBytes = Buffer.byteLength(repaired.kept);
            this.#noteArchiveFault(collection, { file: path, line: null, kind: "torn-tail", quarantined: repaired.file, bytes: repaired.bytes });
            // The rewritten bytes are what the index entry and the active key set
            // describe from here on: the fragment's line and bytes are gone from
            // both.
            const facts = this.#archiveFactsFromText(repaired.kept, { activeKeys: true });
            this.archiveIndexEntries.set(path, this.#indexEntryFromFacts(collection, path, facts, { sealed: false }));
            this.archiveActiveKeys.set(collection, facts.objectKeys);
            // The repair replaced the inode and removed the fragment's bytes, so
            // no memo entry (and no seed from an earlier append in this batch)
            // describes the file that remains. The following append is carried
            // by the read cache only if that proof still matches, which it does
            // not for rewritten bytes - the seed is dropped rather than guessed.
            forgetArchiveScans(collection, path);
            this.#archiveScanSeeds.delete(collection);
            const repairedIdentity = this.#archiveAppendIdentity(path);
            if (repairedIdentity) this.#archiveScanBases.set(collection, { identity: archiveScanIdentity(repairedIdentity), parsed: facts.parsed });
            else this.#archiveScanBases.delete(collection);
          }
        }
        let chunk = [];
        let chunkRecords = [];
        let chunkBytes = 0;
        const flush = async () => {
          if (!chunk.length) return;
          const payload = chunk.join("\n") + "\n";
          await this.#beforeArchiveWrite(path);
          // The identity of the bytes the cached parse describes, taken before
          // the append that adds to them. See `#extendArchiveReadCache`.
          const before = this.#archiveAppendIdentity(path);
          await this.#appendArchiveBytes(directory, path, payload);
          activeBytes += Buffer.byteLength(payload);
          this.#recordActiveArchiveWrite(collection, chunkRecords, before);
          chunk = [];
          chunkRecords = [];
          chunkBytes = 0;
          if (activeBytes >= this.archiveMaxBytes) {
            const sealed = await this.#sealArchive(collection, { force: true });
            if (!sealed) throw new Error("Evolution archive seal failed");
            activeBytes = 0;
          }
        };
        for (const original of fresh) {
          const bounded = boundedArchiveEntry(collection, original, this.absoluteMaxSegmentBytes);
          const line = bounded.raw;
          const lineBytes = Buffer.byteLength(line) + 1;
          if (activeBytes + chunkBytes > 0 && activeBytes + chunkBytes + lineBytes > this.archiveMaxBytes) await flush();
          if (activeBytes > 0 && activeBytes + lineBytes > this.archiveMaxBytes) {
            const sealed = await this.#sealArchive(collection, { force: true });
            if (!sealed) throw new Error("Evolution archive seal failed");
            activeBytes = 0;
          }
          if (lineBytes > this.archiveMaxBytes) {
            await this.#beforeArchiveWrite(path);
            // Same pre-append identity as the chunked path above: a single line
            // over the target is still an append to the file the cache parsed.
            const before = this.#archiveAppendIdentity(path);
            await this.#appendArchiveBytes(directory, path, line + "\n");
            activeBytes += lineBytes;
            this.#recordActiveArchiveWrite(collection, [{ entry: bounded.entry, line }], before);
            const sealed = await this.#sealArchive(collection, { force: true });
            if (!sealed) throw new Error("Evolution archive seal failed");
            activeBytes = 0;
          } else {
            chunk.push(line);
            chunkRecords.push({ entry: bounded.entry, line });
            chunkBytes += lineBytes;
          }
        }
        await flush();
        this.#setArchiveMetadata(collection, known, tombstones);
        this.#resolveArchiveStale(collection, fresh);
        this.archiveIndexOperations += 1;
        this.#clearArchiveWriteFaults(collection);
        // Persist only the small index document. Active entry metadata is
        // updated incrementally above; sealed files receive their final hash
        // once during #sealArchive.
        await this.#writeArchiveIndexIncremental();
        return true;
      } catch (error) {
        // Undo this attempt's own entries and re-publish the same tables. The
        // contents are the ones the attempt started with (including a table
        // another read installed while this one was awaiting, which the
        // previous full-copy assignment overwrote in exactly the same way). The
        // tombstone toggles are undone in reverse: two entries of the same key
        // in one attempt toggle it twice, and only the last write is the one a
        // forward undo must overwrite first.
        for (const key of addedKnown) known.delete(key);
        for (const [key, wasTombstone] of toggledTombstones.reverse()) {
          if (wasTombstone) tombstones.add(key);
          else tombstones.delete(key);
        }
        // A retry re-creates the directory instead of trusting the answer this
        // attempt took from it.
        this.archiveDirectoriesReady.delete(directory);
        this.archiveKnown.set(collection, known);
        this.archiveTombstones.set(collection, tombstones);
        this.#noteArchiveFault(collection, { file: path, line: null, kind: "deferred-write", code: error?.code ?? null, reason: error?.message ?? String(error) });
        return false;
      }
    };
    const queued = this.archiveWriting.then(run, run);
    this.archiveWriting = queued.catch(() => {});
    return queued;
  }


  #mergeArchived(collection, hot, { copy = true } = {}) {
    const archived = this.#readArchiveSync(collection);
    if (!archived.length) return copy ? hot.map(clone) : hot;
    const merged = new Map();
    const anonymous = [];
    for (const entry of [...archived, ...hot]) {
      if (entry && typeof entry === "object" && entry.id !== undefined && entry.id !== null) merged.set(String(entry.id), entry);
      else anonymous.push(entry);
    }
    const rows = [...merged.values(), ...anonymous];
    return copy ? rows.map(clone) : rows;
  }

  /**
   * Hot projection used by decision paths. It never reads cold files.
   * The historical public runtime snapshot calls fullSnapshot() below.
   */
  snapshot() {
    // The staged replay working copy grows its window in place (see
    // `#markBridgeApplied()`); the published window is always the bounded last
    // 4096 markers, in event order.
    // Only a window this transaction actually grew is reduced here; a loaded
    // window that was never appended to is published exactly as loaded, like the
    // released path.
    if (this.#bridgeDeferredAppended && this.#bridgeDeferredWindow !== null && this.#bridgeDeferredWindow === this.#data.eventBridge?.applied
      && this.#bridgeDeferredWindow.length > BRIDGE_MARKER_WINDOW) {
      return clone({ ...this.#data,
        eventBridge: { ...this.#data.eventBridge, applied: this.#bridgeDeferredWindow.slice(-BRIDGE_MARKER_WINDOW) } });
    }
    return clone(this.#data);
  }

  /** Complete durable projection, materialising cold records only on demand. */
  fullSnapshot() {
    // Clone scalar/control state once.  Collection arrays are replaced below
    // by their hot+cold merge, so cloning them here first would briefly hold a
    // second copy of every hot record during each public snapshot build.
    const output = {
      ...this.#data,
      ...(this.#bridgeDeferredAppended && this.#bridgeDeferredWindow !== null && this.#bridgeDeferredWindow === this.#data.eventBridge?.applied
        && this.#bridgeDeferredWindow.length > BRIDGE_MARKER_WINDOW
        ? { eventBridge: { ...this.#data.eventBridge, applied: this.#bridgeDeferredWindow.slice(-BRIDGE_MARKER_WINDOW) } }
        : {}),
      coldArchives: clone(this.#data.coldArchives),
      autonomous: clone(this.#data.autonomous),
    };
    if (!this.archiveFile) {
      for (const collection of this.#collections()) output[collection] = this.#data[collection].map(clone);
      return output;
    }
    for (const collection of this.#collections()) output[collection] = this.#mergeArchived(collection, this.#data[collection]);
    return output;
  }

  history(collection, { includeArchived = true } = {}) {
    if (!this.#collections().includes(collection)) return [];
    return includeArchived ? this.#mergeArchived(collection, this.#data[collection]) : this.#data[collection].map(clone);
  }

  /** The same rows, order and latest-value/tombstone semantics as
   * history(collection), without copying any of them. The array is this call's
   * own, but every row in it is a live hot record or a live cold record the
   * archive read cache already holds, so a caller must only read them and must
   * not keep them: mutating one would change the store and the cached archive.
   * history() stays the detached contract; this exists for a consumer that
   * projects every field it reads into its own bounded record and returns
   * nothing of the input, where copying the rows it will not read is the whole
   * cost (`domain-storage.js` `recall`, whose window is 2,000 rows of a history
   * that can hold tens of thousands). The array is copied rather than handed out
   * so a caller pushing into or reordering it cannot reach the store's own array
   * either; that is a pointer copy, while the row copies are what this avoids. */
  historyView(collection) {
    if (!this.#collections().includes(collection)) return [];
    return [...this.#mergeArchived(collection, this.#data[collection], { copy: false })];
  }

  /**
   * The plan's view of one collection's complete history, split by ownership.
   *
   * `rows` has the same order and the same rows as `historyView(collection)`,
   * with one exception: a live hot row is replaced by `history()`'s deep copy of
   * it. The plan's decisions read every row, and the pre-change plan read the
   * cloned form; a hot row may be a non-JSON value (an Error DTO in an in-memory
   * store loses its custom fields in `structuredClone`), so reading it live would
   * change retirement decisions. That copy is plan-owned.
   *
   * `windowRows` holds the rows the archive read cache still owns: a cold row the
   * cache retained in its window and `#readArchiveSync()` therefore served as
   * itself instead of as a fresh parse. A row the archive produced is JSON.parse
   * output - a plain object or array - so reading it and reading its copy decide
   * the same thing; the plan copies it only when it is about to hand it out
   * (`materializeRow`), which keeps the output detached from the cache. A row
   * that does not even have that top-level shape cannot have come from the
   * archive (a cache handed to this instance may carry one), so it is copied
   * here, exactly as `history()` copied it for the pre-change plan. Every other
   * object row was parsed by this call and has no other owner, so the plan may
   * use and later transfer it as it is. The sets are plan-local and are dropped
   * before the plan returns.
   */
  #historyPlanRows(collection) {
    const rows = this.historyView(collection);
    const hot = this.#data[collection];
    const hotRows = hot?.length ? new Set(hot) : null;
    const window = this.#archiveReadCacheFor(collection)?.window;
    const windowRows = new Set();
    const rawWindowRows = new Set();
    if (window) for (const row of window) {
      if (!row || typeof row !== "object") continue;
      windowRows.add(row);
      const prototype = Object.getPrototypeOf(row);
      if (prototype === Object.prototype || prototype === Array.prototype) rawWindowRows.add(row);
    }
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row || typeof row !== "object") continue;
      if ((hotRows && hotRows.has(row)) || (windowRows.has(row) && !rawWindowRows.has(row))) rows[index] = clone(row);
    }
    return { rows, windowRows };
  }

  /** Count the complete history but copy only the requested trailing window.
   * Raw references stay private; callers receive the same detached records as
   * history(). Archive reads and latest-value/tombstone semantics are unchanged.
   */
  historyWindow(collection, limit = 10, { metadataOnly = false } = {}) {
    if (!this.#collections().includes(collection)) return { count: 0, entries: [] };
    const size = Math.min(50, Math.max(1, Number(limit) || 10));
    const plan = this.#archiveMergePlan(collection);
    // The domain port only consumes these fields. Project before cloning so
    // large evidence/summary payloads in the selected window are never copied.
    // Still clone the projection: legacy recordedAt values can be objects.
    return { count: plan.total, entries: this.#archiveMergeTail(plan, size).map(row => clone(metadataOnly ? {
      id: row.id, status: row.status, eventType: row.eventType, recordedAt: row.recordedAt,
    } : row)) };
  }

  /**
   * A windowed scan of one collection's complete merged history, for readers
   * whose own contract already bounds what they look at.
   *
   * `experience-recall` reads exactly two things from a complete history: the
   * stored `knowledgeKey` of every row (to find an exact replay outside its
   * `maxConsidered` window) and the rows inside that window. `total` counts the
   * merged history, `exact(index)` answers the first question from the key table
   * without materialising the row, and `row(index)` returns the row for the
   * positions the caller looks at. The merged order is the one `historyView()`
   * produces, so a collector reaches the same records in the same order.
   */
  historyScan(collection, { exactKey = null, window: windowSize = 0 } = {}) {
    if (!this.#collections().includes(collection)) return { total: 0, exact: () => false, row: () => undefined };
    const plan = this.#archiveMergePlan(collection);
    const size = Math.max(0, Math.min(ARCHIVE_ROW_WINDOW_ROWS, Number(windowSize) || 0));
    const tail = size > 0 ? this.#archiveMergeTail(plan, size) : [];
    const tailStart = plan.total - tail.length;
    const exactRows = new Map();
    if (plan.verbatimHot) {
      // Same shortcut as the merged view: with no visible archived row the
      // history is the hot projection, so an exact key is looked up there.
      if (typeof exactKey === "string" && exactKey) {
        plan.hot.forEach((row, index) => { if (row?.knowledgeKey === exactKey) exactRows.set(index, row); });
      }
      return {
        total: plan.total,
        exact: (index) => exactRows.has(index),
        row: (index) => (index >= tailStart ? tail[index - tailStart] : exactRows.get(index)),
      };
    }
    if (typeof exactKey === "string" && exactKey) {
      let index = 0;
      const state = plan.state;
      if (state) {
        for (let position = 0; position < state.keys.length; position += 1) {
          const rowKey = state.keys[position];
          if (plan.skipTombstones && state.tombstones.has(rowKey)) continue;
          if (!rowKey.startsWith("id:")) continue;
          const override = plan.hotById.get(rowKey.slice(3));
          if (override !== undefined) {
            if (override.knowledgeKey === exactKey) exactRows.set(index, override);
          } else if (state.storedKeys[position] === exactKey) {
            exactRows.set(index, this.#archiveRowAt(collection, state, position));
          }
          index += 1;
        }
      }
      for (const row of plan.hotOnly.values()) {
        if (row?.knowledgeKey === exactKey) exactRows.set(index, row);
        index += 1;
      }
      if (state) {
        for (let position = 0; position < state.keys.length; position += 1) {
          const rowKey = state.keys[position];
          if (rowKey.startsWith("id:")) continue;
          if (plan.skipTombstones && state.tombstones.has(rowKey)) continue;
          const row = this.#archiveRowAt(collection, state, position);
          if (row?.knowledgeKey === exactKey) exactRows.set(index, row);
          index += 1;
        }
      }
      for (const row of plan.hotAnonymous) {
        if (row?.knowledgeKey === exactKey) exactRows.set(index, row);
        index += 1;
      }
    }
    return {
      total: plan.total,
      exact: (index) => exactRows.has(index),
      row: (index) => (index >= tailStart ? tail[index - tailStart] : exactRows.get(index)),
    };
  }

  /**
   * True when the merged view takes this row's value from the archive, which is
   * what keeps a knowledge-bearing append or accumulator lookup from counting the
   * same id twice.
   */
  #archiveEmitsId(state, id, collection) {
    if (!state) return false;
    const position = state.positions.get("id:" + String(id));
    if (position === undefined) return false;
    return collection === "tombstones" || !state.tombstones.has(state.keys[position]);
  }

  /**
   * The merged view's shape without materialising it: the rows a hot override
   * owns, the ids the archive holds, and how many rows the merge produces.
   *
   * Every reader that needs "the newest rows" or "the row with this key" starts
   * from this inventory, so the merge order and its tombstone rule are decided
   * in one place instead of being re-derived per reader.
   */
  #archiveMergePlan(collection) {
    const state = this.#archiveRead(collection);
    const hot = this.#data[collection];
    const skipTombstones = collection !== "tombstones";
    const hotById = new Map();
    const hotOnly = new Map();
    const hotAnonymous = [];
    let archivedIds = 0;
    let anonymous = 0;
    if (state) {
      for (let position = 0; position < state.keys.length; position += 1) {
        const rowKey = state.keys[position];
        if (skipTombstones && state.tombstones.has(rowKey)) continue;
        if (rowKey.startsWith("id:")) archivedIds += 1;
        else anonymous += 1;
      }
    }
    if (archivedIds === 0 && anonymous === 0) {
      // `#mergeArchived()` returns the hot projection *unchanged* when the
      // archive contributes no visible row: no id grouping, no deduplication, no
      // reordering. Readers that build the merged view have to reproduce that,
      // or a hot window with two rows of one id would collapse and an anonymous
      // hot row would move ahead of a newer named one.
      return { collection, state, skipTombstones, hot, verbatimHot: true, hotById, hotOnly, hotAnonymous, total: hot.length };
    }
    for (const row of hot) {
      if (!row || typeof row !== "object" || row.id === undefined || row.id === null) { hotAnonymous.push(row); continue; }
      const id = String(row.id);
      hotById.set(id, row);
      const position = state?.positions.get("id:" + id);
      // A tombstoned archived row is not part of the merge, so a hot row with
      // that id is a merge entry of its own, behind every archived id.
      const archived = position !== undefined && !(skipTombstones && state.tombstones.has(state.keys[position]));
      if (!archived) hotOnly.set(id, row);
    }
    return { collection, state, skipTombstones, hot, verbatimHot: false, hotById, hotOnly, hotAnonymous, total: archivedIds + hotOnly.size + anonymous + hotAnonymous.length };
  }

  /**
   * The last `size` rows of the merged order, walked from its end.
   *
   * The merge appends id rows first, then rows without a durable id (archive
   * rows before hot ones); walking backwards visits exactly the reverse of that
   * order, so only the rows that are actually returned are materialised.
   */
  #archiveMergeTail(plan, size) {
    const { state, hotById, hotOnly, hotAnonymous } = plan;
    // `historyWindow` used to slice with the requested limit, and `Array.slice`
    // truncates a fractional bound toward zero; the walk has to stop at the same
    // element.
    const limit = Math.max(0, Math.trunc(size));
    // No visible archived row: the merged view is the hot projection itself, in
    // its own order, so the tail is simply its trailing slice.
    if (plan.verbatimHot) return plan.hot.slice(Math.max(0, plan.hot.length - limit));
    const tail = [];
    const take = (row) => { tail.push(row); return tail.length >= limit; };
    let done = false;
    for (let index = hotAnonymous.length - 1; index >= 0 && !done; index -= 1) done = take(hotAnonymous[index]);
    const length = state?.keys.length ?? 0;
    for (let position = length - 1; position >= 0 && !done; position -= 1) {
      const rowKey = state.keys[position];
      if (rowKey.startsWith("id:")) continue;
      if (plan.skipTombstones && state.tombstones.has(rowKey)) continue;
      done = take(this.#archiveRowAt(plan.collection, state, position));
    }
    const hotOnlyRows = [...hotOnly.values()];
    for (let index = hotOnlyRows.length - 1; index >= 0 && !done; index -= 1) done = take(hotOnlyRows[index]);
    for (let position = length - 1; position >= 0 && !done; position -= 1) {
      const rowKey = state.keys[position];
      if (!rowKey.startsWith("id:")) continue;
      if (plan.skipTombstones && state.tombstones.has(rowKey)) continue;
      const id = rowKey.slice(3);
      done = take(hotById.get(id) ?? this.#archiveRowAt(plan.collection, state, position));
    }
    tail.reverse();
    return tail;
  }

  /** Restore the complete durable evolution memory, including its journal. */
  async restore(snapshot = {}, { persist = true } = {}) {
    this.#assertMutation("evolution.memory.restore");
    const source = snapshot?.memoryState ?? snapshot?.state ?? snapshot;
    const collections = ["observations", "diagnoses", "gaps", "candidates", "proposals", "experiments", "experimentRecords", "journal", "selections", "promotions", "outcomes", "cycles", "lineage", "learnings", "strategies", "strategyMutations", "knowledge", "tombstones"];
    if (!source || typeof source !== "object" || !collections.some((key) => Array.isArray(source[key]))) {
      throw new ValidationError("Evolution memory snapshot is missing durable collections");
    }
    await this.load();
    this.#data = {
      ...this.#data,
      ...clone(source),
      schema: Math.max(4, Number(source.schema) || this.#data.schema),
      autonomous: source.autonomous && typeof source.autonomous === "object" ? compactAutonomousState(source.autonomous) : this.#data.autonomous,
    };
    const sourceColdArchives = source.coldArchives && typeof source.coldArchives === "object" ? source.coldArchives : null;
    if (sourceColdArchives) {
      this.#archiveMetadataWithoutCount = new Set();
      for (const collection of collections) {
        const entry = sourceColdArchives[collection];
        if (entry && typeof entry === "object" && !Object.hasOwn(entry, "count")) this.#archiveMetadataWithoutCount.add(collection);
      }
    }
    for (const collection of collections) {
      const values = (Array.isArray(source[collection]) ? source[collection] : this.#data[collection]).map(clone);
      const archivedCount = Number(source.coldArchives?.[collection]?.count);
      // A restore may target a store that already has a cold archive (for
      // example, a process restart over the same home).  The archive file is
      // authoritative for records it already contains; the complete source
      // snapshot is a flattened cold+hot view, so blindly partitioning that
      // view would append the same historical records again and inflate the
      // cold count.  Rebase the metadata on the target file before adding any
      // records, then only partition source values that are not already in
      // that file (or are a newer value for the same durable id).
      const archivedValues = this.archiveFile ? this.#readArchiveSync(collection) : [];
      if (this.archiveFile && (archivedValues.length > 0 || (Number.isFinite(archivedCount) && archivedCount > 0))) {
        this.#data.coldArchives = {
          ...(this.#data.coldArchives ?? {}),
          [collection]: {
            schema: 1,
            count: archivedValues.length,
            file: this.#archivePath(collection),
          },
        };
        this.#archiveMetadataWithoutCount.delete(collection);
      }
      const sourceHasColdBoundary = Number.isFinite(archivedCount) && archivedCount > 0;
      if (this.archiveFile && (values.length > this.#hotLimit(collection) || sourceHasColdBoundary)) {
        // A complete snapshot is the archive+hot projection in that exact
        // order.  Preserve its trailing hot window directly and archive only
        // the leading cold segment that is missing from the target file.  Do
        // not sort by timestamps here: several Evolution records can share a
        // clock tick, and reordering them would make a second idempotent
        // restore infer a smaller hot window (and duplicate cold metadata).
        const sourceHotCount = Math.max(1, Math.min(this.#hotLimit(collection), values.length));
        const sourceHot = values.slice(-sourceHotCount);
        const sourceCold = values.slice(0, -sourceHotCount);
        const archivedByKey = new Map(archivedValues.map((entry) => [this.#archiveKey(entry), entry]));
        const missingCold = sourceCold.filter((entry) => !archivedByKey.has(this.#archiveKey(entry)));
        const changedCold = sourceCold.filter((entry) => {
          const archived = archivedByKey.get(this.#archiveKey(entry));
          if (archived === undefined) return false;
          try { return JSON.stringify(archived) !== JSON.stringify(entry); } catch { return true; }
        });
        if (await this.#archiveEntries(collection, missingCold)
          && await this.#archiveEntries(collection, changedCold, { replaceExisting: true })) {
          const hotByKey = new Map(sourceHot.map((entry) => [this.#archiveKey(entry), entry]));
          this.#data[collection] = [...hotByKey.values()];
        } else this.#data[collection] = values;
      } else {
        this.#data[collection] = this.archiveFile ? values : values.slice(-this.maxEntries);
      }
    }
    this.loaded = true;
    if (persist) await this.#save();
    return this.snapshot();
  }

  #memoryProjection(value = this.#data) {
    const source = value && typeof value === "object" ? value : {};
    const projection = {
      schema: Math.max(4, Number(source.schema) || 4),
      autonomous: clone(source.autonomous ?? {}),
      coldArchives: clone(source.coldArchives ?? {}),
    };
    for (const collection of this.#collections()) projection[collection] = Array.isArray(source[collection]) ? clone(source[collection]) : [];
    return projection;
  }

  #normalizeDurableProjection(source = {}) {
    const next = { ...this.#data, ...clone(source) };
    for (const collection of this.#collections()) {
      next[collection] = Array.isArray(source[collection]) ? clone(source[collection]) : [];
    }
    next.schema = Math.max(4, Number(source.schema) || this.#data.schema);
    next.autonomous = source.autonomous && typeof source.autonomous === "object"
      ? compactAutonomousState(source.autonomous)
      : clone(this.#data.autonomous);
    next.coldArchives = source.coldArchives && typeof source.coldArchives === "object"
      ? clone(source.coldArchives)
      : {};
    return next;
  }

  async #adoptDurableProjection(source) {
    this.#data = this.#normalizeDurableProjection(source);
    this.#archiveMetadataWithoutCount = new Set();
    if (source.coldArchives && typeof source.coldArchives === "object") {
      for (const collection of this.#collections()) {
        const entry = source.coldArchives[collection];
        if (entry && typeof entry === "object" && !Object.hasOwn(entry, "count")) this.#archiveMetadataWithoutCount.add(collection);
      }
    }
    if (this.archiveFile) {
      const metadata = { ...(this.#data.coldArchives ?? {}) };
      for (const collection of this.#collections()) {
        const path = this.#archivePath(collection);
        const previous = metadata[collection];
        let segments = [];
        try { segments = this.#archiveFiles(collection).filter((file) => file !== path); } catch {}
        if (!previous && !segments.length) continue;
        metadata[collection] = {
          ...(previous ?? {}),
          schema: 2,
          file: path,
          activeFile: path,
          segments,
          maxActiveBytes: this.archiveMaxBytes,
          absoluteMaxSegmentBytes: this.absoluteMaxSegmentBytes,
          indexFile: this.archiveIndexFile,
        };
      }
      this.#data.coldArchives = metadata;
      await this.#reconcileArchiveIndex();
    }
    this.loaded = true;
  }

  async #archiveConsistencyReport() {
    if (!this.archiveFile) return { valid: true, status: "not_configured", files: 0, missing: [], mismatched: [] };
    await this.archiveIndexWriting;
    return inspectArchiveIntegrity({
      stateFile: this.stateStore.filePath,
      indexFile: this.archiveIndexFile,
    });
  }

  async verifyConsistency({ durableState = null } = {}) {
    await this.#ensureLoaded();
    const state = durableState ?? (typeof this.stateStore?.load === "function" ? await this.stateStore.load({ resolveSnapshot: false }) : null);
    const durable = state?.[this.key] && typeof state[this.key] === "object" ? state[this.key] : null;
    const liveProjection = this.#memoryProjection(this.#data);
    const durableProjection = durable ? this.#memoryProjection(durable) : null;
    const liveFingerprint = memoryStateFingerprint(liveProjection);
    const durableFingerprint = durableProjection ? memoryStateFingerprint(durableProjection) : null;
    const reasons = [];
    if (durableProjection && liveFingerprint !== durableFingerprint) reasons.push("live_durable_memory_projection_mismatch");
    const complete = this.fullSnapshot();
    const duplicateIds = [];
    for (const collection of this.#collections()) {
      const ids = (complete[collection] ?? []).map((entry) => entry?.id).filter((idValue) => idValue !== undefined && idValue !== null).map(String);
      if (new Set(ids).size !== ids.length) duplicateIds.push(collection);
    }
    if (duplicateIds.length) reasons.push("duplicate_durable_ids");
    const invalidCanonical = (complete.canonical ?? []).filter((entry) => String(entry?.state ?? entry?.lifecycleState ?? "CANONICAL").toUpperCase() !== "CANONICAL");
    if (invalidCanonical.length) reasons.push("invalid_canonical_state");
    const archive = await this.#archiveConsistencyReport();
    if (!archive.valid) reasons.push("archive_index_inconsistent");
    const faults = this.#archiveFaultProjection(archive);
    const degraded = Object.entries(faults)
      .flatMap(([collection, entries]) => entries.filter((fault) => HARD_ARCHIVE_FAULTS.has(fault.kind)).map((fault) => ({ collection, ...fault })));
    if (degraded.length) reasons.push("archive_bytes_unreadable");
    return {
      valid: reasons.length === 0,
      reasons,
      fingerprints: { live: liveFingerprint, durable: durableFingerprint, match: durableProjection ? liveFingerprint === durableFingerprint : true },
      counts: Object.fromEntries(this.#collections().map((collection) => [collection, complete[collection]?.length ?? 0])),
      canonicalCount: complete.canonical?.length ?? 0,
      tombstoneCount: complete.tombstones?.length ?? 0,
      duplicateIds,
      archive: { ...archive, degraded, faults },
    };
  }

  #validateKnownRepair(repair = {}) {
    if (!repair || typeof repair !== "object" || Array.isArray(repair) || repair.kind !== "known-consistency-repair" || Number(repair.version ?? 1) !== 1) {
      throw new ValidationError("Evolution reconciliation only accepts a versioned known-consistency-repair transaction");
    }
    const ids = [repair.candidateId, repair.rejectedProposalId, repair.supersededProposalId];
    if (ids.some((value) => typeof value !== "string" || value.trim() === "")) throw new ValidationError("Known consistency repair requires candidate and proposal ids");
    if (new Set(ids).size !== ids.length) throw new ValidationError("Known consistency repair ids must be distinct");
    if (repair.supersededBy !== undefined && repair.supersededBy !== null && typeof repair.supersededBy !== "string") throw new ValidationError("Known consistency repair supersededBy must be a string or null");
    return {
      version: 1,
      kind: repair.kind,
      candidateId: repair.candidateId,
      rejectedProposalId: repair.rejectedProposalId,
      supersededProposalId: repair.supersededProposalId,
      supersededBy: repair.supersededBy ?? null,
      reason: typeof repair.reason === "string" && repair.reason.trim() ? repair.reason.slice(0, 240) : "known_live_projection_reconciliation",
    };
  }

  #knownRepairChanges(repair) {
    const spec = this.#validateKnownRepair(repair);
    const complete = this.fullSnapshot();
    const changes = [];
    const update = (collection, idValue, patch) => {
      const index = (complete[collection] ?? []).findIndex((entry) => String(entry?.id ?? "") === idValue);
      if (index < 0) throw new ValidationError("Known consistency repair target was not found", { collection, id: idValue });
      const before = clone(complete[collection][index]);
      const after = {
        ...before,
        ...patch,
        ...(patch.reconciledAt ? { reconciledAt: before.reconciledAt ?? patch.reconciledAt } : {}),
      };
      complete[collection][index] = after;
      if (JSON.stringify(stableMemoryValue(before)) !== JSON.stringify(stableMemoryValue(after))) changes.push({ collection, before, after });
      return after;
    };
    const now = timestamp(this.clock);
    update("candidates", spec.candidateId, {
      status: "reverted",
      state: "REVERTED",
      lifecycleState: "REVERTED",
      retirementState: "OBSOLETE",
      auditClassification: "OBSOLETE",
      auditSource: "formal-live-owner-reconciliation",
      auditReason: spec.reason,
      executionAllowed: false,
      executable: false,
      lastDecision: "obsolete_consistency_repair",
      reconciledAt: now,
    });
    update("proposals", spec.rejectedProposalId, {
      status: "REJECTED",
      state: "REJECTED",
      lifecycleState: "REJECTED",
      retirementState: "OBSOLETE",
      auditClassification: "OBSOLETE",
      auditSource: "formal-live-owner-reconciliation",
      auditReason: spec.reason,
      executionAllowed: false,
      executable: false,
      reconciledAt: now,
    });
    const duplicate = update("proposals", spec.supersededProposalId, {
      status: "SUPERSEDED",
      state: "SUPERSEDED",
      lifecycleState: "SUPERSEDED",
      retirementState: "OBSOLETE",
      auditClassification: "OBSOLETE",
      auditSource: "formal-live-owner-reconciliation",
      auditReason: spec.reason,
      supersededBy: spec.supersededBy,
      executionAllowed: false,
      executable: false,
      reconciledAt: now,
    });
    const tombstoneId = "tombstone:reconciliation:" + spec.supersededProposalId;
    const tombstone = {
      ...tombstoneFor("proposals", duplicate, { reason: "superseded", replacedBy: spec.supersededBy }),
      id: tombstoneId,
      state: "TOMBSTONE",
      lifecycleState: "SUPERSEDED",
      retirementState: "OBSOLETE",
      retention: "TOMBSTONE",
      auditClassification: "OBSOLETE",
      auditSource: "formal-live-owner-reconciliation",
      auditReason: spec.reason,
      replacedBy: spec.supersededBy,
      reconciledAt: now,
    };
    const tombstoneIndex = (complete.tombstones ?? []).findIndex((entry) => String(entry?.id ?? "") === tombstoneId || (String(entry?.recordId ?? "") === spec.supersededProposalId && entry?.sourceCollection === "proposals"));
    if (tombstoneIndex < 0) {
      complete.tombstones.push(tombstone);
      changes.push({ collection: "tombstones", before: null, after: tombstone });
    } else {
      const before = clone(complete.tombstones[tombstoneIndex]);
      const after = { ...before, ...tombstone, id: before.id ?? tombstoneId, reconciledAt: before.reconciledAt ?? tombstone.reconciledAt };
      complete.tombstones[tombstoneIndex] = after;
      if (JSON.stringify(stableMemoryValue(before)) !== JSON.stringify(stableMemoryValue(after))) changes.push({ collection: "tombstones", before, after });
    }
    return { spec, changes, complete };
  }

  async #applyReconciliationChanges(changes) {
    const archiveInverse = [];
    for (const change of changes) {
      const entries = this.#data[change.collection];
      const hotIndex = entries.findIndex((entry) => String(entry?.id ?? "") === String(change.after?.id ?? ""));
      if (hotIndex >= 0) {
        entries[hotIndex] = clone(change.after);
        continue;
      }
      if (change.before === null) {
        entries.push(clone(change.after));
        const hotLimit = this.#hotLimit(change.collection);
        if (entries.length > hotLimit) entries.splice(0, entries.length - hotLimit);
        continue;
      }
      if (!this.archiveFile) throw new ValidationError("Reconciliation target is outside the hot projection");
      if (!this.archiveKnown.has(change.collection)) this.#readArchiveSync(change.collection);
      if (!this.archiveKnown.get(change.collection)?.has(this.#archiveKey(change.after))) throw new ValidationError("Reconciliation target is not present in the owning archive", { collection: change.collection, id: change.after?.id ?? null });
      if (!await this.#archiveEntries(change.collection, [change.after], { replaceExisting: true })) throw new Error("Evolution reconciliation archive update failed");
      archiveInverse.push({ collection: change.collection, entry: change.before });
    }
    return archiveInverse;
  }

  /**
   * Reconcile the already-loaded owning memory with the latest durable
   * partition, optionally applying one fixed-shape, known consistency repair.
   * This is deliberately not a general state mutation API: callers cannot
   * select collections, replace arrays, or delete historical records.
   */
  async reconcile({ transaction = null, repair = null, expectedFingerprint = null } = {}) {
    this.#assertMutation("evolution.memory.reconcile");
    if (!transaction || transaction.kind !== "evolution-reconciliation" || Number(transaction.version ?? 1) !== 1) throw new ValidationError("Evolution reconciliation requires a versioned evolution-reconciliation transaction");
    if (repair) this.#validateKnownRepair(repair);
    await this.#ensureLoaded();
    await this.archiveWriting;
    await this.archiveIndexWriting;
    await this.saving;
    const oldData = clone(this.#data);
    const durableState = typeof this.stateStore?.load === "function" ? await this.stateStore.load({ resolveSnapshot: false }) : null;
    const durable = durableState?.[this.key] && typeof durableState[this.key] === "object" ? durableState[this.key] : null;
    if (!durable) throw new ValidationError("Owning EvolutionMemory durable partition is unavailable");
    const beforeFingerprint = memoryStateFingerprint(this.#memoryProjection(this.#data));
    const durableFingerprint = memoryStateFingerprint(this.#memoryProjection(durable));
    if (expectedFingerprint && expectedFingerprint !== durableFingerprint) throw new ValidationError("Evolution reconciliation durable baseline changed", { expected: expectedFingerprint, actual: durableFingerprint });
    const archiveInverse = [];
    try {
      await this.#adoptDurableProjection(durable);
      const repairReport = repair ? this.#knownRepairChanges(repair) : { spec: null, changes: [], complete: this.fullSnapshot() };
      archiveInverse.push(...await this.#applyReconciliationChanges(repairReport.changes));
      await this.#save();
      await this.archiveWriting;
      await this.archiveIndexWriting;
      const verification = await this.verifyConsistency();
      if (!verification.valid) throw new ValidationError("Evolution reconciliation verifier failed", { reasons: verification.reasons });
      return {
        status: repairReport.changes.length ? "reconciled" : beforeFingerprint === durableFingerprint ? "unchanged" : "refreshed",
        transaction: { kind: transaction.kind, version: 1 },
        repair: repairReport.spec ? { kind: repairReport.spec.kind, candidateId: repairReport.spec.candidateId, rejectedProposalId: repairReport.spec.rejectedProposalId, supersededProposalId: repairReport.spec.supersededProposalId, changed: repairReport.changes.length > 0 } : null,
        fingerprints: { before: beforeFingerprint, durable: durableFingerprint, after: verification.fingerprints.live, durableAfter: verification.fingerprints.durable, match: verification.fingerprints.match },
        verification,
        flushed: true,
      };
    } catch (error) {
      this.#data = oldData;
      let rollbackError = null;
      for (const inverse of [...archiveInverse].reverse()) {
        if (!inverse.entry) continue;
        try { await this.#archiveEntries(inverse.collection, [inverse.entry], { replaceExisting: true }); } catch (inverseError) { rollbackError = inverseError; }
      }
      try { await this.#save(); } catch (saveError) { rollbackError = rollbackError ?? saveError; }
      if (rollbackError) {
        error.reconciliationRollback = { status: "rollback_failed", message: rollbackError?.message ?? String(rollbackError) };
      } else {
        error.reconciliationRollback = { status: "rolled_back" };
      }
      throw error;
    }
  }

  async #save({ skipTransactionPersist = false } = {}) {
    // Housekeeping: pure deterministic local pass, zero LLM/token, auto on every save
    // This ensures hot pools stay clean before any durable write.
    try { this.#performHousekeeping(); } catch {}
    if (!this.stateStore) return;
    const transaction = this.transaction;
    if (transaction) {
      if (skipTransactionPersist) return;
      // Partition commit: write only this partition and keep the stored
      // aggregate as the last complete snapshot. Rebuilding it here would
      // re-create and re-fingerprint the full runtime state per append.
      // With an inline-capable store the bytes are captured synchronously
      // next to the fingerprint stamp, so a live shallow view of the
      // collections is safe and the whole-partition deep clone disappears.
      const inline = this.stateStore.inlineSerialization === true;
      const payload = inline ? { ...this.#data } : this.snapshot();
      await transaction.persist((state) => ({ ...state, [this.key]: payload }), { includeSnapshot: false, generateSnapshot: false, inlineSerialize: inline, metadata: { partition: this.key } });
      return;
    }
    // No transaction bound: fall back to a direct partition write. The
    // snapshot clone keeps the queued write stable against later live
    // mutations (there is no fused capture to pin the bytes here).
    const next = this.snapshot();
    const write = async () => {
      if (typeof this.stateStore.update === "function") {
        await this.stateStore.update((state) => ({ ...state, [this.key]: next }));
      } else if (typeof this.stateStore.save === "function") {
        const state = await this.stateStore.load({ resolveSnapshot: false });
        await this.stateStore.save({ ...state, [this.key]: next });
      }
    };
    this.saving = this.saving.then(write, write);
    await this.saving;
  }

  // ---------------------------------------------------------------------------
  // Housekeeping: pure, deterministic, zero LLM/token, auto on save/compaction/cycle
  // ---------------------------------------------------------------------------
  // Rules (all local, no provider):
  // - OBSOLETE / REVERTED -> removed from hot, tombstoned, archived
  // - PROMOTED -> removed from pending candidates/proposals, kept in lineage/history
  // - duplicate healthy heartbeat / info -> compacted/aggregated
  // - duplicate candidate/proposal -> merged by fingerprint, canonical kept
  // - terminated proposals never return to hot (tombstone guard)
  // - NEEDS_EVIDENCE -> preserved as observation, not auto-executed
  // - analyzer/terminal must be durable-state based (snapshot is durable)
  // - only unterminated candidates/proposals remain hot
  #performHousekeeping() {
    // Pure, no async, no LLM, no token, no network.
    try {
      // Rules 1, 4, 5 and 7 all ask the same two questions about the tombstone
      // list: "is this record id retired?" and "is this fingerprint retired?".
      // The list grows with the session, so index it once per pass instead of
      // rescanning it per retired record. Nothing but retire() below grows the
      // list during a pass, and that keeps the index current.
      //
      // The indexed form is exactly `t.recordId === id` / `t.fingerprint === fp`
      // (a Set is SameValueZero, so NaN is kept out on both sides), but the
      // original scans returned the matched *element* and tested its truthiness:
      // a falsy element (including null/undefined) both read as "no match" and
      // can throw. That shape keeps the original expressions so neither the
      // result nor the abort point changes.
      let tombstoneIndex = null;
      let tombstoneIndexBuilt = false;
      const tombstoneIndexOf = () => {
        if (tombstoneIndexBuilt) return tombstoneIndex;
        tombstoneIndexBuilt = true;
        const index = { ids: new Set(), fingerprints: new Set(), candidateFingerprints: new Set() };
        for (const tombstone of this.#data.tombstones) {
          if (!tombstone) return null;
          addTombstoneIndexKeys(index, tombstone);
        }
        tombstoneIndex = index;
        return index;
      };
      const retire = (collection, entry, reason) => {
        const tombstone = tombstoneFor(collection, entry, { reason });
        this.#data.tombstones.push(tombstone);
        if (tombstoneIndex) addTombstoneIndexKeys(tombstoneIndex, tombstone);
      };
      // `t.recordId === id` under whichever scan is active.
      const isRetiredId = (id) => {
        const index = tombstoneIndexOf();
        return index === null ? this.#data.tombstones.some((t) => t.recordId === id) : id === id && index.ids.has(id);
      };
      // Rules 4 and 5 derive the same fingerprint from the same record; derive
      // it once per pass for records that do not already carry one. The
      // original chain is `candidateFingerprint ?? fingerprint ?? derived`, so
      // only a non-nullish value may short-circuit it.
      const fingerprints = new WeakMap();
      const fingerprintOf = (entry) => {
        const explicit = entry.candidateFingerprint ?? entry.fingerprint;
        if (explicit !== undefined && explicit !== null) return explicit;
        if (entry === null || typeof entry !== "object") return candidateFingerprint(entry, entry.problemFingerprint ?? problemFingerprint(entry));
        const cached = fingerprints.get(entry);
        if (cached !== undefined) return cached;
        const computed = candidateFingerprint(entry, entry.problemFingerprint ?? problemFingerprint(entry));
        fingerprints.set(entry, computed);
        return computed;
      };
      // 1) OBSOLETE / REVERTED hot cleanup - only for promotions/strategies to keep experiments for blocked history
      for (const coll of ["promotions", "strategies", "experimentRecords"]) {
        const arr = this.#data[coll];
        if (!Array.isArray(arr) || arr.length === 0) continue;
        const hotLimit = this.#hotLimit(coll);
        const hotStart = Math.max(0, arr.length - hotLimit);
        // Collect obsolete inside hot
        const toRemove = [];
        for (let i = hotStart; i < arr.length; i++) {
          const entry = arr[i];
          // A failed strategy is negative evidence for future selection, not
          // an obsolete record; keep it inspectable and resolver-filterable.
          const terminal = isTerminalRetirement(entry)
            && !(coll === "strategies" && lifecycleState(entry) === "FAILED");
          if (isHousekeepingObsolete(entry) || terminal) {
            toRemove.push(entry);
            const fingerprint = entry.fingerprint ?? entry.candidateFingerprint;
            const index = tombstoneIndexOf();
            const exists = index === null
              ? this.#data.tombstones.find((t) => t.recordId === entry.id || t.fingerprint === fingerprint)
              : (entry.id === entry.id && index.ids.has(entry.id)) || (fingerprint === fingerprint && index.fingerprints.has(fingerprint));
            if (!exists) retire(coll, entry, lifecycleState(entry).toLowerCase() || "obsolete");
          }
        }
        if (toRemove.length) {
          const removeSet = new Set(toRemove);
          this.#data[coll] = arr.filter((e) => !removeSet.has(e));
        }
      }
      // 2) PROMOTED pending cleanup: keep in durable memory for lineage/audit/test visibility.
      // PROMOTED is not "pending" — pending accounting uses status (awaiting_confirmation/proposed),
      // not array membership. The verifier counts PROMOTED PENDING=0 via status, not physical ejection.
      // Do NOT physically remove promoted candidates: tests assert candidates[0].status === "promoted",
      // and lineage/history retention is a requirement. This is a zero-LLM local decision.
      void 0;
      // 3) Duplicate heartbeat / info observation compaction: handled by the existing #retentionPlan
      // (compactObservationRecord / compactObservationAggregate / isConsolidatableObservation),
      // which already dedupes healthy info observations and preserves error signals / forceRecord /
      // significant perf transitions. Not duplicated here to keep cycle identity and tests stable.
      void 0;
      // 4) Duplicate candidates/proposals merged by fingerprint (keep canonical)
      for (const coll of ["candidates", "proposals"]) {
        const arr = this.#data[coll];
        if (!Array.isArray(arr) || arr.length < 2) continue;
        const byFp = new Map();
        for (const entry of arr) {
          const fp = fingerprintOf(entry);
          const group = byFp.get(fp);
          if (group === undefined) byFp.set(fp, [entry]);
          else group.push(entry);
        }
        const retired = new Set();
        try {
          for (const group of byFp.values()) {
            if (group.length < 2) continue;
            let best = group[0];
            let bestScore = Number(best.fitnessScore ?? best.fitness ?? 0);
            let bestTime = String(best.lastSeen ?? best.recordedAt ?? "");
            for (let i = 1; i < group.length; i += 1) {
              const entry = group[i];
              const score = Number(entry.fitnessScore ?? entry.fitness ?? 0);
              const time = String(entry.lastSeen ?? entry.recordedAt ?? "");
              if (score > bestScore || (score === bestScore && time > bestTime)) {
                best = entry;
                bestScore = score;
                bestTime = time;
              }
            }
            if (tombstoneIndexOf() === null) {
              // A tombstone list whose scans can throw can abort this loop after
              // some records were already spliced out; that partial state is part
              // of the original behaviour, so that shape keeps the original loop.
              for (const e of group) {
                if (e === best) continue;
                const idx = arr.indexOf(e);
                if (idx >= 0) arr.splice(idx, 1);
                if (!this.#data.tombstones.find((t) => t.recordId === e.id)) {
                  this.#data.tombstones.push(tombstoneFor(coll, e, { reason: "duplicate" }));
                }
              }
              continue;
            }
            for (const entry of group) {
              if (entry === best) continue;
              // `arr.indexOf(e)` never located NaN, so it must not enter the set.
              if (entry === entry) retired.add(entry);
              if (!isRetiredId(entry.id)) retire(coll, entry, "duplicate");
            }
          }
        } catch (error) {
          // The original removed a duplicate before building its tombstone, so a
          // throw on the way (an unconvertible field, a detached proxy) leaves
          // those removals applied; replay them rather than losing the state.
          removeRecordsInPlace(arr, retired);
          throw error;
        }
        // The same records in the same order: compact in place once instead of
        // running an indexOf/splice scan per removed duplicate.
        removeRecordsInPlace(arr, retired);
      }
      // 5) Terminated proposals never back to hot (tombstone guard)
      // Without a cold archive, this in-memory data is also the complete
      // durable projection; retain reconciled records for fullSnapshot().
      for (const coll of ["candidates", "proposals"]) {
        if (!this.archiveFile) continue;
        const arr = this.#data[coll];
        if (!Array.isArray(arr)) continue;
        const index = tombstoneIndexOf();
        const tombFp = index === null ? new Set(this.#data.tombstones.map((t) => t.candidateFingerprint ?? t.fingerprint).filter(Boolean)) : index.candidateFingerprints;
        const tombIds = index === null ? new Set(this.#data.tombstones.map((t) => t.recordId).filter(Boolean)) : index.ids;
        const filtered = arr.filter((entry) => {
          // A terminal record still in hot has not crossed the archive
          // boundary; retain it until that durable handoff exists.
          if (!this.archiveKnown.get(coll)?.has(this.#archiveKey(entry))) return true;
          const fp = fingerprintOf(entry);
          if (fp && tombFp.has(fp) && (isTerminalRetirement(entry) || isHousekeepingObsolete(entry))) return false;
          if (entry.id && tombIds.has(entry.id) && (isTerminalRetirement(entry) || isHousekeepingObsolete(entry))) return false;
          return true;
        });
        if (filtered.length !== arr.length) this.#data[coll] = filtered;
      }
      // 6) NEEDS_EVIDENCE preserved: ensure not auto-removed (they are hot candidates)
      // No removal; they stay. Housekeeping explicitly does not treat NEEDS_EVIDENCE as obsolete.
      // 7) Only unterminated hot (enforce hot pool only unterminated) - handles candidates and proposals but only obsolete/terminal are ejected
      // Without a cold archive, the in-memory partition is the only durable
      // history available to fullSnapshot(); never erase reconciled records.
      for (const coll of ["candidates", "proposals"]) {
        if (!this.archiveFile) continue;
        const arr = this.#data[coll];
        if (!Array.isArray(arr)) continue;
        const hotLimit = this.#hotLimit(coll);
        const hotStart = Math.max(0, arr.length - hotLimit);
        const toEject = [];
        for (let i = hotStart; i < arr.length; i++) {
          const entry = arr[i];
          if (isHousekeepingNeedsEvidence(entry)) continue;
          // Reconciliation can update a hot terminal record directly. Do not
          // delete it until the owning archive contains the replacement.
          if (!this.archiveKnown.get(coll)?.has(this.#archiveKey(entry))) continue;
          if (isHousekeepingObsolete(entry) || isTerminalRetirement(entry)) toEject.push(entry);
        }
        if (toEject.length) {
          const ejectSet = new Set(toEject);
          this.#data[coll] = arr.filter((e) => !ejectSet.has(e));
          for (const entry of toEject) {
            if (!isRetiredId(entry.id)) retire(coll, entry, lifecycleState(entry).toLowerCase() || "terminal");
          }
        }
      }
    } catch {}
  }

  // Public deterministic alias for cycle/compaction callers (still zero LLM/token)
  housekeeping() { return this.#performHousekeeping(); }
  _runHousekeeping() { return this.#performHousekeeping(); }
  performHousekeeping() { return this.#performHousekeeping(); }

  /** Ensure the durable collections are resident without cloning them. */
  async #ensureLoaded() {
    if (this.loaded) return;
    if (this.loading) { await this.loading; return; }
    await this.load();
  }

  #enqueueMutation(task) {
    const queued = this.mutationQueue.then(task, task);
    this.mutationQueue = queued.catch(() => {});
    return queued;
  }

  /**
   * The knowledge accumulator row that already owns one canonical key, if any.
   *
   * `history()` used to merge the whole knowledge archive for this lookup; the
   * key table answers which position owns the key, and only that row is
   * materialised. The first row in merge order wins, exactly as `find()` over
   * the merged view did.
   */
  #knowledgeEntryFor(event) {
    if (!event?.knowledgeKey) return null;
    const key = event.knowledgeKey;
    const hot = this.#data.knowledge;
    const state = this.#archiveRead("knowledge");
    const hotById = new Map();
    for (const row of hot) {
      if (!row || typeof row !== "object" || row.id === undefined || row.id === null) continue;
      hotById.set(String(row.id), row);
    }
    // `#mergeArchived()` compares the row's own `id` to the key unchanged, so a
    // row whose id is the canonical key is the accumulator itself.
    const matched = (row) => row?.knowledgeKey === key || row?.id === key;
    const anonymous = [];
    if (state) {
      for (let position = 0; position < state.keys.length; position += 1) {
        const rowKey = state.keys[position];
        if (state.tombstones.has(rowKey)) continue;
        if (!rowKey.startsWith("id:")) { anonymous.push(position); continue; }
        const id = rowKey.slice(3);
        const override = hotById.get(id);
        if (override !== undefined) { if (matched(override)) return clone(override); continue; }
        if (state.storedKeys[position] !== key && id !== key) continue;
        return clone(this.#archiveRowAt("knowledge", state, position));
      }
    }
    for (const row of hot) {
      if (!row || typeof row !== "object" || row.id === undefined || row.id === null) continue;
      if (this.#archiveEmitsId(state, row.id, "knowledge")) continue;
      if (matched(row)) return clone(row);
    }
    for (const position of anonymous) {
      const row = this.#archiveRowAt("knowledge", state, position);
      if (matched(row)) return clone(row);
    }
    for (const row of hot) {
      if (row && typeof row === "object" && row.id !== undefined && row.id !== null) continue;
      if (matched(row)) return clone(row);
    }
    return null;
  }

  async #upsertKnowledgeUnlocked(value = {}, { sourceCollection = "event", persist = false, previous: knownPrevious } = {}) {
    const event = normalizeKnowledgeEvent(value, { sourceCollection, now: timestamp(this.clock) });
    if (!event) return { accepted: false, duplicate: false, reason: "not-knowledge-bearing", event: null, knowledge: null };
    // `#append` already resolved this exact key against the same unchanged
    // history; re-resolving it here would read and parse the whole knowledge
    // archive a second time for one record.
    const previous = knownPrevious === undefined ? this.#knowledgeEntryFor(event) : knownPrevious;
    if (isDuplicateKnowledgeEvent(previous, event)) return { accepted: true, duplicate: true, event, knowledge: clone(previous) };
    const knowledge = mergeKnowledgeEntry(previous, event, { now: this.clock() });
    const hotIndex = this.#data.knowledge.findIndex((entry) => entry?.knowledgeKey === event.knowledgeKey || entry?.id === event.knowledgeKey);
    if (hotIndex >= 0) {
      this.#data.knowledge[hotIndex] = knowledge;
      // The archive can also own this key with an older value - a restored hot
      // window, or a row an earlier eviction archived. The hot row now carries
      // the newer value, so the key must not read as archived until the archive
      // carries it too; the eviction that writes the row appends it there. No
      // write happens here: the write an eviction performs is the one the cold
      // bytes of a hot update have always been left to.
      if (this.archiveFile && this.archiveKnown.get("knowledge")?.has(this.#archiveKey(knowledge))) {
        this.#markArchiveStale("knowledge", this.#archiveKey(knowledge));
      }
    } else if (previous && this.archiveFile && this.archiveKnown.get("knowledge")?.has(this.#archiveKey(previous))) {
      // The row exists only in the cold archive, so this append *is* the
      // update: a failure that was ignored would leave the archive at the
      // previous value while the caller received the merged row, losing the
      // update silently. Nothing has been mutated yet, so failing the whole
      // mutation leaves the caller a consistent state to retry from.
      if (!await this.#archiveEntries("knowledge", [knowledge], { replaceExisting: true })) {
        const failure = new Error("Evolution knowledge archive update failed");
        failure.code = "E_ARCHIVE_WRITE_FAILED";
        throw failure;
      }
    } else this.#data.knowledge.push(knowledge);
    if (this.archiveFile && this.#data.knowledge.length > this.#hotLimit("knowledge")) {
      const evictCount = this.#data.knowledge.length - this.#hotLimit("knowledge");
      const evicted = this.#data.knowledge.slice(0, evictCount);
      if (await this.#archiveEntries("knowledge", evicted)) this.#data.knowledge.splice(0, evictCount);
    } else if (!this.archiveFile && this.#data.knowledge.length > this.maxEntries) {
      this.#data.knowledge.splice(0, this.#data.knowledge.length - this.maxEntries);
    }
    if (persist) await this.#save();
    return { accepted: true, duplicate: false, event, knowledge: clone(knowledge) };
  }

  /**
   * The archived and hot rows that carry one canonical knowledge key, in the
   * order `#mergeArchived()` produces them.
   *
   * This is the read every knowledge-bearing append performs, and its answer is
   * almost always "none" or "a few". Deciding it from the key table costs one
   * string comparison per position and materialises only the rows that match, so
   * the cost of one append no longer grows with the parsed size of the whole
   * cold history. The table keeps both halves of the comparison - the key a row
   * stores and the key its dimensions hash to - and a row this plugin wrote is
   * decided by the first one.
   */
  #sourceMatches(collection, event) {
    if (!event?.knowledgeKey || !this.#collections().includes(collection) || collection === "knowledge") return [];
    const key = event.knowledgeKey;
    const hot = this.#data[collection];
    const state = this.#archiveRead(collection);
    const hotById = new Map();
    for (const row of hot) {
      if (!row || typeof row !== "object" || row.id === undefined || row.id === null) continue;
      hotById.set(String(row.id), row);
    }
    // A stored key is compared to the row exactly as `history` would read it; a
    // row without one, or a hot row overriding an archived one, still has to be
    // hashed. Only the archived values this instance holds are memoised, and
    // only because the table's entry for them is immutable.
    const matched = (row) => row?.knowledgeKey === key || knowledgeKeyOf(row) === key;
    const matches = [];
    const anonymous = [];
    if (state) {
      for (let position = 0; position < state.keys.length; position += 1) {
        const rowKey = state.keys[position];
        if (collection !== "tombstones" && state.tombstones.has(rowKey)) continue;
        if (!rowKey.startsWith("id:")) { anonymous.push(position); continue; }
        const id = rowKey.slice(3);
        const override = hotById.get(id);
        if (override !== undefined) { if (matched(override)) matches.push(override); continue; }
        if (state.storedKeys[position] !== key && state.derivedKeys[position] !== key) continue;
        matches.push(this.#archiveRowAt(collection, state, position));
      }
    }
    // A value the archive still emits owns its id: the archive pass above already
    // decided it, so the hot pass must not consider the id again. A tombstoned
    // archived row is not emitted, so a hot row with that id is a merge entry of
    // its own - which is why this is the same question the archive pass answered,
    // asked again per hot row instead of remembered for every archived one.
    for (const row of hot) {
      if (!row || typeof row !== "object" || row.id === undefined || row.id === null) continue;
      if (this.#archiveEmitsId(state, row.id, collection)) continue;
      if (matched(row)) matches.push(row);
    }
    // A row without a durable id is not addressable by id, so the merge appends
    // those behind the id rows, archive rows first.
    for (const position of anonymous) {
      const row = this.#archiveRowAt(collection, state, position);
      if (matched(row)) matches.push(row);
    }
    for (const row of hot) {
      if (row && typeof row === "object" && row.id !== undefined && row.id !== null) continue;
      if (matched(row)) matches.push(row);
    }
    return matches;
  }

  #shouldRetainSource(collection, next, event, matches, previousKnowledge) {
    if (collection === "cycles") return true;
    if (!event) return true;
    if (next.forceRecord === true || event.forceRecord || isKnowledgeCritical(event, { collection })) return true;
    if (next.id && matches.some((entry) => String(entry?.id ?? "") === String(next.id))) return true;
    if (collection === "observations" && Object.keys(event.metrics ?? {}).length > 0) {
      // One normalization per matching row, not one per metric: every metric
      // reads the same row's normalized `metrics`, and `occurredAt` - the only
      // field `now` reaches - is not read by this comparison. The clock read
      // itself is unchanged: it still happens once per evaluation (the same
      // count and the same short-circuit order as before), so a record's later
      // timestamps do not move by one tick under an injected clock. The map
      // holds references only for the duration of this call.
      const normalizedMetrics = new Map();
      const metricsOf = (entry, now) => {
        if (!normalizedMetrics.has(entry)) {
          normalizedMetrics.set(entry, normalizeKnowledgeEvent(entry, { sourceCollection: collection, now })?.metrics ?? null);
        }
        return normalizedMetrics.get(entry);
      };
      const materialMetricTransition = Object.entries(event.metrics).some(([key, value]) => matches.every((entry) => {
        const prior = metricsOf(entry, timestamp(this.clock))?.[key];
        if (prior === undefined || prior === null) return true;
        const incoming = Number(value);
        const previous = Number(prior);
        return Number.isFinite(incoming) && Number.isFinite(previous) && Math.abs(incoming - previous) / Math.max(1, Math.abs(previous)) > 0.05;
      }));
      if (materialMetricTransition) return true;
    }
    // Failed strategies are durable negative evidence: keep the source row so
    // the resolver can exclude it by successRate while callers can inspect why.
    if (collection === "strategies" && (next.success === false || next.status === "failed" || next.decision === "failure")) return true;
    if ((collection === "strategies" || collection === "promotions") && matches.length > 0) {
      const exactVariant = matches.some((entry) => {
        const prior = normalizeKnowledgeEvent(entry, { sourceCollection: collection, now: timestamp(this.clock) });
        return prior?.outcome === event.outcome && prior?.status === event.status && prior?.fitness === event.fitness;
      });
      if (exactVariant) return false;
    }
    const previousStatus = String(previousKnowledge?.lastStatus ?? "");
    if (previousStatus && event.status && previousStatus !== event.status) return true;
    if (previousKnowledge?.lastOutcome && previousKnowledge.lastOutcome !== event.outcome && event.outcome !== "neutral") return true;
    // Different measured strategy fitness is independent evidence; an exact
    // replay remains one source representative.
    if ((collection === "strategies" || collection === "promotions") && event.fitness !== null) {
      const hasSameFitness = matches.some((entry) => Number(entry?.fitnessScore ?? entry?.fitness) === event.fitness);
      if (!hasSameFitness) return true;
    }
    return matches.length < sourceRetentionLimit(event, { collection });
  }

  async #append(collection, value) {
    this.#assertMutation("evolution.memory." + collection);
    return this.#enqueueMutation(async () => {
      await this.#ensureLoaded();
      const next = safeRecord({ ...value, recordedAt: value.recordedAt ?? timestamp(this.clock) });
      const collectionEntries = this.#data[collection];
      if (!Array.isArray(collectionEntries)) throw new ValidationError("Unknown evolution memory collection: " + collection);
      const event = collection === "knowledge" ? null : normalizeKnowledgeEvent(next, { sourceCollection: collection, now: timestamp(this.clock) });
      // The replay batch only buffers independent, non-knowledge experiments.
      // Anything that can read or replace an archived row first drains it.
      if (this.#replayArchiveBatch && (collection !== "experiments" || event
        || collectionEntries.some(entry => String(entry?.id) === String(next.id))
        || this.#replayArchiveBatch.keys.has(this.#archiveKey(next))
        || this.archiveKnown.get(collection)?.has(this.#archiveKey(next)))) {
        await this.#flushReplayArchiveBatch();
      }
      const previousKnowledge = event ? this.#knowledgeEntryFor(event) : null;
      const knowledgeResult = event ? await this.#upsertKnowledgeUnlocked(next, { sourceCollection: collection, previous: previousKnowledge }) : null;
      if (event) {
        next.knowledgeKey = event.knowledgeKey;
        next.knowledgeDimensions = event.dimensions;
      }
      const matches = event ? this.#sourceMatches(collection, event) : [];
      const existingId = next.id ? collectionEntries.findIndex((entry) => String(entry?.id) === String(next.id)) : -1;
      const retainSource = this.#shouldRetainSource(collection, next, event, matches, previousKnowledge);
      // Event-ledger replay is exactly-once for the accumulator and source;
      // forceRecord remains the explicit escape hatch for a new audit sample.
      if (knowledgeResult?.duplicate === true && existingId < 0 && next.forceRecord !== true) {
        await this.#save();
        return clone(matches.at(-1) ?? knowledgeResult.knowledge ?? next);
      }
      if (!retainSource && existingId < 0) {
        await this.#save();
        return clone(matches.at(-1) ?? knowledgeResult?.knowledge ?? next);
      }
      let merged = next;
      if (existingId >= 0) {
        merged = { ...collectionEntries[existingId], ...next };
        collectionEntries[existingId] = merged;
      } else collectionEntries.push(next);

      const coldArchive = this.#data.coldArchives?.[collection];
      if (this.archiveFile && next.id && coldArchive !== undefined && coldArchive !== null
        && (Number(coldArchive.count) > 0 || this.#archiveMetadataWithoutCount.has(collection))) {
        if (!this.archiveKnown.has(collection)) this.#readArchiveSync(collection);
        const archivedHas = this.archiveKnown.get(collection)?.has(this.#archiveKey(next)) === true;
        if (archivedHas && !await this.#archiveEntries(collection, [merged], { replaceExisting: true })) {
          // The archive still holds the previous value, and an eviction skips
          // keys the archive already owns, so the merged row would be dropped
          // from the hot window without ever reaching the archive. Mark the key
          // stale instead: it stays hot, and the next eviction appends it. The
          // failure is also recorded as a `deferred-write` fault.
          this.#markArchiveStale(collection, this.#archiveKey(merged));
        }
      }
      if (this.archiveFile && collectionEntries.length > this.#hotLimit(collection)) {
        const evictCount = collectionEntries.length - this.#hotLimit(collection);
        const evicted = collectionEntries.slice(0, evictCount);
        if (this.#replayArchiveBatch?.accepting && collection === "experiments" && !event) {
          // The eager first eviction establishes the cold key table even when
          // legacy metadata has no count. Keep that read before buffering so
          // a later cold-id replacement drains and restores the count first.
          if (!this.archiveKnown.has(collection)) this.#archiveRead(collection);
          for (const entry of evicted) {
            const bytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
            if (this.#replayArchiveBatch.bytes + bytes > 256 * 1024) await this.#flushReplayArchiveBatch();
            this.#replayArchiveBatch.entries.push(entry);
            this.#replayArchiveBatch.keys.add(this.#archiveKey(entry));
            this.#replayArchiveBatch.bytes += bytes;
            if (this.#replayArchiveBatch.entries.length >= 256 || bytes >= 256 * 1024) await this.#flushReplayArchiveBatch();
          }
          // These rows belong to the private working copy until the whole
          // batch succeeds. A write failure aborts its unpublished transaction.
          collectionEntries.splice(0, evictCount);
          if (this.#replayArchiveBatch.entries.length >= 256 || this.#replayArchiveBatch.bytes >= 256 * 1024) {
            await this.#flushReplayArchiveBatch();
          }
        } else if (await this.#archiveEntries(collection, evicted)) collectionEntries.splice(0, evictCount);
      } else if (!this.archiveFile && collectionEntries.length > this.maxEntries) {
        collectionEntries.splice(0, collectionEntries.length - this.maxEntries);
      }
      await this.#save();
      const result = next.id ? collectionEntries.find((entry) => String(entry?.id) === String(next.id)) : collectionEntries.at(-1);
      return clone(result ?? merged);
    });
  }

  recordObservation(value) { return this.#append("observations", value); }
  recordDiagnosis(value) { return this.#append("diagnoses", value); }
  recordGap(value) { return this.#append("gaps", value); }
  async recordCandidate(value = {}) {
    const problem = value.problemFingerprint ?? problemFingerprint(value);
    const fingerprint = value.candidateFingerprint ?? candidateFingerprint(value, problem);
    const previous = this.#data.candidates.find((entry) => entry.candidateFingerprint === fingerprint
      || candidateFingerprint(entry, problem) === fingerprint);
    const status = String(value.status ?? previous?.status ?? "candidate").toLowerCase();
    const failure = ["failed", "rejected", "rolled_back", "rollback", "superseded"].includes(status);
    if (!previous && failure) {
      const tombstone = this.history("tombstones").find((entry) => entry.candidateFingerprint === fingerprint
        || candidateFingerprint(entry, problem) === fingerprint);
      if (tombstone) {
        await this.recordTombstone({
          ...tombstone,
          id: tombstone.id,
          count: Number(tombstone.count ?? 1) + 1,
          lastSeen: timestamp(this.clock),
          failureCount: Number(tombstone.failureCount ?? tombstone.count ?? 1) + 1,
        });
        return clone({ id: tombstone.recordId ?? tombstone.id, status: "tombstoned", retention: "TOMBSTONE", problemFingerprint: problem, candidateFingerprint: fingerprint, matchedPreviousFailure: true });
      }
    }
    const merged = {
      ...value,
      ...(previous ? { id: previous.id, occurrenceCount: Number(previous.occurrenceCount ?? 1) + 1, firstSeen: previous.firstSeen ?? previous.recordedAt ?? null } : {}),
      problemFingerprint: problem,
      candidateFingerprint: fingerprint,
      candidateGroup: value.candidateGroup ?? problem,
      lastSeen: timestamp(this.clock),
      ...(failure ? { failureCount: Number(previous?.failureCount ?? 0) + 1, matchedPreviousFailure: Boolean(previous) } : {}),
    };
    return this.#append("candidates", merged);
  }
  async recordProposal(value = {}) {
    const problem = value.problemFingerprint ?? problemFingerprint(value);
    const fingerprint = value.candidateFingerprint ?? candidateFingerprint(value, problem);
    const previous = this.#data.proposals.find((entry) => entry.problemFingerprint === problem
      && (entry.candidateFingerprint === fingerprint || candidateFingerprint(entry, problem) === fingerprint));
    const merged = {
      ...value,
      ...(previous ? { id: previous.id, occurrenceCount: Number(previous.occurrenceCount ?? 1) + 1, firstSeen: previous.firstSeen ?? previous.proposedAt ?? previous.recordedAt ?? null } : {}),
      problemFingerprint: problem,
      candidateFingerprint: fingerprint,
      candidateGroup: value.candidateGroup ?? problem,
      occurrenceCount: previous ? Number(previous.occurrenceCount ?? 1) + 1 : Number(value.occurrenceCount ?? 1),
      lastSeen: timestamp(this.clock),
      evidenceSummary: safeRecord(value.evidenceSummary ?? value.evidence ?? {}),
    };
    return this.#append("proposals", merged);
  }
  recordExperiment(value) { return this.#append("experiments", value); }
  recordExperimentRecord(value) {
    return this.#append("experimentRecords", {
      problem: value?.problem ?? null,
      hypothesis: value?.hypothesis ?? null,
      change: safeRecord(value?.change ?? {}),
      experiment: safeRecord(value?.experiment ?? {}),
      baselineMetrics: safeRecord(value?.baselineMetrics ?? {}),
      candidateMetrics: safeRecord(value?.candidateMetrics ?? {}),
      decision: value?.decision ?? null,
      finalResult: safeRecord(value?.finalResult ?? {}),
      ...value,
    });
  }
  recordJournal(value) { return this.#append("journal", { sequence: value?.sequence ?? this.#data.journal.length + 1, ...value }); }
  recordSelection(value) { return this.#append("selections", value); }
  recordPromotion(value) { return this.#append("promotions", value); }
  recordCycle(value) { return this.#append("cycles", value); }
  recordLineage(value) { return this.#append("lineage", value); }
  recordTombstone(value) { return this.#append("tombstones", value); }

  /** Upsert only the bounded canonical knowledge row; no raw event is appended.
   * `persist: false` is reserved for callers that are already inside a larger
   * durable operation and will commit the same memory partition before return.
   */
  async recordKnowledgeEvent(value = {}, { sourceCollection = "event", persist = true } = {}) {
    this.#assertMutation("evolution.memory.knowledge");
    return this.#enqueueMutation(async () => {
      await this.#ensureLoaded();
      const result = await this.#upsertKnowledgeUnlocked(value, { sourceCollection });
      if (result.accepted && persist) await this.#save();
      return result.knowledge ? clone(result.knowledge) : result;
    });
  }

  recordKnowledge(value = {}, options = {}) { return this.recordKnowledgeEvent(value, options); }

  knowledgeSnapshot() { return this.history("knowledge"); }
  canonicalKnowledgeSnapshot() { return this.knowledgeSnapshot(); }

  /**
   * Whether this memory has already applied `eventId`, answered from the bridge
   * marker window (`eventBridge.applied`, the last 4096 records).
   *
   * The window is bounded but the answer is a set-membership question, and the
   * window answers it the same way until it changes: `#markBridgeApplied()` is
   * the only writer, it appends one marker and drops the window's head, and no
   * other path writes into a marker. The ids of a window whose entries all carry
   * their id as data (`bridgeWindowId`) are therefore derived once and kept
   * current by that one writer, and a lookup costs one `Map` probe instead of a
   * scan over 4096 entries per applied record - which is 82 million comparisons
   * over a 20,000-record absorption. Any other window shape, and any window this
   * instance did not build, keeps the untouched linear scan, so the answer and
   * the reads it performs are exactly the released ones.
   */
  #bridgeApplied(eventId) {
    const applied = this.#data.eventBridge?.applied ?? [];
    if (!Array.isArray(applied)) return applied.some((entry) => String(entry?.eventId ?? entry) === eventId);
    const state = this.#bridgeWindowFor(applied);
    // A window this instance grows in place may hold markers that have already
    // scrolled out of the logical window; the scan keeps answering over the
    // same last-4096 set the map describes.
    if (state.ids === null) {
      const start = this.#bridgeWindowStart(applied);
      for (let index = start; index < applied.length; index += 1) {
        if (String(applied[index]?.eventId ?? applied[index]) === eventId) return true;
      }
      return false;
    }
    return state.ids.has(eventId);
  }

  /** First array index the logical bridge window covers. */
  #bridgeWindowStart(applied) {
    return this.#bridgeDeferredAppended && this.#bridgeDeferredWindow === applied
      ? Math.max(0, applied.length - BRIDGE_MARKER_WINDOW) : 0;
  }

  /** The cached index for exactly this window array, rebuilt when it is another one. */
  #bridgeWindowFor(applied) {
    const cached = this.#bridgeWindow;
    if (cached !== undefined && cached.applied === applied && cached.length === applied.length) return cached;
    const start = this.#bridgeWindowStart(applied);
    let ids = new Map();
    for (let index = start; index < applied.length; index += 1) {
      const id = bridgeWindowId(applied[index]);
      if (id === null) { ids = null; break; }
      ids.set(id, (ids.get(id) ?? 0) + 1);
    }
    const state = { applied, length: applied.length, ids };
    this.#bridgeWindow = state;
    return state;
  }

  /**
   * Carry the index across one in-place append to the growable replay window.
   * The pushed marker is the only new id; once the window holds more than its
   * bound, the entry this append scrolls past is the only one it removes.
   */
  #bridgeWindowPushed(previous, pushed, marker, firstAppend = false) {
    const ids = previous.ids;
    if (ids === null || previous.applied !== pushed) { this.#bridgeWindow = { applied: pushed, length: pushed.length, ids: null }; return; }
    if (firstAppend && previous.length > BRIDGE_MARKER_WINDOW) {
      // A loaded window longer than the bound was indexed in full; this append is
      // the first one that reduces membership to the last 4,096 entries, so the
      // index is rebuilt from them instead of dropping a single head.
      let rebuilt = new Map();
      for (let index = pushed.length - BRIDGE_MARKER_WINDOW; index < pushed.length; index += 1) {
        const id = bridgeWindowId(pushed[index]);
        if (id === null) { rebuilt = null; break; }
        rebuilt.set(id, (rebuilt.get(id) ?? 0) + 1);
      }
      this.#bridgeWindow = { applied: pushed, length: pushed.length, ids: rebuilt };
      return;
    }
    if (pushed.length > BRIDGE_MARKER_WINDOW) {
      const dropped = bridgeWindowId(pushed[pushed.length - BRIDGE_MARKER_WINDOW - 1]);
      if (dropped === null) { this.#bridgeWindow = { applied: pushed, length: pushed.length, ids: null }; return; }
      const remaining = (ids.get(dropped) ?? 0) - 1;
      if (remaining > 0) ids.set(dropped, remaining);
      else ids.delete(dropped);
    }
    const added = bridgeWindowId(marker);
    if (added === null) { this.#bridgeWindow = { applied: pushed, length: pushed.length, ids: null }; return; }
    ids.set(added, (ids.get(added) ?? 0) + 1);
    this.#bridgeWindow = { applied: pushed, length: pushed.length, ids };
  }

  /**
   * Carry the window's index across the one append-and-trim this instance does.
   * The map is mutated in place: no reader keeps it past the lookup that reads
   * it, and re-creating it would cost the scan this exists to avoid.
   */
  #bridgeWindowShifted(previous, pushed, trimmed, appended = 0) {
    const dropped = pushed.length + appended - trimmed.length;
    const ids = previous.ids;
    if (ids === null || previous.applied !== pushed) { this.#bridgeWindow = { applied: trimmed, length: trimmed.length, ids: null }; return; }
    for (let index = 0; index < dropped; index += 1) {
      const id = bridgeWindowId(pushed[index]);
      if (id === null) { this.#bridgeWindow = { applied: trimmed, length: trimmed.length, ids: null }; return; }
      const remaining = (ids.get(id) ?? 0) - 1;
      if (remaining > 0) ids.set(id, remaining);
      else ids.delete(id);
    }
    const added = bridgeWindowId(trimmed[trimmed.length - 1]);
    if (added === null) { this.#bridgeWindow = { applied: trimmed, length: trimmed.length, ids: null }; return; }
    ids.set(added, (ids.get(added) ?? 0) + 1);
    this.#bridgeWindow = { applied: trimmed, length: trimmed.length, ids };
  }

  async #markBridgeApplied(event) {
    const applied = Array.isArray(this.#data.eventBridge?.applied) ? this.#data.eventBridge.applied : [];
    // The index this append has to update describes the window before it. A
    // window this instance did not build is indexed first, once, rather than
    // left unindexed for every later lookup.
    const previous = this.#bridgeWindowFor(applied);
    // A marker is written once and never edited afterwards. Freezing it states
    // that as a property of the value instead of a convention, which is what
    // lets the port's transaction store judge a marker once instead of
    // re-serializing the whole window on every save
    // (`assertStagedTransactionSave` in `domain-storage.js`). The staged replay
    // working copy additionally reports each append through its hook; every
    // other store retains the released window handling below.
    const changed = this.transaction?.bridgeWindowChanged;
    const marker = Object.freeze({
      eventId: event.eventId,
      eventType: event.eventType,
      experimentId: event.experimentId,
      appliedAt: timestamp(this.clock),
    });
    const deferred = typeof changed === "function"
      && this.#bridgeDeferredWindow === applied
      && previous.ids !== null;
    if (deferred) {
      // The private replay working copy grows its window in place. The append
      // is still reported to the port before the save, with the exact length and
      // tail marker it produced, so the save judges this one marker and nothing
      // it already judged. The window is reduced to its bounded form once every
      // 4,096 appends (a copy of the retained entries only), and `snapshot()`
      // reduces it once at the end; no save rebuilds the frozen successor.
      const firstAppend = this.#bridgeDeferredAppended === false;
      applied.push(marker);
      this.#bridgeDeferredAppended = true;
      this.#bridgeWindowPushed(previous, applied, marker, firstAppend);
      if (applied.length > BRIDGE_MARKER_WINDOW * 2) {
        const next = applied.slice(-BRIDGE_MARKER_WINDOW);
        this.#data.eventBridge = { schema: 1, applied: next };
        this.#bridgeDeferredWindow = next;
        this.#bridgeWindow = { applied: next, length: next.length, ids: this.#bridgeWindow.ids };
        changed(applied, next, marker);
      } else {
        changed(applied, applied, marker);
      }
    } else if (typeof changed === "function" && Object.isFrozen(applied)) {
      // This port-owned window has immutable membership. A successor retains
      // at most 4095 old markers and adds exactly this one; its save certificate
      // can therefore inherit the old verdict without rewalking the window.
      this.#bridgeDeferredWindow = null;
      this.#bridgeDeferredAppended = false;
      const start = Math.max(0, applied.length - (BRIDGE_MARKER_WINDOW - 1));
      const next = new Array(applied.length - start + 1);
      for (let index = start; index < applied.length; index += 1) next[index - start] = applied[index];
      next[next.length - 1] = marker;
      Object.freeze(next);
      this.#data.eventBridge = { schema: 1, applied: next };
      this.#bridgeWindowShifted(previous, applied, next, 1);
      changed(applied, next, marker);
    } else {
      this.#bridgeDeferredWindow = null;
      this.#bridgeDeferredAppended = false;
      applied.push(marker);
      this.#data.eventBridge = { schema: 1, applied: applied.slice(-BRIDGE_MARKER_WINDOW) };
      this.#bridgeWindowShifted(previous, applied, this.#data.eventBridge.applied);
    }
    // In the staged domain transaction, a measurement's first save has already
    // checked the whole payload before this fixed-shape marker is added, and the
    // outer mutation publishes the final memory snapshot after apply returns, so
    // no reader ever sees the intermediate stateStore value. That is what makes
    // the second persist redundant rather than load-bearing: the marker adds
    // only fixed own keys, and the one event-derived value among them - the
    // experiment id, already stored on the experiment record the first save
    // wrote - so it can neither introduce a `"__proto__"` serialised literal nor
    // deepen an existing branch of the document.
    //
    // The id test below is not what makes that argument hold. A measurement
    // record built from a bridge event keeps its source row, so the first payload
    // always carries the id; removing this test leaves every published byte and
    // every rejection unchanged today. It is kept as defence for the day source
    // retention decides otherwise, because then the marker would be the first
    // place the id appears. Non-staged and non-transactional memories retain both
    // saves either way.
    const skipTransactionPersist = this.coalesceMeasurementMarkerPersist
      && this.transaction !== null
      && this.archiveWriteGuard !== null
      && event.eventType === "measurement-completed"
      && event.experimentId !== "__proto__";
    await this.#save({ skipTransactionPersist });
  }

  #bridgeValidate(event = {}) {
    if (!event || typeof event !== "object" || Array.isArray(event)) throw new ValidationError("Evolution execution event must be an object");
    if (Number(event.schema) !== 1) throw new ValidationError("Evolution execution event schema is unsupported");
    if (!EXECUTION_BRIDGE_EVENT_TYPES.has(String(event.eventType ?? ""))) throw new ValidationError("Unknown Evolution execution event type", { eventType: event.eventType ?? null });
    if (typeof event.eventId !== "string" || event.eventId.trim() === "") throw new ValidationError("Evolution execution event requires a stable eventId");
    if (typeof event.experimentId !== "string" || event.experimentId.trim() === "") throw new ValidationError("Evolution execution event requires experimentId");
    const expectedEventId = `evolution:${event.eventType}:${event.experimentId}`;
    if (event.eventId !== expectedEventId) throw new ValidationError("Evolution execution eventId is not deterministic", { expected: expectedEventId, actual: event.eventId });
    if (event.eventType === "failure-learned" && (typeof event.failureFingerprint !== "string" || event.failureFingerprint.trim() === "")) {
      throw new ValidationError("failure-learned event requires failureFingerprint");
    }
    return event;
  }

  async #bridgeOutcome(event, { status = "failure", signature = null } = {}) {
    const fingerprint = signature ?? event.failureFingerprint ?? `failure:event:${event.eventId}`;
    const idValue = `bridge:failure:${fingerprint}`;
    const current = this.#data.outcomes.find((entry) => entry.id === idValue);
    const seenExperiment = current?.experimentIds?.includes?.(event.experimentId) === true;
    return this.recordOutcome({
      id: idValue,
      status,
      signature: fingerprint,
      experimentId: event.experimentId,
      proposalId: event.proposalId ?? null,
      rootCause: event.failure?.rootCauseHypothesis ?? event.failure?.error ?? null,
      // Negative evidence must name the capability it applies to. Without it
      // the canonical failure row carries only a signature and a root cause, so
      // a later proposal for the same target could not recall that this exact
      // approach already failed.
      scope: event.target ?? event.capability ?? null,
      failure: safeRecord(event.failure ?? {}),
      count: Number(current?.count ?? 0) + (seenExperiment ? 0 : 1),
      experimentIds: [...new Set([...(current?.experimentIds ?? []), event.experimentId])].slice(-64),
      dontRepeat: status !== "success",
      source: "dsh-evolution-orchestrator",
      recordedAt: event.audit?.at ?? timestamp(this.clock),
    });
  }

  /**
   * Apply a private staged replay group, in its original order. Only simple
   * measurement runs share eviction writes; every other event drains first.
   * No intermediate result escapes this call. The port publishes only after it
   * resolves, and discards this working copy on rejection, so a failed append
   * (including a partial one) cannot publish evicted rows or their markers.
   */
  async applyExecutionEvents(inputs) {
    const batch = this.transaction && this.archiveWriteGuard && this.deferArchiveIndexWrites;
    if (this.#replayArchiveBatch) throw new Error("Evolution replay batch is already active");
    if (batch) this.#replayArchiveBatch = { entries: [], keys: new Set(), bytes: 0 };
    let duplicates = 0;
    try {
      for (const input of inputs) {
        if (this.#replayArchiveBatch) this.#replayArchiveBatch.accepting = input.eventType === "measurement-completed";
        if (input.eventType !== "measurement-completed") await this.#flushReplayArchiveBatch();
        const result = await this.applyExecutionEvent(input);
        if (result.duplicate) duplicates += 1;
      }
      await this.#flushReplayArchiveBatch();
      return { duplicates };
    } finally {
      this.#replayArchiveBatch = null;
    }
  }

  async #flushReplayArchiveBatch() {
    const batch = this.#replayArchiveBatch;
    if (!batch?.entries.length) return;
    // Use the ordinary writer, including fresh tail validation, bounded lines,
    // segment boundaries, copy-on-write guard, index and cache bookkeeping.
    // Neither a cached file identity nor a promised future write substitutes
    // for bytes on disk at this boundary.
    if (!await this.#archiveEntries("experiments", batch.entries)) {
      const error = new Error("E_DOMAIN_ARCHIVE_BATCH_WRITE: staged replay archive write failed");
      error.code = "E_DOMAIN_ARCHIVE_BATCH_WRITE";
      throw error;
    }
    batch.entries = [];
    batch.keys.clear();
    batch.bytes = 0;
  }

  /**
   * Apply one minimal execution fact from dsh-evolution-orchestrator. The
   * event ledger provides durable at-least-once replay with business-level
   * exactly-once effects; every projected record uses a deterministic id.
   */
  async applyExecutionEvent(input = {}) {
    this.#assertMutation("evolution.memory.bridge.apply");
    await this.#ensureLoaded();
    const event = this.#bridgeValidate(input);
    if (this.#bridgeApplied(event.eventId)) return { applied: false, duplicate: true, eventId: event.eventId, stats: this.stats() };
    const experimentId = event.experimentId;
    const proposalId = event.proposalId ?? experimentId;
    const target = event.target ?? event.capability ?? "unknown";
    const capability = String(event.capability ?? target);
    const lineageId = String(event.lineageId ?? capability);
    const experimentRecordId = `bridge:experiment:${experimentId}`;
    const promotionId = event.promotion?.promotionId ?? event.promotion?.id ?? `bridge:promotion:${experimentId}`;
    const base = {
      experimentId,
      proposalId,
      target,
      capabilityId: capability,
      lineageId,
      source: "dsh-evolution-orchestrator",
      bridgeEventId: event.eventId,
      predecessor: event.predecessor ?? null,
      supersedes: event.supersedes ?? null,
      recordedAt: event.audit?.at ?? timestamp(this.clock),
    };
    switch (event.eventType) {
      case "proposal-created":
        await this.recordProposal({
          id: `bridge:proposal:${proposalId}`,
          status: "proposed",
          problem: target,
          target,
          capabilityId: capability,
          lineageId,
          experimentId,
          source: base.source,
          bridgeEventId: event.eventId,
          recordedAt: base.recordedAt,
        });
        break;
      case "trial-completed":
      case "measurement-completed":
      case "experiment-rejected":
        await this.recordExperiment({
          id: experimentRecordId,
          ...base,
          status: event.eventType === "experiment-rejected" ? "rejected" : event.eventType === "measurement-completed" ? "measured" : "trial-completed",
          measurement: safeRecord(event.measurement ?? {}),
          evidence: safeRecord(event.evidence ?? {}),
          failureFingerprint: event.failureFingerprint ?? null,
        });
        if (event.eventType === "experiment-rejected" && event.failureFingerprint) await this.#bridgeOutcome(event);
        break;
      case "failure-learned":
        await this.recordExperiment({
          id: `bridge:failure-experiment:${event.failureFingerprint}`,
          ...base,
          status: "failed",
          failureFingerprint: event.failureFingerprint,
          failure: safeRecord(event.failure ?? {}),
          evidence: safeRecord(event.evidence ?? {}),
        });
        await this.#bridgeOutcome(event);
        break;
      case "promotion-succeeded":
      case "promotion-reverted":
      case "canary-failed":
        await this.recordPromotion({
          id: `bridge:promotion:${promotionId}`,
          ...base,
          promotionId,
          status: event.eventType === "promotion-reverted" ? "reverted" : event.eventType === "canary-failed" ? "canary-failed" : "promoted",
          promotion: safeRecord(event.promotion ?? {}),
          canary: safeRecord(event.canary ?? {}),
          evidence: safeRecord(event.evidence ?? {}),
        });
        if (event.eventType !== "promotion-succeeded" && event.failureFingerprint) await this.#bridgeOutcome(event);
        break;
      case "canary-passed": {
        const promotion = await this.recordPromotion({
          id: `bridge:promotion:${promotionId}`,
          ...base,
          promotionId,
          status: "stable",
          promotion: safeRecord(event.promotion ?? {}),
          canary: safeRecord(event.canary ?? {}),
          evidence: safeRecord(event.evidence ?? {}),
        });
        const latest = this.history("lineage").filter((entry) => String(entry.lineageId ?? "") === lineageId).at(-1);
        const generation = Number(latest?.generation ?? 0) + 1;
        const strategy = await this.recordStrategy({
          id: `bridge:strategy:${experimentId}`,
          status: "promoted",
          decision: "promote",
          strategy: { target, capability },
          strategyKey: capability,
          lineageId,
          sourceExperimentId: experimentId,
          sourcePromotionId: promotionId,
          generationId: `bridge:generation:${lineageId}:${generation}`,
          generation,
          metrics: safeRecord(event.measurement ?? {}),
          evidence: { bridgeEventId: event.eventId, canary: safeRecord(event.canary ?? {}), promotion: safeRecord(event.promotion ?? {}) },
          stabilityVerified: true,
          regressionPassed: true,
          validationRuns: 1,
          fitnessScore: Number(event.evidence?.fitnessScore ?? 1),
          recordedAt: base.recordedAt,
        });
        const lineage = await this.recordLineage({
          id: `bridge:lineage:${lineageId}:${generation}`,
          lineageId,
          generation,
          version: `promotion:${promotionId}`,
          parentVersion: latest?.version ?? event.predecessor ?? null,
          target,
          experimentId,
          promotionId,
          decision: "promote",
          fitnessScore: Number(strategy.fitnessScore ?? 1),
          metricsAfter: safeRecord(event.measurement ?? {}),
          evidence: { eventId: event.eventId, canary: safeRecord(event.canary ?? {}) },
          recordedAt: base.recordedAt,
        });
        this.#data.provenance = {
          id: `provenance:${experimentId}:${promotionId}`,
          source: "dsh-evolution-orchestrator",
          eventId: event.eventId,
          experimentId,
          proposalId,
          promotionId,
          lineageId,
          target,
          recordedAt: base.recordedAt,
        };
        const canonical = await this.recordCanonical({
          record: strategy,
          sourceCollection: "strategies",
          capabilityId: capability,
          lineageId,
          recordId: strategy.id,
          strategyId: strategy.id,
          generationId: lineage.id,
          experimentId,
          promotionId,
          fitnessScore: Number(strategy.fitnessScore ?? 1),
          stabilityVerified: true,
          regressionPassed: true,
          validationRuns: 1,
          evidence: {
            eventId: event.eventId,
            promotionId,
            canaryPassed: true,
            evaluation: { eligible: true, evaluation: { validationRuns: 1 } },
          },
          updatedAt: base.recordedAt,
        });
        if (canonical.superseded?.recordId) {
          await this.recordTombstone({
            id: `tombstone:${canonical.superseded.recordId}`,
            state: "SUPERSEDED",
            lifecycleState: "SUPERSEDED",
            sourceCollection: "canonical",
            recordId: canonical.superseded.recordId,
            replacedBy: canonical.canonical?.recordId ?? canonical.canonical?.id ?? strategy.id,
            lineageId,
            signature: `superseded:${canonical.superseded.recordId}`,
            dontRepeat: false,
            recordIds: [canonical.superseded.recordId],
            count: 1,
            firstSeen: base.recordedAt,
            lastSeen: base.recordedAt,
          });
        }
        void promotion;
        break;
      }
      default:
        throw new ValidationError("Unknown Evolution execution event type", { eventType: event.eventType });
    }
    await this.#markBridgeApplied(event);
    return { applied: true, duplicate: false, eventId: event.eventId, eventType: event.eventType, stats: this.stats() };
  }

  async replayExecutionEvents({ filePath = this.eventBridgePath } = {}) {
    if (!filePath) return { status: "disabled", applied: 0, duplicates: 0 };
    let raw;
    try { raw = await readFile(filePath, "utf8"); } catch (error) {
      if (error?.code === "ENOENT") return { status: "empty", applied: 0, duplicates: 0, filePath };
      throw error;
    }
    let applied = 0;
    let duplicates = 0;
    for (const [index, line] of raw.split("\n").entries()) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { throw new ValidationError("Evolution execution event JSON is invalid", { line: index + 1, reason: "malformed-json" }); }
      const result = await this.applyExecutionEvent(event);
      if (result.duplicate) duplicates += 1;
      else if (result.applied) applied += 1;
    }
    return { status: "replayed", applied, duplicates, filePath };
  }

  /** Remove provisional promotion records after a failed cross-boundary commit. */
  async compensatePromotion({ promotionId = null, experimentId = null } = {}) {
    this.#assertMutation("evolution.memory.compensate");
    return this.#enqueueMutation(async () => {
      await this.load();
      const matches = (entry) => (promotionId && (entry.id === promotionId || entry.promotionId === promotionId)) || (experimentId && (entry.experimentId === experimentId || entry.sourceExperimentId === experimentId || entry.experiment?.id === experimentId));
      for (const collection of ["promotions", "strategies"]) this.#data[collection] = this.#data[collection].filter((entry) => !matches(entry));
      this.#data.learnings = this.#data.learnings.filter((entry) => !matches(entry) && entry.id !== (experimentId ? "learning:" + experimentId : "__none__"));
      const recovery = { reason: "promotion-compensated", promotionId, experimentId, restored: true };
      const affected = this.history("knowledge").filter((entry) => [...(entry?.sourceRefs ?? []), ...(entry?.relationRefs ?? [])].some((ref) => {
        const value = String(ref);
        return (promotionId && value.includes(String(promotionId))) || (experimentId && value.includes(String(experimentId)));
      }));
      for (const entry of affected) await this.#upsertKnowledgeUnlocked({
        ...entry,
        knowledgeKey: entry.knowledgeKey,
        eventId: "compensation:" + String(promotionId ?? experimentId ?? entry.knowledgeKey),
        correction: true,
        recovery,
      }, { sourceCollection: "recovery" });
      await this.#save();
      return { removed: true, promotionId, experimentId, affectedKnowledge: affected.length };
    });
  }

  /** Persist why a change worked, not only the event timeline. */
  recordLearning(value) {
    return this.#append("learnings", {
      problem: value?.problem ?? null,
      hypothesis: value?.hypothesis ?? null,
      change: safeRecord(value?.change ?? {}),
      experiment: safeRecord(value?.experiment ?? {}),
      metrics: safeRecord(value?.metrics ?? {}),
      decision: value?.decision ?? null,
      finalResult: safeRecord(value?.finalResult ?? {}),
      ...value,
    });
  }

  /** Store only a successful, declarative strategy reference; never persist executable hooks. */
  recordStrategyMutation(value = {}) {
    return this.#append("strategyMutations", {
      id: value.id ?? id("strategy-mutation"),
      parentStrategyId: value.parentStrategyId ?? value.parentId ?? null,
      parentStrategy: safeRecord(value.parentStrategy ?? {}),
      mutation: safeRecord(value.mutation ?? {}),
      candidateStrategy: safeRecord(value.candidateStrategy ?? value.candidate ?? {}),
      result: value.result ?? "candidate_generated",
      decision: value.decision ?? null,
      experimentId: value.experimentId ?? null,
      generationId: value.generationId ?? null,
      metrics: safeRecord(value.metrics ?? {}),
      fitness: value.fitness ?? null,
      recordedAt: value.recordedAt ?? timestamp(this.clock),
      ...value,
    });
  }

  recordStrategy(value = {}) {
    const definition = value.definition ?? (value.component && typeof value.component === "object" ? value.component : null) ?? value.manifest ?? {};
    const manifest = value.manifest ?? ((definition.id || definition.name) ? componentManifestFor(definition) : {});
    return this.#append("strategies", {
      id: value.id ?? id("strategy"),
      status: value.status ?? "promoted",
      decision: value.decision ?? "promote",
      problem: value.problem ?? null,
      hypothesis: value.hypothesis ?? null,
      strategy: value.strategy ?? value.name ?? value.strategyKey ?? null,
      strategyKey: value.strategyKey ?? value.id ?? null,
      strategyKeyGenerated: value.strategyKey === undefined && value.strategy === undefined && value.name === undefined,
      context: safeRecord(value.context ?? value.applicableConditions ?? {}),
      applicableConditions: safeRecord(value.applicableConditions ?? value.context ?? {}),
      failureConditions: safeRecord(value.failureConditions ?? {}),
      successCount: Number(value.successCount ?? (value.success === true ? 1 : 0)),
      failureCount: Number(value.failureCount ?? (value.success === false ? 1 : 0)),
      successRate: value.successRate ?? (value.success === true ? 1 : value.success === false ? 0 : null),
      // Explicit passthrough of caller-supplied retention facts. These never
      // feed decision math; they make canonical/supersede bookkeeping possible
      // without re-deriving them from opaque evidence blobs.
      ...(value.fitnessScore === undefined && value.fitness === undefined ? {} : { fitnessScore: Number(value.fitnessScore ?? value.fitness ?? 0) }),
      ...(value.stabilityVerified === undefined ? {} : { stabilityVerified: value.stabilityVerified === true }),
      ...(value.regressionPassed === undefined ? {} : { regressionPassed: value.regressionPassed === true }),
      ...(value.validationRuns === undefined ? {} : { validationRuns: Number(value.validationRuns) || 0 }),
      ...(value.lineageId === undefined && value.sourceGenerationId === undefined ? {} : { lineageId: value.lineageId === undefined ? null : String(value.lineageId) }),
      change: safeRecord(value.change ?? {}),
      component: safeRecord(manifest),
      manifest: safeRecord(manifest),
      resolverKey: value.resolverKey ?? manifest.resolverKey ?? null,
      expectedImprovement: safeRecord(value.expectedImprovement ?? {}),
      metrics: safeRecord(value.metrics ?? {}),
      confidence: strategyConfidence(value),
      outcomeConfidence: strategyConfidence(value),
      sourceExperimentId: value.sourceExperimentId ?? value.experiment?.id ?? null,
      sourceGenerationId: value.sourceGenerationId ?? value.generationId ?? null,
      success: value.success ?? null,
      recordedAt: value.recordedAt ?? timestamp(this.clock),
      evidence: safeRecord(value.evidence ?? {}),
      issueType: value.issueType ?? value.problemType ?? null,
      rootCause: value.rootCause ?? value.rootCauseHypothesis ?? null,
      failureMode: value.failureMode ?? value.failurePattern ?? null,
      semanticFact: value.semanticFact ?? null,
      regression: value.regression === true,
      correction: value.correction === true || value.substantiveCorrection === true,
      contradicts: value.contradicts === true || value.contradicted === true,
      forceRecord: value.forceRecord === true,
      irreplaceableEvidence: value.irreplaceableEvidence === true || value.criticalEvidence === true,
      eventId: value.eventId ?? value.bridgeEventId ?? null,
    });
  }

  async recordFailure(value) {
    return this.#append("experiments", { ...value, status: value.status ?? "failed" });
  }

  /** Durable success/failure attribution so later sessions avoid repeating failures. */
  async recordOutcome(value = {}) {
    const status = value.status === "success" ? "success" : "failure";
    const signature = value.signature ?? value.failureFingerprint ?? null;
    const existing = signature
      ? this.#data.outcomes.find((entry) => String(entry.signature ?? entry.failureFingerprint ?? "") === String(signature) && (entry.status === status || status === "failure"))
      : null;
    return this.#append("outcomes", {
      ...value,
      ...(existing ? { id: existing.id, count: Number(existing.count ?? 1) + 1, firstSeen: existing.firstSeen ?? existing.recordedAt ?? null } : {}),
      ...(signature ? { signature, failureFingerprint: value.failureFingerprint ?? signature, problemFingerprint: value.problemFingerprint ?? problemFingerprint(value) } : {}),
      lastSeen: timestamp(this.clock),
      status,
      dontRepeat: status === "success" ? false : value.dontRepeat !== false,
      metricsSummary: safeRecord(value.metricsSummary ?? value.metrics ?? {}),
    });
  }

  findBlockingOutcomes(signature) {
    const needle = String(signature ?? "").trim().toLowerCase();
    if (!needle) return [];
    const outcomes = this.history("outcomes").filter((entry) => (
      entry.status === "failure"
      && entry.dontRepeat !== false
      && String(entry.signature ?? "").trim().toLowerCase() === needle
    ));
    const tombstones = this.history("tombstones").filter((entry) => (
      entry.dontRepeat !== false
      && String(entry.signature ?? "").trim().toLowerCase() === needle
    ));
    return [...outcomes, ...tombstones].map(clone);
  }

  async setAutonomousState(value = {}) {
    this.#assertMutation("evolution.memory.autonomous");
    await this.load();
    this.#data.autonomous = compactAutonomousState({
      ...this.#data.autonomous,
      ...safeRecord(value),
    });
    await this.#save();
    return clone(this.#data.autonomous);
  }

  canonicalSnapshot() { return this.#data.canonical.map(clone); }

  #canonicalKey(entry = {}) {
    return semanticCapability(entry.sourceCollection ?? "canonical", entry) + "::" + String(entry.lineageId ?? "");
  }

  /** Mark a winner canonical only when the caller supplies real stability evidence. */
  async recordCanonical(value = {}) {
    this.#assertMutation("evolution.memory.canonical");
    return this.#enqueueMutation(async () => {
      await this.#ensureLoaded();
      const evidence = safeRecord(value.evidence ?? {});
      const candidateEvidence = value.record && typeof value.record === "object" ? value.record : value.strategy && typeof value.strategy === "object" ? value.strategy : value;
      if (!stableCanonicalEvidence({ ...candidateEvidence, ...value, evidence })) {
        throw new ValidationError("Canonical memory requires verified stability evidence");
      }
      const source = value.record && typeof value.record === "object" ? value.record : value.strategy && typeof value.strategy === "object" ? value.strategy : value;
      const capability = String(value.capabilityId ?? value.capability ?? semanticCapability(value.sourceCollection ?? "strategies", source));
      const lineageId = value.lineageId ?? source.lineageId ?? null;
      const key = capability + "::" + String(lineageId ?? "");
      const fitnessScore = Number(value.fitnessScore ?? source.fitnessScore ?? source.fitness ?? 0);
      const currentIndex = this.#data.canonical.findIndex((entry) => this.#canonicalKey(entry) === key);
      const current = currentIndex >= 0 ? this.#data.canonical[currentIndex] : null;
      if (current && Number(current.fitnessScore ?? 0) > fitnessScore) return { accepted: false, reason: "fitness_not_better", current: clone(current) };
      const next = safeRecord({
        id: value.id ?? "canonical:" + hashText(key + ":" + String(source.id ?? value.recordId ?? "")),
        state: "CANONICAL",
        lifecycleState: "CANONICAL",
        capability,
        lineageId,
        sourceCollection: value.sourceCollection ?? (value.strategy ? "strategies" : "lineage"),
        recordId: value.recordId ?? source.id ?? null,
        strategyId: value.strategyId ?? source.strategyId ?? source.id ?? null,
        generationId: value.generationId ?? source.generationId ?? null,
        version: value.version ?? source.version ?? null,
        promotionId: value.promotionId ?? source.promotionId ?? null,
        experimentId: value.experimentId ?? source.experimentId ?? null,
        fitnessScore: Number.isFinite(fitnessScore) ? fitnessScore : 0,
        implementation: safeRecord(value.implementation ?? source.manifest ?? source.component ?? source.strategy ?? {}),
        evidence,
        supersedes: current?.recordId ?? null,
        updatedAt: value.updatedAt ?? timestamp(this.clock),
      });
      if (currentIndex >= 0) this.#data.canonical[currentIndex] = next;
      else this.#data.canonical.push(next);
      await this.#upsertKnowledgeUnlocked({
        ...source,
        ...value,
        knowledgeKey: source.knowledgeKey ?? value.knowledgeKey ?? null,
        strategy: source.strategy ?? source.strategyKey ?? source.manifest ?? source.component ?? value.strategy ?? null,
        issueType: value.issueType ?? value.problemType ?? source.issueType ?? "strategy",
        capabilityId: capability,
        lineageId,
        eventId: value.eventId ?? value.bridgeEventId ?? value.recordId ?? source.id ?? null,
        status: "canonical",
        fitnessScore,
        recordedAt: next.updatedAt,
      }, { sourceCollection: "canonical" });
      await this.#save();
      return { accepted: true, canonical: clone(next), superseded: current ? clone(current) : null };
    });
  }

  /**
   * Build the knowledge/retention plan for one snapshot of the histories.
   *
   * `histories` is the plan's own row view (see `#historyPlanRows()`): live hot
   * rows are already copies, freshly parsed cold rows have no other owner, and a
   * row the archive read cache retains is copied by `materializeRow` before it
   * can reach the output. `records` is handed to the caller, which takes
   * ownership, and nothing reads `histories` after this returns. The accumulator
   * merge is the only step that produces new objects.
   *
   * Every source row is normalized exactly once, in the accumulation pass below,
   * and that pass also answers the only other question anything asks about a
   * source row: whether it is knowledge-bearing at all. A row whose normalized
   * event is falsy is recorded in `retainedEntries` here, and a knowledge-bearing
   * row is recorded there by the consolidation loop when it is kept, so
   * `retainedEntries` classifies every row of every source collection. The
   * classification loop in `#retentionPlan()` visits exactly those rows - it
   * skips `knowledge`, which is not a source collection - and asks exactly that
   * question, so it reads this set instead of normalizing the row a second time.
   * An earlier revision memoized each normalized event for it, which retained one
   * map entry per source row, plus a collection-keyed two-level key that had to
   * special-case non-object rows, to answer a question this pass had already
   * answered.
   *
   * The clock read is not folded away: every pass still evaluates
   * `timestamp(this.clock)` once per row, in the order the pre-optimization plan
   * did, so a clock that advances between reads derives the same knowledge record
   * timestamps as before. Only the folded sweep's own read disappears; what that
   * does to the write-time stamps written later in the same transaction is stated
   * and pinned in `docs/performance/retention-plan-cost.md`.
   */
  #knowledgeRetentionPlan(histories, references = new Set(), materializeRow = null) {
    const retainedEntries = new Map(this.#collections().map((collection) => [collection, new Set()]));
    const knowledgeByKey = new Map();
    const coveredRefs = new Set();
    for (const entry of histories.knowledge ?? []) {
      const key = entry?.knowledgeKey ?? canonicalKnowledgeKey(entry, { sourceCollection: "knowledge", now: timestamp(this.clock) });
      if (!key) continue;
      // A cache-window seed is read as the JSON value it is, but once it is the
      // plan's output the cache must not share it: `materializeRow` copies that
      // one case. A dry run passes null and keeps the read-only view.
      knowledgeByKey.set(key, materializeRow ? materializeRow(entry) : entry);
      for (const ref of entry?.sourceRefs ?? []) coveredRefs.add(String(ref));
    }
    const sourceGroups = new Map();
    const sourceCollections = this.#collections().filter((collection) => collection !== "knowledge" && collection !== "tombstones");
    for (const collection of sourceCollections) {
      for (const entry of histories[collection] ?? []) {
        const event = normalizeKnowledgeEvent(entry, { sourceCollection: collection, now: timestamp(this.clock) });
        // A row with no knowledge identity at all is not grouped and stays
        // retained; the sweep that used to collect these rows second-hand is
        // folded into this pass, since it visited exactly the same rows.
        if (!event) { retainedEntries.get(collection)?.add(entry); continue; }
        const key = event.knowledgeKey;
        const sourceRef = sourceEventReference(collection, entry);
        const existing = knowledgeByKey.get(key);
        // A source row already referenced by the accumulator has been counted;
        // replaying it during compaction would turn restart into false growth.
        if (!(existing && (!existing.sourceRefs?.length || (sourceRef && coveredRefs.has(sourceRef))))) {
          knowledgeByKey.set(key, mergeKnowledgeEntry(existing, event, { now: this.clock }));
        }
        if (!sourceGroups.has(key)) sourceGroups.set(key, []);
        sourceGroups.get(key).push({ collection, entry, event });
      }
    }
    let consolidated = 0;
    for (const group of sourceGroups.values()) {
      const byCollection = new Map();
      for (const item of group) {
        if (!byCollection.has(item.collection)) byCollection.set(item.collection, []);
        byCollection.get(item.collection).push(item);
      }
      for (const [collection, items] of byCollection) {
        const ordered = [...items].sort((left, right) => String(left.event.occurredAt).localeCompare(String(right.event.occurredAt)));
        let kept = 0;
        for (const item of ordered) {
          const idValue = item.entry?.id === undefined || item.entry?.id === null ? null : String(item.entry.id);
          const referenced = idValue !== null && references.has(idValue);
          const critical = referenced || isKnowledgeCritical(item.event, { collection });
          const limit = collection === "cycles" ? Number.POSITIVE_INFINITY : sourceRetentionLimit(item.event, { collection });
          if (critical || kept < limit) {
            retainedEntries.get(collection)?.add(item.entry);
            if (!critical) kept += 1;
          } else consolidated += 1;
        }
      }
    }
    return { knowledge: [...knowledgeByKey.values()], retainedEntries, consolidated };
  }

  /**
   * Build the retention plan for one snapshot of the histories.
   *
   * `materialize` is false only for `compact({ dryRun: true })`: that caller
   * returns the report and discards the plan, so the output arrays and the
   * copies inside them are not built. Every decision, every clock read and
   * every input row is still evaluated in the same order, so the report is the
   * one a materialised plan would have produced. Every other caller (the write
   * path of `compact()` and `finalizeKnowledge()`) keeps the complete
   * `records`, `canonical` and `tombstones` output.
   */
  #retentionPlan({ materialize = true } = {}) {
    // Housekeeping: ensure hot pools are clean before retention/compaction (pure, zero LLM)
    try { this.#performHousekeeping(); } catch {}
    const collections = this.#collections().filter((collection) => collection !== "tombstones");
    // `histories` is this plan's own row view: hot rows are copies (decisions
    // keep `history()`'s clone shape), freshly parsed cold rows and archive-cache
    // window rows are read as they are. A cache row is copied only where the
    // plan would hand it out, so neither the store nor the cache ever shares a
    // row with the output. See `#historyPlanRows()`.
    const planRows = Object.fromEntries(collections.map((collection) => [collection, this.#historyPlanRows(collection)]));
    const histories = Object.fromEntries(collections.map((collection) => [collection, planRows[collection].rows]));
    // A cache-window row is JSON.parse output, so every decision may read it;
    // copying it here is only about who owns the row the plan returns.
    const materializeRow = (plan, row) => plan && row && typeof row === "object" && plan.windowRows.has(row) ? clone(row) : row;
    const materializeKnowledgeRow = materialize ? (row) => materializeRow(planRows.knowledge, row) : null;
    const unresolvedReferences = new Set();
    const references = new Set();
    const latestLineage = new Map();
    for (const collection of collections) {
      for (const entry of histories[collection]) {
        // A plain observed cycle is a transport envelope for raw observations,
        // not durable knowledge by itself. Ignore those payload references while
        // planning retention so the observations can be aggregated/compacted.
        // Preserve references from meaningful cycles (proposal/experiment/
        // validation/promotion) because those remain addressable evidence.
        const referenceSource = collection === "knowledge"
          ? { ...entry, sourceRefs: undefined, eventIds: undefined, recentEvidence: undefined }
          : collection === "cycles" && isConsolidatableCycle(entry)
            ? { ...entry, observations: undefined, diagnoses: undefined, gaps: undefined }
            : entry;
        const ids = referencedIds([referenceSource]);
        if (entry?.id !== undefined) ids.delete(String(entry.id));
        for (const idValue of ids) references.add(String(idValue));
        if (isActiveExperiment(entry)) for (const idValue of ids) unresolvedReferences.add(String(idValue));
        if (collection === "lineage" && entry?.lineageId) {
          const previous = latestLineage.get(String(entry.lineageId));
          const generation = Number(entry.generation ?? 0);
          if (!previous || generation >= Number(previous.entry.generation ?? 0)) latestLineage.set(String(entry.lineageId), { entry, id: String(entry.id ?? "") });
        }
      }
    }

    const canonicalByKey = new Map();
    for (const entry of this.#data.canonical) canonicalByKey.set(this.#canonicalKey(entry), materialize ? clone(entry) : entry);
    // The retirement decision below asks whether each record is referenced by a
    // canonical entry. Building the id set once keeps that a lookup per record
    // instead of a full scan of the canonical table per record; the stored
    // table does not change while a plan is built.
    const canonicalRecordIds = new Set(this.#data.canonical.map((canonical) => String(canonical.recordId ?? "")));
    const retiredByCanonical = new Map();
    for (const collection of collections) {
      for (const entry of histories[collection]) {
        if (!["strategies", "lineage", "promotions"].includes(collection) || !stableCanonicalEvidence(entry)) continue;
        const candidate = safeRecord({
          id: "canonical:" + hashText(semanticCapability(collection, entry) + "::" + String(entry.lineageId ?? "") + ":" + String(entry.id ?? "")),
          state: "CANONICAL",
          lifecycleState: "CANONICAL",
          capability: semanticCapability(collection, entry),
          lineageId: entry.lineageId ?? null,
          sourceCollection: collection,
          recordId: entry.id ?? null,
          strategyId: entry.strategyId ?? (collection === "strategies" ? entry.id : null),
          generationId: entry.generationId ?? null,
          version: entry.version ?? null,
          promotionId: entry.promotionId ?? entry.id ?? null,
          experimentId: entry.experimentId ?? entry.sourceExperimentId ?? null,
          fitnessScore: Number(entry.fitnessScore ?? entry.fitness ?? 0),
          implementation: safeRecord(entry.manifest ?? entry.component ?? entry.strategy ?? {}),
          evidence: safeRecord(entry.evidence ?? entry.stability ?? {}),
          supersedes: null,
          updatedAt: entry.recordedAt ?? entry.promotedAt ?? timestamp(this.clock),
        });
        const key = this.#canonicalKey(candidate);
        const current = canonicalByKey.get(key);
        if (!current || Number(candidate.fitnessScore) > Number(current.fitnessScore ?? 0)) {
          candidate.supersedes = current?.recordId ?? null;
          if (current?.recordId && current.recordId !== candidate.recordId) retiredByCanonical.set(String(current.recordId), candidate.id);
          canonicalByKey.set(key, candidate);
        }
      }
    }

    // The plan's own tombstone table, built in both forms. A dry run reports the
    // merged size and keeps the merged rows it never returns; a write path hands
    // the values to `#data`. Both run the same seed and the same merge expression
    // in the same order, so a malformed persisted `recordIds` aborts a dry run
    // exactly where it aborts a real compaction - a report must not claim an
    // execution the write path would refuse - and `tombstoneFor()`'s
    // id-generating helpers keep their call sequence.
    const tombstones = new Map();
    const tombstonePlan = this.#historyPlanRows("tombstones");
    for (const entry of tombstonePlan.rows) {
      if (!entry?.id) continue;
      tombstones.set(String(entry.id), materialize ? materializeRow(tombstonePlan, entry) : entry);
    }
    const retireRecord = (collection, entry, { reason, replacedBy = null } = {}) => {
      const tombstone = tombstoneFor(collection, entry, { reason, replacedBy });
      const previous = tombstones.get(String(tombstone.id));
      if (!previous) { tombstones.set(String(tombstone.id), tombstone); return; }
      const ids = [...new Set([...(previous.recordIds ?? []), ...(tombstone.recordIds ?? [])])].slice(-16);
      tombstones.set(String(tombstone.id), {
        ...previous,
        ...tombstone,
        count: Number(previous.count ?? 0) + Number(tombstone.count ?? 1),
        firstSeen: previous.firstSeen ?? tombstone.firstSeen ?? null,
        lastSeen: tombstone.lastSeen ?? previous.lastSeen ?? null,
        recordIds: ids,
      });
    };

    // Build repeated-observation groups once. Low-value component observations
    // are eligible even when embedded in a cycle: the cycle keeps its bounded
    // decision context while the standalone raw payload is folded away.
    // Diagnostic/error observations remain individually addressable.
    const observationGroups = new Map();
    for (const entry of histories.observations ?? []) {
      // Consolidated singleton records can still be folded into a repeated
      // aggregate. Already-aggregated records are the fixed point and are
      // intentionally skipped on subsequent maintenance runs.
      if (entry?.retention === "AGGREGATED" || !isConsolidatableObservation("observations", entry, references)) continue;
      const key = observationAggregationKey(entry);
      if (!observationGroups.has(key)) observationGroups.set(key, []);
      observationGroups.get(key).push(entry);
    }
    const observationGroupIds = new Set();

    const knowledgePlan = this.#knowledgeRetentionPlan(histories, references, materializeKnowledgeRow);
    const records = materialize ? {} : null;
    const report = { before: {}, after: {}, retired: 0, consolidated: 0, aggregatedObservations: 0, tombstones: 0, retainedCanonical: canonicalByKey.size, knowledgeBefore: histories.knowledge?.length ?? 0, knowledgeAfter: knowledgePlan.knowledge.length, canonicalKnowledge: knowledgePlan.knowledge.length };
    for (const collection of collections) {
      if (collection === "knowledge") {
        // The plan's knowledge rows are already copies it owns (see
        // `#knowledgeRetentionPlan()`); the caller consumes this array and
        // nothing else holds it, so no second copy is made here.
        if (records) records[collection] = knowledgePlan.knowledge;
        report.before[collection] = histories[collection].length;
        report.after[collection] = knowledgePlan.knowledge.length;
        continue;
      }
      const retained = records ? [] : null;
      let retainedCount = 0;
      report.before[collection] = histories[collection].length;
      for (const entry of histories[collection]) {
        const recordId = entry?.id === undefined || entry?.id === null ? null : String(entry.id);
        // `retainedEntries` is `#knowledgeRetentionPlan()`'s own classification of
        // this row: it holds every row whose normalized event was falsy and every
        // knowledge-bearing row the consolidation loop kept, and this loop visits
        // exactly the source collections that pass walked. A row in neither set is
        // knowledge-bearing and was not kept, so it is retired or consolidated.
        //
        // The clock read below is deliberate and its value is unused. The
        // pre-change plan normalized this row in this loop and consumed one clock
        // value doing it; that normalization is gone, and this read keeps the
        // plan's clock-call sequence otherwise unchanged, so the only read that
        // disappears is the folded sweep's - one per source row, and no more.
        // Dropping this one as well would move the archive index written later in
        // this transaction, and the clock-derived stamps of a later plan sharing
        // this clock, by a second read per row (see the clock contract in
        // `docs/performance/retention-plan-cost.md`).
        timestamp(this.clock);
        if (!knowledgePlan.retainedEntries.get(collection)?.has(entry)) {
          const replacedBy = recordId ? retiredByCanonical.get(recordId) ?? null : null;
          const lineageLatest = entry?.lineageId && latestLineage.get(String(entry.lineageId))?.id === recordId;
          const retireDuplicate = recordId
            && (isTerminalRetirement(entry) || replacedBy)
            && !RETAINED_JOURNAL_COLLECTIONS.has(collection)
            && !canonicalRecordIds.has(recordId)
            && !unresolvedReferences.has(recordId)
            && !references.has(recordId)
            && !lineageLatest;
          if (retireDuplicate) {
            retireRecord(collection, entry, { reason: replacedBy ? "superseded" : lifecycleState(entry).toLowerCase(), replacedBy });
            report.retired += 1;
          } else report.consolidated += 1;
          continue;
        }
        if (collection === "observations" && isConsolidatableObservation(collection, entry, references)) {
          const group = observationGroups.get(observationAggregationKey(entry)) ?? [entry];
          if (group.length > 1) {
            const groupKey = observationAggregationKey(entry);
            if (observationGroupIds.has(groupKey)) continue;
            observationGroupIds.add(groupKey);
            // The aggregate is built in both forms so its id generation and any
            // rejection path stay in the dry run's sequence; a dry run only
            // discards the row instead of keeping it.
            const aggregate = compactObservationAggregate(group);
            if (retained) retained.push(aggregate); else retainedCount += 1;
            report.consolidated += group.length;
            report.aggregatedObservations += 1;
            continue;
          }
        }
        if (collection === "cycles" && isConsolidatableCycle(entry) && !entry[MEMORY_CONSOLIDATED]) {
          const compactedCycle = compactCycleRecord(entry);
          if (retained) retained.push(compactedCycle); else retainedCount += 1;
          report.consolidated += 1;
          continue;
        }
        if (isConsolidatableObservation(collection, entry, references) && !entry[MEMORY_CONSOLIDATED]) {
          const compactedObservation = compactObservationRecord(entry);
          if (retained) retained.push(compactedObservation); else retainedCount += 1;
          report.consolidated += 1;
          continue;
        }
        const lineageLatest = entry?.lineageId && latestLineage.get(String(entry.lineageId))?.id === recordId;
        const replacedBy = recordId ? retiredByCanonical.get(recordId) ?? null : null;
        const canRetire = recordId
          && (isTerminalRetirement(entry) || replacedBy)
          && !RETAINED_JOURNAL_COLLECTIONS.has(collection)
          && !canonicalRecordIds.has(recordId)
          && !unresolvedReferences.has(recordId)
          && !references.has(recordId)
          && !lineageLatest;
        if (canRetire) {
          retireRecord(collection, entry, { reason: replacedBy ? "superseded" : lifecycleState(entry).toLowerCase(), replacedBy });
          report.retired += 1;
          continue;
        }
        if (retained) retained.push(materializeRow(planRows[collection], entry)); else retainedCount += 1;
      }
      if (records) { records[collection] = retained; report.after[collection] = retained.length; }
      else report.after[collection] = retainedCount;
    }
    if (records) records.tombstones = [...tombstones.values()];
    report.tombstones = tombstones.size;
    report.canonical = canonicalByKey.size;
    return { collections, records, canonical: records ? [...canonicalByKey.values()] : null, report };
  }

  #archiveBytes() {
    if (!this.archiveFile) return 0;
    return this.#collections().reduce((sum, collection) => sum + this.#archiveFiles(collection).reduce((total, file) => {
      try { return total + statSync(file).size; } catch { return total; }
    }, 0), 0);
  }

  async #restoreArchiveIndex(originalIndexBytes, originalIndexExisted) {
    if (this.archiveIndexFile) {
      if (originalIndexExisted) {
        const temporary = `${this.archiveIndexFile}.${randomUUID()}.rollback.tmp`;
        try {
          await writeFile(temporary, originalIndexBytes, { mode: 0o600 });
          await rename(temporary, this.archiveIndexFile);
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => {});
          throw error;
        }
      } else {
        await rm(this.archiveIndexFile, { force: true });
      }
    }
    this.archiveIndexEntries.clear();
    this.archiveIndexReady = false;
    const indexLoaded = await this.#loadArchiveIndex();
    if (originalIndexExisted && !indexLoaded) {
      const error = new Error("E_ARCHIVE_INDEX_RESTORE_FAILED: the original archive index could not be reloaded after rollback");
      error.code = "E_ARCHIVE_INDEX_RESTORE_FAILED";
      throw error;
    }
  }

  async #rewriteArchives(plan) {
    const integrity = this.archiveIndexFile ? inspectArchiveIntegrity({
      stateFile: this.stateStore.filePath,
      indexFile: this.archiveIndexFile,
    }) : null;
    this.#assertArchiveIndexClassifiable(integrity);
    const unsafe = integrity?.findings.filter((finding) => [
      "archive-invalid-line", "archive-torn-tail", "archive-unusable-line", "archive-file-unreadable", "archive-segment-directory-unreadable",
      "archive-sealed-size-mismatch", "archive-sealed-digest-mismatch", "archive-index-target-missing", "archive-loss-evidence",
    ].includes(finding.code)) ?? [];
    if (unsafe.length) {
      const error = new Error(`E_ARCHIVE_REWRITE_UNSAFE: refusing to replace archives with unreadable evidence (${unsafe.map((finding) => `${finding.collection ?? "?"}/${finding.file ?? finding.path ?? "?"}:${finding.code}`).join(", ")})`);
      error.code = "E_ARCHIVE_REWRITE_UNSAFE";
      throw error;
    }
    if ((integrity?.transitions.kind ?? null) !== null) {
      const error = new Error("E_ARCHIVE_TRANSITION_INCOMPLETE: refusing to replace archives during a pending install or compaction transition");
      error.code = "E_ARCHIVE_TRANSITION_INCOMPLETE";
      throw error;
    }
    let originalIndexBytes = null;
    let originalIndexExisted = false;
    if (this.archiveIndexFile) {
      try {
        originalIndexBytes = await readFile(this.archiveIndexFile);
        originalIndexExisted = true;
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    const token = randomUUID();
    const staged = [];
    const applied = [];
    const exists = async (file) => { try { await stat(file); return true; } catch { return false; } };
    try {
      for (const collection of this.#collections()) {
        if (!this.archiveFile) break;
        const path = this.#archivePath(collection);
        const directory = this.#archiveSegmentDirectory(collection);
        const hasPath = await exists(path);
        const hasDirectory = await exists(directory);
        const limit = this.#hotLimit(collection);
        const cold = plan.records[collection].slice(0, -limit);
        if (!cold.length && !hasPath && !hasDirectory) {
          const metadata = { ...(this.#data.coldArchives ?? {}) };
          delete metadata[collection];
          this.#data.coldArchives = metadata;
          continue;
        }
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const temporary = path + ".compact-" + token + ".tmp";
        const temporaryDirectory = directory + ".compact-" + token + ".tmp";
        await rm(temporaryDirectory, { recursive: true, force: true });
        await mkdir(temporaryDirectory, { recursive: true, mode: 0o700 });
        await writeFile(temporary, "", { mode: 0o600 });
        let activeBytes = 0;
        let nextSegment = 1;
        let pendingLines = [];
        for (const original of cold) {
          const line = boundedArchiveEntry(collection, original, this.absoluteMaxSegmentBytes).raw;
          const lineBytes = Buffer.byteLength(line) + 1;
          if (activeBytes > 0 && activeBytes + lineBytes > this.archiveMaxBytes) {
            if (pendingLines.length) {
              await writeFile(temporary, pendingLines.join(""), { mode: 0o600 });
              pendingLines = [];
            }
            await rename(temporary, join(temporaryDirectory, "segment-" + String(nextSegment).padStart(12, "0") + ".jsonl"));
            nextSegment += 1;
            await writeFile(temporary, "", { mode: 0o600 });
            activeBytes = 0;
          }
          pendingLines.push(line + "\n");
          activeBytes += lineBytes;
          if (activeBytes >= this.archiveMaxBytes) {
            await writeFile(temporary, pendingLines.join(""), { mode: 0o600 });
            pendingLines = [];
            await rename(temporary, join(temporaryDirectory, "segment-" + String(nextSegment).padStart(12, "0") + ".jsonl"));
            nextSegment += 1;
            await writeFile(temporary, "", { mode: 0o600 });
            activeBytes = 0;
          }
        }
        if (pendingLines.length) await writeFile(temporary, pendingLines.join(""), { mode: 0o600 });
        // Readback validation happens after the staged layout is installed;
        // the active tail is always present, including an empty one.
        staged.push({ collection, path, directory, temporary, temporaryDirectory, hasPath, hasDirectory, backup: path + ".compact-" + token + ".bak", directoryBackup: directory + ".compact-" + token + ".bak" });
      }
      for (const item of staged) {
        // Each completed rename is recorded, because the cleanup has to undo
        // exactly the steps this call performed: a collection whose original was
        // never moved and whose archive file was never installed must be left
        // byte-identical, and a *new* segment directory this call installed must
        // be removed again even though it has no backup to restore.
        if (item.hasPath) { await rename(item.path, item.backup); item.pathMoved = true; }
        if (item.hasDirectory) { await rename(item.directory, item.directoryBackup); item.directoryMoved = true; }
        await rename(item.temporaryDirectory, item.directory);
        item.directoryInstalled = true;
        await rename(item.temporary, item.path);
        item.pathInstalled = true;
        // The segment directory was replaced wholesale: any listing held for this
        // collection describes the directory that just moved out of the way.
        this.archiveListings.delete(item.collection);
        applied.push(item);
      }
      for (const item of staged) {
        const cold = plan.records[item.collection].slice(0, -this.#hotLimit(item.collection));
        const archived = this.#readArchiveSync(item.collection);
        if (archived.length !== cold.length || archived.some((entry, index) => this.#archiveKey(entry) !== this.#archiveKey(cold[index]))) throw new Error("compacted archive readback validation failed");
        if (cold.length) this.#setArchiveMetadata(item.collection, this.archiveKnown.get(item.collection) ?? new Set(), this.archiveTombstones.get(item.collection) ?? new Set());
        else {
          const metadata = { ...(this.#data.coldArchives ?? {}) };
          delete metadata[item.collection];
          this.#data.coldArchives = metadata;
        }
      }
      this.archiveIndexReady = false;
      await this.#writeArchiveIndex();
      return {
        commit: async () => {
          for (const item of applied) {
            await rm(item.backup, { force: true }).catch(() => {});
            await rm(item.directoryBackup, { recursive: true, force: true }).catch(() => {});
          }
        },
        rollback: async () => {
          for (const item of [...applied].reverse()) {
            await rm(item.path, { force: true }).catch(() => {});
            await rm(item.directory, { recursive: true, force: true }).catch(() => {});
            if (item.hasPath) await rename(item.backup, item.path).catch(() => {});
            if (item.hasDirectory) await rename(item.directoryBackup, item.directory).catch(() => {});
          }
          await this.#restoreArchiveIndex(originalIndexBytes, originalIndexExisted);
        },
      };
    } catch (error) {
      for (const item of staged) {
        await rm(item.temporary, { force: true }).catch(() => {});
        await rm(item.temporaryDirectory, { recursive: true, force: true }).catch(() => {});
      }
      // Undo exactly the steps this call completed, including an item whose
      // rename failed before it could be added to `applied`; otherwise a crash
      // between moving the old path and installing the new layout could strand
      // the backup. Two directions per item: the new archive file and the new
      // segment directory this call installed are removed first, then the
      // originals that were actually moved aside are restored. An item this call
      // never touched has neither flag, so it keeps its bytes - the pre-fix loop
      // deleted the path of every staged item, which destroyed the archives of the
      // collections the transaction had not reached yet.
      const restoreFailures = [];
      for (const item of [...staged].reverse()) {
        if (item.pathInstalled) {
          await rm(item.path, { force: true }).catch((restoreError) => { restoreFailures.push({ path: item.path, error: String(restoreError?.code ?? restoreError) }); });
        }
        if (item.directoryInstalled) {
          await rm(item.directory, { recursive: true, force: true }).catch((restoreError) => { restoreFailures.push({ path: item.directory, error: String(restoreError?.code ?? restoreError) }); });
        }
        if (item.directoryMoved) {
          await rename(item.directoryBackup, item.directory).catch((restoreError) => { restoreFailures.push({ path: item.directory, error: String(restoreError?.code ?? restoreError) }); });
        }
        if (item.pathMoved) {
          await rename(item.backup, item.path).catch((restoreError) => { restoreFailures.push({ path: item.path, error: String(restoreError?.code ?? restoreError) }); });
        }
      }
      if (restoreFailures.length > 0 && error && (typeof error === "object" || typeof error === "function")) {
        // The compaction error stays the one the caller sees; a restore that also
        // failed is attached instead of being dropped, because it names a backup
        // an operator has to move back by hand.
        try { error.restoreFailures = restoreFailures; } catch {}
      }
      try {
        await this.#restoreArchiveIndex(originalIndexBytes, originalIndexExisted);
      } catch (rollbackError) {
        if (error && (typeof error === "object" || typeof error === "function")) {
          try { error.rollbackError = rollbackError; } catch {}
        }
      }
      throw error;
    }
  }

  async compact(options = {}) {
    this.#assertMutation("evolution.memory.compact");
    return this.#enqueueMutation(() => this.#compactUnlocked(options));
  }

  async #compactUnlocked({ dryRun = false } = {}) {
    await this.load();
    if (this.compacting) throw new ValidationError("Evolution memory compaction is already running");
    this.compacting = true;
    try {
      await this.archiveWriting;
      const beforeBytes = this.#archiveBytes();
      // A dry run keeps only the report: the plan's output arrays and copies
      // have no reader there, and skipping them is the whole point.
      const plan = this.#retentionPlan({ materialize: !dryRun });
      const oldData = clone(this.#data);
      if (dryRun) return { ...plan.report, beforeBytes, afterBytes: beforeBytes, dryRun: true };
      let archiveTransaction = null;
      try {
        if (this.archiveFile) archiveTransaction = await this.#rewriteArchives(plan);
        for (const collection of this.#collections()) {
          const values = plan.records[collection] ?? [];
          this.#data[collection] = this.archiveFile ? values.slice(-this.#hotLimit(collection)) : values.slice(-this.maxEntries);
        }
        this.#data.canonical = plan.canonical.map(clone);
        this.#data.tombstones = (plan.records.tombstones ?? []).slice(-this.#hotLimit("tombstones")).map(clone);
        await this.#save();
        await archiveTransaction?.commit?.();
      } catch (error) {
        this.#data = oldData;
        try {
          await archiveTransaction?.rollback?.();
        } catch (rollbackError) {
          if (error && (typeof error === "object" || typeof error === "function")) {
            try { error.rollbackError = rollbackError; } catch {}
          }
        }
        throw error;
      }
      const afterBytes = this.#archiveBytes();
      return { ...plan.report, beforeBytes, afterBytes, dryRun: false, hotCollections: this.#collections().reduce((result, collection) => { result[collection] = this.#data[collection].length; return result; }, {}) };
    } finally {
      this.compacting = false;
    }
  }

  /**
   * Size-triggered semantic GC entry point for periodic schedulers.
   *
   * Cheap when cold history is below the ceiling: it stats a handful of files
   * and never parses archives. Above the ceiling (or forced) it delegates to
   * compact(), which is the explicit full-history operation. Failures are
   * thrown so the calling scheduler can contain and log them.
   */
  async maintenance({ force = false } = {}) {
    if (!this.archiveFile) return { skipped: "no-archive" };
    if (this.compacting) return { skipped: "already-compacting" };
    const totalBytes = this.#archiveBytes();
    const due = force === true || totalBytes > this.compactionTriggerBytes;
    const now = Date.parse(timestamp(this.clock));
    if (!due) {
      this.lastMaintenanceResult = { at: timestamp(this.clock), skipped: "below-threshold", archiveBytes: totalBytes };
      return this.lastMaintenanceResult;
    }
    if (!force && this.lastMaintenanceAt !== null && now - this.lastMaintenanceAt < this.compactionMinIntervalMs) {
      return { skipped: "cooldown", archiveBytes: totalBytes, triggerBytes: this.compactionTriggerBytes };
    }
    this.lastMaintenanceAt = now;
    try {
      const report = await this.compact();
      this.lastMaintenanceResult = { at: timestamp(this.clock), ...report };
      return this.lastMaintenanceResult;
    } catch (error) {
      this.lastMaintenanceResult = { at: timestamp(this.clock), error: error?.message ?? String(error) };
      throw error;
    }
  }

  /** Cheap, evidence-backed archive diagnostics; it never hydrates records. */
  archiveDiagnostics() {
    const collections = {};
    let totalBytes = 0;
    const oversizedSegments = [];
    for (const collection of this.#collections()) {
      const path = this.#archivePath(collection);
      if (!path) continue;
      let activeBytes = 0;
      try { activeBytes = statSync(path).size; } catch {}
      const segments = this.#archiveFiles(collection).filter((file) => file !== path).map((file) => {
        let size = 0;
        try { size = statSync(file).size; } catch {}
        if (size > this.absoluteMaxSegmentBytes) oversizedSegments.push({ collection, file, size, historical: true });
        return { file, size, sealed: true };
      });
      if (activeBytes > this.absoluteMaxSegmentBytes) oversizedSegments.push({ collection, file: path, size: activeBytes, historical: false });
      totalBytes += activeBytes + segments.reduce((sum, entry) => sum + entry.size, 0);
      collections[collection] = { activeBytes, segments };
    }
    return {
      policy: { targetRotationBytes: this.archiveMaxBytes, absoluteMaxSegmentBytes: this.absoluteMaxSegmentBytes },
      totalBytes,
      collections,
      oversizedSegments,
      rootCause: "bulk archival/migration appended a whole evicted batch before rotation; current writes chunk before append and seal",
      indexFile: this.archiveIndexFile,
    };
  }

  /**
   * Atomically finalize one user-selected manual evolution.  The caller is
   * the authority that executed and validated the change; this method only
   * records the result and performs bounded knowledge retention.  Replaying
   * the same finalization id is idempotent.
   */
  async finalizeKnowledge({ problemFingerprint: suppliedProblemFingerprint = null, candidateGroup = null, winner = {}, candidates = [], before = {}, after = {}, validation = {}, lineage = {}, rollback = {}, outcome = "SUCCESS", reason = null } = {}) {
    this.#assertMutation("evolution.memory.finalizeKnowledge");
    await this.#ensureLoaded();
    const problem = String(suppliedProblemFingerprint ?? winner.problemFingerprint ?? problemFingerprint(winner));
    const winnerFingerprint = String(winner.candidateFingerprint ?? candidateFingerprint(winner, problem));
    const finalizationId = `knowledge-finalize:${problem}:${winnerFingerprint}`;
    const committed = this.#data.journal.find((entry) => entry.id === finalizationId && entry.stage === "committed");
    const existingCanonical = this.#data.canonical.find((entry) => entry.candidateFingerprint === winnerFingerprint || entry.recordId === winner.id || entry.strategyId === winner.id);
    if (committed || existingCanonical) return { committed: true, duplicate: true, finalizationId, winner: clone(existingCanonical ?? winner) };
    const oldData = clone(this.#data);
    let archiveTransaction = null;
    try {
      const now = timestamp(this.clock);
      const validationRuns = Math.max(1, Number(validation.validationRuns ?? winner.validationRuns ?? 1));
      const evidence = safeRecord({
        ...winner.evidence,
        ...validation,
        promotionId: winner.promotionId ?? validation.promotionId ?? finalizationId,
        evaluation: { eligible: true, evaluation: { validationRuns } },
      });
      const winnerRecord = safeRecord({
        ...winner,
        id: winner.id ?? `winner:${winnerFingerprint}`,
        status: "CURRENT_BEST",
        lifecycleState: "CURRENT_BEST",
        problemFingerprint: problem,
        candidateFingerprint: winnerFingerprint,
        candidateGroup: candidateGroup ?? winner.candidateGroup ?? problem,
        beforeMetrics: safeRecord(before),
        afterMetrics: safeRecord(after),
        validation: evidence,
        outcome: String(outcome).toUpperCase(),
        success: String(outcome).toUpperCase() === "SUCCESS",
        lineage: safeRecord(lineage),
        rollback: safeRecord(rollback),
        reason,
        finalizedAt: now,
        recordedAt: winner.recordedAt ?? now,
      });
      const winnerId = String(winnerRecord.id);
      const group = String(candidateGroup ?? winnerRecord.candidateGroup ?? problem);
      const isSameGroup = (entry) => String(entry?.problemFingerprint ?? problemFingerprint(entry)) === problem
        || String(entry?.candidateGroup ?? "") === group;
      const loserInput = [...candidates, ...this.#data.candidates].filter((entry) => entry && String(entry.id ?? "") !== winnerId && isSameGroup(entry));
      const loserByFingerprint = new Map();
      for (const entry of loserInput) {
        const fp = String(entry.candidateFingerprint ?? candidateFingerprint(entry, problem));
        loserByFingerprint.set(fp, entry);
      }
      const loserSummaries = [...loserByFingerprint.entries()].filter(([fp]) => fp !== winnerFingerprint).map(([fp, entry]) => safeRecord({
        id: `candidate-summary:${fp}`,
        status: "SUPERSEDED",
        lifecycleState: "SUPERSEDED",
        retention: "FAILURE_KNOWLEDGE",
        problemFingerprint: problem,
        candidateFingerprint: fp,
        candidateGroup: group,
        reason: entry.reason ?? reason ?? "lower_fitness_or_superseded",
        metricsSummary: safeRecord(entry.metrics ?? entry.metricsSummary ?? {}),
        replacedBy: winnerId,
        timestamp: now,
        failureCount: Number(entry.failureCount ?? 0),
      }));
      // Replace every non-winning candidate in the group with a compact lesson
      // and remove the verbose proposal/diagnostic payloads that only served
      // this decision. The winner stays complete and addressable by id.
      this.#data.candidates = [
        ...this.#data.candidates.filter((entry) => !isSameGroup(entry) || String(entry.id ?? "") === winnerId),
        ...loserSummaries,
      ];
      this.#data.candidates = this.#data.candidates.some((entry) => String(entry.id) === winnerId)
        ? this.#data.candidates.map((entry) => String(entry.id) === winnerId ? winnerRecord : entry)
        : [...this.#data.candidates, winnerRecord];
      for (const collection of ["proposals", "diagnoses", "experiments", "experimentRecords"]) {
        this.#data[collection] = this.#data[collection].map((entry) => {
          if (!isSameGroup(entry) || String(entry.id ?? "") === winnerId) return entry;
          return safeRecord({
            id: entry.id,
            status: "SUPERSEDED",
            lifecycleState: "SUPERSEDED",
            problemFingerprint: problem,
            candidateFingerprint: entry.candidateFingerprint ?? candidateFingerprint(entry, problem),
            reason: "superseded_by_validated_winner",
            replacedBy: winnerId,
            metricsSummary: entry.metrics ?? entry.candidateMetrics ?? {},
            recordedAt: entry.recordedAt ?? now,
          });
        });
      }
      for (const summary of loserSummaries) {
        const existing = this.#data.tombstones.find((entry) => entry.id === summary.id);
        if (existing) Object.assign(existing, summary);
        else this.#data.tombstones.push(summary);
      }
      const capability = String(winnerRecord.capabilityId ?? winnerRecord.componentId ?? group);
      const previous = this.#data.canonical.find((entry) => this.#canonicalKey(entry) === `${capability}::${String(lineage.lineageId ?? winnerRecord.lineageId ?? "")}`) ?? null;
      if (previous && previous.recordId !== winnerId) {
        // Keep exactly one full, recent rollback point with the new winner.
        // Older superseded winners still collapse to summaries/tombstones, but
        // the immediately previous known-good implementation remains usable
        // without a cold-history scan.
        winnerRecord.rollback = safeRecord({
          ...winnerRecord.rollback,
          horizon: winnerRecord.rollback?.horizon ?? "recent",
          previousRecordId: previous.recordId,
          previous: clone(previous),
        });
      }
      const canonical = safeRecord({
        id: `canonical:${hashText(capability + "::" + String(lineage.lineageId ?? winnerRecord.lineageId ?? ""))}`,
        state: "CANONICAL",
        lifecycleState: "CANONICAL",
        capability,
        lineageId: lineage.lineageId ?? winnerRecord.lineageId ?? null,
        sourceCollection: "candidates",
        recordId: winnerId,
        candidateFingerprint: winnerFingerprint,
        strategyId: winnerRecord.strategyId ?? winnerId,
        promotionId: winnerRecord.promotionId ?? null,
        fitnessScore: Number(winnerRecord.fitnessScore ?? winnerRecord.fitness ?? after.qualityScore ?? 0),
        implementation: safeRecord(winnerRecord.implementation ?? winnerRecord.change ?? winnerRecord.manifest ?? winnerRecord.component ?? {}),
        evidence,
        rollback: safeRecord(winnerRecord.rollback),
        beforeMetrics: safeRecord(before),
        afterMetrics: safeRecord(after),
        supersedes: previous?.recordId ?? null,
        updatedAt: now,
      });
      const canonicalIndex = this.#data.canonical.findIndex((entry) => this.#canonicalKey(entry) === this.#canonicalKey(canonical));
      if (canonicalIndex >= 0) this.#data.canonical[canonicalIndex] = canonical;
      else this.#data.canonical.push(canonical);
      if (previous && previous.recordId !== winnerId) {
        const oldSummary = tombstoneFor("canonical", previous, { reason: "superseded", replacedBy: winnerId });
        const existing = this.#data.tombstones.find((entry) => entry.id === oldSummary.id);
        if (existing) Object.assign(existing, oldSummary);
        else this.#data.tombstones.push(oldSummary);
      }
      if (lineage && Object.keys(lineage).length) this.#data.lineage.push(safeRecord({ id: lineage.id ?? `lineage:${finalizationId}`, ...lineage, outcome: String(outcome).toUpperCase(), winnerId, recordedAt: now }));
      this.#data.outcomes.push(safeRecord({ id: `outcome:${finalizationId}`, status: String(outcome).toLowerCase() === "success" ? "success" : "failure", problemFingerprint: problem, candidateFingerprint: winnerFingerprint, winnerId, before: safeRecord(before), after: safeRecord(after), validation: evidence, rollback: safeRecord(rollback), recordedAt: now }));
      this.#data.journal.push(safeRecord({ id: finalizationId, event: "knowledge_finalization", stage: "committed", problemFingerprint: problem, candidateFingerprint: winnerFingerprint, winnerId, loserCount: loserSummaries.length, recordedAt: now }));

      const plan = this.#retentionPlan();
      if (this.archiveFile) archiveTransaction = await this.#rewriteArchives(plan);
      for (const collection of this.#collections()) this.#data[collection] = this.archiveFile ? (plan.records[collection] ?? []).slice(-this.#hotLimit(collection)) : (plan.records[collection] ?? []).slice(-this.maxEntries);
      this.#data.canonical = plan.canonical.map(clone);
      await this.#save();
      await archiveTransaction?.commit?.();
      return { committed: true, duplicate: false, finalizationId, winner: clone(winnerRecord), loserSummaries: clone(loserSummaries), canonical: clone(canonical) };
    } catch (error) {
      this.#data = oldData;
      try {
        await archiveTransaction?.rollback?.();
      } catch (rollbackError) {
        if (error && (typeof error === "object" || typeof error === "function")) {
          try { error.rollbackError = rollbackError; } catch {}
        }
      }
      throw error;
    }
  }

  findSimilar(problem) {
    const needle = String(problem ?? "").trim().toLowerCase();
    if (!needle) return [];
    return [
      ...this.history("candidates"),
      ...this.history("diagnoses"),
      ...this.history("gaps"),
      ...this.history("proposals"),
      ...this.history("experiments"),
      ...this.history("experimentRecords"),
      ...this.history("journal"),
      ...this.history("selections"),
      ...this.history("promotions"),
      ...this.history("cycles"),
      ...this.history("lineage"),
      ...this.history("learnings"),
    ].filter((entry) => JSON.stringify(entry).toLowerCase().includes(needle)).map(clone);
  }

  /** Rank successful historical strategies by semantic overlap, confidence, and recency. */
  findSimilarStrategies(query = {}, { limit = 5, minSimilarity = 0.15, minConfidence = 0.55 } = {}) {
    const requested = strategyTokens(query);
    if (requested.size === 0) return [];
    const source = [...this.history("strategies"), ...this.history("learnings").filter((entry) => entry?.decision === "promote")];
    const seen = new Set();
    const ranked = [];
    for (const entry of source) {
      const key = String(entry.id ?? entry.sourceExperimentId ?? JSON.stringify(entry));
      if (seen.has(key)) continue;
      seen.add(key);
      const status = String(entry.status ?? entry.finalResult?.status ?? "promoted").toLowerCase();
      const decision = String(entry.decision ?? entry.finalResult?.decision ?? "promote").toLowerCase();
      if (!["promoted", "validated", "success"].includes(status) || ["reject", "rollback", "revert", "failed"].includes(decision)) continue;
      const confidence = strategyConfidence(entry);
      if (confidence < Number(minConfidence)) continue;
      const candidateText = { problem: entry.problem, hypothesis: entry.hypothesis, context: entry.context ?? entry.applicableConditions, change: entry.change };
      const directProblemSimilarity = strategySimilarity(query.problem ?? query.message ?? "", entry.problem ?? "");
      const directHypothesisSimilarity = strategySimilarity(query.hypothesis ?? "", entry.hypothesis ?? "");
      const similarity = Math.max(directProblemSimilarity, directHypothesisSimilarity, strategySimilarity(query, candidateText));
      if (similarity < Number(minSimilarity)) continue;
      const recency = strategyRecency(entry);
      const ranking = similarity * 0.6 + confidence * 0.3 + recency * 0.1;
      const manifest = safeRecord(entry.component ?? entry.manifest ?? {});
      ranked.push({
        ranking: Number(ranking.toFixed(6)),
        similarity: Number(similarity.toFixed(6)),
        confidence: Number(confidence.toFixed(6)),
        recency: Number(recency.toFixed(6)),
        strategy: {
          id: key,
          problem: entry.problem ?? null,
          hypothesis: entry.hypothesis ?? null,
          change: safeRecord(entry.change ?? {}),
          component: manifest,
          definition: manifest,
          manifest,
          resolverKey: entry.resolverKey ?? manifest.resolverKey ?? null,
          expectedImprovement: safeRecord(entry.expectedImprovement ?? {}),
          applicableConditions: safeRecord(entry.context ?? entry.applicableConditions ?? {}),
          sourceExperimentId: entry.sourceExperimentId ?? entry.experiment?.id ?? null,
        },
        evidence: { source: "evolution-memory", status, decision, metrics: safeRecord(entry.metrics ?? {}), recordedAt: entry.recordedAt ?? null },
      });
    }
    return ranked.sort((left, right) => right.ranking - left.ranking || right.similarity - left.similarity).slice(0, Math.max(1, Number(limit) || 5)).map(clone);
  }

  /**
   * Full cycle history: hot partition records merged with the cold-tier
   * archive (deduplicated by id, chronological). Returns only the hot
   * window when includeArchived is false or no archive exists.
   */
  async cycleHistory({ includeArchived = true } = {}) {
    const records = includeArchived ? this.history("cycles", { includeArchived: true }) : this.#data.cycles.map(clone);
    return records.sort((left, right) => String(left.startedAt ?? left.recordedAt ?? "").localeCompare(String(right.startedAt ?? right.recordedAt ?? "")));
  }

  stats() {
    const experiments = this.#data.experiments;
      const cyclesArchived = this.#data.coldArchives?.cycles?.count ?? 0;
    return {
      // Present only once archival has actually run: keeps snapshot content
      // byte-comparable with pre-archival versions during migration restores.
        ...(cyclesArchived > 0 ? { cyclesArchived } : {}),
      observations: this.#data.observations.length,
      diagnoses: this.#data.diagnoses.length,
      gaps: this.#data.gaps.length,
      candidates: this.#data.candidates.length,
      proposals: this.#data.proposals.length,
      experiments: experiments.length,
      experimentRecords: this.#data.experimentRecords.length,
      journal: this.#data.journal.length,
      selections: this.#data.selections.length,
      promotions: this.#data.promotions.length,
      outcomes: this.#data.outcomes.length,
      cycles: this.#data.cycles.length,
      lineage: this.#data.lineage.length,
      learnings: this.#data.learnings.length,
      strategies: this.#data.strategies.length,
      strategyMutations: this.#data.strategyMutations.length,
      knowledge: this.#data.knowledge.length,
      canonicalKnowledge: this.#data.knowledge.length,
      canonical: this.#data.canonical.length,
      tombstones: this.#data.tombstones.length,
      bridgeEventsApplied: this.#bridgeDeferredAppended && this.#bridgeDeferredWindow === this.#data.eventBridge?.applied
        ? Math.min(BRIDGE_MARKER_WINDOW, this.#data.eventBridge.applied.length)
        : this.#data.eventBridge?.applied?.length ?? 0,
      provenance: clone(this.#data.provenance),
      successfulStrategies: this.#data.strategies.filter((strategy) => ["promoted", "validated", "success"].includes(strategy.status)).length,
      successfulExperiments: experiments.filter((experiment) => ["validated", "promoted"].includes(experiment.status)).length,
      revertedExperiments: experiments.filter((experiment) => ["reverted", "failed"].includes(experiment.status)).length,
      successRate: experiments.length === 0
        ? null
        : experiments.filter((experiment) => ["validated", "promoted"].includes(experiment.status)).length / experiments.length,
      autonomous: clone(this.#data.autonomous),
    };
  }
}
function normalizePatternText(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<id>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<id>")
    .replace(/\b\d+(?:\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .slice(0, 240);
}

/**
 * Whether a freshly scanned active-archive entry describes the same file state
 * as the entry the loaded index already holds.
 *
 * `updatedAt` is a clock stamp, not content: `#reconcileActiveArchive()`
 * re-derives it from `this.clock` on every load, so comparing it would report
 * "changed" for bytes that did not change. Each such false change rewrites the
 * whole index document on every load - a durable write on a read-only path, and
 * it makes the staged index a changed file, which the domain transaction then
 * fsyncs and installs, twice per write. Excluding the stamp leaves every
 * content field (counts, byte size, digests, first/last record timestamps)
 * deciding, and the fields are compared in sorted key order so an index written
 * by another version with a different key order is not mistaken for a change
 * either.
 */
function sameIndexEntry(left, right) {
  if (!left || !right) return false;
  const comparable = entry => JSON.stringify(Object.keys(entry).filter(key => key !== "updatedAt").sort()
    .map(key => [key, entry[key]]));
  return comparable(left) === comparable(right);
}

function hashText(value) {
  let hash = 2166136261;
  for (const character of String(value ?? "")) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function observationTime(value, fallback = Date.now()) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : fallback;
}
