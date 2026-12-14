/** Shared data-safety and deterministic value helpers. */

const SENSITIVE_PARTS = ["credential", "secret", "password", "apikey", "accesstoken", "refreshtoken", "authtoken", "sessiontoken", "idtoken", "bearertoken", "csrftoken", "xsrftoken", "privatekey"];

/**
 * One key name, reduced to the form the needle list matches.
 *
 * Separators are removed before the comparison, so `apiKey`, `api_key`, `api-key`
 * and `API KEY` are one key name. Without this the needles only matched the one
 * spelling each happened to be written in (`apikey` but not `api_key`,
 * `access_token` but not `accessToken`), and a record that carried a credential
 * under any other spelling was persisted with it intact - `safeValue()` feeds
 * lineage, strategy, proposal and cycle records, which the memory port writes to
 * its state file and its cold archive. `memory.js` and `observation.js` use the
 * same separator normalization but include a broad `token` needle. This module
 * lists common authentication-token names explicitly so metric fields such as
 * `tokens` and `tokenUsage` survive.
 */
function sensitiveKeyName(key) {
  return String(key).toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function clone(value) {
  if (value === undefined || value === null) return value;
  try { return structuredClone(value); } catch {
    if (Array.isArray(value)) return value.map(clone);
    if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clone(entry)]));
    return typeof value === "function" ? undefined : value;
  }
}

export function safeValue(value, key = "", seen = new WeakSet(), depth = 0) {
  if (depth > 7) return "[depth-limited]";
  if (typeof key === "string" && SENSITIVE_PARTS.some((part) => sensitiveKeyName(key).includes(part))) return undefined;
  if (value === undefined || value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    if (typeof value === "string") return value.slice(0, 2000);
    return value;
  }
  if (typeof value === "function") return undefined;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return { name: value.name, message: value.message, code: value.code ?? null };
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 100).map((entry) => safeValue(entry, "", seen, depth + 1)).filter((entry) => entry !== undefined);
  // The pairs are collected and defined by `Object.fromEntries()` instead of
  // assigned onto `{}` one at a time. An own key named `__proto__` - which
  // `JSON.parse()` really creates, so a caller's payload can carry one - reaches
  // `Object.prototype`'s `__proto__` setter on assignment instead of defining a
  // property: the key vanishes from the projection and its value becomes the
  // projection's prototype, so every later field read here inherits fields the
  // input never owned at this level (`metricsFitness()` counted a metric that
  // way). `Object.fromEntries()` defines each pair as an own enumerable data
  // property, so the entry order and the 100-entry bound are the only things that
  // decide the output.
  const entries = [];
  for (const [entryKey, entry] of Object.entries(value).slice(0, 100)) {
    const normalized = safeValue(entry, entryKey, seen, depth + 1);
    if (normalized !== undefined) entries.push([entryKey, normalized]);
  }
  return Object.fromEntries(entries);
}

export function safeRecord(value) {
  const normalized = safeValue(value ?? {});
  return normalized && typeof normalized === "object" && !Array.isArray(normalized) ? normalized : {};
}

export function timestamp(clock) {
  const value = typeof clock === "function" ? clock() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

export function finite(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

export function clamp01(value, fallback = 0) {
  const number = finite(value);
  return number === null ? fallback : Math.max(0, Math.min(1, number));
}

export function hash(value) {
  let result = 2166136261;
  for (const character of String(value ?? "")) {
    result ^= character.charCodeAt(0);
    result = Math.imul(result, 16777619);
  }
  return (result >>> 0).toString(16);
}

export function nowMs(value, fallback = Date.now()) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : fallback;
}
