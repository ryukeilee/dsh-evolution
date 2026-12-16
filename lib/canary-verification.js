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
function isLosslessValue(value, depth = 0, seen = new Set()) {
  if (depth > 23) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  // -0 would serialize to the same two characters as the string "-0", so a
  // numeric -0 and a literal "-0" would share one binding digest.
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  const ok = Array.isArray(value)
    ? value.every((item) => isLosslessValue(item, depth + 1, seen))
    : Object.keys(value).every((key) => isLosslessValue(value[key], depth + 1, seen));
  seen.delete(value);
  return ok;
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
  const args = input.arguments === undefined ? {}
    : input.arguments && typeof input.arguments === "object" && !Array.isArray(input.arguments) ? input.arguments : null;
  const resultPath = input.resultPath ?? [];
  const expected = input.expected ?? null;
  // Reject malformed, deep or oversized descriptors instead of folding them
  // into a lossy canonical form that could collide with a different check.
  if (args === null || !isLosslessValue(args) || !isLosslessValue(expected) || !isLosslessValue(resultPath)) return null;
  if (stableJson(args).length > 8192 || stableJson(expected).length > 32768) return null;
  return {
    tool,
    descriptor: { tool, arguments: args, resultPath, expected },
    bindingDigest: canaryVerificationDigest({ tool, args, resultPath, expected }),
  };
}

/** Validate and normalize an owner-declared functional check into its durable obligation. */
export function normalizeCanaryVerification(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const observations = Number.isSafeInteger(input.observations) && input.observations >= 1 && input.observations <= 5
    ? input.observations : null;
  if (observations === null) return null;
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
