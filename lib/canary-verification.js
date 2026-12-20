// Shared, pure canary functional-check descriptor. The kernel and the Desktop
// task host must derive the same binding digest: the kernel persists it in the
// promotion journal, and the host needs it before promotion (for crash recovery)
// and again when replaying after a restart. Keeping one serializer here avoids
// two byte-level definitions of the same fact.
import crypto from 'node:crypto';

export const CANARY_FUNCTIONAL_TOOLS = Object.freeze(['read', 'glob', 'grep']);
export const MAX_CANARY_FUNCTIONAL_CHECKS = 8;

// Bounded, lossless JSON validation. A fixed depth marker must never be folded
// into a binding: two different deep values would then share one digest.
// The binding hashes a wrapper object, so a value at validation depth 23 is
// serialized at depth 24. Reject depth 24 here: otherwise the serializer's
// max-depth marker would collapse two different deep values into one digest.
function losslessSnapshot(value, depth = 0, seen = new Set(), maxDepth = 23) {
  if (depth > maxDepth) return { ok: false };
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return { ok: true, snapshot: value };
  }
  // -0 would serialize to the same two characters as the string "-0", so a
  // numeric -0 and a literal "-0" would share one binding digest.
  if (typeof value === "number") {
    return Number.isFinite(value) && !Object.is(value, -0)
      ? { ok: true, snapshot: value } : { ok: false };
  }
  if (typeof value !== "object" || seen.has(value)) return { ok: false };
  let array = false;
  try { array = Array.isArray(value); } catch { return { ok: false }; }
  if (!array) {
    let prototype;
    try { prototype = Object.getPrototypeOf(value); } catch { return { ok: false }; }
    // Only plain records and dense arrays serialize losslessly. A Date,
    // Map or class instance has no own JSON keys and would hash as `{}`.
    if (prototype !== Object.prototype && prototype !== null) return { ok: false };
  }
  seen.add(value);
  try {
    let ok = true;
    let snapshot;
    if (array) {
      const length = value.length;
      const ownKeys = Reflect.ownKeys(value);
      if (!Number.isSafeInteger(length) || length < 0 || ownKeys.length !== length + 1) ok = false;
      const items = [];
      for (let index = 0; ok && index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || descriptor.get || descriptor.set) { ok = false; break; }
        const child = losslessSnapshot(descriptor.value, depth + 1, seen, maxDepth);
        if (!child.ok) { ok = false; break; }
        items.push(child.snapshot);
      }
      snapshot = items;
    } else {
      const entries = [];
      for (const key of Object.keys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !descriptor.enumerable || descriptor.get || descriptor.set) { ok = false; break; }
        const child = losslessSnapshot(descriptor.value, depth + 1, seen, maxDepth);
        if (!child.ok) { ok = false; break; }
        entries.push([key, child.snapshot]);
      }
      snapshot = Object.fromEntries(entries);
    }
    return ok ? { ok: true, snapshot } : { ok: false };
  } catch {
    return { ok: false };
  } finally {
    seen.delete(value);
  }
}

function stableJson(value, depth = 0) {
  if (depth > 24) return '"[max-depth]"';
  if (Array.isArray(value)) return `[${Array.from(value, (item) => stableJson(item, depth + 1)).join(",")}]`;
  if (value === undefined) return '"[undefined]"';
  if (typeof value === "number" && !Number.isFinite(value)) return JSON.stringify(String(value));
  if (typeof value === "number" && Object.is(value, -0)) return JSON.stringify("-0");
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key], depth + 1)}`).join(",")}}`;
}

export function canaryVerificationDigest({ tool, args, resultPath, expected }) {
  return crypto.createHash("sha256").update(stableJson({ tool, arguments: args, resultPath, expected })).digest("hex");
}

function normalizeDescriptor(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const tool = typeof input.tool === "string" && CANARY_FUNCTIONAL_TOOLS.includes(input.tool) ? input.tool : null;
  if (!tool) return null;
  if (input.resultPath !== undefined && (!Array.isArray(input.resultPath) || input.resultPath.length > 8
    || input.resultPath.some((key) => typeof key !== "string" || key.length > 100))) return null;
  const rawArgs = input.arguments === undefined ? {}
    : input.arguments && typeof input.arguments === "object" && !Array.isArray(input.arguments) ? input.arguments : null;
  if (rawArgs === null) return null;
  const rawResultPath = input.resultPath ?? [];
  const rawExpected = input.expected ?? null;
  // Reject malformed, deep or oversized descriptors instead of folding them
  // into a lossy canonical form that could collide with a different check.
  // Keep the detached snapshot as the stored descriptor so a caller cannot
  // mutate it after the digest was bound.
  const args = losslessSnapshot(rawArgs, 0, new Set(), 23);
  const resultPath = losslessSnapshot(rawResultPath, 0, new Set(), 23);
  const expected = losslessSnapshot(rawExpected, 0, new Set(), 23);
  if (!args.ok || !resultPath.ok || !expected.ok) return null;
  if (!Array.isArray(resultPath.snapshot)
    || resultPath.snapshot.some((key) => typeof key !== "string" || key.length > 100)) return null;
  if (stableJson(args.snapshot).length > 8192 || stableJson(expected.snapshot).length > 32768) return null;
  const descriptor = {
    tool,
    arguments: args.snapshot,
    resultPath: resultPath.snapshot,
    expected: expected.snapshot,
  };
  return {
    tool,
    descriptor,
    bindingDigest: canaryVerificationDigest({
      tool, args: descriptor.arguments, resultPath: descriptor.resultPath, expected: descriptor.expected,
    }),
  };
}

const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const MAX_WORKLOAD_SAMPLES = 5;
const MAX_WORKLOAD_STEPS = 8;

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

// A samples-only tool candidate has no workload/functional effect to observe,
// but its per-observation candidate samples are still the verification that the
// canary promises. Binding them keeps a restarted health loop from treating an
// unverified candidate as stable while leaving the sample order and observation
// count unchanged for a normal success.
function normalizeSamplesVerification(input, observations) {
  if (!hasOnlyKeys(input, ['observations', 'tool', 'samples'])) return null;
  if (typeof input.tool !== 'string' || !TOOL_NAME_PATTERN.test(input.tool)) return null;
  if (!Array.isArray(input.samples) || input.samples.length < 1 || input.samples.length > MAX_WORKLOAD_SAMPLES) return null;
  const samples = [];
  for (const sample of input.samples) {
    if (!isRecord(sample) || !hasOnlyKeys(sample, ['label', 'arguments', 'expected'])) return null;
    if (typeof sample.label !== 'string' || sample.label.length === 0 || sample.label.length > 200) return null;
    const rawArgs = sample.arguments === undefined ? {} : sample.arguments;
    if (!isRecord(rawArgs)) return null;
    const args = losslessSnapshot(rawArgs, 0, new Set(), 18);
    if (!args.ok || stableJson(args.snapshot).length > 8192) return null;
    if (!Object.hasOwn(sample, 'expected')) return null;
    const expected = losslessSnapshot(sample.expected, 0, new Set(), 18);
    if (!expected.ok || stableJson(expected.snapshot).length > 32768) return null;
    samples.push({ label: sample.label, arguments: args.snapshot, expected: expected.snapshot });
  }
  const descriptor = { targetTool: input.tool, samples };
  const bindingDigest = crypto.createHash("sha256").update(stableJson({
    kind: "candidate-samples",
    descriptor,
  })).digest("hex");
  return {
    kind: "candidate-samples",
    targetTool: input.tool,
    descriptor,
    bindingDigest,
    requiredObservations: observations,
  };
}

// The tool-form canary obligation replays the exact candidate-side verification
// the plan declared: its samples and workload steps in order. Validation reuses
// the protocol bounds, resolves each candidateName to the tool actually called,
// and hashes the complete descriptor so a restart cannot drop or alter a step
// while keeping the kernel journal binding.
function normalizeWorkloadVerification(input, observations) {
  if (!hasOnlyKeys(input, ['observations', 'workload'])) return null;
  const workload = input.workload;
  if (!isRecord(workload) || !hasOnlyKeys(workload, ['targetTool', 'samples', 'id', 'repetitions', 'steps'])) return null;
  if (typeof workload.targetTool !== 'string' || !TOOL_NAME_PATTERN.test(workload.targetTool)) return null;
  if (typeof workload.id !== 'string' || workload.id.length === 0 || workload.id.length > 120) return null;
  if (!Number.isSafeInteger(workload.repetitions) || workload.repetitions < 1 || workload.repetitions > 5) return null;
  if (!Array.isArray(workload.samples) || workload.samples.length < 1 || workload.samples.length > MAX_WORKLOAD_SAMPLES) return null;
  const samples = [];
  for (const sample of workload.samples) {
    if (!isRecord(sample) || !hasOnlyKeys(sample, ['label', 'arguments', 'expected'])) return null;
    if (typeof sample.label !== 'string' || sample.label.length === 0 || sample.label.length > 200) return null;
    const rawArgs = sample.arguments === undefined ? {} : sample.arguments;
    if (!isRecord(rawArgs)) return null;
    const args = losslessSnapshot(rawArgs, 0, new Set(), 18);
    if (!args.ok || stableJson(args.snapshot).length > 8192) return null;
    if (!Object.hasOwn(sample, 'expected')) return null;
    const expected = losslessSnapshot(sample.expected, 0, new Set(), 18);
    if (!expected.ok || stableJson(expected.snapshot).length > 32768) return null;
    samples.push({ label: sample.label, arguments: args.snapshot, expected: expected.snapshot });
  }
  if (!Array.isArray(workload.steps) || workload.steps.length < 1 || workload.steps.length > MAX_WORKLOAD_STEPS) return null;
  const steps = [];
  for (const step of workload.steps) {
    if (!isRecord(step) || !hasOnlyKeys(step, ['name', 'candidateName', 'role', 'arguments', 'resultPath', 'expected'])) return null;
    if (typeof step.name !== 'string' || !TOOL_NAME_PATTERN.test(step.name)) return null;
    const role = step.role;
    if (role !== 'target' && role !== 'control') return null;
    const candidateName = step.candidateName === undefined ? step.name : step.candidateName;
    if (typeof candidateName !== 'string' || !TOOL_NAME_PATTERN.test(candidateName)) return null;
    if (role === 'control' && candidateName !== step.name) return null;
    if (role === 'target' && candidateName !== workload.targetTool) return null;
    if (!isRecord(step.arguments)) return null;
    const stepArguments = losslessSnapshot(step.arguments, 0, new Set(), 18);
    if (!stepArguments.ok || stableJson(stepArguments.snapshot).length > 2048) return null;
    if (!Object.hasOwn(step, 'expected')) return null;
    const stepExpected = losslessSnapshot(step.expected, 0, new Set(), 18);
    if (!stepExpected.ok || stableJson(stepExpected.snapshot).length > 16384) return null;
    const rawPath = step.resultPath === undefined ? [] : step.resultPath;
    if (!Array.isArray(rawPath) || rawPath.length > 8) return null;
    const resultPath = losslessSnapshot(rawPath, 0, new Set(), 18);
    if (!resultPath.ok || !Array.isArray(resultPath.snapshot)
      || resultPath.snapshot.some((key) => typeof key !== 'string' || key.length > 100)) return null;
    steps.push({
      name: step.name,
      candidateName,
      role,
      arguments: stepArguments.snapshot,
      resultPath: resultPath.snapshot,
      expected: stepExpected.snapshot,
    });
  }
  const descriptor = {
    targetTool: workload.targetTool,
    samples,
    id: workload.id,
    repetitions: workload.repetitions,
    steps,
  };
  const bindingDigest = crypto.createHash("sha256").update(stableJson({
    kind: "candidate-workload",
    descriptor,
  })).digest("hex");
  return {
    kind: "candidate-workload",
    targetTool: workload.targetTool,
    descriptor,
    bindingDigest,
    requiredObservations: observations,
  };
}

/** Validate and normalize an owner-declared functional check into its durable obligation. */
export function normalizeCanaryVerification(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const observations = Number.isSafeInteger(input.observations) && input.observations >= 1 && input.observations <= 5
    ? input.observations : null;
  if (observations === null) return null;
  if (Object.prototype.hasOwnProperty.call(input, "workload")) return normalizeWorkloadVerification(input, observations);
  if (Object.prototype.hasOwnProperty.call(input, "samples")) return normalizeSamplesVerification(input, observations);
  if (Object.prototype.hasOwnProperty.call(input, "checks")) {
    if (!Array.isArray(input.checks) || input.checks.length < 1 || input.checks.length > MAX_CANARY_FUNCTIONAL_CHECKS) return null;
    const checks = [];
    for (const raw of input.checks) {
      const normalized = normalizeDescriptor(raw);
      if (normalized === null) return null;
      checks.push(normalized);
    }
    const bindingDigest = crypto.createHash("sha256").update(stableJson({
      kind: "functional-check-set",
      checks: checks.map((check) => check.bindingDigest),
    })).digest("hex");
    return {
      kind: "functional-check-set",
      checks,
      bindingDigest,
      requiredObservations: observations,
    };
  }
  const normalized = normalizeDescriptor(input);
  if (normalized === null) return null;
  return {
    kind: "functional-check",
    tool: normalized.tool,
    descriptor: normalized.descriptor,
    bindingDigest: normalized.bindingDigest,
    requiredObservations: observations,
  };
}
