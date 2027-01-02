// `planLogPrune()` reuses the envelopes it already parsed and authenticated in
// its verification pass to build the floor's `prunable` pairs, instead of
// decoding and parsing each discarded line a second time. The plan is identical
// for every input shape; this file pins that with a reverse transformation to
// the released double-parse implementation and a mutation that proves the
// comparison has teeth.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { authenticateEventBridgeLine, createEventBridgeEvidenceIndex, signEventBridgeEnvelope, verifyEventBridgeEnvelope } from '../../lib/orchestrator.js';
import { digestLogBytes, planLogPrune } from '../../lib/event-log-checkpoint.js';
import crypto from 'node:crypto';

const KEY = 'b'.repeat(64);
const WRITER = 'dsh-evolution-orchestrator';
const SOURCE = fs.readFileSync(new URL('../../lib/event-log-checkpoint.js', import.meta.url), 'utf8');

// The released double-parse implementation, frozen as the differential
// baseline. It is substituted for the whole production function so the
// comparison does not depend on the internals of the current implementation.
const BASELINE_FUNCTION = `export function planLogPrune({ buffer, key, writer, applied = {}, retainRecords = DEFAULT_LOG_RETAIN_RECORDS, identity = null, onVerified = null }) {
  const keep = Math.max(MIN_LOG_RETAIN_RECORDS, Math.min(MAX_LOG_RETAIN_RECORDS, Math.trunc(Number(retainRecords) || DEFAULT_LOG_RETAIN_RECORDS)));
  const { ranges, tailStart } = completeLineRanges(buffer);
  if (tailStart < buffer.length) {
    let complete = false;
    try { complete = Boolean(verifyEventBridgeEnvelope(JSON.parse(buffer.subarray(tailStart).toString('utf8')), key)); } catch {}
    if (!complete) {
      const error = new Error('E_DOMAIN_EVENT_LOG_PARTIAL_TAIL: the log ends with an unverifiable record; repair it before reclaiming');
      error.code = 'E_DOMAIN_EVENT_LOG_PARTIAL_TAIL';
      throw error;
    }
  }
  let absorbed = 0;
  for (const range of ranges) {
    const line = buffer.subarray(range.start, range.end - 1).toString('utf8');
    if (!line.trim()) { absorbed += 1; continue; }
    let envelope;
    try { envelope = JSON.parse(line); } catch { break; }
    const verified = verifyEventBridgeEnvelope(envelope, key);
    if (!verified || verified.writer !== writer) break;
    const eventId = verified.event?.eventId;
    if (typeof eventId !== 'string' || !Object.hasOwn(applied, eventId)) break;
    if (applied[eventId] !== envelope.mac) break;
    absorbed += 1;
  }
  const boundary = Math.min(absorbed, Math.max(0, ranges.length - keep));
  if (boundary <= 0) return null;
  const prefixBytes = ranges[boundary - 1].end;
  const pairs = [];
  for (let index = 0; index < boundary; index += 1) {
    const line = buffer.subarray(ranges[index].start, ranges[index].end - 1).toString('utf8');
    if (!line.trim()) continue;
    const envelope = JSON.parse(line);
    pairs.push({ eventId: envelope.event.eventId, mac: envelope.mac });
  }
  const retained = buffer.subarray(prefixBytes);
  if (retained.length > MAX_LOG_RETAIN_BYTES) {
    const error = new Error(\`E_DOMAIN_EVENT_LOG_RETAIN_UNBOUNDED: the retained tail is \${retained.length} bytes, above the \${MAX_LOG_RETAIN_BYTES}-byte bound\`);
    error.code = 'E_DOMAIN_EVENT_LOG_RETAIN_UNBOUNDED';
    throw error;
  }
  const tailDigest = digestLogBytes(key, retained);
  const ambiguousPrefix = retained.length > 0
    && digestLogBytes(key, buffer.subarray(0, retained.length)) === tailDigest;
  const fileIdentity = identity && typeof identity === 'object'
    && identity.dev !== undefined && identity.ino !== undefined
    ? { dev: String(identity.dev), ino: String(identity.ino) }
    : null;
  return {
    boundaryRecords: pairs.length,
    prefixBytes,
    prunable: pairs,
    prior: {
      bytes: buffer.length,
      digest: digestLogBytes(key, buffer),
      ...(ambiguousPrefix && fileIdentity ? { ambiguousPrefix: true, identity: fileIdentity } : {}),
    },
    tail: { bytes: retained.length, digest: tailDigest },
  };
}`;

// A broken candidate: the baseline carries a stale eventId. If the
// differential below cannot see this, its equality assertion is vacuous.
const MUTATED_FUNCTION = BASELINE_FUNCTION.replace(
  "pairs.push({ eventId: envelope.event.eventId, mac: envelope.mac });",
  "pairs.push({ eventId: 'corrupted-' + index, mac: envelope.mac });",
);

function count(text, fragment) {
  let n = 0;
  let at = text.indexOf(fragment);
  while (at !== -1) { n += 1; at = text.indexOf(fragment, at + fragment.length); }
  return n;
}

const orchestratorUrl = pathToFileURL(new URL('../../lib/orchestrator.js', import.meta.url).pathname).href;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'log-prune-reuse-'));
process.once('exit', () => fs.rmSync(tempRoot, { recursive: true, force: true }));

/** Replace the entire exported planLogPrune function in a copy of the module. */
function replacePlanLogPruneFunction(source, replacement) {
  const marker = 'export function planLogPrune(';
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, 'production source must export planLogPrune');
  let depth = 0;
  let state = 'code';
  let end = -1;
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  assert.notEqual(bodyStart, -1, 'production planLogPrune must have a body');
  for (let index = bodyStart; index < source.length; index += 1) {
    const ch = source[index];
    const next = source[index + 1];
    if (state === 'code') {
      if (ch === "'") state = 'single';
      else if (ch === '"') state = 'double';
      else if (ch === '`') state = 'template';
      else if (ch === '/' && next === '/') { state = 'line'; index += 1; }
      else if (ch === '/' && next === '*') { state = 'block'; index += 1; }
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { end = index + 1; break; }
      }
    } else if (state === 'single') {
      if (ch === '\\') index += 1;
      else if (ch === "'") state = 'code';
    } else if (state === 'double') {
      if (ch === '\\') index += 1;
      else if (ch === '"') state = 'code';
    } else if (state === 'template') {
      if (ch === '\\') index += 1;
      else if (ch === '`') state = 'code';
    } else if (state === 'line') {
      if (ch === '\n') state = 'code';
    } else if (state === 'block') {
      if (ch === '*' && next === '/') { state = 'code'; index += 1; }
    }
  }
  assert.notEqual(end, -1, 'production planLogPrune must have a closing brace');
  return `${source.slice(0, start)}${replacement}${source.slice(end)}`;
}

async function variantModule(label, replacement) {
  const source = replacePlanLogPruneFunction(SOURCE, replacement)
    .replace("from './orchestrator.js'", `from '${orchestratorUrl}'`);
  const file = path.join(tempRoot, `event-log-checkpoint-${label}.mjs`);
  fs.writeFileSync(file, source);
  return import(pathToFileURL(file).href);
}

function fixture(count, { blanks = false, unabsorbed = 0, torn = false } = {}) {
  const applied = {};
  const lines = [];
  for (let index = 0; index < count; index += 1) {
    const eventId = `evt-${String(index).padStart(8, '0')}`;
    const envelope = signEventBridgeEnvelope({ eventId, experimentId: 'r13', eventType: 'experiment-rejected' },
      { key: KEY, writer: WRITER, sequence: index + 1 });
    applied[eventId] = envelope.mac;
    lines.push(JSON.stringify(envelope));
    if (blanks && index % 17 === 0) lines.push('');
  }
  for (let index = 0; index < unabsorbed; index += 1) {
    const eventId = `new-${String(index).padStart(8, '0')}`;
    const envelope = signEventBridgeEnvelope({ eventId, experimentId: 'r13', eventType: 'experiment-rejected' },
      { key: KEY, writer: WRITER, sequence: count + index + 1 });
    // Deliberately absent from `applied` so the verification pass breaks here.
    lines.push(JSON.stringify(envelope));
  }
  let buffer = Buffer.from(lines.join('\n') + '\n', 'utf8');
  // Cut into the final record so the unterminated tail is an unparsable
  // fragment (a whole envelope without its LF is still reclaimable).
  if (torn) buffer = buffer.subarray(0, buffer.length - 12);
  return { buffer, applied };
}

function planProjection(plan) {
  if (plan === null) return null;
  const { prunable, ...rest } = plan;
  return { ...rest, prunable: prunable.map(pair => ({ ...pair })) };
}

const CASES = [
  { name: 'all-absorbed-2k', count: 2000, keep: 1 },
  { name: 'keep-500', count: 3000, keep: 500 },
  { name: 'unabsorbed-tail', count: 3000, keep: 1, unabsorbed: 5 },
];

test('planLogPrune is byte-identical to the released double-parse implementation', async () => {
  const baseline = await variantModule('baseline', BASELINE_FUNCTION);
  for (const sample of CASES) {
    const { buffer, applied } = fixture(sample.count, sample);
    const identity = { dev: '1', ino: '2' };
    const a = planProjection(baseline.planLogPrune({ buffer, key: KEY, writer: WRITER, applied,
      retainRecords: sample.keep, identity }));
    const b = planProjection(planLogPrune({ buffer, key: KEY, writer: WRITER, applied,
      retainRecords: sample.keep, identity }));
    assert.deepEqual(b, a, `${sample.name}: plan differs from released implementation`);
    if (a !== null) assert.ok(a.prunable.length > 0, `${sample.name}: fixture must prune something`);
  }
});

test('the reuse removes exactly one JSON.parse per pruned record (call-count counter-example)', async () => {
  const baseline = await variantModule('baseline-count', BASELINE_FUNCTION);
  const { buffer, applied } = fixture(2000, { keep: 1 });
  const identity = { dev: '1', ino: '2' };
  const args = { buffer, key: KEY, writer: WRITER, applied, retainRecords: 1, identity };
  const native = JSON.parse;
  let calls = 0;
  JSON.parse = (...rest) => { calls += 1; return native(...rest); };
  try {
    baseline.planLogPrune(args);
    const baselineCalls = calls;
    calls = 0;
    const plan = planLogPrune(args);
    const candidateCalls = calls;
    assert.ok(plan !== null && plan.prunable.length > 0);
    assert.equal(baselineCalls - candidateCalls, plan.prunable.length,
      'the candidate must parse each pruned line once instead of twice');
  } finally { JSON.parse = native; }
});

test('the differential rejects a broken reuse (mutation counter-example)', async () => {
  const mutated = await variantModule('mutated', MUTATED_FUNCTION);
  const { buffer, applied } = fixture(2000, { keep: 1 });
  const identity = { dev: '1', ino: '2' };
  const good = planProjection(planLogPrune({ buffer, key: KEY, writer: WRITER, applied, retainRecords: 1, identity }));
  const bad = planProjection(mutated.planLogPrune({ buffer, key: KEY, writer: WRITER, applied, retainRecords: 1, identity }));
  assert.notDeepEqual(bad, good, 'a stale reused eventId must be caught by the differential');
  assert.equal(bad.prunable[0].eventId, 'corrupted-0');
});

test('torn tail still refuses before any pair reuse is published', async () => {
  const baseline = await variantModule('baseline-torn', BASELINE_FUNCTION);
  const { buffer, applied } = fixture(2000, { keep: 1, torn: true });
  for (const impl of [baseline.planLogPrune, planLogPrune]) {
    assert.throws(() => impl({ buffer, key: KEY, writer: WRITER, applied, retainRecords: 1 }),
      (error) => error?.code === 'E_DOMAIN_EVENT_LOG_PARTIAL_TAIL');
  }
});

test('key/writer identity is still enforced (no reuse across a writer or key mismatch)', async () => {
  const { buffer, applied } = fixture(1000, { keep: 1 });
  // A different writer breaks the verification pass in both implementations,
  // so no pairs are reused and no floor is produced.
  assert.equal(planLogPrune({ buffer, key: KEY, writer: 'another-writer', applied, retainRecords: 1 }), null);
  const tampered = Buffer.from(buffer);
  tampered[tampered.indexOf(0x0a) - 1] ^= 0x01; // change one byte in the first record's MAC
  assert.equal(planLogPrune({ buffer: tampered, key: KEY, writer: WRITER, applied, retainRecords: 1 }), null);
});

// --- the discarded prefix's evidence projection -------------------------------
//
// `planLogPrune()` now hands every authenticated row it is about to discard to
// `onVerified`, and the reclaim projects those rows through the evidence index
// instead of re-reading the prefix. The rows offered are exactly the rows the
// floor discards: the released projection (`consume()` over the prefix bytes,
// which parsed and verified every line again) must stay byte-identical.

/** The released prefix projection, kept as the differential baseline. */
function releasedPrefixEntries(prefix, writer) {
  const index = createEventBridgeEvidenceIndex({ key: KEY, trustedWriters: [writer] });
  const mentioned = new Set();
  for (const line of prefix.toString('utf8').split('\n')) {
    const routed = index.consume(line);
    if (routed) mentioned.add(routed.experimentId);
  }
  const entries = [];
  for (const experimentId of index.experimentIds()) {
    if (!mentioned.has(experimentId)) continue;
    const evidence = index.project(experimentId);
    if (evidence) entries.push({ experimentId, evidence });
  }
  return { entries, experimentIds: index.experimentIds(), mentioned: [...mentioned] };
}

/** The candidate projection: rows fed in by `planLogPrune()` while it verifies. */
function plannedPrefixEntries(buffer, { applied, retainRecords, writer = WRITER }) {
  const index = createEventBridgeEvidenceIndex({ key: KEY, trustedWriters: [writer] });
  const mentioned = new Set();
  const received = [];
  const plan = planLogPrune({ buffer, key: KEY, writer, applied, retainRecords,
    onVerified(verified) {
      received.push(verified);
      const routed = index.consumeVerified(verified);
      if (routed) mentioned.add(routed.experimentId);
    } });
  const entries = [];
  for (const experimentId of index.experimentIds()) {
    if (!mentioned.has(experimentId)) continue;
    const evidence = index.project(experimentId);
    if (evidence) entries.push({ experimentId, evidence });
  }
  return { plan, received, entries, experimentIds: index.experimentIds(), mentioned: [...mentioned] };
}

/** A signed log covering every routing branch the projection has. */
function evidenceFixture() {
  const applied = {};
  const lines = [];
  const push = (event, sequence) => {
    const envelope = signEventBridgeEnvelope(event, { key: KEY, writer: WRITER, sequence });
    applied[event.eventId] = envelope.mac;
    lines.push(JSON.stringify(envelope));
  };
  push({ eventId: 'evt-0', experimentId: 'exp-a', eventType: 'measurement-completed',
    measurement: { latency: 12 }, audit: { at: '2026-01-01T00:00:00.000Z' } }, 1);
  push({ eventId: 'evt-1', experimentId: 'exp-b', eventType: 'promotion-succeeded',
    evidence: { runtimeRecovered: true, gates: { workflowBenefit: true } },
    promotion: { pluginName: 'plugin:b', promotionTimestamp: '2026-01-02T00:00:00.000Z' } }, 2);
  push({ eventId: 'evt-2', experimentId: 'exp-a', eventType: 'canary-passed',
    canary: { observations: [{ step: 1, runtimeRecovered: true }], healthObservationWindow: 2 } }, 3);
  // Refused by the projection (empty experiment id) but still an absorbed record.
  push({ eventId: 'evt-3', experimentId: '', eventType: 'measurement-completed', measurement: { rss: 1 } }, 4);
  // Refused by the projection (no eventType).
  push({ eventId: 'evt-4', experimentId: 'exp-c', eventType: 42 }, 5);
  // A per-writer sequence regression: authenticated and absorbed, refused by the
  // index. Both paths must agree it carries nothing.
  push({ eventId: 'evt-5', experimentId: 'exp-b', eventType: 'measurement-completed',
    measurement: { latency: 99 } }, 2);
  push({ eventId: 'evt-6', experimentId: 'exp-b', eventType: 'promotion-succeeded',
    evidence: { runtimeRecovered: false }, measurement: { latency: 3 },
    promotion: { pluginName: 'plugin:b', promotionTimestamp: '2026-01-03T00:00:00.000Z' } }, 6);
  // Retained by the plan's boundary, so it must not reach the sidecar.
  push({ eventId: 'evt-7', experimentId: 'exp-b', eventType: 'canary-passed',
    canary: { observations: [{ step: 9 }] } }, 7);
  return { buffer: Buffer.from(lines.join('\n') + '\n', 'utf8'), applied };
}

test('onVerified is offered exactly the discarded prefix, never a row beyond it', () => {
  const CASES = [
    // `absorbed >= maxBoundary`: the callback set must stop at the boundary.
    { name: 'boundary-below-absorbed', count: 2000, keep: 1200, expected: 800 },
    { name: 'boundary-below-absorbed-blanks', count: 2000, keep: 1000, blanks: true },
    // `absorbed < maxBoundary`: the verification pass breaks, and the callback
    // set must still be the whole discarded prefix and nothing past it.
    { name: 'absorbed-below-boundary', count: 3000, keep: 1, unabsorbed: 5, expected: 3000 },
  ];
  for (const sample of CASES) {
    const { buffer, applied } = fixture(sample.count, sample);
    const received = [];
    const plan = planLogPrune({ buffer, key: KEY, writer: WRITER, applied, retainRecords: sample.keep,
      onVerified: (verified) => received.push(verified) });
    assert.ok(plan, `${sample.name}: fixture must prune something`);
    assert.equal(received.length, plan.prunable.length, `${sample.name}: every pruned record is offered exactly once`);
    assert.deepEqual(received.map((row) => row.event.eventId), plan.prunable.map((pair) => pair.eventId),
      `${sample.name}: offered rows are the discarded prefix in file order`);
    if (sample.expected !== undefined) assert.equal(received.length, sample.expected, `${sample.name}: callback count`);
    for (const row of received) {
      assert.equal(row.writer, WRITER);
      assert.ok(Number.isSafeInteger(row.sequence) && row.sequence >= 1);
      assert.ok(row.event.eventId.startsWith('evt-'), `${sample.name}: an unabsorbed row was offered`);
    }
  }
});

test('a refused plan offers no row at all', () => {
  const offered = (args) => {
    const received = [];
    const plan = planLogPrune({ ...args, onVerified: (verified) => received.push(verified) });
    return { plan, received };
  };
  const { buffer, applied } = fixture(500, { keep: 1 });
  // Writer mismatch on the first row: nothing is absorbed, so nothing is offered.
  assert.deepEqual(offered({ buffer, key: KEY, writer: 'another-writer', applied, retainRecords: 1 }),
    { plan: null, received: [] });
  // A tampered MAC in the first record.
  const tampered = Buffer.from(buffer);
  tampered[tampered.indexOf(0x0a) - 1] ^= 0x01;
  assert.deepEqual(offered({ buffer: tampered, key: KEY, writer: WRITER, applied, retainRecords: 1 }),
    { plan: null, received: [] });
  // An unparsable first record.
  const broken = Buffer.from('\u0000 not json\n' + buffer.toString('utf8').split('\n').slice(1).join('\n'));
  assert.deepEqual(offered({ buffer: broken, key: KEY, writer: WRITER, applied, retainRecords: 1 }),
    { plan: null, received: [] });
  // A first row that authenticates but was never absorbed.
  const unabsorbed = { ...applied };
  delete unabsorbed['evt-00000000'];
  assert.deepEqual(offered({ buffer, key: KEY, writer: WRITER, applied: unabsorbed, retainRecords: 1 }),
    { plan: null, received: [] });
  // A torn tail refuses the whole plan before any row is offered.
  const torn = fixture(500, { keep: 1, torn: true });
  const received = [];
  assert.throws(() => planLogPrune({ ...torn, key: KEY, writer: WRITER, retainRecords: 1,
    onVerified: (verified) => received.push(verified) }), (error) => error?.code === 'E_DOMAIN_EVENT_LOG_PARTIAL_TAIL');
  assert.equal(received.length, 0, 'a refused plan must not have offered rows');
});

test('a mid-log refusal offers only the prefix it still discards', () => {
  const { buffer, applied } = fixture(200, { keep: 1 });
  const tampered = Buffer.from(buffer);
  // Break the MAC of record 150: records 0..149 are still absorbed and pruned.
  const lines = tampered.toString('utf8').split('\n');
  lines[150] = lines[150].replace('"mac":"', '"mac":"0');
  const broken = Buffer.from(lines.join('\n'), 'utf8');
  const received = [];
  const plan = planLogPrune({ buffer: broken, key: KEY, writer: WRITER, applied, retainRecords: 1,
    onVerified: (verified) => received.push(verified) });
  assert.ok(plan);
  assert.equal(plan.prunable.length, 150);
  assert.equal(received.length, 150);
  assert.deepEqual(received.map((row) => row.event.eventId), plan.prunable.map((pair) => pair.eventId));
  assert.ok(!received.some((row) => row.event.eventId === 'evt-00000150'), 'the refused row must not be offered');
});

test('the offered rows project evidence byte-identically to the released per-line path', () => {
  const { buffer, applied } = evidenceFixture();
  const released = (() => {
    const plan = planLogPrune({ buffer, key: KEY, writer: WRITER, applied, retainRecords: 1 });
    assert.ok(plan);
    return releasedPrefixEntries(buffer.subarray(0, plan.prefixBytes), WRITER);
  })();
  const candidate = plannedPrefixEntries(buffer, { applied, retainRecords: 1 });
  assert.ok(candidate.plan);
  assert.equal(candidate.received.length, candidate.plan.prunable.length);
  assert.equal(JSON.stringify(candidate.entries), JSON.stringify(released.entries),
    'the evidence the sidecar receives must be byte-identical');
  assert.deepEqual(candidate.experimentIds, released.experimentIds);
  assert.deepEqual(candidate.mentioned, released.mentioned);
  // The fixture must actually carry evidence, or the comparison is vacuous.
  assert.deepEqual(candidate.entries.map((entry) => entry.experimentId), ['exp-a', 'exp-b']);
  assert.equal(candidate.entries[1].evidence.durable.pluginName, 'plugin:b');
  assert.equal(candidate.entries[1].evidence.latestObservation.latency, 3);
  assert.equal(candidate.entries[1].evidence.runtimeRecovered, false);
  // evt-7 is inside the retained tail: its canary observation must not leak into
  // the evidence the prefix externalizes.
  assert.equal(candidate.entries[1].evidence.canary, null);
});

test('the discarded prefix is parsed and verified once, not twice', () => {
  const { buffer, applied } = fixture(2000, { keep: 1 });
  const released = () => {
    const plan = planLogPrune({ buffer, key: KEY, writer: WRITER, applied, retainRecords: 1 });
    const index = createEventBridgeEvidenceIndex({ key: KEY, trustedWriters: [WRITER] });
    for (const line of buffer.subarray(0, plan.prefixBytes).toString('utf8').split('\n')) index.consume(line);
    return plan;
  };
  const candidate = () => {
    const index = createEventBridgeEvidenceIndex({ key: KEY, trustedWriters: [WRITER] });
    return planLogPrune({ buffer, key: KEY, writer: WRITER, applied, retainRecords: 1,
      onVerified: (verified) => index.consumeVerified(verified) });
  };
  const nativeParse = JSON.parse;
  const nativeHmac = crypto.createHmac;
  let parses = 0;
  let hmacs = 0;
  try {
    JSON.parse = (...args) => { parses += 1; return nativeParse(...args); };
    crypto.createHmac = (...args) => { hmacs += 1; return nativeHmac(...args); };
    released();
    const releasedCounts = { parses, hmacs };
    parses = 0;
    hmacs = 0;
    const plan = candidate();
    const candidateCounts = { parses, hmacs };
    assert.ok(plan !== null && plan.prunable.length === 1999);
    assert.equal(releasedCounts.parses - candidateCounts.parses, plan.prunable.length,
      'one JSON.parse per discarded record must leave the second pass');
    assert.equal(releasedCounts.hmacs - candidateCounts.hmacs, plan.prunable.length,
      'one HMAC verification per discarded record must leave the second pass');
  } finally {
    JSON.parse = nativeParse;
    crypto.createHmac = nativeHmac;
  }
});

test('consumeVerified refuses anything that was not authenticated for this key', () => {
  const index = createEventBridgeEvidenceIndex({ key: KEY, trustedWriters: [WRITER] });
  const event = { eventId: 'evt-x', experimentId: 'exp-x', eventType: 'measurement-completed', measurement: { latency: 1 } };
  // A hand-written "record" is exactly the bypass this must not allow.
  assert.throws(() => index.consumeVerified({ event, writer: WRITER, sequence: 1 }), TypeError);
  const genuine = verifyEventBridgeEnvelope(JSON.parse(JSON.stringify(signEventBridgeEnvelope(event, { key: KEY, writer: WRITER, sequence: 1 }))), KEY);
  assert.ok(genuine, 'the fixture record must verify');
  assert.throws(() => index.consumeVerified({ ...genuine }), TypeError,
    'a copy of a verified record is not a verified record');
  assert.throws(() => index.consumeVerified(structuredClone(genuine)), TypeError,
    'a structured clone of a verified record is not a verified record');
  // A row verified under another key is bound to that key and refused here.
  const otherKey = 'c'.repeat(64);
  const foreign = verifyEventBridgeEnvelope(JSON.parse(JSON.stringify(signEventBridgeEnvelope(event, { key: otherKey, writer: WRITER, sequence: 1 }))), otherKey);
  assert.ok(foreign);
  assert.throws(() => index.consumeVerified(foreign), TypeError);
  // Content that is not frozen is refused as well: the projection may only read
  // what the MAC covered. `genuine` came from the two-argument path, which stays
  // writable by design, so it can never be projected as authenticated evidence.
  assert.equal(Object.isFrozen(genuine), false);
  assert.throws(() => index.consumeVerified(genuine), TypeError);
  // Freezing a copy does not make it authenticated content either.
  const frozenCopy = Object.freeze({ event: Object.freeze(structuredClone(event)), writer: WRITER, sequence: 1 });
  assert.throws(() => index.consumeVerified(frozenCopy), TypeError,
    'a hand-frozen record carries no credential');
  // The rows `planLogPrune()` hands out are accepted, and only those.
  const { buffer, applied } = fixture(4, { keep: 1 });
  const plan = planLogPrune({ buffer, key: KEY, writer: WRITER, applied, retainRecords: 1,
    onVerified: (verified) => assert.equal(index.consumeVerified(verified).experimentId, 'r13') });
  assert.equal(plan.prunable.length, 3);
});

test('the plan is byte-identical with and without onVerified, and costs the same passes', () => {
  const nativeParse = JSON.parse;
  const nativeHmac = crypto.createHmac;
  const countPasses = (call) => {
    let parses = 0;
    let hmacs = 0;
    JSON.parse = (...args) => { parses += 1; return nativeParse(...args); };
    crypto.createHmac = (...args) => { hmacs += 1; return nativeHmac(...args); };
    try { const plan = call(); return { plan, parses, hmacs }; }
    finally { JSON.parse = nativeParse; crypto.createHmac = nativeHmac; }
  };
  for (const sample of CASES) {
    const { buffer, applied } = fixture(sample.count, sample);
    const identity = { dev: '1', ino: '2' };
    const args = { buffer, key: KEY, writer: WRITER, applied, retainRecords: sample.keep, identity };
    const offered = [];
    const withCallback = countPasses(() => planLogPrune({ ...args, onVerified: (verified) => offered.push(verified) }));
    const withoutCallback = countPasses(() => planLogPrune(args));
    assert.ok(withCallback.plan, `${sample.name}: fixture must prune something`);
    assert.equal(JSON.stringify(withCallback.plan), JSON.stringify(withoutCallback.plan),
      `${sample.name}: offering rows must not move a single planned byte`);
    assert.equal(withCallback.parses, withoutCallback.parses,
      `${sample.name}: the same number of lines is parsed either way`);
    assert.equal(withCallback.hmacs, withoutCallback.hmacs,
      `${sample.name}: the same number of verifications runs either way`);
    assert.equal(offered.length, withoutCallback.plan.prunable.length,
      `${sample.name}: the callback sees exactly the discarded records`);
    // The offered rows are receipts of the plan's own records, in file order.
    assert.deepEqual(offered.map((row) => row.event.eventId),
      withoutCallback.plan.prunable.map((pair) => pair.eventId));
    const index = createEventBridgeEvidenceIndex({ key: KEY, trustedWriters: [WRITER] });
    for (const row of offered) index.consumeVerified(row);
  }
});

// --- the receipt's content is immutable ---------------------------------------
//
// `authenticateEventBridgeLine(line, key, { receipt: true })` mints a credential
// the evidence index accepts without verifying again, so the projection has to
// read the same content the MAC covered. The credential is minted over that
// function's own `JSON.parse` product, which it freezes before the credential
// exists, so the caller never holds the projected content. These tests pin the
// invariant positively: the receipt is frozen everywhere, the projection still
// reads the authenticated values, and the deterministic entry refuses anything
// that is not log text.

/** A row touching every branch `applyRow()` and `project()` read from. */
function richEvent() {
  return {
    eventId: 'evt-rich',
    experimentId: 'exp-rich',
    eventType: 'promotion-succeeded',
    measurement: { latency: 12, sideEffects: ['none'], nested: { depth: 2 } },
    evidence: { runtimeRecovered: true, gates: { workflowBenefit: true } },
    promotion: { pluginName: 'plugin:r', promotionTimestamp: '2026-01-02T00:00:00.000Z' },
    canary: { observations: [{ step: 1, runtimeRecovered: true }], healthObservationWindow: 2 },
    audit: { at: '2026-01-01T00:00:00.000Z' },
  };
}

/** Every object and array reachable from `root`, the row itself excluded. */
function reachableObjects(root) {
  const found = [];
  const pending = [root];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object') continue;
    found.push(value);
    for (const key of Object.keys(value)) pending.push(value[key]);
  }
  return found;
}

test('a receipt freezes the row and its whole event tree, and the projection reads the authenticated content', () => {
  const event = richEvent();
  const envelope = JSON.parse(JSON.stringify(signEventBridgeEnvelope(event, { key: KEY, writer: WRITER, sequence: 1 })));
  const authenticated = authenticateEventBridgeLine(JSON.stringify(envelope), KEY, { receipt: true });
  assert.ok(authenticated, 'the fixture must authenticate');
  assert.equal(authenticated.mac, envelope.mac, 'the receipt reports the line\'s own MAC');
  const row = authenticated.verified;
  assert.notEqual(row.event, event, 'the receipt covers the parsed line, not the caller\'s object');
  // Every layer is frozen: the row, its event, and each nested object and array.
  assert.equal(Object.isFrozen(row), true);
  const nodes = reachableObjects(row);
  assert.deepEqual(nodes.map((node) => Object.isFrozen(node)), nodes.map(() => true),
    'every object and array reachable from the receipt must be frozen');
  assert.ok(nodes.includes(row.event.measurement), 'the walk must reach the measurement subtree');
  assert.ok(nodes.includes(row.event.canary.observations), 'the walk must reach the canary observation array');
  assert.ok(nodes.includes(row.event.audit) && nodes.includes(row.event.promotion) && nodes.includes(row.event.evidence),
    'the walk must reach audit, promotion and evidence');

  // Writes are refused in modules (strict mode) instead of silently disappearing.
  const writes = [
    () => { row.writer = 'another-writer'; },
    () => { row.sequence = 99; },
    () => { row.event = {}; },
    () => { row.event.eventType = 'canary-passed'; },
    () => { row.event.experimentId = 'exp-other'; },
    () => { row.event.measurement.latency = 999; },
    () => { row.event.measurement.nested.depth = 5; },
    () => { row.event.measurement.sideEffects.push('forged'); },
    () => { row.event.evidence.runtimeRecovered = false; },
    () => { row.event.evidence.gates.workflowBenefit = false; },
    () => { row.event.promotion.pluginName = 'plugin:forged'; },
    () => { row.event.canary.healthObservationWindow = 9; },
    () => { row.event.canary.observations[0].step = 7; },
    () => { row.event.canary.observations.push({ step: 2 }); },
    () => { row.event.audit.at = '2027-01-01T00:00:00.000Z'; },
    () => { delete row.event.measurement.latency; },
  ];
  for (const write of writes) assert.throws(write, TypeError, 'a receipt must not be writable');

  // Nothing above changed the content, and the projection reads exactly it.
  assert.equal(JSON.stringify(row.event), JSON.stringify(event));
  const index = createEventBridgeEvidenceIndex({ key: KEY, trustedWriters: [WRITER] });
  assert.deepEqual(index.consumeVerified(row), { experimentId: 'exp-rich', eventType: 'promotion-succeeded' });
  const evidence = index.project('exp-rich');
  assert.equal(evidence.capturedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(evidence.latestObservation.latency, 12);
  assert.equal(evidence.runtimeRecovered, true);
  assert.equal(evidence.gateEvidence.gates.workflowBenefit, true);
  assert.equal(evidence.durable.pluginName, 'plugin:r');
  // The canary branch is projected from its own receipt, also frozen.
  const canaryEnvelope = JSON.parse(JSON.stringify(signEventBridgeEnvelope({
    eventId: 'evt-rich-canary',
    experimentId: 'exp-rich',
    eventType: 'canary-passed',
    canary: { observations: [{ step: 1, runtimeRecovered: true }], healthObservationWindow: 2 },
  }, { key: KEY, writer: WRITER, sequence: 2 })));
  const canaryRow = authenticateEventBridgeLine(JSON.stringify(canaryEnvelope), KEY, { receipt: true });
  assert.ok(canaryRow);
  assert.deepEqual(index.consumeVerified(canaryRow.verified), { experimentId: 'exp-rich', eventType: 'canary-passed' });
  const withCanary = index.project('exp-rich');
  assert.equal(withCanary.canary.healthObservationWindow, 2);
  assert.deepEqual(withCanary.canary.observations, [{ step: 1, runtimeRecovered: true }]);
});

test('the two-argument verification authenticates without minting a receipt', () => {
  const event = richEvent();
  const envelope = signEventBridgeEnvelope(event, { key: KEY, writer: WRITER, sequence: 1 });
  const row = verifyEventBridgeEnvelope(envelope, KEY);
  assert.ok(row);
  // The historical contract is untouched: no freeze anywhere, on the row or on
  // the caller's envelope.
  assert.equal(Object.isFrozen(row), false);
  assert.equal(Object.isFrozen(row.event), false);
  assert.deepEqual(reachableObjects(envelope).map((node) => Object.isFrozen(node)),
    reachableObjects(envelope).map(() => false));
  // Which means both are still writable after verification.
  row.writer = 'rewritten';
  row.event.measurement.latency = 13;
  envelope.event.audit.at = '2026-02-02T00:00:00.000Z';
  assert.equal(row.writer, 'rewritten');
  assert.equal(envelope.event.measurement.latency, 13);
  assert.equal(row.event.audit.at, '2026-02-02T00:00:00.000Z');
  // And the receipt the evidence index accepts cannot come from here: a plain
  // verification is a read, not a credential.
  const index = createEventBridgeEvidenceIndex({ key: KEY, trustedWriters: [WRITER] });
  assert.throws(() => index.consumeVerified(row), TypeError,
    'the public verification path must not produce trustworthy evidence');
});

test('authenticateEventBridgeLine authenticates one line and refuses everything else', () => {
  const index = createEventBridgeEvidenceIndex({ key: KEY, trustedWriters: [WRITER] });
  const event = richEvent();
  const envelope = signEventBridgeEnvelope(event, { key: KEY, writer: WRITER, sequence: 3 });
  const line = JSON.stringify(envelope);
  // Text that does not parse, or parses to something that is not an envelope.
  for (const text of ['', 'not json', '{"schema":2}', '[1,2,3]', 'null', line.slice(0, -8)]) {
    assert.equal(authenticateEventBridgeLine(text, KEY), null, `${JSON.stringify(text)} must not authenticate`);
    assert.equal(authenticateEventBridgeLine(text, KEY, { receipt: true }), null);
  }
  // Text under a key that did not sign it.
  assert.equal(authenticateEventBridgeLine(line, 'c'.repeat(64)), null);
  assert.equal(authenticateEventBridgeLine(line, 'short'), null);
  // The successful answer carries the row and the MAC of the same parse.
  const plain = authenticateEventBridgeLine(line, KEY);
  assert.deepEqual(Object.keys(plain).sort(), ['mac', 'verified']);
  assert.equal(plain.mac, envelope.mac);
  assert.deepEqual(plain.verified,
    { event: JSON.parse(line).event, writer: WRITER, sequence: 3 });
  // Without `receipt` nothing is frozen and no credential exists.
  assert.equal(Object.isFrozen(plain.verified), false);
  assert.equal(Object.isFrozen(plain.verified.event), false);
  assert.throws(() => index.consumeVerified(plain.verified), TypeError,
    'only the receipt form is projectable evidence');
  // A receipt reports the same MAC and is accepted by the index.
  const receipted = authenticateEventBridgeLine(line, KEY, { receipt: true });
  assert.equal(receipted.mac, envelope.mac);
  assert.deepEqual(index.consumeVerified(receipted.verified),
    { experimentId: 'exp-rich', eventType: 'promotion-succeeded' });
  // The projected content is the authenticated one; the caller's copy of the
  // event is neither shared with it nor able to move it afterwards.
  assert.notEqual(receipted.verified.event, event);
  event.measurement.latency = 9999;
  event.canary.observations.push({ step: 7 });
  const evidence = index.project('exp-rich');
  assert.equal(evidence.latestObservation.latency, 12);
  assert.equal(evidence.durable.pluginName, 'plugin:r');
  assert.equal(evidence.runtimeRecovered, true);
});

test('the trusted entry takes log text, so it cannot be handed a caller-owned object graph', () => {
  const event = richEvent();
  const envelope = signEventBridgeEnvelope(event, { key: KEY, writer: WRITER, sequence: 1 });
  // An envelope object is not a line: the entry parses its own bytes or nothing.
  assert.equal(authenticateEventBridgeLine(envelope, KEY, { receipt: true }), null);
  assert.equal(authenticateEventBridgeLine(envelope, KEY), null);
  // The receipt it does mint is a separate parse product, so writing to the
  // caller's objects afterwards leaves the authenticated content intact.
  const receipted = authenticateEventBridgeLine(JSON.stringify(envelope), KEY, { receipt: true });
  assert.ok(receipted);
  event.measurement.latency = 999;
  event.canary.observations.push({ step: 7 });
  assert.equal(receipted.verified.event.measurement.latency, 12);
  assert.deepEqual(receipted.verified.event.canary.observations, [{ step: 1, runtimeRecovered: true }]);
});

test('the retained quota counts only complete records verified for the expected writer', () => {
  const valid = [];
  const applied = {};
  for (let index = 0; index < 3; index += 1) {
    const eventId = `evt-quota-${index}`;
    const envelope = signEventBridgeEnvelope(
      { eventId, experimentId: 'quota', eventType: 'measurement-completed' },
      { key: KEY, writer: WRITER, sequence: index + 1 },
    );
    applied[eventId] = envelope.mac;
    valid.push(JSON.stringify(envelope));
  }
  const wrongWriter = JSON.stringify(signEventBridgeEnvelope(
    { eventId: 'evt-wrong-writer', experimentId: 'quota', eventType: 'measurement-completed' },
    { key: KEY, writer: 'another-writer', sequence: 4 },
  ));
  const validEnvelope = signEventBridgeEnvelope(
    { eventId: 'evt-wrong-mac', experimentId: 'quota', eventType: 'measurement-completed' },
    { key: KEY, writer: WRITER, sequence: 4 },
  );
  const wrongMac = JSON.stringify({ ...validEnvelope, mac: '0'.repeat(64) });
  const badCases = [
    ['malformed JSON', 'not json'],
    ['JSON null', 'null'],
    ['JSON non-envelope', JSON.stringify({ hello: 'world' })],
    ['wrong writer', wrongWriter],
    ['wrong MAC', wrongMac],
  ];

  for (const [label, badLine] of badCases) {
    const buffer = Buffer.from(`${valid.join('\n')}\n${badLine}\n`, 'utf8');
    for (const keep of [1, 2]) {
      const plan = planLogPrune({ buffer, key: KEY, writer: WRITER, applied, retainRecords: keep });
      assert.ok(plan, `${label} (keep ${keep}): the older verified records must still be reclaimable`);
      const pruneCount = 3 - keep;
      const expectedPrunedIds = valid.slice(0, pruneCount).map((line) => JSON.parse(line).event.eventId);
      assert.deepEqual(plan.prunable.map((pair) => pair.eventId), expectedPrunedIds,
        `${label} (keep ${keep}): only verified records are pruned`);
      assert.equal(plan.boundaryRecords, pruneCount,
        `${label} (keep ${keep}): boundaryRecords equals the number of pruned records`);
      const expectedPrefix = Buffer.from(`${valid.slice(0, pruneCount).join('\n')}\n`, 'utf8');
      const expectedTail = Buffer.from(`${valid.slice(pruneCount).join('\n')}\n${badLine}\n`, 'utf8');
      assert.equal(plan.prefixBytes, expectedPrefix.length,
        `${label} (keep ${keep}): prefix ends after the pruned verified records`);
      assert.deepEqual(buffer.subarray(0, plan.prefixBytes), expectedPrefix);
      assert.deepEqual(buffer.subarray(plan.prefixBytes), expectedTail,
        `${label} (keep ${keep}): all newest keep verified records and the bad line stay in the tail`);
      assert.equal(plan.tail.bytes, expectedTail.length);
      assert.equal(plan.tail.digest, digestLogBytes(KEY, expectedTail));
      assert.equal(plan.prior.bytes, buffer.length);
      assert.equal(plan.prior.digest, digestLogBytes(KEY, buffer));
      const latestId = JSON.parse(valid[2]).event.eventId;
      assert.ok(!plan.prunable.some((pair) => pair.eventId === latestId),
        `${label} (keep ${keep}): the newest verified record is never pruned`);
    }
  }
});
