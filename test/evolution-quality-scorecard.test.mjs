// P0/M0 acceptance: one deterministic offline scorecard for G1-G6.
//
// The scorecard is a pure offline script with an explicit clock input. This
// file is a separate test module because it exercises a standalone CLI script
// (spawned in a child process) plus the module's exported contract across all
// six quality groups; it is the baseline fixture the P0-B/P0-C suites point at.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../scripts/benchmarks/evolution-quality-scorecard.mjs', import.meta.url));
const moduleUrl = new URL('../scripts/benchmarks/evolution-quality-scorecard.mjs', import.meta.url).href;

const REQUIRED_METRICS = [
  'top1_precision',
  'loss_kind_mask_rate',
  'false_promotion_rate',
  'legacy_false_promotion_rate',
  'verified_evidence_ratio',
  'replay_determinism',
  'avoidable_operator_steps',
  'feedback_gap_rate',
  'usage_evidence_coverage',
  'false_recovery_mask_rate',
];

const FIXED_NOW = 1700000000000;
const GROUPS = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6'];

async function loadScorecard() {
  return import(moduleUrl);
}

test('scorecard exports the six groups and a deterministic evaluateScorecard', async () => {
  const mod = await loadScorecard();
  assert.equal(typeof mod.evaluateScorecard, 'function', 'evaluateScorecard must be exported');
  assert.ok(Array.isArray(mod.SCORECARD_GROUPS), 'SCORECARD_GROUPS must be an array');
  for (const group of GROUPS) {
    assert.ok(mod.SCORECARD_GROUPS.includes(group), `SCORECARD_GROUPS must include ${group}`);
  }

  const first = mod.evaluateScorecard({ now: FIXED_NOW });
  const second = mod.evaluateScorecard({ now: FIXED_NOW });
  assert.deepEqual(second, first, 'repeated calls with the same fixed now must be byte-identical');

  assert.equal(first.version, 1);
  assert.equal(first.now, FIXED_NOW);
  assert.ok(first.groups && typeof first.groups === 'object', 'groups must be an object');
  for (const group of GROUPS) {
    const entry = first.groups[group];
    assert.ok(entry && typeof entry === 'object', `${group} must be present`);
    assert.ok(entry.metrics && typeof entry.metrics === 'object' && !Array.isArray(entry.metrics), `${group}.metrics must be an object`);
    for (const [name, metric] of Object.entries(entry.metrics)) {
      assert.ok(metric && typeof metric === 'object', `${group}.metrics.${name} must be an object`);
      assert.ok(Object.hasOwn(metric, 'numerator'), `${group}.metrics.${name} must expose numerator`);
      assert.ok(Object.hasOwn(metric, 'denominator'), `${group}.metrics.${name} must expose denominator`);
      assert.ok(Object.hasOwn(metric, 'value'), `${group}.metrics.${name} must expose value`);
      assert.ok(metric.value === null || (typeof metric.value === 'number' && Number.isFinite(metric.value)),
        `${group}.metrics.${name}.value must be a finite number or null, got ${String(metric.value)}`);
    }
  }
});

test('scorecard exposes every required composite metric name in a documented metrics location', async () => {
  const mod = await loadScorecard();
  const result = mod.evaluateScorecard({ now: FIXED_NOW });
  const names = new Set();
  if (result.metrics && typeof result.metrics === 'object') {
    for (const key of Object.keys(result.metrics)) names.add(key);
  }
  for (const group of GROUPS) {
    for (const key of Object.keys(result.groups[group].metrics ?? {})) names.add(key);
  }
  for (const required of REQUIRED_METRICS) {
    assert.ok(names.has(required), `scorecard must expose metric ${required}`);
  }
});

test('scorecard rejects a non-finite now with E_QUALITY_SCORECARD_NOW', async () => {
  const mod = await loadScorecard();
  const invalid = [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1700000000000'];
  for (const now of invalid) {
    assert.throws(
      () => mod.evaluateScorecard({ now }),
      (error) => {
        assert.equal(error.code, 'E_QUALITY_SCORECARD_NOW', `expected E_QUALITY_SCORECARD_NOW for now=${String(now)}`);
        return true;
      },
    );
  }
  assert.throws(
    () => mod.evaluateScorecard(),
    (error) => {
      assert.equal(error.code, 'E_QUALITY_SCORECARD_NOW', 'missing now must be rejected with the documented code');
      return true;
    },
  );
});

test('scorecard scenarios carry development and holdout splits that are non-empty and disjoint', async () => {
  const mod = await loadScorecard();
  const result = mod.evaluateScorecard({ now: FIXED_NOW });
  assert.ok(Array.isArray(result.scenarios) && result.scenarios.length > 0, 'scenarios must be a non-empty array');
  const seen = new Set();
  const devIds = [];
  const holdoutIds = [];
  for (const scenario of result.scenarios) {
    assert.equal(typeof scenario.id, 'string', 'scenario id must be a string');
    assert.ok(scenario.id.length > 0, 'scenario id must be non-empty');
    assert.equal(seen.has(scenario.id), false, `duplicate scenario id ${scenario.id}`);
    seen.add(scenario.id);
    assert.ok(GROUPS.includes(scenario.group), `scenario ${scenario.id} group must be one of G1-G6, got ${scenario.group}`);
    assert.ok(scenario.tag === 'development' || scenario.tag === 'holdout', `scenario ${scenario.id} tag must be development or holdout, got ${scenario.tag}`);
    if (scenario.tag === 'development') devIds.push(scenario.id);
    else holdoutIds.push(scenario.id);
  }
  assert.ok(result.split && typeof result.split === 'object', 'split must be an object');
  assert.ok(Array.isArray(result.split.development) && result.split.development.length > 0, 'development split must be non-empty');
  assert.ok(Array.isArray(result.split.holdout) && result.split.holdout.length > 0, 'holdout split must be non-empty');
  const devSet = new Set(result.split.development);
  const holdoutSet = new Set(result.split.holdout);
  for (const id of devSet) assert.equal(holdoutSet.has(id), false, `split id ${id} must not be in both development and holdout`);
  assert.deepEqual([...devSet].sort(), [...devIds].sort(), 'split.development must list every development scenario id');
  assert.deepEqual([...holdoutSet].sort(), [...holdoutIds].sort(), 'split.holdout must list every holdout scenario id');
});

test('scorecard CLI writes a replayable JSON summary outside the repository', async (t) => {
  const mod = await loadScorecard();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evolution-quality-scorecard-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'scorecard.json');
  const run = spawnSync(process.execPath, [SCRIPT, '--now', String(FIXED_NOW), '--out', out], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, `CLI failed (${run.status}): ${run.stderr || run.stdout}`);
  assert.equal(fs.existsSync(out), true, 'CLI must write the --out file');
  const parsed = JSON.parse(fs.readFileSync(out, 'utf8'));
  const expected = mod.evaluateScorecard({ now: FIXED_NOW });
  assert.equal(parsed.version, 1);
  assert.equal(parsed.now, FIXED_NOW);
  assert.deepEqual(parsed.groups, expected.groups, 'CLI groups must match evaluateScorecard for the same fixed now');
  if (Object.hasOwn(expected, 'metrics')) {
    assert.deepEqual(parsed.metrics, expected.metrics, 'CLI metrics must match evaluateScorecard for the same fixed now');
  }
});
