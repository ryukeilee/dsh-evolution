/**
 * Pure file-format helpers for the durable failure memory shared by the
 * Desktop kernel and the lightweight ACP task client.
 *
 * The memory file is user data: `inspectMemoryText()` rejects JSON text that
 * `JSON.parse` cannot preserve exactly (duplicate keys, lossy number
 * literals), `isUsableMemoryEntry()` rejects records the runtime cannot clone
 * or hash safely, and `stableJson()` derives the identity of records written
 * without one. Keeping these functions here (only depending on the shared
 * error boundary for `sha256`) lets the ACP audit read the same facts as the
 * Desktop plan without loading the kernel.
 */
import { sha256 } from './error-boundary.js';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The depth bound shared by the load predicate and the content-derived
// identity. A restored record may nest up to this many levels, and the
// identity has to distinguish every record the loader accepts, so the
// serializer stops one level past the bound rather than at it.
export const MEMORY_ENTRY_MAX_DEPTH = 64;

const NUMBER_LITERAL_CHARACTER = /[0-9eE+.-]/;

// JSON with sorted keys and a bounded depth. The bound matters for the
// content-derived identity of restored records: a record restored from data
// that nests far deeper than any signature input must not raise a RangeError
// while startup is loading it, and doctor and runtime must agree on it.
export function stableJson(value, depth = 0) {
  if (depth > MEMORY_ENTRY_MAX_DEPTH) return '"[max-depth]"';
  // Holes and undefined must not serialize like a missing or null value. Read
  // arrays by own index, not through a custom iterator: validation and hashing
  // must agree on the same JSON value even when a tool result overrides
  // Symbol.iterator. Plain arrays keep their historical serialization.
  if (Array.isArray(value)) {
    const parts = [];
    for (let index = 0; index < value.length; index += 1) {
      parts.push(stableJson(Object.hasOwn(value, index) ? value[index] : undefined, depth + 1));
    }
    return `[${parts.join(',')}]`;
  }
  if (value === undefined) return '"[undefined]"';
  // Numbers JSON cannot round-trip must not share a serialization: 1e400 and
  // -1e400 both stringify to null, and -0 to 0, which would merge records.
  if (typeof value === 'number' && !Number.isFinite(value)) return JSON.stringify(String(value));
  if (typeof value === 'number' && Object.is(value, -0)) return JSON.stringify('-0');
  if (!isObject(value)) return JSON.stringify(value);
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key], depth + 1)}`).join(',')}}`;
}

/**
 * Exact decimal views of a double and of a JSON number literal, as
 * `digits * 10^exponent`. JSON gives no precision contract, so
 * `9007199254740993` parses to the same double as `9007199254740992`; the lost
 * digit is gone before any serializer runs, and two stored records differing
 * only in such a literal would share an identity. It has to be checked on the
 * raw text, not on the parsed value.
 */
function decimalOfDouble(value) {
  if (value === 0) return { digits: 0n, exponent: 0 };
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const sign = (bits >> 63n) === 1n ? -1n : 1n;
  const biased = Number((bits >> 52n) & 0x7ffn);
  const fraction = bits & 0xfffffffffffffn;
  const mantissa = biased === 0 ? fraction : fraction | (1n << 52n);
  const binaryExponent = biased === 0 ? -1074 : biased - 1075;
  if (binaryExponent >= 0) return { digits: sign * (mantissa << BigInt(binaryExponent)), exponent: 0 };
  return { digits: sign * mantissa * 5n ** BigInt(-binaryExponent), exponent: binaryExponent };
}

function decimalOfLiteral(source) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!match) return null;
  const integer = match[2] || '';
  const fraction = match[3] || '';
  const exponent = Number(match[4] || 0);
  if (!Number.isSafeInteger(exponent)) return null;
  return { digits: (match[1] === '-' ? -1n : 1n) * BigInt(`${integer}${fraction}` || '0'), exponent: exponent - fraction.length };
}

function sameDecimal(left, right) {
  if (!left || !right) return false;
  let a = left.digits, aExponent = left.exponent, b = right.digits, bExponent = right.exponent;
  if (a === 0n || b === 0n) return a === b;
  while (a % 10n === 0n) { a /= 10n; aExponent += 1; }
  while (b % 10n === 0n) { b /= 10n; bExponent += 1; }
  return a === b && aExponent === bExponent;
}

/**
 * True when `source` names the same number as the double JSON.parse produced.
 * A literal survives when it is either the shortest round-trip form of that
 * double (the common case, and the fast path) or its exact decimal expansion.
 */
function numberLiteralSurvives(source) {
  const value = Number(source);
  if (!Number.isFinite(value)) return false;
  const literal = decimalOfLiteral(source);
  if (sameDecimal(literal, decimalOfLiteral(String(value)))) return true;
  return sameDecimal(literal, decimalOfDouble(value));
}

/**
 * Checks the parts of a JSON document that JSON.parse cannot report: number
 * literals whose digits do not survive parsing, and duplicate object keys,
 * whose earlier values are silently dropped. Both would let two different
 * stored records share an identity after parsing. Exported so the doctor and
 * the ACP audit reject exactly the files the runtime quarantines.
 */
export function inspectMemoryText(text) {
  const stack = [];
  let expectKey = false;
  let index = 0;
  while (index < text.length) {
    const character = text[index];
    if (character === '"') {
      const start = index;
      index += 1;
      while (index < text.length) {
        if (text[index] === '\\') { index += 2; continue; }
        if (text[index] === '"') { index += 1; break; }
        index += 1;
      }
      const frame = stack[stack.length - 1];
      if (expectKey && frame && frame.keys) {
        let key;
        try { key = JSON.parse(text.slice(start, index)); } catch { key = text.slice(start, index); }
        if (frame.keys.has(key)) return { ok: false, reason: 'duplicate-key-failure' };
        frame.keys.add(key);
      }
      expectKey = false;
      continue;
    }
    if (character === '{') { stack.push({ keys: new Set() }); expectKey = true; index += 1; continue; }
    if (character === '[') { stack.push({ keys: null }); expectKey = false; index += 1; continue; }
    if (character === '}' || character === ']') { stack.pop(); expectKey = false; index += 1; continue; }
    if (character === ',') {
      const frame = stack[stack.length - 1];
      expectKey = Boolean(frame && frame.keys);
      index += 1;
      continue;
    }
    if (character === ':') { expectKey = false; index += 1; continue; }
    if (character === '-' || (character >= '0' && character <= '9')) {
      const start = index;
      index += 1;
      while (index < text.length && NUMBER_LITERAL_CHARACTER.test(text[index])) index += 1;
      if (!numberLiteralSurvives(text.slice(start, index))) return { ok: false, reason: 'number-failure' };
      continue;
    }
    index += 1;
  }
  return { ok: true };
}

/**
 * A restored record the file-backed memory can hold safely. A record nested
 * deeper than the signature bound is damaged input for this format: the store
 * is cloned on every snapshot, and a deeply nested record would take startup
 * down with a stack overflow instead of being quarantined. The walk is
 * iterative on purpose - a recursive one would fail on exactly the input it
 * has to reject - and the doctor uses the same predicate so the two never
 * disagree about a file one of them rejects.
 */
export function isUsableMemoryEntry(entry) {
  if (!isObject(entry)) return false;
  const stack = [[entry, 0]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop();
    if (depth > MEMORY_ENTRY_MAX_DEPTH) return false;
    // Values JSON cannot represent faithfully cannot be read back with the same
    // identity, so they are damaged input for this format.
    if (typeof current === 'number' && (!Number.isFinite(current) || Object.is(current, -0))) return false;
    if (Array.isArray(current)) { for (const value of current) stack.push([value, depth + 1]); }
    else if (isObject(current)) { for (const value of Object.values(current)) stack.push([value, depth + 1]); }
  }
  return true;
}

/**
 * The identity a stored failure record is deduplicated by. Records written by
 * `record()` always carry a mode signature; a record restored from older data
 * may not, and deriving the digest from the whole record keeps it apart from
 * every different record instead of collapsing unrelated records into one
 * entry under a missing key.
 */
export function storedEntrySignature(entry) {
  return typeof entry.signature === 'string' && entry.signature.length > 0
    ? entry.signature
    : sha256(stableJson(entry));
}

/**
 * Deduplicate by signature, keep the newest `maxEntries`, and drop the rest.
 * Shared by `EvolutionMemory`'s own retention pass and the ACP read-only audit
 * so both observe the same records in the same order.
 */
export function retainMemoryEntries(entries, { maxEntries = 200, keep = null } = {}) {
  const max = Math.max(1, Number(maxEntries) || 200);
  const bySignature = new Map();
  for (const entry of entries) {
    const signature = storedEntrySignature(entry);
    const previous = bySignature.get(signature);
    if (!previous || String(previous.lastSeenAt) <= String(entry.lastSeenAt)) bySignature.set(signature, entry);
  }
  const kept = [...bySignature.values()]
    .sort((left, right) => String(left.lastSeenAt).localeCompare(String(right.lastSeenAt)))
    .slice(-max);
  // The record written by this call must survive its own retention pass: a
  // clock that moved backwards sorts it older than a full store, so the
  // failure just observed would be dropped instead of the oldest record.
  if (keep !== null && !kept.some((entry) => storedEntrySignature(entry) === keep)) {
    const recorded = bySignature.get(keep);
    if (recorded) {
      if (kept.length >= max) kept.shift();
      kept.push(recorded);
    }
  }
  return kept;
}

/**
 * Validate a parsed failure-memory document, derive missing record signatures
 * and apply the same retention pass as `EvolutionMemory.load()`. Returns
 * `null` when the document is not schema 1 or contains any unusable record;
 * callers decide whether to quarantine (Desktop) or ignore (ACP audit).
 */
export function normalizeStoredMemoryEntries(stored, { maxEntries = 200 } = {}) {
  if (!isObject(stored) || stored.schema !== 1 || !Array.isArray(stored.entries)) return null;
  if (!stored.entries.every(isUsableMemoryEntry)) return null;
  for (const entry of stored.entries) {
    if (typeof entry.signature !== 'string' || entry.signature.length === 0) {
      entry.signature = storedEntrySignature(entry);
    }
  }
  return retainMemoryEntries(stored.entries, { maxEntries });
}
