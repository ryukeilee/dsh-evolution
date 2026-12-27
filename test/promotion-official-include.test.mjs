import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertPromotableHostSource, writeDurablePromotion, recoverInterruptedPromotion } from '../lib/orchestrator.js';
import { resolveEntryYamlCodec } from '../lib/promotion-include.js';

const host = 'return { name: "standalone", apply(ctx) { ctx.on("probe", () => {}); } };';
test('standalone synchronous Host only; harness helpers and async bodies fail closed', () => {
  assert.doesNotThrow(() => assertPromotableHostSource(host));
  // The two helpers a Promoted Plugin can really receive are accepted; every
  // other sandbox-only helper and any bare harness reference stay refused.
  assert.doesNotThrow(() => assertPromotableHostSource(
    'const tool = harness.defineTool({ name: "tool" }); return { inject: ["tools"], apply(ctx) { harness.registerTool(ctx, tool); } };',
  ));
  for (const code of ['return { apply() { harness.handle("x", () => {}); } };', 'const h = harness; return { apply() {} };', 'await Promise.resolve(); return { apply() {} };']) {
    assert.throws(() => assertPromotableHostSource(code), /Promotion/);
  }
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'promotion-include-unit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const paths = {
    presetId: 'test',
    presetDir: root,
    pluginRoot: path.join(root, 'promoted'),
    compositionPath: path.join(root, 'promoted.cordis.yml'),
    evolutionPath: path.join(root, 'EVOLUTION.md'),
    archiveDir: path.join(root, 'archive'),
    promotionStateDir: path.join(root, 'promotion'),
    promotionLockPath: path.join(root, 'promotion.lock'),
    // Unit tests do not run under a profile, so `import.meta.resolve` cannot
    // reach the installation; the resolved URL is the promotion input in
    // production and an injected immutable module URL here. The stub mimics the
    // runner sandbox's contract (normalization + guarded registration), which is
    // exactly what the generated module must call.
    promotedHarnessUrl: `data:text/javascript,${encodeURIComponent('export const sandboxDefineTool = (options) => ({ ...options, parameters: { ...options.parameters, __sandboxNormalized: true } }); export const sandboxRegisterTool = (ctx, tool) => ctx.tools.register(tool);')}`,
  };
  await fs.writeFile(paths.compositionPath, '[]\n');
  // Unit-level I/O contract only, NOT an official integration substitute.
  paths.promotionRuntime = { parse: JSON.parse, stringify: rows => JSON.stringify(rows), refresh: async () => {}, verify: async () => ({ officialInclude: true, active: true }) };
  const experiment = { id: 'exp-unit-1', ownerId: 'unit', state: 'promoting', proposal: { owner: 'unit', why: 'unit', target: 'plugin:unit', impactScope: ['test'], successMetrics: ['unit'], createdAt: '2026-01-01' }, runtimeRecovered: true, observations: [{ sampleCount: 2 }], latestObservation: { sampleCount: 2 } };
  return { root, paths, experiment };
}

test('journaled composition uses absolute file URL and no profile mount; interrupted canary rollback restores disk', async t => {
  const { root, paths, experiment } = await fixture(t);
  const durable = await writeDurablePromotion({ experiment, paths, packageInspection: { code: { host } } });
  const rows = JSON.parse(await fs.readFile(paths.compositionPath, 'utf8'));
  assert.equal(rows[0].name, pathToFileURL(path.join(durable.pluginPath, 'lib/index.js')).href);
  assert.equal(durable.adapter, 'official-include');
  assert.equal(durable.linkPath, undefined);
  const journalFile = path.join(paths.promotionStateDir, 'journal.json');
  const journal = JSON.parse(await fs.readFile(journalFile, 'utf8'));
  assert.equal(journal.records.some(r => r.type === 'symlink'), false);
  assert.equal(journal.evidenceSnapshot.latestObservation.sampleCount, 2);
  journal.phase = 'committing';
  await fs.writeFile(journalFile, JSON.stringify(journal));
  assert.equal((await recoverInterruptedPromotion(paths)).status, 'rolled-back');
  assert.equal(await fs.readFile(paths.compositionPath, 'utf8'), '[]\n');
  await assert.rejects(fs.access(durable.pluginPath));
  assert.equal((await fs.readdir(root)).includes('node_modules'), false);
});

test('rollback CAS preserves concurrent composition edits and its recovery journal', async t => {
  const { paths, experiment } = await fixture(t);
  await writeDurablePromotion({ experiment, paths, packageInspection: { code: { host } } });
  const journalFile = path.join(paths.promotionStateDir, 'journal.json');
  const journal = JSON.parse(await fs.readFile(journalFile, 'utf8'));
  journal.phase = 'committing';
  await fs.writeFile(journalFile, JSON.stringify(journal));
  const edited = '[{"id":"external","name":"external-plugin"}]';
  await fs.writeFile(paths.compositionPath, edited);
  await assert.rejects(recoverInterruptedPromotion(paths), /rollback failed/);
  assert.equal(await fs.readFile(paths.compositionPath, 'utf8'), edited);
  assert.equal(JSON.parse(await fs.readFile(journalFile, 'utf8')).phase, 'rollback-failed');
});

test('client half and missing official adapter never write a promotion', async t => {
  const { paths, experiment } = await fixture(t);
  await assert.rejects(writeDurablePromotion({ experiment, paths, packageInspection: { code: { host, client: '' } } }), /Host-only/);
  paths.promotionRuntime = undefined;
  await assert.rejects(writeDurablePromotion({ experiment, paths, packageInspection: { code: { host } } }), /official Include/);
  assert.equal(await fs.readFile(paths.compositionPath, 'utf8'), '[]\n');
});

test('harness-defined tools promote with the runner sandbox helpers and register through ctx.tools', async t => {
  const { paths, experiment } = await fixture(t);
  const hostCode = [
    'const tool = harness.defineTool({ name: "probe_dynamic_tool", description: "read only", parameters: { file_path: { type: "string", required: true } }, output: { schema: { type: "object" }, render: () => [] }, isConcurrencySafe: () => true, execute: async () => ({ ok: true }) });',
    'return { name: "tool-plugin", inject: ["tools", "fs"], apply(ctx) { ctx.tools.register(tool); } };',
  ].join('\n');
  const durable = await writeDurablePromotion({ experiment, paths, packageInspection: { code: { host: hostCode } } });
  const modulePath = path.join(durable.pluginPath, 'lib', 'index.js');
  const content = await fs.readFile(modulePath, 'utf8');
  assert.match(content, /import \{ sandboxDefineTool as __dshSandboxDefineTool, sandboxRegisterTool as __dshSandboxRegisterTool \} from "data:text\/javascript,/);
  assert.match(content, /defineTool: __dshSandboxDefineTool, registerTool: __dshSandboxRegisterTool/);

  const module = await import(pathToFileURL(modulePath).href);
  assert.equal(module.name, 'tool-plugin');
  assert.deepEqual(module.inject, ['tools', 'fs']);
  const registered = [];
  module.apply({ tools: { register: (tool) => { registered.push(tool); return () => {}; } } }, {});
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, 'probe_dynamic_tool');
  assert.equal(registered[0].parameters.__sandboxNormalized, true);
});

// ---------------------------------------------------------------------------
// official Include 1.1 vs 1.2 entry-YAML surface
//
// `@deepseek-ai/cordis-plugin-include` renamed its entry-YAML surface: `<= 1.1.0`
// exports the js-yaml `entryListSchema` and no parse/serialize function, while
// `1.2.0` and `1.3.0` removed `entryListSchema` and export `parseEntryYaml()` /
// `stringifyEntryYaml()`. The releases cannot share one npm tree (1.1.0
// requires cordis ~4.1.0, 1.2.0 requires ~4.2.0, 1.3.0 requires ~4.3.0 and
// loader ~1.3.0), so each lives in its own install prefix under
// `test/fixtures/include-compat/`. The tests below import those installed
// packages by their real entry file; nothing is mocked.
// ---------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.dirname(here);
const fixtureRoot = path.join(here, 'fixtures', 'include-compat');
const INCLUDE_FIXTURE_VERSIONS = ['1.1.0', '1.2.0', '1.3.0'];
const installCommand = (version) => `npm ci --prefix test/fixtures/include-compat/${version}`;
const fixturesRequired = process.env.EVOLUTION_INCLUDE_FIXTURES === 'required';

const installedFixtures = new Set();
for (const version of INCLUDE_FIXTURE_VERSIONS) {
  try {
    await fs.access(path.join(fixtureRoot, version, 'node_modules', '@deepseek-ai', 'cordis-plugin-include', 'package.json'));
    installedFixtures.add(version);
  } catch { /* reported by the option/reason below */ }
}

/** Skip only when the fixture is genuinely absent; `required` turns that into a failure. */
function fixtureOption(versions) {
  const missing = versions.filter((version) => !installedFixtures.has(version));
  if (missing.length === 0) return {};
  const commands = missing.map(installCommand).join(' && ');
  // With EVOLUTION_INCLUDE_FIXTURES=required the test is registered without a
  // skip reason, so a half-provisioned environment fails instead of going green.
  if (fixturesRequired) return {};
  return { skip: `official Include ${missing.join(', ')} is not installed in the test fixture prefix; run: ${commands}` };
}

function assertFixturesInstalled(versions) {
  for (const version of versions) {
    assert.ok(installedFixtures.has(version), `official Include ${version} must be installed for this test; run: ${installCommand(version)}`);
  }
}

/** The installed package's real entry file, resolved through its own manifest. */
async function includeEntryUrl(version) {
  const packageDir = path.join(fixtureRoot, version, 'node_modules', '@deepseek-ai', 'cordis-plugin-include');
  const manifest = JSON.parse(await fs.readFile(path.join(packageDir, 'package.json'), 'utf8'));
  const exported = manifest.exports?.['.'];
  const relative = typeof exported === 'string' ? exported : exported?.default ?? manifest.main ?? 'lib/index.js';
  return pathToFileURL(path.join(packageDir, relative)).href;
}

/** The real namespace of the installed official Include. */
async function includeNamespace(version) {
  return import(await includeEntryUrl(version));
}

function runCodecProbe(version) {
  const child = spawnSync(process.execPath, [path.join(fixtureRoot, 'codec-probe.mjs'), '--version', version, '--repo', repoRoot], {
    encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024,
  });
  let report = null;
  try { report = JSON.parse(child.stdout); } catch { /* reported below */ }
  assert.ok(report, `codec probe for official Include ${version} printed no JSON (exit ${child.status})\nstdout:\n${child.stdout}\nstderr:\n${child.stderr}`);
  assert.equal(report.error, undefined, `codec probe for official Include ${version} failed: ${report.error?.message}\n${report.error?.stack}`);
  assert.equal(child.status, 0, `codec probe for official Include ${version} exited ${child.status}:\n${child.stderr}`);
  return report;
}

// The old adapter imported `entryListSchema` by name. That is a link-time
// request, so on 1.2.0 it fails before any of our code runs; the probe asserts
// the failure and that the namespace import links and mounts instead.
const officialCodecTests = {
  '1.2.0': {
    codec: '1.2',
    binding: 'parseEntryYaml()/stringifyEntryYaml()',
    surface: { entryListSchema: 'undefined', parseEntryYaml: 'function', stringifyEntryYaml: 'function', entryYamlErrorPosition: 'function' },
  },
  '1.3.0': {
    codec: '1.2',
    binding: 'parseEntryYaml()/stringifyEntryYaml()',
    surface: { entryListSchema: 'undefined', parseEntryYaml: 'function', stringifyEntryYaml: 'function', entryYamlErrorPosition: 'function' },
  },
  '1.1.0': {
    codec: '1.1',
    binding: 'entryListSchema + js-yaml load/dump',
    surface: { entryListSchema: 'object', parseEntryYaml: 'undefined', stringifyEntryYaml: 'undefined', entryYamlErrorPosition: 'undefined' },
  },
};

for (const version of INCLUDE_FIXTURE_VERSIONS) {
  const expected = officialCodecTests[version];
  test(`official Include ${version} resolves the ${expected.codec} entry-YAML codec through a namespace import`, fixtureOption([version]), () => {
    assertFixturesInstalled([version]);
    const report = runCodecProbe(version);
    assert.equal(report.version, version);
    assert.equal(report.includeSurface.defaultIsConstructor, true);
    for (const [member, kind] of Object.entries(expected.surface)) {
      assert.equal(report.includeSurface[member], kind, `official Include ${version}: unexpected typeof ${member}`);
    }
    assert.deepEqual(report.codec, { version: expected.codec, binding: expected.binding });

    // Old code on the new major: the named import of the removed export cannot
    // link. Both the direct entry URL and the bare specifier are checked, since
    // the adapter's source line used the bare one.
    if (version !== '1.1.0') {
      for (const [label, attempt] of [['direct entry URL', report.directNamedImport], ['bare specifier', report.bareNamedImport]]) {
        assert.equal(attempt.linked, false, `${label}: importing entryListSchema must not link against ${version}`);
        assert.equal(attempt.name, 'SyntaxError');
        assert.match(attempt.message, /does not provide an export named 'entryListSchema'/);
      }
    } else {
      // Documenting why the old line worked here: the export really exists.
      assert.equal(report.directNamedImport.linked, true);
      assert.equal(report.bareNamedImport.linked, true);
    }

    // The codec is not only selectable, it drives a real mount: the official
    // lifecycle loads the row, the `!!js` dialect round-trips, and refresh keeps
    // the live tree equal to the file it validated.
    assert.equal(report.mount.capabilities.entryYamlCodec, expected.codec);
    assert.equal(report.mount.capabilities.refresh, true, 'the mounted official adapter must detect Include refresh()');
    if (version === '1.3.0') {
      // The 0.4.0 module generation: Cordis 4.3 publishes committed/inertia/
      // signal/task on fibers, accepts an EventOptions object, and normalizes
      // legacy dot-separated associated service names to the colon spelling.
      assert.equal(report.cordisSurface.version, '4.3.0');
      assert.equal(report.cordisSurface.committedOnFiber, true);
      assert.equal(report.cordisSurface.storeOnFiber, false);
      assert.equal(report.cordisSurface.inertiaOnFiber, true);
      assert.equal(report.cordisSurface.signalOnFiber, true);
      assert.equal(report.cordisSurface.taskOnFiber, true);
      assert.deepEqual(report.cordisSurface.eventOptionOrder, ['prepend', 'normal']);
      assert.deepEqual(report.cordisSurface.normalizeServiceName, {
        legacyDot: 'tools:ptc-only',
        colon: 'tools:ptc-only',
      });
    }
    assert.deepEqual(report.mount.verify, { officialInclude: true, active: true });
    assert.deepEqual(report.mount.expressionRow, { __jsExpr: 'process.env.EVOLUTION_PROBE' });
    assert.deepEqual(report.mount.stringifyRoundTrip, [{ id: 'expression', name: { __jsExpr: 'process.env.EVOLUTION_PROBE' } }]);
    assert.equal(report.mount.refreshedRows, 2);
    assert.deepEqual(report.mount.verifyAfterRefresh, { officialInclude: true, active: true });
    assert.equal(report.mount.disposed, true);
  });
}

test('both entry-YAML codecs round-trip plain rows, !!js expressions, special keys and the empty list', fixtureOption(INCLUDE_FIXTURE_VERSIONS), async () => {
  assertFixturesInstalled(INCLUDE_FIXTURE_VERSIONS);
  const plainRows = [
    { id: 'evolution-promoted-aaaaaaaaaaaa', name: 'file:///tmp/promoted/lib/index.js' },
    { id: 'evolution-promoted-bbbbbbbbbbbb', name: 'file:///tmp/second.js', disabled: true, config: { nested: [1, 'two', true] } },
  ];
  const expressionRows = [{ id: 'expression', name: { __jsExpr: 'process.env.EVOLUTION_PROBE' } }];
  // Own `__proto__` data keys: assigning them onto `{}` would hit the prototype
  // setter and silently drop the key, so the round-trip must keep them as own
  // properties of two distinct rows (AGENTS invariant 12).
  const protoRows = JSON.parse('[{"id":"proto-a","__proto__":{"first":1}},{"id":"proto-b","__proto__":{"first":2}}]');

  for (const version of INCLUDE_FIXTURE_VERSIONS) {
    const codec = resolveEntryYamlCodec(await includeNamespace(version));
    assert.deepEqual(codec.parse(codec.stringify(plainRows)), plainRows, `${version}: plain rows must round-trip`);
    assert.deepEqual(codec.parse('[]\n'), [], `${version}: the empty entry list is a valid composition`);
    assert.deepEqual(codec.parse(codec.stringify([])), []);

    const expressionText = codec.stringify(expressionRows);
    assert.match(expressionText, /!!js process\.env\.EVOLUTION_PROBE/, `${version}: !!js must be written as the official dialect tag`);
    assert.deepEqual(codec.parse(expressionText), expressionRows, `${version}: !!js expression nodes must round-trip`);

    const protoText = codec.stringify(protoRows);
    assert.match(protoText, /first: 1/, `${version}: the first row's __proto__ payload must be written`);
    assert.match(protoText, /first: 2/, `${version}: the second row's __proto__ payload must not be folded away`);
    const protoParsed = codec.parse(protoText);
    assert.deepEqual(protoParsed, protoRows, `${version}: two rows that differ only under an own __proto__ key must stay distinct`);
    for (const row of protoParsed) {
      assert.equal(Object.prototype.hasOwnProperty.call(row, '__proto__'), true, `${version}: __proto__ must remain an own data property`);
      assert.equal(Object.getPrototypeOf(row), Object.prototype, `${version}: the payload must never become the row's prototype`);
    }

    // A document timestamp stays a string under both codecs. Falling back to a
    // default YAML schema would turn it into a Date and silently change the
    // composition's identity.
    assert.equal(codec.parse('- id: a\n  at: 2026-01-01\n')[0].at, '2026-01-01', `${version}: a default YAML schema must never be used`);
  }
});

test('a composition written for the 1.1 schema keeps its parsed identity under 1.2', fixtureOption(INCLUDE_FIXTURE_VERSIONS), async () => {
  assertFixturesInstalled(INCLUDE_FIXTURE_VERSIONS);
  const legacyRows = [
    { id: 'evolution-promoted-aaaaaaaaaaaa', name: 'file:///tmp/promoted/lib/index.js' },
    { id: 'evolution-promoted-bbbbbbbbbbbb', name: 'file:///tmp/second.js', disabled: true, config: { nested: [1, 'two'] }, expression: { __jsExpr: 'process.env.EVOLUTION_PROBE' } },
  ];
  const legacyCodec = resolveEntryYamlCodec(await includeNamespace('1.1.0'));
  const modern12 = resolveEntryYamlCodec(await includeNamespace('1.2.0'));
  const modern13 = resolveEntryYamlCodec(await includeNamespace('1.3.0'));
  // A file that the previously shipped adapter would have written.
  const text = legacyCodec.stringify(legacyRows);
  assert.match(text, /!!js process\.env\.EVOLUTION_PROBE/);
  const fromLegacy = legacyCodec.parse(text);
  const fromModern = modern12.parse(text);
  assert.deepEqual(fromModern, fromLegacy, '1.2 must read an existing composition to the same entry list the 1.1 codec produced');
  assert.deepEqual(modern13.parse(text), fromLegacy, '1.3 must read an existing composition to the same entry list');
  assert.deepEqual(fromModern, legacyRows);
});

test('each codec fails on non-entry-list documents, broken YAML, unknown tags and unresolved aliases', fixtureOption(INCLUDE_FIXTURE_VERSIONS), async () => {
  assertFixturesInstalled(INCLUDE_FIXTURE_VERSIONS);
  for (const version of INCLUDE_FIXTURE_VERSIONS) {
    const codec = resolveEntryYamlCodec(await includeNamespace(version));
    const nonLists = { 'an empty document': '', 'a mapping document': 'id: one\nname: two\n', 'a scalar document': 'just-a-string\n' };
    for (const [label, text] of Object.entries(nonLists)) {
      assert.throws(() => codec.parse(text), /Evolution promoted composition must be an entry list/, `${version}: ${label}`);
    }
    // Broken syntax has to surface as the official parser's own error, not as
    // our "must be an entry list" refusal and not as a silent empty list.
    assert.throws(() => codec.parse('not: [a, b'), (error) => {
      assert.notEqual(error.message, 'Evolution promoted composition must be an entry list');
      if (version !== '1.1.0') assert.match(String(error?.constructor?.name), /^YAML/, 'the official parser must throw');
      return true;
    }, `${version}: broken YAML`);
    // 1.2.0 treats warnings — an unknown tag — as a failure. Any fallback to a
    // default schema would accept this row instead of throwing.
    assert.throws(() => codec.parse('- id: a\n  name: !!evolutionUnknown x\n'), (error) => {
      if (version !== '1.1.0') {
        assert.equal(error?.constructor?.name, 'YAMLWarning', 'the official parser warning must be rethrown as its own failure');
        assert.match(error.message, /Unresolved tag/);
      } else {
        assert.match(error.message, /unknown tag/);
      }
      return true;
    }, `${version}: unknown tag`);
    // An unresolved alias is a failure on both, with each package's own wording.
    assert.throws(() => codec.parse('- id: *nope\n'), (error) => {
      assert.match(error.message, version === '1.1.0' ? /unidentified alias/ : /Unresolved alias/);
      return true;
    }, `${version}: unresolved alias`);
  }
});

test('an unrecognizable official Include YAML surface fails with the missing export named', () => {
  const throws = (namespace, pattern) => {
    let caught;
    assert.throws(() => { try { resolveEntryYamlCodec(namespace); } catch (error) { caught = error; throw error; } }, pattern);
    return caught;
  };
  const parseOnly = throws({ parseEntryYaml: () => [] }, /incomplete entry-YAML codec: missing stringifyEntryYaml\(\)/);
  assert.equal(parseOnly.code, 'E_INCLUDE_YAML_CODEC');
  const stringifyOnly = throws({ stringifyEntryYaml: () => '' }, /incomplete entry-YAML codec: missing parseEntryYaml\(\)/);
  assert.equal(stringifyOnly.code, 'E_INCLUDE_YAML_CODEC');
  for (const namespace of [{}, undefined, { default: class Include {} }, { entryYamlErrorPosition: () => undefined }]) {
    const error = throws(namespace, /no entry-YAML codec/);
    assert.equal(error.code, 'E_INCLUDE_YAML_CODEC');
  }
  // The legacy shape stays recognizable: one exported schema, no functions.
  const legacy = resolveEntryYamlCodec({ entryListSchema: {} });
  assert.equal(legacy.version, '1.1');
  assert.equal(legacy.binding, 'entryListSchema + js-yaml load/dump');
});

test('lib/ never imports a member of the official Include package by name', async () => {
  // The pre-1.2 adapter did exactly that, and the request is resolved at link
  // time, so it takes down the whole bundle on the other version. A namespace
  // import is the only form that links across the supported range.
  const libDir = path.join(repoRoot, 'lib');
  const walk = async (dir) => {
    const files = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...await walk(full));
      else if (entry.name.endsWith('.js')) files.push(full);
    }
    return files;
  };
  let namespaceImports = 0;
  for (const file of await walk(libDir)) {
    const source = await fs.readFile(file, 'utf8');
    for (const line of source.split('\n')) {
      if (!line.includes('from \'@deepseek-ai/cordis-plugin-include\'') && !line.includes('from "@deepseek-ai/cordis-plugin-include"')) continue;
      assert.match(line, /^\s*import \* as \w+ from ['"]@deepseek-ai\/cordis-plugin-include['"];?$/, `${path.relative(repoRoot, file)} must import the official Include as a namespace: ${line.trim()}`);
      namespaceImports += 1;
    }
  }
  assert.equal(namespaceImports, 1, 'the official Include is imported once, by lib/promotion-include.js');
});
