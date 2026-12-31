import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSharedExperience } from '../lib/shared-experience.js';
import { parseConclusionStrategy, strategyFingerprint } from '../lib/experience-plan.js';

const TARGET = 'plugin:edge-cache';
const VERSIONS = Object.freeze({ dsh: '3.1.0', cordis: '0.2.5', evolution: '0.2.3' });
const FINGERPRINT = '0123456789abcdef';
const ORIGIN = 'test-origin';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-conclusion-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function open(t) {
  const store = openSharedExperience(temporary(t));
  t.after(() => { try { store.close(); } catch { /* already closed by the test */ } });
  return store;
}

let sequence = 0;
const at = (day) => `2026-11-${String(day).padStart(2, '0')}T00:00:00.000Z`;

function conclude(over = {}) {
  sequence += 1;
  return {
    experimentId: over.experimentId ?? `exp-${sequence}`,
    target: TARGET,
    strategy: 'prewarm cache',
    strategyFingerprint: FINGERPRINT,
    rootCause: 'cache warms before dependencies',
    failureMode: 'timeout',
    decision: 'adopted',
    metrics: { latencyMs: -40 },
    applicability: VERSIONS,
    occurredAt: at(1),
    ...over,
  };
}

test('adopted is a success; a same-identity no-benefit corrects it into REGRESSED', (t) => {
  const store = open(t);
  const adopted = store.recordConclusion(conclude({ experimentId: 'exp-a', decision: 'adopted', occurredAt: at(1) }), ORIGIN);
  assert.equal(adopted.committed, true);
  assert.equal(adopted.duplicate, false);
  assert.match(adopted.knowledgeKey, /^knowledge:[a-f0-9]{32}$/);
  let found = store.findConclusions({ target: TARGET, applicability: VERSIONS });
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].decision, 'adopted');
  assert.equal(found.matches[0].outcome, 'success');
  assert.equal(found.matches[0].state, 'KNOWN');
  assert.equal(found.matches[0].regressionCount, 0);
  assert.equal(found.matches[0].sameApplicability, true);
  assert.deepEqual(found.matches[0].applicability, VERSIONS);
  assert.deepEqual(found.best, found.matches[0]);

  const noBenefit = store.recordConclusion(conclude({ experimentId: 'exp-b', decision: 'no-benefit', occurredAt: at(2) }), ORIGIN);
  // The same (problem, strategy, root cause, versions) shares one knowledge
  // key, so the new verdict merges into the recorded success.
  assert.equal(noBenefit.knowledgeKey, adopted.knowledgeKey);
  found = store.findConclusions({ target: TARGET, applicability: VERSIONS });
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].decision, 'no-benefit');
  assert.equal(found.matches[0].outcome, 'failure');
  assert.equal(found.matches[0].state, 'REGRESSED');
  assert.equal(found.matches[0].regressionCount, 1);
  assert.equal(found.matches[0].count, 2);
});

test('a different version is a different fact and cannot demote the other version', (t) => {
  const store = open(t);
  const old = store.recordConclusion(conclude({ experimentId: 'exp-old', applicability: { ...VERSIONS, dsh: '3.1.0' } }), ORIGIN);
  const next = store.recordConclusion(conclude({ experimentId: 'exp-new', decision: 'no-benefit', applicability: { ...VERSIONS, dsh: '4.0.0' }, occurredAt: at(3) }), ORIGIN);
  assert.notEqual(old.knowledgeKey, next.knowledgeKey);
  const all = store.findConclusions({ target: TARGET });
  assert.equal(all.matches.length, 2);
  const current = store.findConclusions({ target: TARGET, applicability: { ...VERSIONS, dsh: '4.0.0' } });
  assert.equal(current.matches.filter((match) => match.sameApplicability).length, 1);
  const previous = all.matches.find((match) => match.knowledgeKey === old.knowledgeKey);
  assert.equal(previous.state, 'KNOWN');
  assert.equal(previous.regressionCount, 0);
});

test('insufficient-evidence is neutral and does not demote a recorded success', (t) => {
  const store = open(t);
  const adopted = store.recordConclusion(conclude({ experimentId: 'exp-a', decision: 'adopted' }), ORIGIN);
  const insufficient = store.recordConclusion(conclude({ experimentId: 'exp-i', decision: 'insufficient-evidence', occurredAt: at(2) }), ORIGIN);
  assert.equal(adopted.knowledgeKey, insufficient.knowledgeKey);
  const found = store.findConclusions({ target: TARGET, applicability: VERSIONS });
  assert.equal(found.matches[0].decision, 'adopted', 'a neutral write must not erase the effective adopted verdict');
  assert.equal(found.matches[0].outcome, 'neutral');
  assert.equal(found.matches[0].state, 'KNOWN');
  assert.equal(found.matches[0].regressionCount, 0);
});

test('a replayed id is a duplicate; the same id with different content conflicts', (t) => {
  const store = open(t);
  const first = store.recordConclusion(conclude({ experimentId: 'exp-replay', occurredAt: at(5) }), ORIGIN);
  const replay = store.recordConclusion(conclude({ experimentId: 'exp-replay', occurredAt: at(5) }), ORIGIN);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.committed, true);
  assert.equal(replay.knowledgeKey, first.knowledgeKey);
  assert.deepEqual(store.stats(), { events: 1, knowledge: 1 });
  // Identity is (origin, experiment, decision, versions); the wall clock is not
  // part of it, so a re-derivation with another timestamp must not rewrite it.
  assert.throws(() => store.recordConclusion(conclude({ experimentId: 'exp-replay', occurredAt: at(6) }), ORIGIN),
    /E_EXPERIENCE_EVENT_CONFLICT/);
});

test('findConclusions filters by fingerprint and never claims unknown versions', (t) => {
  const store = open(t);
  store.recordConclusion(conclude({ experimentId: 'exp-a', decision: 'no-benefit' }), ORIGIN);
  const byFingerprint = store.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT });
  assert.equal(byFingerprint.matches.length, 1);
  assert.equal(store.findConclusions({ target: TARGET, strategyFingerprint: 'ffffffffffffffff' }).matches.length, 0);
  const unknown = store.findConclusions({
    target: TARGET,
    applicability: { dsh: '3.1.0', cordis: 'unknown', evolution: '0.2.3' },
  });
  assert.equal(unknown.matches[0].sameApplicability, false);
  assert.equal(store.findConclusions({ target: TARGET, window: 1 }).considered, 1);
  assert.equal(store.findConclusions({ target: TARGET, window: 0 }).considered, 1);
  // The read is read-only: the same answer is returned twice.
  assert.deepEqual(store.findConclusions({ target: TARGET }), store.findConclusions({ target: TARGET }));
});

test('discover is bounded and keeps a conclusion strategy parseable', (t) => {
  const store = open(t);
  store.recordConclusion(conclude({ experimentId: 'exp-a', decision: 'adopted' }), ORIGIN);
  store.recordConclusion(conclude({ experimentId: 'exp-b', target: 'tool:read_file', decision: 'no-benefit', occurredAt: at(2) }), ORIGIN);
  const all = store.discover();
  assert.equal(all.source, 'shared-knowledge');
  assert.equal(all.count, 2);
  assert.equal(all.considered, 2);
  assert.equal(all.truncated, false);
  for (const record of all.records) {
    const parsed = parseConclusionStrategy(record.strategy);
    assert.ok(parsed, 'a stored conclusion strategy must stay parseable JSON');
    assert.equal(parsed.fingerprint, FINGERPRINT);
    assert.equal(parsed.dsh, '3.1.0');
  }
  const windowed = store.discover({ window: 1 });
  assert.equal(windowed.considered, 1);
  assert.equal(windowed.truncated, true);
  assert.equal(windowed.records.length, 1);
});

test('pathological applicability versions keep the strategy parseable and the conclusion findable', (t) => {
  const store = open(t);
  // Each version is exactly 64 characters inside the allowed version bound,
  // but JSON-escaping three of them made the serialized strategy exceed the
  // 360-character dimension bound and knowledge.js truncated it into non-JSON.
  const pathological = {
    dsh: '\\'.repeat(64),
    cordis: '\\'.repeat(64),
    evolution: '\\'.repeat(64),
  };
  const result = store.recordConclusion(conclude({
    experimentId: 'exp-pathological-versions',
    applicability: pathological,
    occurredAt: at(8),
  }), ORIGIN);
  assert.equal(result.committed, true);
  const found = store.findConclusions({
    target: TARGET,
    applicability: pathological,
    strategyFingerprint: FINGERPRINT,
  });
  assert.ok(found.matches.length >= 1, 'a recorded conclusion must remain findable under the same versions');
  assert.equal(found.matches[0].decision, 'adopted');
  const [record] = store.discover({ window: 500 }).records;
  assert.ok(record.strategy.length <= 360, `strategy JSON exceeded 360 characters (${record.strategy.length})`);
  const parsed = parseConclusionStrategy(record.strategy);
  assert.ok(parsed, 'a stored conclusion strategy must stay parseable JSON');
  assert.equal(parsed.fingerprint, FINGERPRINT);
  assert.notEqual(parsed.dsh, pathological.dsh, 'the pathological version is normalized instead of overflowing');
  assert.match(parsed.dsh, /#[a-f0-9]{16}$/, 'normalization carries a digest suffix');
  assert.equal(found.matches[0].sameApplicability, true, 'the normalized version still matches on read');

  // A normal short-version conclusion keeps its full applicability verbatim.
  store.recordConclusion(conclude({
    experimentId: 'exp-short-versions',
    strategy: 'short version strategy',
    strategyFingerprint: '1111111111111111',
    occurredAt: at(9),
  }), ORIGIN);
  const shortRecord = store.discover({ window: 500 }).records
    .find((row) => parseConclusionStrategy(row.strategy)?.fingerprint === '1111111111111111');
  assert.ok(shortRecord);
  const shortParsed = parseConclusionStrategy(shortRecord.strategy);
  assert.equal(shortParsed.dsh, VERSIONS.dsh);
  assert.equal(shortParsed.cordis, VERSIONS.cordis);
  assert.equal(shortParsed.evolution, VERSIONS.evolution);
});

test('a 16-character fingerprint leaves room for 64-character versions without normalizing them', (t) => {
  const store = open(t);
  // Each version is 64 characters. With a 16-character fingerprint the complete
  // six-key strategy JSON is about 351 characters, inside the 360-character
  // dimension bound, so it must be stored verbatim instead of being normalized
  // against a worst-case 32-character fingerprint.
  const v = '\\'.repeat(17) + 'a'.repeat(47);
  assert.equal(v.length, 64);
  const applicability = { dsh: v, cordis: v, evolution: v };
  const strategyFingerprint = '0123456789abcdef';
  const input = conclude({
    experimentId: 'exp-exact-boundary-versions',
    strategy: 'a',
    strategyFingerprint,
    decision: 'adopted',
    applicability,
    occurredAt: at(10),
  });
  const result = store.recordConclusion(input, ORIGIN);
  assert.equal(result.committed, true);
  assert.equal(result.duplicate, false);

  const records = store.discover({ window: 500 }).records;
  assert.equal(records.length, 1);
  const record = records[0];
  assert.ok(record.strategy.length <= 360, `strategy JSON exceeded 360 characters (${record.strategy.length})`);
  const parsed = parseConclusionStrategy(record.strategy);
  assert.ok(parsed, 'a stored conclusion strategy must stay parseable JSON');
  assert.equal(parsed.dsh, v, 'dsh version must survive byte-for-byte');
  assert.equal(parsed.cordis, v, 'cordis version must survive byte-for-byte');
  assert.equal(parsed.evolution, v, 'evolution version must survive byte-for-byte');
  assert.equal(parsed.fingerprint, strategyFingerprint);

  const found = store.findConclusions({ target: TARGET, applicability, strategyFingerprint });
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].sameApplicability, true);
  assert.equal(found.matches[0].decision, 'adopted');
  assert.equal(found.matches[0].applicability.dsh, v);
  assert.equal(found.matches[0].applicability.cordis, v);
  assert.equal(found.matches[0].applicability.evolution, v);

  const replay = store.recordConclusion(input, ORIGIN);
  assert.equal(replay.duplicate, true, 'the same conclusion replays as the same knowledge identity');
  assert.equal(replay.knowledgeKey, result.knowledgeKey);
});

test('a later neutral write cannot erase an older substantive adoption regardless of write order', (t) => {
  const identity = {
    target: TARGET,
    strategy: 'prewarm cache',
    strategyFingerprint: FINGERPRINT,
    rootCause: 'cache warms before dependencies',
    applicability: VERSIONS,
  };
  // Neutral newer fact written first, then the older substantive adoption
  // backfilled afterwards. Effective verdict must be order-independent.
  const backfilled = open(t);
  backfilled.recordConclusion(conclude({
    ...identity,
    experimentId: 'exp-neutral-newer',
    decision: 'insufficient-evidence',
    occurredAt: '2026-01-02T00:00:00.000Z',
  }), ORIGIN);
  backfilled.recordConclusion(conclude({
    ...identity,
    experimentId: 'exp-adopted-older',
    decision: 'adopted',
    occurredAt: '2026-01-01T00:00:00.000Z',
  }), ORIGIN);
  const foundBackfilled = backfilled.findConclusions({
    target: TARGET,
    applicability: VERSIONS,
    strategyFingerprint: FINGERPRINT,
  });
  assert.equal(foundBackfilled.matches.length, 1);
  assert.equal(foundBackfilled.matches[0].decision, 'adopted');

  // The ordinary chronological order still returns the adoption.
  const chronological = open(t);
  chronological.recordConclusion(conclude({
    ...identity,
    experimentId: 'exp-adopted-older-2',
    decision: 'adopted',
    occurredAt: '2026-01-01T00:00:00.000Z',
  }), ORIGIN);
  chronological.recordConclusion(conclude({
    ...identity,
    experimentId: 'exp-neutral-newer-2',
    decision: 'insufficient-evidence',
    occurredAt: '2026-01-02T00:00:00.000Z',
  }), ORIGIN);
  const foundChronological = chronological.findConclusions({
    target: TARGET,
    applicability: VERSIONS,
    strategyFingerprint: FINGERPRINT,
  });
  assert.equal(foundChronological.matches[0].decision, 'adopted');

  // A substantive verdict that is actually newer still supersedes an older
  // adoption (no regression of the existing precedence rule).
  const superseded = open(t);
  superseded.recordConclusion(conclude({
    ...identity,
    experimentId: 'exp-adopted-oldest',
    decision: 'adopted',
    occurredAt: '2026-01-01T00:00:00.000Z',
  }), ORIGIN);
  superseded.recordConclusion(conclude({
    ...identity,
    experimentId: 'exp-regression-newest',
    decision: 'regression',
    occurredAt: '2026-01-03T00:00:00.000Z',
  }), ORIGIN);
  assert.equal(superseded.findConclusions({
    target: TARGET,
    applicability: VERSIONS,
    strategyFingerprint: FINGERPRINT,
  }).matches[0].decision, 'regression');
});

test('all eight recorded conclusion metrics survive discovery projection', (t) => {
  const store = open(t);
  const metrics = {
    successRateDelta: 0.25,
    errorsDelta: -2,
    failuresDelta: -1,
    turnsDelta: -3,
    toolCallsDelta: -4,
    tokensDelta: -500,
    durationMsDelta: -1200,
    correctDelta: 1,
  };
  store.recordConclusion(conclude({
    experimentId: 'exp-eight-metrics',
    metrics,
    occurredAt: at(10),
  }), ORIGIN);
  const [record] = store.discover({ window: 500 }).records;
  const keys = Object.keys(record.metrics);
  for (const name of Object.keys(metrics)) {
    const projected = name.toLowerCase();
    assert.ok(Object.hasOwn(record.metrics, projected),
      `${projected} must not be dropped by the projection cap (got ${keys.join(', ')})`);
  }
});

test('hostile and oversized conclusion text is cleaned and bounded', (t) => {
  const store = open(t);
  const result = store.recordConclusion(conclude({
    experimentId: 'exp-hostile',
    strategy: `\u0000prewarm\u0001 cache ${'x'.repeat(4000)}`,
    rootCause: `cache warms\u0000 before ${'y'.repeat(4000)}`,
    failureMode: `time\u0000out ${'z'.repeat(4000)}`,
    applicability: { dsh: '3.1.0', cordis: 'c'.repeat(200), evolution: '0.2.3' },
    metrics: { latencyMs: 12, broken: Number.NaN, text: 'ignored', extra: 1, a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 },
    occurredAt: at(7),
  }), ORIGIN);
  assert.equal(result.committed, true);
  const [record] = store.discover().records;
  const strategies = parseConclusionStrategy(record.strategy);
  assert.ok(strategies);
  assert.ok(strategies.approach.length <= 160);
  assert.ok(!/[\u0000-\u001f]/.test(strategies.approach));
  assert.ok(record.rootCause.length <= 400);
  assert.ok(!/[\u0000-\u001f]/.test(record.rootCause));
  assert.ok(record.failureMode.length <= 400);
  assert.ok(!/[\u0000-\u001f]/.test(record.failureMode));
  const found = store.findConclusions({ target: TARGET, applicability: { dsh: '3.1.0', cordis: 'c'.repeat(200), evolution: '0.2.3' } });
  assert.equal(found.matches[0].applicability.cordis.length, 64);
  assert.equal(found.matches[0].sameApplicability, true);
});

test('invalid conclusion inputs fail with their own codes', (t) => {
  const store = open(t);
  assert.throws(() => store.recordConclusion(conclude({ experimentId: 'bad id!' }), ORIGIN), /E_EXPERIENCE_CONCLUSION_EXPERIMENT/);
  assert.throws(() => store.recordConclusion(conclude({ decision: 'accepted' }), ORIGIN), /E_EXPERIENCE_CONCLUSION_DECISION/);
  assert.throws(() => store.recordConclusion(conclude({ strategyFingerprint: 'not-hex' }), ORIGIN), /E_EXPERIENCE_CONCLUSION_FINGERPRINT/);
  assert.throws(() => store.recordConclusion(conclude({ occurredAt: 'yesterday' }), ORIGIN), /E_EXPERIENCE_CONCLUSION_TIME/);
  assert.throws(() => store.recordConclusion(conclude({ strategy: '   ' }), ORIGIN), /E_EXPERIENCE_CONCLUSION_STRATEGY/);
  assert.throws(() => store.findConclusions({ target: '' }), /E_EXPERIENCE_CONCLUSION_TARGET/);
  assert.throws(() => store.findConclusions({ target: TARGET, strategyFingerprint: 'zz' }), /E_EXPERIENCE_CONCLUSION_FINGERPRINT/);
});

test('conclusion reads and writes refuse a closed store', (t) => {
  const store = open(t);
  store.close();
  assert.throws(() => store.recordConclusion(conclude(), ORIGIN), /E_EXPERIENCE_CLOSED/);
  assert.throws(() => store.findConclusions({ target: TARGET }), /E_EXPERIENCE_CLOSED/);
  assert.throws(() => store.discover(), /E_EXPERIENCE_CLOSED/);
});

test('a strategy fingerprint computed by the planner identifies its conclusion', (t) => {
  const store = open(t);
  const fingerprint = strategyFingerprint(TARGET, 'prewarm cache');
  const result = store.recordConclusion(conclude({ experimentId: 'exp-fp', strategyFingerprint: fingerprint }), ORIGIN);
  assert.equal(result.committed, true);
  const found = store.findConclusions({ target: TARGET, strategyFingerprint: fingerprint });
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].decision, 'adopted');
});

test('a normalized problemKey with spaces is recorded and found by the same form', (t) => {
  const store = open(t);
  // `evolution_plan` returns the normalized scope, so publishConclusion writes
  // this exact string; it is a problem identity, not a host identifier.
  const target = 'tool probe healthcheck';
  const result = store.recordConclusion(conclude({ experimentId: 'exp-normalized', target, decision: 'no-benefit' }), ORIGIN);
  assert.equal(result.committed, true);
  const found = store.findConclusions({ target, applicability: VERSIONS, strategyFingerprint: FINGERPRINT });
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].decision, 'no-benefit');
  assert.equal(found.matches[0].outcome, 'failure');
  assert.equal(found.matches[0].sameApplicability, true);
  // No row was degraded to the host fallback.
  assert.equal(store.findConclusions({ target: 'host' }).matches.length, 0);
});

test('raw and normalized target forms address the same conclusion', (t) => {
  const store = open(t);
  const raw = store.recordConclusion(conclude({ experimentId: 'exp-raw', target: 'tool:probe_healthcheck', decision: 'adopted' }), ORIGIN);
  // Write with the raw form, read with the normalized form (plan output).
  assert.equal(store.findConclusions({ target: 'tool probe healthcheck' }).matches.length, 1);
  const normalized = store.recordConclusion(conclude({
    experimentId: 'exp-normalized', target: 'tool probe healthcheck', decision: 'no-benefit', occurredAt: at(3),
  }), ORIGIN);
  // Both write forms normalize to one scope, so they share one knowledge key
  // and the later verdict corrects the earlier success.
  assert.equal(normalized.knowledgeKey, raw.knowledgeKey);
  const found = store.findConclusions({ target: 'tool:probe_healthcheck' });
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].decision, 'no-benefit');
  assert.equal(found.matches[0].state, 'REGRESSED');
  assert.deepEqual(store.findConclusions({ target: 'tool probe healthcheck' }), found);
});

test('empty, control-only, non-string and oversized targets are bounded safely', (t) => {
  const store = open(t);
  store.recordConclusion(conclude({ experimentId: 'exp-empty', target: '', occurredAt: at(1) }), ORIGIN);
  store.recordConclusion(conclude({ experimentId: 'exp-control', target: '\u0000\u0001\u0002', occurredAt: at(2) }), ORIGIN);
  store.recordConclusion(conclude({ experimentId: 'exp-object', target: { name: 'not-a-string' }, occurredAt: at(3) }), ORIGIN);
  // All three fall back to the host identity and merge into one row.
  const host = store.findConclusions({ target: 'host' });
  assert.equal(host.matches.length, 1);
  assert.equal(host.matches[0].count, 3);
  assert.equal(host.matches[0].decision, 'adopted');
  assert.equal(store.findConclusions({ target: 'tool probe healthcheck' }).matches.length, 0);

  // An oversized target is truncated on write and on read with the same bound,
  // so the round trip still resolves to one scope.
  const longTarget = `tool ${'probe '.repeat(40)}healthcheck`;
  store.recordConclusion(conclude({ experimentId: 'exp-long', target: longTarget, applicability: VERSIONS }), ORIGIN);
  const long = store.findConclusions({ target: longTarget, applicability: VERSIONS });
  assert.equal(long.matches.length, 1);
  assert.equal(long.matches[0].sameApplicability, true);
});

test('an identifier-legal target keeps its previous behavior', (t) => {
  const store = open(t);
  const result = store.recordConclusion(conclude({ experimentId: 'exp-legal', target: TARGET, decision: 'adopted' }), ORIGIN);
  const found = store.findConclusions({ target: TARGET, applicability: VERSIONS });
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].knowledgeKey, result.knowledgeKey);
  assert.equal(found.matches[0].decision, 'adopted');
  assert.equal(found.matches[0].outcome, 'success');
  assert.equal(found.matches[0].state, 'KNOWN');
  // The normalized scope form addresses the same row, and the host fallback
  // stays unused.
  assert.equal(store.findConclusions({ target: 'plugin edge-cache' }).matches.length, 1);
  assert.equal(store.findConclusions({ target: 'host' }).matches.length, 0);
});

test('a conclusion is still found after unrelated knowledge exceeds the global scan window', (t) => {
  const store = open(t);
  store.recordConclusion(conclude({ experimentId: 'exp-window', decision: 'no-benefit' }), ORIGIN);
  // The window is the newest N canonical rows. Before the scoped read, 505
  // newer unrelated failures pushed this conclusion out of it, `findConclusions`
  // reported no match, and the proposal gate treated a proven-ineffective
  // strategy as new.
  for (let index = 0; index < 505; index += 1) {
    store.recordFailure({
      id: crypto.createHash('sha256').update(`unrelated:${index}`).digest('hex'),
      type: 'tool/error',
      code: 'E_UNRELATED',
      target: `tool:unrelated-${index}`,
    });
  }
  const found = store.findConclusions({ target: TARGET, applicability: VERSIONS, strategyFingerprint: FINGERPRINT });
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].decision, 'no-benefit');
  assert.equal(found.matches[0].sameApplicability, true);
  assert.equal(found.truncated, false, 'the window now covers every conclusion for this target');
});

test('the scoped total is exact whether or not the window is full', (t) => {
  const store = open(t);
  // Three distinct strategies under one target are three canonical rows for the
  // same scope, so a window of 2 is filled and a wider one is not.
  for (const [index, approach] of ['prewarm cache', 'warm dependency cache', 'reuse warm cache'].entries()) {
    store.recordConclusion(conclude({
      experimentId: `exp-window-${index}`,
      strategy: approach,
      strategyFingerprint: String(index).padStart(16, '0'),
    }), ORIGIN);
  }
  const full = store.findConclusions({ target: TARGET, window: 2 });
  assert.equal(full.scanned, 3);
  assert.equal(full.considered, 2, 'the window holds the two newest rows for this scope');
  assert.equal(full.matches.length, 2);
  assert.equal(full.truncated, true, 'a full window cannot show the third row for this scope');
  const short = store.findConclusions({ target: TARGET });
  assert.equal(short.scanned, 3);
  assert.equal(short.considered, 3, 'an unfilled window is the complete scoped set');
  assert.equal(short.matches.length, 3);
  assert.equal(short.truncated, false);
});

test('same-scope failure rows cannot crowd an older proven-ineffective conclusion out of the window', (t) => {
  const store = open(t);
  store.recordConclusion(conclude({ experimentId: 'exp-proven', decision: 'no-benefit', occurredAt: at(1) }), ORIGIN);
  assert.equal(store.findConclusions({ target: TARGET, applicability: VERSIONS }).best?.decision, 'no-benefit');

  // Failures for the same target share the conclusion's canonical scope. When
  // they are newer than the conclusion they used to fill the bounded window and
  // the proposal gate saw the strategy as new again.
  for (let index = 0; index < 600; index += 1) {
    store.recordFailure({
      id: crypto.createHash('sha256').update(`same-scope-failure:${index}`).digest('hex'),
      type: 'tool/error', code: `E_SAME_SCOPE_${index}`, target: TARGET,
    });
  }
  const found = store.findConclusions({ target: TARGET, applicability: VERSIONS });
  assert.equal(found.best?.decision, 'no-benefit', 'the proven-ineffective verdict survives the failure flood');
  assert.equal(found.best.sameApplicability, true);
  assert.equal(found.considered, 1, 'only conclusions consume the window');
  assert.equal(found.truncated, false);
});

test('a fingerprinted read is not crowded by newer conclusions for other strategies', (t) => {
  const store = open(t);
  const proven = 'aaaaaaaaaaaaaaaa';
  store.recordConclusion(conclude({ experimentId: 'exp-proven', decision: 'no-benefit',
    strategyFingerprint: proven, strategy: 'proven strategy', rootCause: 'proven cause', occurredAt: at(1) }), ORIGIN);
  assert.equal(store.findConclusions({ target: TARGET, applicability: VERSIONS, strategyFingerprint: proven }).best?.decision, 'no-benefit');

  // Many newer conclusions for other strategies under the same scope used to
  // fill the bounded window before the JS-side fingerprint filter ran, so the
  // hard `priorIneffectiveConclusion` gate saw `matches: []` on a truncated
  // answer and proposed the already-proven-ineffective strategy again.
  for (let index = 0; index < 40; index += 1) {
    store.recordConclusion(conclude({ experimentId: `exp-other-${index}`, decision: 'adopted',
      strategyFingerprint: (index + 1).toString(16).padStart(16, '0'), strategy: `other strategy ${index}`,
      rootCause: `other cause ${index}`, occurredAt: at(2 + (index % 20)) }), ORIGIN);
  }
  const found = store.findConclusions({ target: TARGET, applicability: VERSIONS, strategyFingerprint: proven, window: 3 });
  assert.equal(found.matches.length, 1, 'the matching fingerprint stays inside the window');
  assert.equal(found.best?.decision, 'no-benefit');
  assert.equal(found.scoped, 1, 'only rows that can match the fingerprint count for this read');
  assert.equal(found.truncated, false);
});

test('the stored conclusion body keeps the canonical scope marker the windowed read uses', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  store.recordConclusion(conclude({ experimentId: 'exp-scope-marker', decision: 'no-benefit' }), ORIGIN);
  store.close();
  // `findConclusions()` filters canonical rows with `instr(body, '"scope":<json>')`.
  // That scoped read is what keeps a proven-ineffective conclusion visible after
  // unrelated failures accumulate, so the marker itself is pinned here: a future
  // writer change that stops emitting it would silently turn the gate fail-open.
  const db = new DatabaseSync(path.join(root, 'experience.sqlite'));
  t.after(() => db.close());
  const row = db.prepare('SELECT body FROM knowledge').get();
  assert.ok(row?.body, 'one canonical row was written');
  assert.ok(row.body.includes('"scope":"plugin edge-cache"'), row.body);
});

// A canonical body that no longer parses is damaged persisted state, not an
// absent record (AGENTS.md invariant 2), and a read that cannot vouch for the
// store must say so instead of answering from a prefix of it (invariant 7).
// `findConclusions()` and `discover()` used to `continue` past an unparseable
// body, so a store that does hold this target's conclusion returned
// `matches: []` / `records: []` with `truncated: false` - a complete-looking
// empty answer built from a record that exists but cannot be read. `recall()`
// already refuses the same damage, and both bounded reads now refuse it too.
test('a matched conclusion row with a damaged body is refused, not reported absent', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  store.recordConclusion(conclude({ experimentId: 'exp-damaged', decision: 'no-benefit' }), ORIGIN);
  assert.equal(store.findConclusions({ target: TARGET, applicability: VERSIONS }).matches.length, 1);
  assert.equal(store.discover().records.length, 1);
  store.close();
  // Keep the row, its key, and both markers the scoped read matches on; break
  // only the JSON. The fact is still there, it can just no longer be read.
  const db = new DatabaseSync(path.join(root, 'experience.sqlite'));
  t.after(() => { try { db.close(); } catch { /* closed by the test */ } });
  const body = db.prepare('SELECT body FROM knowledge').get().body;
  const damaged = body.slice(0, -1);
  assert.notEqual(damaged, body, 'the fixture really changed the bytes');
  assert.throws(() => JSON.parse(damaged), SyntaxError, 'the damaged body is not valid JSON');
  db.prepare('UPDATE knowledge SET body=?').run(damaged);
  db.close();
  const reopened = openSharedExperience(root);
  t.after(() => { try { reopened.close(); } catch { /* closed by the test */ } });
  assert.throws(() => reopened.findConclusions({ target: TARGET, applicability: VERSIONS }),
    /E_EXPERIENCE_CORRUPT_RECORD/, 'a matched but unreadable conclusion is not "never recorded"');
  assert.throws(() => reopened.discover(), /E_EXPERIENCE_CORRUPT_RECORD/,
    'discovery cannot report an empty store while it holds an unreadable fact');
});

// --- Partial conclusion index (new stores and explicit offline installation) --
import { CONCLUSION_INDEX_NAME, CONCLUSION_INDEX_SQL, CONCLUSION_MARKER } from '../lib/shared-experience.js';
import { installConclusionIndex } from '../lib/shared-experience-migration.js';
import { openSharedExperienceV1Baseline } from './fixtures/shared-experience-v1.js';

function outcomeOf(fn) {
  try { return { ok: true, value: fn() }; }
  catch (error) { return { ok: false, name: error?.name ?? null, code: error?.code ?? null, message: String(error?.message ?? error) }; }
}

function queryMatrix() {
  return [
    ['all', (store) => store.findConclusions({ target: TARGET })],
    ['fingerprint', (store) => store.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT })],
    ['versions', (store) => store.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT, applicability: VERSIONS })],
    ['unknown-version', (store) => store.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT, applicability: { ...VERSIONS, cordis: 'unknown' } })],
    ['different-version', (store) => store.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT, applicability: { ...VERSIONS, dsh: '1.0.0' } })],
    ['other-strategy', (store) => store.findConclusions({ target: TARGET, strategyFingerprint: 'ffffffffffffffff', applicability: VERSIONS })],
    ['normalized-target', (store) => store.findConclusions({ target: 'tool probe healthcheck' })],
    ['window-1', (store) => store.findConclusions({ target: TARGET, window: 1 })],
    ['window-2', (store) => store.findConclusions({ target: TARGET, window: 2 })],
    ['window-3', (store) => store.findConclusions({ target: TARGET, window: 3 })],
    ['window-0-default', (store) => store.findConclusions({ target: TARGET, window: 0 })],
    ['window-negative', (store) => store.findConclusions({ target: TARGET, window: -1 })],
    ['window-non-number', (store) => store.findConclusions({ target: TARGET, window: 'x' })],
    ['window-clamped', (store) => store.findConclusions({ target: TARGET, window: 5000 })],
    ['discover', (store) => store.discover({ window: 500 })],
    ['discover-window-2', (store) => store.discover({ window: 2 })],
    ['recall', (store) => store.recall({ problem: 'read' })],
    ['invalid-target', (store) => store.findConclusions({ target: '' })],
    ['invalid-fingerprint', (store) => store.findConclusions({ target: TARGET, strategyFingerprint: 'zz' })],
  ];
}

test('new stores create the conclusion partial index and reads leave the database untouched', (t) => {
  const root = temporary(t);
  const store = openSharedExperience(root);
  store.recordConclusion(conclude({ experimentId: 'exp-index', decision: 'no-benefit' }), ORIGIN);
  store.close();
  const file = path.join(root, 'experience.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => { try { db.close(); } catch { /* closed */ } });
  const index = db.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND name=?")
    .get(CONCLUSION_INDEX_NAME);
  assert.deepEqual({ name: index?.name, tbl_name: index?.tbl_name, sql: index?.sql },
    { name: CONCLUSION_INDEX_NAME, tbl_name: 'knowledge', sql: CONCLUSION_INDEX_SQL });
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  const planSql = `SELECT key,body FROM knowledge WHERE instr(body, ?) > 0 AND instr(body, '${CONCLUSION_MARKER}') > 0`
    + ' AND instr(body, ?) > 0 ORDER BY revision DESC LIMIT ?';
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${planSql}`)
    .all(`"scope":${JSON.stringify('plugin edge-cache')}`, `\\"fingerprint\\":\\"${FINGERPRINT}\\"`, 500)
    .map((row) => row.detail).join(' | ');
  assert.match(plan, new RegExp(CONCLUSION_INDEX_NAME), 'the partial index is used when present');
  // Remove it to model an older/historical store: the same predicate must still
  // work and fall back to the pre-existing revision index scan.
  db.exec(`DROP INDEX ${CONCLUSION_INDEX_NAME}`);
  const plainPlan = db.prepare(`EXPLAIN QUERY PLAN ${planSql}`)
    .all(`"scope":${JSON.stringify('plugin edge-cache')}`, `\\"fingerprint\\":\\"${FINGERPRINT}\\"`, 500)
    .map((row) => row.detail).join(' | ');
  assert.match(plainPlan, /USING INDEX knowledge_recent/);
  assert.doesNotMatch(plainPlan, new RegExp(CONCLUSION_INDEX_NAME));
  db.close();

  const bytesBefore = fs.readFileSync(file);
  const reopened = openSharedExperience(root);
  const first = reopened.findConclusions({ target: TARGET, applicability: VERSIONS });
  const second = reopened.findConclusions({ target: TARGET, applicability: VERSIONS });
  reopened.close();
  assert.deepEqual(second, first);
  assert.deepEqual(fs.readFileSync(file), bytesBefore, 'read-only queries must not rewrite the database schema or bytes');
});

test('a store without the conclusion index and an indexed copy return identical results', (t) => {
  const plainRoot = temporary(t);
  // New stores create the index; drop it on this clone so the fixture matches
  // an existing/historical database built before the index existed.
  {
    const store = openSharedExperience(plainRoot);
    store.close();
    const db = new DatabaseSync(path.join(plainRoot, 'experience.sqlite'));
    db.exec(`DROP INDEX ${CONCLUSION_INDEX_NAME}`);
    db.close();
  }
  const store = openSharedExperience(plainRoot);
  // Same identity adopted then corrected: the effective decision is no-benefit.
  store.recordConclusion(conclude({ experimentId: 'exp-adopt', decision: 'adopted', occurredAt: at(1) }), ORIGIN);
  store.recordConclusion(conclude({ experimentId: 'exp-correct', decision: 'no-benefit', occurredAt: at(2) }), ORIGIN);
  // Bare historical negative conclusion deep in the store.
  store.recordConclusion(conclude({ experimentId: 'exp-history', strategy: 'warm dependency cache', strategyFingerprint: 'bbbbbbbbbbbbbbbb', rootCause: 'deep', decision: 'no-benefit', occurredAt: at(3) }), ORIGIN);
  // Unknown version and different version records.
  store.recordConclusion(conclude({ experimentId: 'exp-unknown', applicability: { ...VERSIONS, cordis: 'unknown' }, rootCause: 'unknown', decision: 'no-benefit', occurredAt: at(4) }), ORIGIN);
  store.recordConclusion(conclude({ experimentId: 'exp-old-version', applicability: { ...VERSIONS, dsh: '1.0.0' }, rootCause: 'old', decision: 'regression', occurredAt: at(5) }), ORIGIN);
  // A normalized target conclusion.
  store.recordConclusion(conclude({ experimentId: 'exp-normalized', target: 'tool:probe_healthcheck', strategy: 'probe', strategyFingerprint: 'cccccccccccccccc', rootCause: 'probe', decision: 'regression', occurredAt: at(6) }), ORIGIN);
  // Additional matching conclusions so small windows fill and truncate.
  for (let index = 0; index < 12; index += 1) {
    store.recordConclusion(conclude({
      experimentId: `exp-fill-${index}`, rootCause: `fill-${index}`, strategy: 'prewarm cache',
      strategyFingerprint: FINGERPRINT, decision: 'no-benefit', occurredAt: at(7),
    }), ORIGIN);
  }
  // Same-scope failures and unrelated noise.
  for (let index = 0; index < 20; index += 1) {
    store.recordFailure({ id: crypto.createHash('sha256').update(`same-scope:${index}`).digest('hex'),
      type: 'tool/error', code: 'ENOENT', target: TARGET });
  }
  for (let index = 0; index < 30; index += 1) {
    store.recordFailure({ id: crypto.createHash('sha256').update(`noise:${index}`).digest('hex'),
      type: 'tool/error', code: 'ENOENT', target: `tool:noise_${index}` });
  }
  store.close();

  const indexedRoot = temporary(t);
  fs.copyFileSync(path.join(plainRoot, 'experience.sqlite'), path.join(indexedRoot, 'experience.sqlite'));
  fs.chmodSync(path.join(indexedRoot, 'experience.sqlite'), 0o600);
  const installed = installConclusionIndex(indexedRoot);
  assert.equal(installed.installed, true);
  assert.equal(installed.userVersionBefore, 2);
  assert.equal(installed.userVersionAfter, 2);

  const plain = openSharedExperience(plainRoot);
  const indexed = openSharedExperience(indexedRoot);
  t.after(() => { try { plain.close(); } catch { /* closed */ } });
  t.after(() => { try { indexed.close(); } catch { /* closed */ } });
  for (const [label, query] of queryMatrix()) {
    assert.deepEqual(outcomeOf(() => query(indexed)), outcomeOf(() => query(plain)), `indexed vs unindexed mismatch at ${label}`);
  }
  const full = indexed.findConclusions({ target: TARGET, window: 2 });
  assert.equal(full.considered, 2);
  assert.ok(full.scoped > 2);
  assert.equal(full.truncated, true);
});

test('indexed and unindexed stores agree on malformed canonical rows', (t) => {
  const malformed = [
    ['invalid-json-marker', (db) => {
      const row = db.prepare('SELECT key, body FROM knowledge WHERE body LIKE ? LIMIT 1').get('%experiment-conclusion%');
      db.prepare('UPDATE knowledge SET body=? WHERE key=?').run(row.body.slice(0, -1), row.key);
    }],
    ['embedded-nul', (db) => {
      db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:mal-nul',
        `\u0000${JSON.stringify({ scope: 'plugin edge-cache', issueType: 'experiment-conclusion', strategy: '{}', lastStatus: 'no-benefit' })}`, 9001);
    }],
    ['bad-strategy', (db) => {
      db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:mal-strategy',
        JSON.stringify({ scope: 'plugin edge-cache', issueType: 'experiment-conclusion', strategy: 'not-json "fingerprint":"0123456789abcdef"', lastStatus: 'no-benefit' }), 9002);
    }],
    ['non-conclusion-marker', (db) => {
      db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:mal-other',
        JSON.stringify({ scope: 'plugin edge-cache', issueType: 'ordinary', semanticFact: 'x"issueType":"experiment-conclusion"', strategy: '{}' }), 9003);
    }],
    ['escaped-marker', (db) => {
      db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:mal-escaped',
        JSON.stringify({ scope: 'plugin edge-cache', issueType: 'ordinary', note: 'x"scope":"plugin edge-cache"', strategy: null }), 9004);
    }],
    ['blob-body', (db) => {
      db.prepare('INSERT INTO knowledge VALUES (?,?,?)').run('knowledge:mal-blob',
        Buffer.from(JSON.stringify({ scope: 'plugin edge-cache', issueType: 'experiment-conclusion', strategy: '{}' })), 9005);
    }],
  ];
  for (const [label, mutate] of malformed) {
    const plainRoot = temporary(t);
    const store = openSharedExperience(plainRoot);
    store.recordConclusion(conclude({ experimentId: `exp-mal-${label}`, decision: 'no-benefit' }), ORIGIN);
    store.close();
    const db = new DatabaseSync(path.join(plainRoot, 'experience.sqlite'));
    db.exec(`DROP INDEX ${CONCLUSION_INDEX_NAME}`);
    mutate(db);
    db.close();
    const indexedRoot = temporary(t);
    fs.copyFileSync(path.join(plainRoot, 'experience.sqlite'), path.join(indexedRoot, 'experience.sqlite'));
    fs.chmodSync(path.join(indexedRoot, 'experience.sqlite'), 0o600);
    installConclusionIndex(indexedRoot);
    const plain = openSharedExperience(plainRoot);
    const indexed = openSharedExperience(indexedRoot);
    try {
      const probes = [
        (s) => s.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT, applicability: VERSIONS }),
        (s) => s.findConclusions({ target: TARGET }),
        (s) => s.discover({ window: 500 }),
      ];
      probes.forEach((probe, index) => {
        assert.deepEqual(outcomeOf(() => probe(indexed)), outcomeOf(() => probe(plain)), `${label} probe ${index}`);
      });
    } finally { plain.close(); indexed.close(); }
  }
});

test('a schema 1 store can install the conclusion index without changing its version and the frozen opener still writes', (t) => {
  const root = temporary(t);
  const seed = openSharedExperienceV1Baseline(root);
  seed.close();
  const store = openSharedExperience(root);
  assert.equal(store.schemaVersion, 1);
  store.recordConclusion(conclude({ experimentId: 'exp-schema1', decision: 'no-benefit' }), ORIGIN);
  store.recordFailure({ id: crypto.createHash('sha256').update('schema1-failure').digest('hex'),
    type: 'tool/error', code: 'ENOENT', target: TARGET });
  const before = store.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT, applicability: VERSIONS });
  store.close();

  const report = installConclusionIndex(root);
  assert.equal(report.installed, true);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.userVersionBefore, 1);
  assert.equal(report.userVersionAfter, 1);
  const again = installConclusionIndex(root);
  assert.equal(again.alreadyPresent, true);
  assert.equal(again.installed, false);

  const after = openSharedExperience(root);
  try {
    assert.equal(after.schemaVersion, 1);
    assert.deepEqual(after.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT, applicability: VERSIONS }), before);
  } finally { after.close(); }
  const db = new DatabaseSync(path.join(root, 'experience.sqlite'));
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(db.prepare("SELECT typeof(id) AS type FROM events LIMIT 1").get().type, 'text');
    assert.ok(db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(CONCLUSION_INDEX_NAME));
  } finally { db.close(); }
  // The frozen v0.2.4 opener checks tables/version only, so the extra index on
  // `knowledge` does not stop it from opening and writing the same store.
  const legacy = openSharedExperienceV1Baseline(root);
  try {
    const write = legacy.recordFailure({ id: crypto.createHash('sha256').update('schema1-legacy-write').digest('hex'),
      type: 'tool/error', code: 'ENOENT', target: 'tool:legacy' });
    assert.equal(write.committed, true);
  } finally { legacy.close(); }
  const reopened = openSharedExperience(root);
  try {
    assert.equal(reopened.schemaVersion, 1);
    assert.equal(reopened.findConclusions({ target: TARGET, strategyFingerprint: FINGERPRINT, applicability: VERSIONS }).matches.length, 1);
  } finally { reopened.close(); }
});
