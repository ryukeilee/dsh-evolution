// P1/M5 acceptance: read-only production signals (usage projection, consumer
// state, pending revalidation) enter the unified self-evolution review.
//
// This is a separate cross-module file because it drives the real
// orchestrator.reviewSelfEvolution hand-off over an isolated DSH home/data root
// and pins the additive, bounded productionSignals contract.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { EvolutionOrchestrator } from '../lib/orchestrator.js';
import {
  USAGE_PROJECTION_COVERAGE,
  writeUsageProjection,
} from '../lib/capability-usage.js';
import { resolveEvolutionPaths } from '../lib/diagnostics.js';
import {
  buildSharedRecord,
  consumerStateDocument,
  hostDigest,
  publishSharedRecord,
  readSharedIndex,
  sharingPaths,
  writeConsumerState,
} from '../lib/promoted-sharing.js';
import { SELF_EVOLUTION_REVIEW_LIMITS } from '../lib/self-evolution-review.js';
import { context } from './fixtures/runtime-inspect.mjs';

const RECORD_ID = 'evolution-promoted-0000000000e5';
const PLUGIN_NAME = `dsh-${RECORD_ID}`;
const LIVE_HOST = Object.freeze({
  profile: 'desktop', dsh: '0.2.2-rc.5', cordis: '4.1.0', include: '2.0.3',
  node: process.version, capturedAt: '2026-01-01T00:00:00.000Z',
});
const OLD_HOST = Object.freeze({ ...LIVE_HOST, dsh: '0.2.2-rc.4' });
const USAGE_STATES = new Set(['absent', 'invalid', 'legacy-coverage', 'stale', 'incomplete', 'complete']);

function stubbedContext() {
  const ctx = context();
  ctx.get = (name) => {
    if (name === 'pluginPackages') {
      return {
        packageOf: (packageName) => {
          const versions = {
            '@deepseek-ai/dsh': LIVE_HOST.dsh,
            '@deepseek-ai/cordis': LIVE_HOST.cordis,
            '@deepseek-ai/cordis-plugin-include': LIVE_HOST.include,
          };
          return Object.hasOwn(versions, packageName) ? { version: versions[packageName] } : null;
        },
      };
    }
    if (name === 'profileContext') return { name: 'desktop' };
    return { list: () => [] };
  };
  ctx.dynamicCordisRunner = { snapshot: () => [] };
  return ctx;
}

async function fixture(t, name, { withRecord = false, recordHost = LIVE_HOST } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `evo-m5-signals-${name}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const dataRoot = path.join(root, 'data');
  const paths = resolveEvolutionPaths({ dshHome: home, dataRoot });
  fs.mkdirSync(dataRoot, { recursive: true });

  let record = null;
  if (withRecord) {
    const pluginDir = path.join(paths.pluginRoot, PLUGIN_NAME);
    fs.mkdirSync(path.join(pluginDir, 'lib'), { recursive: true });
    const modulePath = path.join(pluginDir, 'lib', 'index.js');
    const source = `export const name = ${JSON.stringify(PLUGIN_NAME)};\nexport function apply() {}\n`;
    fs.writeFileSync(modulePath, source);
    fs.writeFileSync(path.join(pluginDir, 'package.json'), `${JSON.stringify({ name: PLUGIN_NAME, version: '1.0.0', type: 'module', main: 'lib/index.js' })}\n`);
    const durable = { pluginName: PLUGIN_NAME, pluginPath: pluginDir, moduleUrl: pathToFileURL(modulePath).href, rowId: RECORD_ID };
    record = await buildSharedRecord({
      paths,
      experiment: {
        id: `exp-${name}`, ownerId: 'desktop-owner', state: 'stable',
        stableCommittedAt: '2026-01-01T00:00:00.000Z', shareTargets: ['acp', 'web'],
        canary: {
          promotionTimestamp: '2026-01-01T00:00:00.000Z', healthObservationWindow: 2,
          startupVerified: true, observations: [{ barrierId: 'startup:desktop' }, { barrierId: 'post:desktop' }],
        },
        decision: { version: 1, kind: 'benefit', source: 'canary-passed' },
        durable,
      },
      durable,
      journal: null,
      approvedProfiles: ['acp', 'web'],
      host: { ...recordHost, capturedAt: '2026-01-01T00:00:00.000Z' },
      capabilities: { fiberLifecycle: true, fiberAwait: true, include: true, toolsRegistry: true },
      source: { stableCommittedAt: '2026-01-01T00:00:00.000Z' },
    });
    assert.equal((await publishSharedRecord(paths, record)).status, 'published');
  }

  const core = new EvolutionOrchestrator(stubbedContext(), {
    dshHome: home,
    presetDir: dataRoot,
    startupDrift: false,
    eventBridge: { emit: () => ({}) },
    eventBridgePath: path.join(dataRoot, 'events.jsonl'),
    eventBridgeKey: 'k'.repeat(32),
    driftStatePath: path.join(root, 'drift.json'),
    memoryPath: path.join(dataRoot, 'memory.json'),
  });
  return { root, home, dataRoot, paths, core, record };
}

/** Exact file/dir/mtime snapshot used to prove the review stays read-only. */
function snapshotTree(root) {
  const out = [];
  const walk = (directory) => {
    for (const name of fs.readdirSync(directory).sort()) {
      const full = path.join(directory, name);
      const rel = path.relative(root, full);
      const stat = fs.lstatSync(full);
      if (stat.isDirectory()) {
        out.push({ rel, type: 'dir', mtimeMs: stat.mtimeMs });
        walk(full);
      } else {
        out.push({ rel, type: 'file', size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  };
  walk(root);
  return out;
}

function productionSignalsOf(reviewed) {
  const signals = reviewed?.selfEvolution?.productionSignals;
  assert.ok(signals && typeof signals === 'object' && !Array.isArray(signals),
    `selfEvolution.productionSignals must be an additive bounded object: ${JSON.stringify(reviewed?.selfEvolution)}`);
  return signals;
}

function assertBoundedSignals(signals) {
  assert.ok(signals.usage && typeof signals.usage === 'object', 'productionSignals.usage must be an object');
  assert.ok(USAGE_STATES.has(signals.usage.state),
    `productionSignals.usage.state must use the closed vocabulary, got ${String(signals.usage.state)}`);
  assert.ok(signals.consumers && typeof signals.consumers === 'object' && !Array.isArray(signals.consumers),
    'productionSignals.consumers must be an object keyed by profile');
  assert.ok(signals.revalidation && typeof signals.revalidation === 'object', 'productionSignals.revalidation must be an object');
  assert.equal(Number.isInteger(signals.revalidation.pending) && signals.revalidation.pending >= 0, true,
    `productionSignals.revalidation.pending must be a non-negative integer, got ${String(signals.revalidation.pending)}`);
  for (const [profile, entry] of Object.entries(signals.consumers)) {
    assert.equal(typeof profile, 'string');
    assert.ok(entry && typeof entry === 'object', `consumer signal ${profile} must be an object`);
    assert.ok(Array.isArray(entry.rows), `consumer signal ${profile}.rows must be an array`);
    assert.ok(entry.rows.length <= SELF_EVOLUTION_REVIEW_LIMITS.maxRecords,
      `consumer signal ${profile}.rows must stay bounded by maxRecords`);
  }
  assert.ok(JSON.stringify(signals).length <= 64 * 1024, 'productionSignals must stay bounded');
}

test('absent usage and no published records report empty signals without writing anything', async (t) => {
  const env = await fixture(t, 'absent');
  const before = snapshotTree(env.root);
  const first = await env.core.reviewSelfEvolution();
  const second = await env.core.reviewSelfEvolution();
  const firstSignals = productionSignalsOf(first);
  const secondSignals = productionSignalsOf(second);

  assertBoundedSignals(firstSignals);
  assert.equal(firstSignals.usage.state, 'absent', 'no projection must be reported as absent, never as a measured zero/complete');
  assert.deepEqual(firstSignals.consumers, {}, 'no consumer state files means an empty consumers object');
  assert.equal(firstSignals.revalidation.pending, 0);
  assert.deepEqual(secondSignals, firstSignals, 'repeated read-only reviews must be deterministic');
  assert.deepEqual(snapshotTree(env.root), before, 'reviewSelfEvolution must not write any file or touch mtimes');
});

test('a complete current usage projection is classified as complete', async (t) => {
  const env = await fixture(t, 'complete', { withRecord: true });
  const usage = await writeUsageProjection({
    dataRoot: env.dataRoot,
    projection: {
      kind: 'dsh-evolution-capability-usage',
      schemaVersion: 1,
      coverage: USAGE_PROJECTION_COVERAGE,
      source: 'session-evidence',
      complete: true,
      recordsComplete: true,
      capturedAt: new Date().toISOString(),
      records: {
        [RECORD_ID]: {
          workflowInvocations: 2,
          verificationInvocations: 0,
          unattributedInvocations: 0,
          capabilityAssessment: 'workflow-relevant',
        },
      },
    },
  });
  assert.ok(usage);
  const before = snapshotTree(env.root);
  const reviewed = await env.core.reviewSelfEvolution();
  const signals = productionSignalsOf(reviewed);
  assertBoundedSignals(signals);
  assert.equal(signals.usage.state, 'complete');
  assert.deepEqual(signals.consumers, {});
  assert.equal(signals.revalidation.pending, 0);
  assert.deepEqual(snapshotTree(env.root), before, 'reading a usage projection must stay read-only');
});

test('a damaged or stale usage projection is reported without throwing', async (t) => {
  const env = await fixture(t, 'damaged-stale');
  const shared = sharingPaths(env.paths);
  fs.mkdirSync(path.dirname(shared.usagePath), { recursive: true });
  fs.writeFileSync(shared.usagePath, '{not json');
  const damaged = productionSignalsOf(await env.core.reviewSelfEvolution());
  assertBoundedSignals(damaged);
  assert.equal(damaged.usage.state, 'invalid');

  fs.writeFileSync(shared.usagePath, JSON.stringify({
    kind: 'dsh-evolution-capability-usage',
    schemaVersion: 1,
    coverage: USAGE_PROJECTION_COVERAGE,
    source: 'session-evidence',
    complete: true,
    recordsComplete: true,
    capturedAt: '2020-01-01T00:00:00.000Z',
    records: {},
  }));
  const stale = productionSignalsOf(await env.core.reviewSelfEvolution());
  assertBoundedSignals(stale);
  assert.equal(stale.usage.state, 'stale');
});

test('pending revalidation and a failed consumer row are reflected in productionSignals', async (t) => {
  const env = await fixture(t, 'pending-failed', { withRecord: true, recordHost: OLD_HOST });
  const index = await readSharedIndex(env.paths);
  assert.equal(index.status, 'ok');
  await writeConsumerState(env.paths, 'acp', consumerStateDocument({
    profile: 'acp',
    host: { ...LIVE_HOST },
    indexUpdatedAt: index.updatedAt,
    compositionPath: null,
    plugins: [{
      id: RECORD_ID,
      status: 'failed',
      reason: 'plugin-apply-failed',
      hostDigest: hostDigest(LIVE_HOST),
      activatedAt: '2026-01-02T00:00:00.000Z',
    }],
  }));

  const reviewed = await env.core.reviewSelfEvolution();
  const signals = productionSignalsOf(reviewed);
  assertBoundedSignals(signals);
  assert.equal(signals.revalidation.pending, 1, 'one pending-revalidation record must be counted');
  assert.ok(Object.hasOwn(signals.consumers, 'acp'), `expected an acp consumer signal: ${JSON.stringify(signals.consumers)}`);
  assert.equal(signals.consumers.acp.rows.length, 1);
  assert.equal(signals.consumers.acp.rows[0].id, RECORD_ID);
  assert.equal(signals.consumers.acp.rows[0].status, 'failed');
  assert.equal(signals.consumers.acp.rows[0].reason, 'plugin-apply-failed');
  assert.equal(Object.hasOwn(signals.consumers, 'web'), false,
    'profiles without a consumer state file are omitted instead of fabricating rows');
});
