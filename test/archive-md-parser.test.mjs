import { test, assert, summary, registerCleanup } from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { orchestratorContext, promotionPaths, unitPromotionRuntime, promotionExperiment, HOST_CODE } from './orchestrator-durability-fixtures.mjs';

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
  // The value itself survives, escaped onto the one line it is rendered on and
  // decoded back by the metadata reader.
  const meta = await mod.readArchiveMdMetadata(core.paths.archiveDir, record.id);
  assert(meta.proposal.why === injectedWhy, 'the field round-trips through readArchiveMdMetadata');
  const archiveText = fs.readFileSync(path.join(core.paths.archiveDir, `${record.id}.md`), 'utf8');
  assert(archiveText.split('\n').filter((line) => line === '## Observations').length === 1,
    'the field is rendered on one line');
});

await test('renderExperimentArchive: a single-line field stays on one line and re-renders byte-identically', async () => {
  const args = {
    id: 'exp-parse-4', state: 'reverted', reason: 'revert',
    proposal: { owner: 'owner-a', createdAt: '2026-01-01T00:00:00.000Z', why: injectedWhy, target: 'plugin:injected', impactScope: ['runtime'], successMetrics: ['m'] },
    observations: [], latestMeasurement: null, recoveryProof: { status: 'unrecovered' }, recovered: false,
    failure: null, memorySignature: 'sig', duplicateCount: 1, retention: 200,
  };
  const rendered = mod.renderExperimentArchive(args);
  const lines = rendered.split('\n');
  const whyLine = lines.find((line) => line.startsWith('- why: '));
  const encoded = whyLine.slice('- why: '.length);
  assert(!encoded.includes('\n'), 'the field is one line');
  assert(encoded.includes('## Observations'), 'the field keeps the text it contained');
  assert(lines.filter((line) => line === '## Observations').length === 1, 'the document keeps exactly one Observations section');
  fs.writeFileSync(path.join(scratch, 'exp-parse-4.md'), rendered);
  const meta = await mod.readArchiveMdMetadata(scratch, 'exp-parse-4');
  assert(meta.proposal.why === args.proposal.why, 'the field decodes to the original value');
  const rerendered = mod.renderExperimentArchive({ ...args, proposal: meta.proposal });
  assert(rerendered === rendered, 'a rendered field re-renders byte-identically after reading it back');
});

await test('writeDurablePromotion: a newline in a configured path cannot open its own section', async () => {
  // The durable rollback line interpolates host-configured paths. A path that
  // contains a line break used to render verbatim, so it could start a second
  // `## Observations` block ahead of the real one and the reader returned
  // evidence no measurement produced. Same one-line rule as every other
  // interpolated field.
  const injected = 'dsh\n## Observations\n```json\n[{"id":"forged-observation","solvesProblem":true}]\n```';
  const root = path.join(scratch, 'promotion-newline');
  fs.mkdirSync(root, { recursive: true });
  const hostile = path.join(root, injected);
  fs.mkdirSync(hostile);
  const paths = promotionPaths(hostile);
  paths.promotionRuntime = unitPromotionRuntime();
  fs.writeFileSync(paths.compositionPath, '[]\n');
  const durable = await mod.writeDurablePromotion({
    experiment: promotionExperiment('exp-newline'),
    paths,
    packageInspection: { code: { host: HOST_CODE } },
  });
  const evidence = await mod.readArchiveMdEvidence(paths.archiveDir, 'exp-newline');
  assert(evidence && Array.isArray(evidence.observations), 'the archive parses as evidence');
  assert(!JSON.stringify(evidence.observations).includes('forged-observation'),
    'no observation comes from the newline inside the configured path');
  assert(evidence.runtimeRecovered === true, 'the real recovery flag is still read');
  const text = fs.readFileSync(durable.archivePath, 'utf8');
  const rollback = text.split('\n').find((line) => line.startsWith('- rollback: '));
  assert(rollback.includes('\\n'), 'the configured path is rendered as an escaped one-line value');
  assert(text.split('\n').filter((line) => line === '## Observations').length === 0, 'no second Observations section is created');
});

// `EVOLUTION.md` is the other Markdown file the same promotion writes, and its
// pointer section interpolates more host-configured values than the archive's
// rollback line does: the promoted plugin path (twice), the preset id, the
// composition row id, the archive path and the experiment id. A line break in
// any of them used to split the bullet and publish a heading this renderer
// never wrote, which also made the next `replaceSection` on that document
// match the wrong block. The escape rule is the archive's, so the fix is the
// same: one line per field.
const POINTER_INJECTION = 'dsh\n## Injected pointer\n- last experiment: exp-forged (stable)';

await test('writeDurablePromotion: a newline in a configured path cannot add a heading to the EVOLUTION.md pointer', async () => {
  const root = path.join(scratch, 'pointer-newline');
  fs.mkdirSync(root, { recursive: true });
  const hostile = path.join(root, POINTER_INJECTION);
  fs.mkdirSync(hostile);
  const paths = promotionPaths(hostile);
  paths.promotionRuntime = unitPromotionRuntime();
  fs.writeFileSync(paths.compositionPath, '[]\n');
  fs.writeFileSync(paths.evolutionPath, '# Evolution\n\n## 实验指针\n- last experiment: none\n');
  const durable = await mod.writeDurablePromotion({
    experiment: promotionExperiment('exp-pointer-newline'),
    paths,
    packageInspection: { code: { host: HOST_CODE } },
  });
  const text = fs.readFileSync(paths.evolutionPath, "utf8");
  const lines = text.split('\n');
  assert(!lines.includes('## Injected pointer'), 'the configured path cannot contribute a heading line');
  assert(lines.filter((line) => line === '## 实验指针').length === 1, 'the document keeps exactly one pointer section');
  assert(!lines.some((line) => line === '- last experiment: exp-forged (stable)'), 'the configured path cannot contribute a pointer bullet');
  const durableLine = lines.find((line) => line.startsWith('- durable capability: '));
  assert(durableLine.includes('\\n'), `the configured path is rendered as one escaped line (got ${JSON.stringify(durableLine)})`);
  assert(durableLine.includes('## Injected pointer'), 'the value keeps the text it contained');
  const archiveLine = lines.find((line) => line.startsWith('- archive: '));
  assert(archiveLine === `- archive: ${durable.archivePath.replace(/\r\n|[\r\n]/g, '\\n')}`, 'the archive pointer is the escaped one-line path');
  const evidence = await mod.readArchiveMdEvidence(paths.archiveDir, 'exp-pointer-newline');
  assert(evidence && Array.isArray(evidence.observations), 'the archive still parses as evidence');
  assert(!JSON.stringify(evidence).includes('exp-forged'), 'no evidence comes from the newline inside the configured path');
  assert(evidence.runtimeRecovered === true, 'the real recovery flag is still read');
  const archiveText = fs.readFileSync(durable.archivePath, 'utf8');
  assert(!archiveText.split('\n').includes('## Injected pointer'), 'the archive keeps no heading from the configured path');
  const headings = archiveText.split('\n').filter((line) => line.startsWith('## '));
  assert(JSON.stringify(headings) === JSON.stringify(['## Proposal', '## Observation', '## Runtime recovery']),
    `the archive keeps exactly the sections this renderer writes (got ${JSON.stringify(headings)})`);
});

await test('writeDurablePromotion: a configured path without a line break renders the pointer byte-identically', async () => {
  // The escape is a no-op off the break: a clean path must appear in the
  // pointer exactly as the transaction received it, or the pinned documents of
  // every existing promotion would change.
  const root = path.join(scratch, 'pointer-clean');
  fs.mkdirSync(root, { recursive: true });
  const paths = promotionPaths(root);
  paths.promotionRuntime = unitPromotionRuntime();
  fs.writeFileSync(paths.compositionPath, '[]\n');
  fs.writeFileSync(paths.evolutionPath, '# Evolution\n\n## 实验指针\n- last experiment: none\n');
  const durable = await mod.writeDurablePromotion({
    experiment: promotionExperiment('exp-pointer-clean'),
    paths,
    packageInspection: { code: { host: HOST_CODE } },
  });
  const lines = fs.readFileSync(paths.evolutionPath, "utf8").split('\n');
  assert(lines.includes(`- archive: ${durable.archivePath}`), 'a clean path is rendered verbatim');
  assert(!lines.some((line) => line.includes('\\n')), 'no escape is introduced where there is no line break');
  assert(lines.includes(`- durable capability: ${path.basename(durable.pluginPath)} (${durable.pluginPath})`), 'the durable capability line is unchanged');
});

await test('writeDurablePromotion: replacing the pointer section removes every stale pointer line', async () => {
  const root = path.join(scratch, 'pointer-existing-section');
  fs.mkdirSync(root, { recursive: true });
  const paths = promotionPaths(root);
  paths.promotionRuntime = unitPromotionRuntime();
  fs.writeFileSync(paths.compositionPath, '[]\n');
  const oldPointer = [
    '# Evolution',
    '',
    '## 实验指针',
    '- last experiment: exp-previous (stable)',
    '- durable capability: dsh-evolution-promoted-aaaaaaaaaaaa (/old/promoted/plugin)',
    '- next session: preset evolution re-reads the composition and mounts the promoted Cordis Plugin',
    '- rollback: remove composition row evolution-promoted-aaaaaaaaaaaa and the plugin directory /old/promoted/plugin, then start a new session',
    '- archive: /old/archive/exp-previous.md',
    '',
    '## Notes',
    'keep this section',
    '',
  ].join('\n');
  fs.writeFileSync(paths.evolutionPath, oldPointer);
  const durable = await mod.writeDurablePromotion({
    experiment: promotionExperiment('exp-pointer-replace'),
    paths,
    packageInspection: { code: { host: HOST_CODE } },
  });
  const text = fs.readFileSync(paths.evolutionPath, 'utf8');
  const lines = text.split('\n');
  assert((lines.filter((line) => line === '## 实验指针').length) === 1, 'one pointer section remains');
  assert(!(lines.includes('- last experiment: exp-previous (stable)')), 'the old last-experiment line is removed');
  assert(!(lines.includes('- durable capability: dsh-evolution-promoted-aaaaaaaaaaaa (/old/promoted/plugin)')), 'the old capability line is removed');
  assert(!(lines.some((line) => line.includes('/old/promoted/plugin') || line.includes('/old/archive/exp-previous.md'))), 'no stale pointer value survives');
  assert((lines.filter((line) => line.startsWith('- last experiment: ')).length) === 1, 'only the new pointer bullet is present');
  assert((lines.filter((line) => line.startsWith('- durable capability: ')).length) === 1, 'only the new capability bullet is present');
  assert((lines.filter((line) => line.startsWith('- rollback: ')).length) === 1, 'only the new rollback bullet is present');
  assert((lines.filter((line) => line.startsWith('- archive: ')).length) === 1, 'only the new archive bullet is present');
  assert((lines.includes(`- archive: ${durable.archivePath}`)), 'the new archive pointer is present');
  assert((lines.includes('## Notes')), 'content after the pointer section is preserved');
  assert((lines.includes('keep this section')), 'the following section body is preserved');
  assert(text.indexOf('## 实验指针') < text.indexOf('## Notes'), 'the pointer section stays before the following section');
});


const TRICKY_PROPOSAL = {
  owner: 'owner, "quoted"\nline',
  createdAt: '2026-01-01T00:00:00.000Z',
  why: 'why, with comma; semicolon\nand "quotes"\r\nand \\ backslash\ttab',
  target: 'plugin:comma,semicolon; "quote"\nline2',
  impactScope: ['plain', 'comma, separated', '', 'line\nbreak', 'quote "item"', ' leading/trailing '],
  successMetrics: ['errors; latency', 'semi;colon', '', 'line\r\nbreak', '"quoted"'],
};

await test('proposal metadata round-trips commas, semicolons, newlines, quotes and empty strings through render, read and replay', async () => {
  const id = 'exp-roundtrip-special';
  const args = {
    id, state: 'stable', reason: 'stable-commit', proposal: TRICKY_PROPOSAL,
    pluginId: 'none', packageId: 'none', observations: [], latestMeasurement: {},
    recoveryProof: { status: 'unknown' }, recovered: false, failure: null,
    memorySignature: 'sig', duplicateCount: 1, retention: 200,
  };
  const rendered = mod.renderExperimentArchive(args);
  const lines = rendered.split('\n');
  assert(lines.includes('- archive metadata format: json-v1'), 'the lossless metadata encoding is marked');
  for (const prefix of ['- owner: ', '- created: ', '- why: ', '- target: ', '- impact: ', '- success metrics: ']) {
    assert(lines.filter((line) => line.startsWith(prefix)).length === 1,
      `the ${prefix.trim()} field stays on one line`);
  }
  const dir = path.join(scratch, 'roundtrip-special');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.md`), rendered);
  const meta = await mod.readArchiveMdMetadata(dir, id);
  assert(meta, 'metadata is read');
  assert(isDeepStrictEqual(meta.proposal, TRICKY_PROPOSAL), `proposal fields decode to the exact original values (got ${JSON.stringify(meta.proposal)})`);
  assert(meta.owner === TRICKY_PROPOSAL.owner, 'owner decodes exactly');
  assert(meta.created === TRICKY_PROPOSAL.createdAt, 'created decodes exactly');
  assert(mod.renderExperimentArchive({ ...args, proposal: meta.proposal }) === rendered,
    're-rendering the decoded proposal is byte-identical');

  const emptyStrings = {
    owner: 'owner-b',
    createdAt: '2026-01-01T00:00:00.000Z',
    why: '',
    target: '',
    impactScope: [],
    successMetrics: [],
  };
  const emptyRendered = mod.renderExperimentArchive({ ...args, id: 'exp-roundtrip-empty', proposal: emptyStrings });
  assert(emptyRendered.split('\n').includes('- archive metadata format: json-v1'),
    'explicit empty proposal strings are encoded instead of falling back on read');
  fs.writeFileSync(path.join(dir, 'exp-roundtrip-empty.md'), emptyRendered);
  const emptyMeta = await mod.readArchiveMdMetadata(dir, 'exp-roundtrip-empty');
  assert(isDeepStrictEqual(emptyMeta.proposal, emptyStrings),
    `explicit empty proposal strings decode exactly (got ${JSON.stringify(emptyMeta.proposal)})`);
  assert(mod.renderExperimentArchive({ ...args, id: 'exp-roundtrip-empty', proposal: emptyMeta.proposal }) === emptyRendered,
    'empty-string metadata re-renders byte-identically');

  const replayDir = path.join(scratch, 'roundtrip-replay');
  fs.mkdirSync(replayDir, { recursive: true });
  fs.writeFileSync(path.join(replayDir, `${id}.md`), rendered);
  await mod.replayExperimentEvidence({
    archiveDir: replayDir,
    eventBridgePath: path.join(replayDir, 'missing-events.jsonl'),
    eventBridgeKey: 'k'.repeat(32),
  }, id);
  const sidecar = JSON.parse(fs.readFileSync(path.join(replayDir, `${id}.evidence.json`), 'utf8'));
  assert(isDeepStrictEqual(sidecar.proposal, TRICKY_PROPOSAL), `replay persists the exact proposal (got ${JSON.stringify(sidecar.proposal)})`);
  const replayMeta = await mod.readArchiveMdMetadata(replayDir, id);
  assert(isDeepStrictEqual(replayMeta.proposal, TRICKY_PROPOSAL), `replayed archive metadata is exact (got ${JSON.stringify(replayMeta.proposal)})`);
  assert(fs.readFileSync(path.join(replayDir, `${id}.md`), 'utf8') === rendered,
    'replay reproduces the exact archive bytes');
});

await test('legacy archive metadata remains readable without the new encoding marker', async () => {
  const id = 'exp-legacy-format';
  const legacy = [
    `# Evolution experiment ${id}`,
    '',
    '- state: stable',
    '- terminal reason: stable-commit',
    '- owner: legacy-owner',
    '- created: 2026-01-01T00:00:00.000Z',
    '- source package: none/none',
    '',
    '## Proposal',
    '- why: legacy \\n why',
    '- target: plugin:legacy',
    '- impact: recall, memory',
    '- success metrics: errors; latency',
    '',
    '## Observations',
    '```json',
    '[]',
    '```',
    '',
    '## Latest measurement',
    '```json',
    '{}',
    '```',
    '',
    '## Runtime recovery',
    '- recovered: false',
    '- proof: {"status":"unknown"}',
    '',
  ].join('\n');
  const dir = path.join(scratch, 'legacy-format');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.md`), legacy);
  const meta = await mod.readArchiveMdMetadata(dir, id);
  assert(meta, 'legacy metadata is read');
  assert(meta.proposal.why === 'legacy \\n why', `legacy literal escape text is not reinterpreted as a line break (got ${JSON.stringify(meta.proposal.why)})`);
  assert(isDeepStrictEqual(meta.proposal.impactScope, ['recall', 'memory']), 'legacy comma list remains readable');
  assert(isDeepStrictEqual(meta.proposal.successMetrics, ['errors', 'latency']), 'legacy semicolon list remains readable');
  assert(meta.proposal.target === 'plugin:legacy', 'legacy target remains readable');
  assert(meta.proposal.owner === 'legacy-owner', 'legacy owner remains readable');
});

await test('archive() and writeDurablePromotion use the same lossless proposal metadata encoding', async () => {
  const root = path.join(scratch, 'writer-sync');
  fs.mkdirSync(root, { recursive: true });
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
  const record = {
    id: 'exp-writer-archive',
    ownerId: 'owner-a',
    state: 'measured',
    proposal: TRICKY_PROPOSAL,
    observations: [],
    latestObservation: {},
    runtimeRecovered: false,
  };
  await core.archive(record, 'measured');
  const archived = await mod.readArchiveMdMetadata(core.paths.archiveDir, record.id);
  assert(isDeepStrictEqual(archived.proposal, TRICKY_PROPOSAL), `archive() round-trips the proposal (got ${JSON.stringify(archived.proposal)})`);

  const promotionRoot = path.join(root, 'promotion');
  fs.mkdirSync(promotionRoot, { recursive: true });
  const paths = promotionPaths(promotionRoot);
  paths.promotionRuntime = unitPromotionRuntime();
  fs.writeFileSync(paths.compositionPath, '[]\n');
  await mod.writeDurablePromotion({
    experiment: {
      id: 'exp-writer-promotion',
      ownerId: 'owner-a',
      state: 'promoting',
      proposal: TRICKY_PROPOSAL,
      runtimeRecovered: true,
      observations: [],
      latestObservation: {},
    },
    paths,
    packageInspection: { code: { host: HOST_CODE } },
  });
  const promoted = await mod.readArchiveMdMetadata(paths.archiveDir, 'exp-writer-promotion');
  assert(isDeepStrictEqual(promoted.proposal, TRICKY_PROPOSAL), `writeDurablePromotion round-trips the proposal (got ${JSON.stringify(promoted.proposal)})`);
});

await test('archive(): canary observations render a Canary section and read back as canary evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-archive-canary-'));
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
  const canary = {
    promotionTimestamp: '2026-01-01T00:00:00.000Z',
    healthObservationWindow: 2,
    startupVerified: true,
    observations: [
      { barrierId: 'window:1', startupVerified: true, at: '2026-01-01T00:00:01.000Z', metrics: { latencyMs: 12 } },
    ],
  };
  const record = {
    id: 'exp-archive-canary',
    ownerId: 'owner-a',
    state: 'stable',
    runtimeRecovered: true,
    proposal: {
      owner: 'owner-a', why: 'keep the canary evidence', target: 'plugin:canary',
      impactScope: ['test'], successMetrics: ['m'], createdAt: '2026-01-01T00:00:00.000Z',
    },
    observations: [],
    latestObservation: {},
    canary,
  };
  await core.archive(record, 'stable-commit');
  const text = fs.readFileSync(path.join(core.paths.archiveDir, `${record.id}.md`), 'utf8');
  assert(text.includes('## Canary'), 'the archive renders a Canary section');
  assert(text.includes('window:1'), 'the canary observation is rendered');

  const parsed = await mod.readArchiveMdEvidence(core.paths.archiveDir, record.id);
  assert(parsed, 'the archive parses');
  assert(parsed.canary && Array.isArray(parsed.canary.observations),
    `canary evidence must be read back (got ${JSON.stringify(parsed.canary)})`);
  assert(isDeepStrictEqual(parsed.canary.observations, canary.observations), 'the canary observations round-trip');
});

await test('archive(): a record without canary keeps no Canary section and no fabricated canary evidence', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-archive-no-canary-'));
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
  const record = {
    id: 'exp-archive-no-canary',
    ownerId: 'owner-a',
    state: 'measured',
    runtimeRecovered: false,
    proposal: {
      owner: 'owner-a', why: 'no canary yet', target: 'plugin:no-canary',
      impactScope: ['test'], successMetrics: ['m'], createdAt: '2026-01-01T00:00:00.000Z',
    },
    observations: [],
    latestObservation: {},
  };
  await core.archive(record, 'measured');
  const text = fs.readFileSync(path.join(core.paths.archiveDir, `${record.id}.md`), 'utf8');
  assert(text.includes('## Canary') === false, 'no Canary section is rendered without canary observations');
  const parsed = await mod.readArchiveMdEvidence(core.paths.archiveDir, record.id);
  assert(parsed, 'the archive parses');
  assert((parsed.canary ?? null) === null, 'no canary evidence is fabricated');
});

await test('archive(): Canary section matches renderExperimentArchive and replay restores it from the md after sidecar deletion', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evo-archive-canary-replay-'));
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
  const canary = {
    promotionTimestamp: '2026-02-01T00:00:00.000Z',
    healthObservationWindow: 2,
    startupVerified: true,
    observations: [
      { barrierId: 'window:1', startupVerified: true, at: '2026-02-01T00:00:01.000Z', metrics: { latencyMs: 12 } },
      { barrierId: 'window:2', startupVerified: true, at: '2026-02-01T00:00:02.000Z', metrics: { latencyMs: 11 } },
    ],
  };
  const record = {
    id: 'exp-archive-canary-replay',
    ownerId: 'owner-a',
    state: 'stable',
    runtimeRecovered: true,
    proposal: {
      owner: 'owner-a', why: 'restore canary from markdown', target: 'plugin:canary-replay',
      impactScope: ['test'], successMetrics: ['m'], createdAt: '2026-02-01T00:00:00.000Z',
    },
    observations: [],
    latestObservation: {},
    recoveryProof: { status: 'recovered' },
    canary,
  };
  await core.archive(record, 'stable-commit');
  const archivePath = path.join(core.paths.archiveDir, `${record.id}.md`);
  const archiveText = fs.readFileSync(archivePath, 'utf8');
  const sectionOf = (text) => {
    const marker = '## Canary';
    const start = text.indexOf(marker);
    assert(start >= 0, 'the document must carry a Canary section');
    const rest = text.slice(start);
    const next = rest.indexOf('\n## ', marker.length);
    return next === -1 ? rest : rest.slice(0, next);
  };
  const rendered = mod.renderExperimentArchive({
    id: record.id,
    state: 'stable',
    reason: 'stable-commit',
    proposal: record.proposal,
    pluginId: 'none',
    packageId: 'none',
    observations: [],
    latestMeasurement: {},
    recoveryProof: record.recoveryProof,
    recovered: true,
    failure: null,
    memorySignature: 'sig',
    duplicateCount: 1,
    retention: 200,
    canary,
  });
  assert(sectionOf(archiveText) === sectionOf(rendered),
    'archive() and renderExperimentArchive must render byte-identical Canary sections');

  // Write a sidecar, then delete it: only the Markdown archive remains as evidence.
  const sidecarPath = path.join(core.paths.archiveDir, `${record.id}.evidence.json`);
  await mod.persistEvidenceSnapshot(core.paths.archiveDir, record.id, {
    version: 1,
    source: 'stale-sidecar',
    capturedAt: '2026-02-01T00:00:00.000Z',
    observations: [],
    latestObservation: null,
    canary: null,
  });
  assert(fs.existsSync(sidecarPath), 'fixture sidecar exists before deletion');
  fs.rmSync(sidecarPath);
  assert(!fs.existsSync(sidecarPath), 'the sidecar is deleted before replay');

  const replayed = await mod.replayExperimentEvidence(core.paths, record.id);
  assert(replayed.experimentId === record.id, 'replay reports the experiment');
  assert(fs.existsSync(sidecarPath), 'replay writes the recovered sidecar');
  const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
  assert(sidecar.canary && Array.isArray(sidecar.canary.observations), 'replay restored canary evidence from the archive md');
  assert(isDeepStrictEqual(sidecar.canary.observations, canary.observations), 'the canary observations round-trip through md-only replay');
  const reparsed = await mod.readArchiveMdEvidence(core.paths.archiveDir, record.id);
  assert(reparsed && reparsed.canary && isDeepStrictEqual(reparsed.canary.observations, canary.observations),
    'the replayed archive still parses the same canary evidence');
});

summary();
