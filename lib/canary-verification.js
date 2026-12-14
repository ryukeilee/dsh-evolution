// Shared, pure canary functional-check descriptor. The kernel and the Desktop
// task host must derive the same binding digest: the kernel persists it in the
// promotion journal, and the host needs it before promotion (for crash recovery)
// and again when replaying after a restart. Keeping one serializer here avoids
// two byte-level definitions of the same fact.
import crypto from 'node:crypto';

export const CANARY_FUNCTIONAL_TOOLS = Object.freeze(['read', 'glob', 'grep']);

const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
// Returned by readOwnField() when the field is absent from the descriptor but
// a defined value is reachable on its prototype chain. Callers reject that
// input instead of continuing with the inherited value.
const INHERITED_FIELD = Symbol('canary-verification inherited field');

// Descriptor fields may only come from the descriptor's OWN properties. Plugin
// code runs in this process and there is no sandbox around it (AGENTS.md
// invariant 9: the promotion gate is not one), so a polluted `Object.prototype`
// can otherwise inject a value the owner never declared: because Object.keys()
// of a Map/Date is empty, that inherited value passes lossless validation and
// serializes as `{}`, which would give an omitted field and an explicit `{}` the
// same binding digest. Reject rather than silently ignore, so an omitted field
// never acquires a value from the ambient prototype chain. An own property still
// shadows the prototype and an absent field still reads as `undefined` (the
// pre-existing default path).
//
// Presence is decided by `key in input`, which walks the prototype chain without
// invoking anything: `input[key]` would run an inherited getter, so probing for
// a value this function then rejects would still execute the declaration it is
// rejecting.
function readOwnField(input, key) {
  if (hasOwn(input, key)) return input[key];
  return key in input ? INHERITED_FIELD : undefined;
}

// Only JSON objects are bindable: an object literal, or one built with
// `Object.create(null)`. A Map / Date / class instance is not JSON, and
// `Object.keys()` of it is empty, so an own-keys walk would accept it and
// `stableJson()` would fold it into `{}` — the exact bytes an empty object
// produces. Callers reach this code with values a caller did not declare
// (`Object.prototype` pollution), so the shape rule is enforced here instead of
// trusting the shape of the object that carries it. This is the same rule the
// Desktop task protocol applies to its own boundary
// (`lib/desktop-task-protocol.js` isLosslessJson).
function isPlainJsonObject(value) {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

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
  let ok;
  if (Array.isArray(value)) {
    // A sparse array is not a JSON array: its holes serialize as the same
    // marker as the literal string "[undefined]", so a hole and that string
    // would share one binding digest. Walk the indices with an own-property
    // check; `every`/`some` skip holes and therefore prove nothing.
    ok = true;
    for (let index = 0; ok && index < value.length; index += 1) {
      ok = hasOwn(value, index) && isLosslessValue(value[index], depth + 1, seen);
    }
  } else if (!isPlainJsonObject(value)) {
    // A non-JSON object has no own enumerable keys of its own to validate, so
    // walking them would prove nothing and it would bind as `{}`.
    ok = false;
  } else {
    ok = Object.keys(value).every((key) => isLosslessValue(value[key], depth + 1, seen));
  }
  seen.delete(value);
  return ok;
}

// `resultPath` is a bounded list of string keys. Density is checked for the
// same reason as above: `Array.prototype.some` skips holes, so it cannot prove
// that every path element exists and is a string.
function isStringKeyArray(keys) {
  for (let index = 0; index < keys.length; index += 1) {
    if (!hasOwn(keys, index)) return false;
    if (typeof keys[index] !== "string" || keys[index].length > 100) return false;
  }
  return true;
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

/** Validate and normalize an owner-declared functional check into its durable obligation. */
export function normalizeCanaryVerification(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  // The descriptor itself is bound too, so the same JSON-shape rule applies to
  // the object that carries the fields and not only to their values.
  if (!isPlainJsonObject(input)) return null;
  const declaredTool = readOwnField(input, "tool");
  const tool = typeof declaredTool === "string" && CANARY_FUNCTIONAL_TOOLS.includes(declaredTool) ? declaredTool : null;
  if (!tool) return null;
  const declaredResultPath = readOwnField(input, "resultPath");
  if (declaredResultPath === INHERITED_FIELD) return null;
  if (declaredResultPath !== undefined && (!Array.isArray(declaredResultPath) || declaredResultPath.length > 8
    || !isStringKeyArray(declaredResultPath))) return null;
  const declaredArguments = readOwnField(input, "arguments");
  const declaredExpected = readOwnField(input, "expected");
  if (declaredArguments === INHERITED_FIELD || declaredExpected === INHERITED_FIELD) return null;
  const args = declaredArguments === undefined ? {}
    : declaredArguments && typeof declaredArguments === "object" && !Array.isArray(declaredArguments) ? declaredArguments : null;
  const resultPath = declaredResultPath ?? [];
  const expected = declaredExpected ?? null;
  // Reject malformed, deep or oversized descriptors instead of folding them
  // into a lossy canonical form that could collide with a different check.
  if (args === null || !isLosslessValue(args) || !isLosslessValue(expected) || !isLosslessValue(resultPath)) return null;
  if (stableJson(args).length > 8192 || stableJson(expected).length > 32768) return null;
  const declaredObservations = readOwnField(input, "observations");
  const observations = Number.isSafeInteger(declaredObservations) && declaredObservations >= 1 && declaredObservations <= 5
    ? declaredObservations : null;
  if (observations === null) return null;
  const descriptor = { tool, arguments: args, resultPath, expected };
  return {
    kind: "functional-check",
    tool,
    descriptor,
    bindingDigest: canaryVerificationDigest({ tool, args, resultPath, expected }),
    requiredObservations: observations,
  };
}
