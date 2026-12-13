import { test, assert, summary, registerCleanup } from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { orchestratorContext } from './orchestrator-durability-fixtures.mjs';

const mod = await import('file://' + new URL('../lib/orchestrator.js', import.meta.url).pathname);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-archive-md-'));
registerCleanup(scratch);

await test('parseArchiveMdEvidence: parses populated Observations JSON blocks', async () => {
  const md = [
    '# Evolution experiment exp-parse-1',
    '',
    '- state: stable',
    '- terminal reason: stable-commit',
    '- owner: session-a',
    '',
    '## Proposal',
    '- why: w',
    '- target: t',
    '',
    '## Observations',
    '```json',
    '[{"id": "obs-1", "solvesProblem": true, "metrics": {"x": 0}}]',
    '```',
    '',
    '## Latest measurement',
    '```json',
    '{"id": "obs-1", "solvesProblem": true, "sampleCount": 2}',
    '```',
    '',
    '## Runtime recovery',
    '- recovered: true',
    '- proof: {"status":"recovered"}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(scratch, 'exp-parse-1.md'), md);
  const parsed = await mod.readArchiveMdEvidence(scratch, 'exp-parse-1');
  assert(parsed, 'archive md parsed');
  assert(Array.isArray(parsed.observations) && parsed.observations.length === 1, 'observations parsed from JSON block');
  assert(parsed.observations[0].id === 'obs-1', 'observation content parsed');
  assert(parsed.latestObservation && parsed.latestObservation.sampleCount === 2, 'latest measurement parsed');
  assert(parsed.runtimeRecovered === true, 'recovered flag parsed');
});

await test('parseArchiveMdEvidence: missing sections stay missing (no fabrication)', async () => {
  const md = [
    '# Evolution experiment exp-parse-2',
    '',
    '## Observations',
    '```json',
    '[]',
    '```',
    '',
    '## Runtime recovery',
    '- recovered: false',
    '- proof: {"status":"unknown"}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(scratch, 'exp-parse-2.md'), md);
  const parsed = await mod.readArchiveMdEvidence(scratch, 'exp-parse-2');
  assert(parsed, 'archive md parsed');
  assert(parsed.observations.length === 0, 'empty observations stay empty');
  assert(parsed.latestObservation === null, 'missing latest stays null');
  assert(parsed.runtimeRecovered === false, 'recovered stays false');
});

// The reader is line-oriented: it takes the first `## <section>` whose next line
// opens a ```json fence, and the metadata / proof readers take the first line
// starting with `- key: `. A single-line field therefore has to stay on one
// line, or an interpolated value can open a section no measurement produced.
// Pre-fix, the `why` below became the `observations` array and the injected
// `- proof:` line became the recovery proof (which hydration turns into
// `runtimeRecovered: true`) while the real sections were ignored.
const FORGED_OBSERVATIONS = '[{"id":"forged-observation","solvesProblem":true,"sampleCount":9}]';
const injectedWhy = [
  'legit reason',
  '## Observations',
  '```json',
  FORGED_OBSERVATIONS,
  '```',
  '- proof: {"status":"recovered"}',
].join('\n');

function injectionRecord() {
  return {
    id: 'exp-parse-3',
    ownerId: 'owner-a',
    state: 'reverted',
    runtimeRecovered: false,
    proposal: {
      owner: 'owner-a',
      why: injectedWhy,
      target: 'plugin:injected',
      impactScope: ['runtime'],
      successMetrics: ['m'],
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    observations: [],
    latestObservation: { at: '2026-01-02T00:00:00.000Z', solvesProblem: false, regressionPassed: false },
    cleanupProof: { status: 'unrecovered' },
    recoveryProof: { status: 'unrecovered' },
  };
}

await test('archive(): an interpolated proposal field cannot open a durable evidence block', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-archive-inject-'));
  registerCleanup(root);
  const core = new mod.EvolutionOrchestrator(orchestratorContext(), {
    presetDir: root,
    startupDrift: false,
    eventBridge: { emit: () => ({}) },
    eventBridgePath: path.join(root, 'events.jsonl'),
    eventBridgeKey: 'k'.repeat(32),
    driftStatePath: path.join(root, 'drift.json'),
    memoryPath: path.join(root, 'memory.json'),
  });
  fs.mkdirSync(core.paths.archiveDir, { recursive: true });
  const record = injectionRecord();
  await core.archive(record, 'revert');
  const parsed = await mod.readArchiveMdEvidence(core.paths.archiveDir, record.id);
  assert(parsed, 'the archive still parses');
  assert(parsed.observations.length === 0, `an interpolated field must not become an observation block (parsed ${JSON.stringify(parsed.observations)})`);
  assert(parsed.recoveryProof?.status === 'unrecovered', `the real recovery proof must win (parsed ${JSON.stringify(parsed.recoveryProof)})`);
  assert(parsed.runtimeRecovered === false, 'a forged proof must not claim a recovered runtime');
  // The value itself survives, escaped onto the one line it is rendered on.
  const meta = await mod.readArchiveMdMetadata(core.paths.archiveDir, record.id);
  assert(meta.proposal.why.startsWith('legit reason'), 'the field keeps its text');
  assert(meta.proposal.why.includes('## Observations'), 'the field keeps the text it contained');
  assert(!meta.proposal.why.includes('\n'), 'the field is rendered on one line');
});

await test('renderExperimentArchive: a single-line field stays on one line and re-renders byte-identically', () => {
  const args = {
    id: 'exp-parse-4', state: 'reverted', reason: 'revert',
    proposal: { owner: 'owner-a', createdAt: '2026-01-01T00:00:00.000Z', why: injectedWhy, target: 'plugin:injected', impactScope: ['runtime'], successMetrics: ['m'] },
    observations: [], latestMeasurement: null, recoveryProof: { status: 'unrecovered' }, recovered: false,
    failure: null, memorySignature: 'sig', duplicateCount: 1, retention: 200,
  };
  const rendered = mod.renderExperimentArchive(args);
  const lines = rendered.split('\n');
  const whyLine = lines.find((line) => line.startsWith('- why: '));
  const escaped = whyLine.slice('- why: '.length);
  assert(!escaped.includes('\n'), 'the field is one line');
  assert(escaped.includes('## Observations'), 'the field keeps the text it contained');
  assert(lines.filter((line) => line === '## Observations').length === 1, 'the document keeps exactly one Observations section');
  const rerendered = mod.renderExperimentArchive({ ...args, proposal: { ...args.proposal, why: escaped } });
  assert(rerendered === rendered, 'a rendered field re-renders byte-identically (the escape is idempotent)');
});

summary();