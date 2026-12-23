/**
 * Shared structured answer contract for task-coupled real-session evidence.
 *
 * A multi-file task can declare a filename-to-value mapping in addition to the
 * legacy `expect` value list. The mapping is part of the plan and the artifact
 * binding, so the producer (which scores answers), the Desktop task host (which
 * validates the artifact it reads) and the ACP consumer check all agree on the
 * same exact answer semantics:
 *
 *   - the final assistant message must contain one JSON object;
 *   - keys and values must match the declared mapping exactly, independent of
 *     key order;
 *   - duplicate keys, extra keys, missing keys, extra characters and swapped
 *     values are rejected;
 *   - `__proto__` stays an ordinary own key (never a prototype lookup).
 *
 * Tasks without a mapping keep the legacy substring semantics, and historical
 * artifacts (which carry no `answersSha256`) keep their exact bytes.
 */
import crypto from 'node:crypto';

export const TASK_ANSWER_LIMITS = Object.freeze({
  maxEntries: 32,
  maxKeyLength: 120,
  maxValueLength: 200,
  maxTextLength: 64 * 1024,
  maxJsonDepth: 16,
});

/**
 * Normalize a declared task prompt or expect value. The acceptance producer,
 * the plan protocol and the Desktop task host all validate or hash this trimmed
 * form, so surrounding whitespace is insignificant everywhere while inner text
 * and the empty-after-trim rejection stay unchanged.
 */
export function normalizeTaskText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeExpectTokenArray(parsed) {
  if (!Array.isArray(parsed)) return [];
  const tokens = [];
  const seen = new Set();
  for (const value of parsed) {
    if (typeof value !== 'string') return [];
    const token = value.trim();
    if (!token || seen.has(token)) return [];
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

/** `expect` is either one literal string or a JSON array of unique strings. */
export function parseExpectTokens(expect) {
  const raw = String(expect ?? '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return normalizeExpectTokenArray(parsed);
    } catch { /* treated as one literal below */ }
  }
  return [raw];
}

function isPlainRecord(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

/**
 * Validate a declared mapping and its optional `expect` coverage. Returns the
 * normalized, key-sorted mapping or throws an Error with a bounded message.
 */
export function normalizeTaskAnswers(answers, expect = undefined) {
  if (!isPlainRecord(answers)) throw new Error('task.answers must be a plain object mapping file names to expected values');
  const keys = Object.keys(answers);
  if (keys.length === 0) throw new Error('task.answers must declare at least one entry');
  if (keys.length > TASK_ANSWER_LIMITS.maxEntries) {
    throw new Error(`task.answers must contain at most ${TASK_ANSWER_LIMITS.maxEntries} entries`);
  }
  const normalizedEntries = [];
  const seenKeys = new Map();
  const seenValues = new Map();
  for (const key of keys) {
    const normalizedKey = key.trim();
    if (!normalizedKey || normalizedKey.length > TASK_ANSWER_LIMITS.maxKeyLength || CONTROL_CHARS.test(normalizedKey)) {
      throw new Error(`task.answers keys must be 1-${TASK_ANSWER_LIMITS.maxKeyLength} printable characters`);
    }
    if (seenKeys.has(normalizedKey)) throw new Error(`task.answers duplicates key: ${normalizedKey.slice(0, 80)}`);
    seenKeys.set(normalizedKey, true);
    const rawValue = answers[key];
    if (typeof rawValue !== 'string') throw new Error(`task.answers value for ${normalizedKey.slice(0, 80)} must be a string`);
    const normalizedValue = rawValue.trim();
    if (!normalizedValue || normalizedValue.length > TASK_ANSWER_LIMITS.maxValueLength || CONTROL_CHARS.test(normalizedValue)) {
      throw new Error(`task.answers value for ${normalizedKey.slice(0, 80)} must be 1-${TASK_ANSWER_LIMITS.maxValueLength} printable characters`);
    }
    if (seenValues.has(normalizedValue)) {
      throw new Error(`task.answers maps two keys to one value: ${normalizedKey.slice(0, 80)}`);
    }
    seenValues.set(normalizedValue, normalizedKey);
    normalizedEntries.push([normalizedKey, normalizedValue]);
  }
  normalizedEntries.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  const normalized = Object.fromEntries(normalizedEntries);
  if (expect !== undefined) {
    const tokens = Array.isArray(expect)
      ? normalizeExpectTokenArray(expect)
      : parseExpectTokens(expect);
    if (tokens.length === 0) throw new Error('task.expect declares no expected value');
    const tokenSet = new Set(tokens);
    if (tokenSet.size !== tokens.length) throw new Error('task.expect must not repeat an expected value when task.answers is declared');
    for (const [key, value] of normalizedEntries) {
      if (!tokenSet.has(value)) throw new Error(`task.answers value for ${key.slice(0, 80)} is not declared in task.expect`);
    }
    for (const token of tokenSet) {
      if (!seenValues.has(token)) throw new Error('task.answers must map every expected token to a file');
    }
  }
  return normalized;
}

/** Plain object mapping a declared file selector name to its expected value. */
export function normalizeTaskAnswerEntries(input) {
  const normalized = normalizeTaskAnswers(input);
  return Object.fromEntries(Object.entries(normalized));
}

/** Deterministic canonical text for binding the declared mapping. */
export function canonicalTaskAnswers(answers) {
  const normalized = normalizeTaskAnswers(answers);
  const entries = Object.entries(normalized).map(([key, value]) => [key, value]);
  return JSON.stringify(Object.fromEntries(entries));
}

/** SHA-256 of the canonical mapping, used by both producer and task host. */
export function taskAnswersDigest(answers) {
  return crypto.createHash('sha256').update(canonicalTaskAnswers(answers)).digest('hex');
}

// ---------------------------------------------------------------------------
// Strict JSON object parsing for the final answer
// ---------------------------------------------------------------------------

class StrictJsonError extends Error {}

function skipWhitespace(text, start) {
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') index += 1;
    else break;
  }
  return index;
}

function parseJsonString(text, start) {
  if (text[start] !== '"') throw new StrictJsonError('expected string');
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === '\\') {
      index += 2;
      continue;
    }
    if (char === '"') {
      const slice = text.slice(start, index + 1);
      try {
        const value = JSON.parse(slice);
        if (typeof value !== 'string') throw new StrictJsonError('expected string');
        return { value, end: index + 1 };
      } catch {
        throw new StrictJsonError('invalid string');
      }
    }
    const code = char.charCodeAt(0);
    if (code < 0x20) throw new StrictJsonError('control character in string');
    index += 1;
  }
  throw new StrictJsonError('unterminated string');
}

function parseJsonValue(text, start, depth) {
  if (depth > TASK_ANSWER_LIMITS.maxJsonDepth) throw new StrictJsonError('JSON too deep');
  const index = skipWhitespace(text, start);
  if (index >= text.length) throw new StrictJsonError('unexpected end');
  const char = text[index];
  if (char === '"') {
    const parsed = parseJsonString(text, index);
    return { value: parsed.value, end: parsed.end };
  }
  if (char === '{') {
    const entries = new Map();
    let cursor = skipWhitespace(text, index + 1);
    if (text[cursor] === '}') return { value: Object.fromEntries(entries), end: cursor + 1 };
    for (;;) {
      cursor = skipWhitespace(text, cursor);
      const key = parseJsonString(text, cursor);
      if (entries.has(key.value)) throw new StrictJsonError('duplicate object key');
      cursor = skipWhitespace(text, key.end);
      if (text[cursor] !== ':') throw new StrictJsonError('expected colon');
      const parsed = parseJsonValue(text, cursor + 1, depth + 1);
      entries.set(key.value, parsed.value);
      cursor = skipWhitespace(text, parsed.end);
      if (text[cursor] === ',') { cursor += 1; continue; }
      if (text[cursor] === '}') return { value: Object.fromEntries(entries), end: cursor + 1 };
      throw new StrictJsonError('expected comma or closing brace');
    }
  }
  if (char === '[') {
    const items = [];
    let cursor = skipWhitespace(text, index + 1);
    if (text[cursor] === ']') return { value: items, end: cursor + 1 };
    for (;;) {
      const parsed = parseJsonValue(text, cursor, depth + 1);
      items.push(parsed.value);
      cursor = skipWhitespace(text, parsed.end);
      if (text[cursor] === ',') { cursor += 1; continue; }
      if (text[cursor] === ']') return { value: items, end: cursor + 1 };
      throw new StrictJsonError('expected comma or closing bracket');
    }
  }
  if (text.startsWith('true', index)) return { value: true, end: index + 4 };
  if (text.startsWith('false', index)) return { value: false, end: index + 5 };
  if (text.startsWith('null', index)) return { value: null, end: index + 4 };
  const numberMatch = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u.exec(text.slice(index));
  if (numberMatch) {
    const value = Number(numberMatch[0]);
    if (!Number.isFinite(value)) throw new StrictJsonError('non-finite number');
    return { value, end: index + numberMatch[0].length };
  }
  throw new StrictJsonError('unexpected token');
}

function parseStrictJson(text) {
  const parsed = parseJsonValue(text, 0, 0);
  const end = skipWhitespace(text, parsed.end);
  if (end !== text.length) throw new StrictJsonError('trailing content');
  return parsed.value;
}

/**
 * Parse the final assistant message into exactly one JSON object mapping.
 * Only JSON whitespace may surround the object; any prefix, suffix, Markdown
 * fence or second value is rejected. Throws for missing, malformed, ambiguous
 * or duplicate-key JSON; callers turn every failure into "incorrect".
 */
export function parseStructuredAnswer(text) {
  if (typeof text !== 'string') throw new Error('answer is not text');
  if (text.length > TASK_ANSWER_LIMITS.maxTextLength) throw new Error('answer is too large');
  const value = parseStrictJson(text);
  if (!isPlainRecord(value)) throw new Error('answer is not a JSON object');
  return value;
}

/**
 * Score one final answer. Without `answers`, the historical substring rule is
 * unchanged. With `answers`, the final message must be one strict JSON object
 * mapping every declared file name to its exact value.
 */
export function answerMatches(text, tokens, answers = null) {
  const list = Array.isArray(tokens) ? normalizeExpectTokenArray(tokens) : parseExpectTokens(tokens);
  if (answers === null || answers === undefined) {
    if (typeof text !== 'string') return false;
    return list.length > 0 && list.every((token) => text.includes(token));
  }
  let expected;
  try {
    expected = normalizeTaskAnswers(answers, list);
  } catch {
    return false;
  }
  let actual;
  try {
    actual = parseStructuredAnswer(text);
  } catch {
    return false;
  }
  const expectedKeys = Object.keys(expected);
  const actualKeys = Object.keys(actual);
  if (actualKeys.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(actual, key)) return false;
    if (typeof actual[key] !== 'string' || actual[key] !== expected[key]) return false;
  }
  return true;
}
