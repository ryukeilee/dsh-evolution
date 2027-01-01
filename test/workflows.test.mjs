/**
 * The GitHub workflows are part of the release contract: a syntax error in one
 * of them means the repository has no working CI, and GitHub only reports that
 * when the workflow is next triggered. Parse them here instead, and assert the
 * properties the release process depends on.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

import { checkShippedModules } from '../scripts/release/verify-syntax.mjs';
import { expectedEntries } from '../scripts/release/release-lib.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowsDir = path.join(repoRoot, '.github', 'workflows');

function loadWorkflow(name) {
  return yaml.load(fs.readFileSync(path.join(workflowsDir, name), 'utf8'));
}

function stepNames(job) {
  return (job.steps || []).map((step) => step.name || step.uses).filter(Boolean);
}

function usedActions(workflow) {
  const uses = [];
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps || []) if (step.uses) uses.push(step.uses);
  }
  return uses;
}

function releaseWorkflowRuns() {
  const release = loadWorkflow('release.yml');
  return release.jobs.release.steps.map((step) => step.run).filter(Boolean).join('\n');
}

/**
 * The effective matrix rows of a job, i.e. what GitHub actually schedules.
 *
 * `include` follows GitHub's rule: an entry is merged into every combination
 * whose original values it does not overwrite, and only becomes a new
 * combination when it cannot be merged. Every entry here picks a host that is
 * already in `host`, so the result is one row per host with its extras.
 */
function matrixRows(job) {
  const matrix = job.strategy?.matrix ?? {};
  const baseKeys = Object.keys(matrix).filter((key) => key !== 'include');
  const rows = baseKeys.length === 0 ? [{}] : expandCombinations(matrix, baseKeys);
  for (const extra of matrix.include ?? []) {
    let merged = false;
    for (const row of rows) {
      const compatible = Object.entries(extra).every(([key, value]) => !(key in row) || row[key] === value);
      if (!compatible) continue;
      Object.assign(row, Object.fromEntries(Object.entries(extra).filter(([key]) => !(key in row))));
      merged = true;
    }
    if (!merged) rows.push({ ...extra });
  }
  return rows;
}

function expandCombinations(matrix, keys) {
  return keys.reduce((rows, key) => {
    const values = Array.isArray(matrix[key]) ? matrix[key] : [matrix[key]];
    return rows.flatMap((row) => values.map((value) => ({ ...row, [key]: value })));
  }, [{}]);
}

/**
 * `permissions: write-all` grants every scope to the workflow and to a job, so
 * no workflow here may request it. The check reads the parsed document: a
 * serialized workflow renders the value as `"permissions":"write-all"`, never
 * as the YAML text `permissions: write-all`, so searching the serialized form
 * for the YAML spelling could never fail.
 */
function assertNoWriteAll(name, workflow) {
  assert.notEqual(workflow.permissions, 'write-all', `${name} must not request write-all for the workflow`);
  for (const [jobName, job] of Object.entries(workflow.jobs || {})) {
    assert.notEqual(job.permissions, 'write-all', `${name}:${jobName} must not request write-all for the job`);
  }
}

test('every workflow file parses as YAML and has runnable steps', () => {
  const files = fs.readdirSync(workflowsDir).filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'));
  assert.ok(files.length >= 2, `expected at least two workflow files, found ${files.length}`);
  for (const name of files) {
    const workflow = loadWorkflow(name);
    assert.ok(workflow && typeof workflow === 'object', `${name} did not parse to a mapping`);
    assert.ok(workflow.jobs && Object.keys(workflow.jobs).length > 0, `${name} declares no jobs`);
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      assert.ok(job['runs-on'], `${name}:${jobName} has no runs-on`);
      assert.ok(Array.isArray(job.steps) && job.steps.length > 0, `${name}:${jobName} has no steps`);
      for (const step of job.steps) {
        assert.ok(step.uses || step.run, `${name}:${jobName} has a step with neither uses nor run`);
        // `uses` steps may rely on the action's own name; a shell step that
        // shows up unnamed in the UI is a review smell.
        if (step.run) assert.ok(step.name, `${name}:${jobName} has an unnamed run step`);
      }
    }
  }
});

test('CI runs the unit tests, the package checks and both supported hosts', () => {
  const ci = loadWorkflow('ci.yml');
  const jobs = ci.jobs;
  assert.deepEqual(Object.keys(jobs).sort(), ['host-acceptance', 'package', 'test']);

  // Unit tests across the declared engine range.
  assert.deepEqual(jobs.test.strategy.matrix.node, ['22.19.0', '24.x']);
  assert.ok(stepNames(jobs.test).includes('Unit tests'));
  assert.ok(jobs.test.steps.some((step) => step.run === 'npm test'));
  assert.ok(jobs.test.steps.some((step) => step.run === 'npm ci --ignore-scripts'));
  // AGENTS.md section 5 requires the V8 heap cap on a full run; this job runs the
  // full suite, so it carries it. The requirement is asserted here instead of
  // documented only.
  assert.equal(jobs.test.env?.NODE_OPTIONS, '--max-old-space-size=4096',
    'the unit test job must cap the V8 heap for every test process');

  // Packaging: reproducible, clean, pinned, and the doctor must start with no host.
  const packageRuns = jobs.package.steps.map((step) => step.run).filter(Boolean).join('\n');
  // The default mode is the development one: a tree that is a committed
  // successor of the last pin is reported by name instead of failing CI. The
  // local build is therefore compared against the tree (`--tree`), while the
  // committed artifact is still verified against the pin by `release:verify`.
  assert.match(packageRuns, /npm run pack:check\n/);
  // Every declared module is parsed (and its relative imports resolved) before
  // the package checks run, so a module nothing imports cannot ship unparsed.
  const packageRunSteps = jobs.package.steps.filter((step) => step.run);
  const gateStep = packageRunSteps.find((step) => step.run === 'node scripts/release/verify-syntax.mjs');
  const packIndex = packageRunSteps.findIndex((step) => step.run === 'npm run pack:check');
  assert.ok(gateStep, 'the package job must run the shipped-file parse gate');
  assert.ok(packageRunSteps.indexOf(gateStep) < packIndex, 'the parse gate must run before the package checks');
  // A conditional or tolerated gate is decoration: it must run on every tree and
  // its failure must stop the packaging job.
  assert.equal(gateStep.if, undefined, 'the parse gate must not be conditional');
  assert.equal(gateStep['continue-on-error'], undefined, 'a failed parse gate must block packaging');
  assert.match(packageRuns, /npm run release:verify/);
  assert.match(packageRuns, /npm run release:pack/);
  assert.match(packageRuns, /verify-artifact\.mjs .*--content-only --tree/);
  assert.match(packageRuns, /sha256sum --check SHA256SUMS/);
  assert.match(packageRuns, /doctor\.mjs/);
  assert.match(packageRuns, /release\/manifest\.json/, 'the published tarball must be selected by the release pin');
  assert.equal(/pack:check -- --release/.test(packageRuns), false, 'CI checks the development state, not a release tree');

  // The development verdict is decided from git - the pin's source commit, its
  // shipped content and HEAD's - so the jobs that run it cannot be shallow
  // clones. `actions/checkout` defaults to a one-commit clone, which turns the
  // verdict into "the pinned commit is not in this repository's history".
  for (const [jobName, job] of Object.entries(jobs)) {
    const runs = (job.steps || []).map((step) => step.run).filter(Boolean).join('\n');
    if (!/npm run pack:check|npm test/.test(runs)) continue;
    const checkout = (job.steps || []).find((step) => String(step.uses).startsWith('actions/checkout@'));
    assert.equal(checkout?.with?.['fetch-depth'], 0, `${jobName} reads the pinned commit and needs the full history`);
  }

  // Real host acceptance for exactly the declared supported versions.
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const declared = manifest.peerDependencies['@deepseek-ai/dsh'].split('||').map((value) => value.trim());
  assert.deepEqual([...jobs['host-acceptance'].strategy.matrix.host].sort(), [...declared].sort());
  assert.equal(declared.length, 14, 'the matrix covers all fourteen exact hosts including DSH 0.3.0-rc.3, 0.3.0-rc.4, 0.4.0-rc.1 and 0.4.0-rc.2');
  for (const host of ['0.3.0-rc.3', '0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2']) {
    const row = matrixRows(jobs['host-acceptance']).find((entry) => entry.host === host);
    assert.equal(row?.acceptance_args, '--no-hmr --experience-evolution');
    assert.equal(row?.node, '24.x');
  }
  assert.ok(jobs['host-acceptance'].steps.some((step) => String(step.run).includes('run-host-acceptance.mjs')));
  assert.deepEqual(jobs['host-acceptance'].needs, ['package']);

  // The host acceptance installs the package this tree builds, so it proves its
  // own content (against the tree) and writes evidence for it. Comparing that
  // evidence with the pin would make the job red for every development tree and
  // would say nothing about whether the tree installs.
  const acceptanceRuns = jobs['host-acceptance'].steps.map((step) => step.run).filter(Boolean).join('\n');
  assert.match(acceptanceRuns, /verify-artifact\.mjs .*--content-only --tree/);
  assert.match(acceptanceRuns, /treeContentDigest\(\)/);
  assert.equal(jobs['host-acceptance'].steps.some((step) => /pin\.contentSha256/.test(String(step.run))), false,
    'the acceptance job must not compare this tree\'s evidence with the pinned content');
});

test('every host acceptance entry runs on a Node the host itself declares', () => {
  // `@deepseek-ai/dsh@0.3.0-rc.1` declares `engines.node: ^24.22.3 || >=26.13.1`.
  // A compatibility verdict for that host on `22.19.0` would be produced on a
  // runtime the host never claimed, so an engine difference there would read as
  // a regression of this bundle. The matrix therefore carries a per-host
  // override, and the setup step has to consult it - a value nothing reads is
  // worse than no value, because it looks like the host was covered.
  const job = loadWorkflow('ci.yml').jobs['host-acceptance'];
  const rows = matrixRows(job);
  const byHost = new Map(rows.map((row) => [row.host, row]));
  const DEFAULT_NODE = '22.19.0';
  const HIGHER_FLOOR_HOSTS = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2'];
  const nodeOf = (host) => byHost.get(host)?.node ?? DEFAULT_NODE;

  assert.deepEqual([...byHost.keys()].sort(), [...job.strategy.matrix.host].sort(),
    'every declared host has exactly one effective matrix row');

  // The hosts with the higher floor are pinned to the 24.x alias, which tracks
  // that line; every other entry keeps the default the job always used.
  for (const host of HIGHER_FLOOR_HOSTS) assert.equal(nodeOf(host), '24.x', `${host} needs the 24.x floor`);
  for (const host of job.strategy.matrix.host.filter((value) => !HIGHER_FLOOR_HOSTS.includes(value))) {
    assert.equal(nodeOf(host), DEFAULT_NODE, `${host} keeps the default acceptance Node`);
  }
  // A matrix value only takes effect through the setup step, and the default
  // has to be stated there rather than assumed from the runner image.
  const setup = job.steps.find((step) => String(step.uses).startsWith('actions/setup-node@'));
  assert.ok(setup, 'the host acceptance job configures Node');
  const configured = String(setup.with?.['node-version']);
  assert.match(configured, /matrix\.node/, 'the per-host Node choice must be read by the setup step');
  assert.ok(configured.includes(`'${DEFAULT_NODE}'`), `the fallback must be ${DEFAULT_NODE}, not an image default`);
});

test('the unit test job provisions both official-Include fixtures and requires them', () => {
  // `test/promotion-official-include.test.mjs` loads the real
  // `@deepseek-ai/cordis-plugin-include` at 1.1.0 and 1.2.0 from two isolated
  // install prefixes. Neither prefix is committed (they are `node_modules`), so
  // a job that only runs `npm ci` at the repository root registers those cases
  // with a skip reason: the job stays green while "the old named import must
  // still link on 1.1.0, and must not link on 1.2.0" goes untested. This asserts
  // the provisioning and the gate that turns a missing prefix into a failure.
  const steps = loadWorkflow('ci.yml').jobs.test.steps;
  const stepAt = (predicate, label) => {
    const index = steps.findIndex(predicate);
    assert.ok(index >= 0, `the unit test job has no step for ${label}`);
    return index;
  };
  const lockfile = stepAt((step) => String(step.run).trim() === 'npm ci --ignore-scripts', 'the lockfile install');
  const unitTests = stepAt((step) => String(step.run).trim() === 'npm test', 'the unit suite');

  // One step per prefix: the releases cannot share a tree (1.1.0 wants
  // cordis ~4.1.0, 1.2.0 wants ~4.2.0 and 1.3.0 wants ~4.3.0 + loader ~1.3.0,
  // which is an ERESOLVE conflict), and a separate step is what names the
  // version when one fails to install.
  const fixtures = ['1.1.0', '1.2.0', '1.3.0'].map((version) => {
    const prefix = `--prefix test/fixtures/include-compat/${version}`;
    const index = stepAt((step) => String(step.run).includes(prefix), `the Include ${version} fixture`);
    const run = String(steps[index].run);
    assert.match(run, /^npm ci /, `the Include ${version} fixture must be installed from its lockfile`);
    assert.match(run, /--ignore-scripts/, `the Include ${version} fixture must be installed without scripts`);
    assert.equal(steps[index].if, undefined, `installing the Include ${version} fixture must not be conditional`);
    assert.equal(steps[index]['continue-on-error'], undefined, `a failed Include ${version} install must stop the job`);
    return index;
  });
  assert.ok(lockfile < Math.min(...fixtures), 'the fixtures are installed after the lockfile install');
  assert.ok(Math.max(...fixtures) < unitTests, 'the unit suite runs only after both fixtures are installed');

  // The gate itself. With `required` the suite registers those cases with no
  // skip reason, so a missing prefix fails; without it the same job is green
  // and the fixture-only coverage is decorative.
  assert.equal(steps[unitTests].env?.EVOLUTION_INCLUDE_FIXTURES, 'required',
    'the unit suite must require the Include fixtures instead of skipping them');
  // The name has to match the variable the suite actually reads, or the workflow
  // env above is inert and the skip path comes back.
  const includeTests = fs.readFileSync(path.join(repoRoot, 'test', 'promotion-official-include.test.mjs'), 'utf8');
  assert.match(includeTests, /process\.env\.EVOLUTION_INCLUDE_FIXTURES === 'required'/,
    'the suite must read the same variable the workflow sets');
});

test('the shipped-file parse gate parses every module the allow-list declares', () => {
  // The gate is the only thing that ever loads the shipped modules with no
  // importer, so its own coverage is asserted here: it must read the same
  // allow-list as the release tooling, parse every JavaScript module in it and
  // actually resolve requests rather than parse alone.
  const output = execFileSync(process.execPath, ['scripts/release/verify-syntax.mjs'], { cwd: repoRoot, encoding: 'utf8' });
  const match = /^shipped-file parse gate: ok - (\d+) declared entries, (\d+) modules parsed, (\d+) static relative requests resolved$/m.exec(output);
  assert.ok(match, `the gate printed an unexpected summary: ${output}`);
  const declared = expectedEntries();
  assert.equal(Number(match[1]), declared.length, 'the gate must take the allow-list from expectedEntries()');
  const modules = declared.filter((entry) => /\.(js|mjs|cjs)$/.test(entry));
  assert.equal(Number(match[2]), modules.length, 'the gate must parse every declared JavaScript module');
  assert.ok(modules.length > 0, 'the gate must have modules to parse');
  assert.ok(Number(match[3]) > 0, 'the gate must resolve requests, not only parse');
});

test('the shipped-file parse gate fails on a declared module that does not parse, does not resolve or imports an unshipped file', () => {
  // Positive control: the checks above prove the gate runs, these prove it can
  // fail. Fixtures live in a scratch root, never in this repository.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-syntax-gate-'));
  const write = (name, text) => fs.writeFileSync(path.join(scratch, 'a', name), text);
  const check = (entries) => checkShippedModules({ root: scratch, entries });
  try {
    fs.mkdirSync(path.join(scratch, 'a'), { recursive: true });
    // The fixtures are ES modules, which in this repository is the rule for every
    // shipped `.js` file: the root manifest declares `"type": "module"`.
    fs.writeFileSync(path.join(scratch, 'package.json'), '{"type":"module"}\n');
    write('target.js', 'export const x = 1;\n');

    // A cross-line import is a module request; a syntax error is not.
    write('clean.js', "import { x } from\n  './target.js';\nexport default x;\n");
    assert.deepEqual(check(['a/clean.js', 'a/target.js']).problems, []);
    assert.equal(check(['a/clean.js', 'a/target.js']).requestsChecked, 1);

    // A syntax error, in a module nothing imports - exactly the case this gate
    // exists for.
    write('clean.js', 'export default = ;\n');
    const syntax = check(['a/clean.js']);
    assert.equal(syntax.problems.length, 1);
    assert.equal(syntax.problems[0].kind, 'syntax');

    // A relative request that resolves nowhere.
    write('clean.js', "import { x } from './nope.js';\nexport default x;\n");
    const missing = check(['a/clean.js']);
    assert.equal(missing.problems.length, 1);
    assert.equal(missing.problems[0].kind, 'import');

    // A file that exists but is not shipped is a packaging bug, not a pass.
    write('unshipped.js', 'export const only = 1;\n');
    write('clean.js', "import { only } from './unshipped.js';\nexport default only;\n");
    const unshipped = check(['a/clean.js']);
    assert.equal(unshipped.problems.length, 1);
    assert.equal(unshipped.problems[0].kind, 'unshipped');

    // Node decodes the escape, so the gate must resolve the decoded request.
    write('clean.js', 'import x from "\\u002e/nope.js";\nexport default x;\n');
    const escaped = check(['a/clean.js']);
    assert.equal(escaped.problems.length, 1);
    assert.equal(escaped.problems[0].kind, 'import');

    // Text that only looks like an import is not one - and, the other way round,
    // a request after a regular expression is still a request. Both cases broke
    // the source scanner this gate used to have.
    write('clean.js', [
      "if (true) /'/.test('');",
      "const quoted = \"import z from './nope2.js'\";",
      "// import y from './nope3.js'",
      "if (false) /[from './invented.js']/.test('');",
      "import real from './target.js';",
      'export default [quoted, real];',
      '',
    ].join('\n'));
    const claims = check(['a/clean.js', 'a/target.js']);
    assert.deepEqual(claims.problems, []);
    assert.equal(claims.requestsChecked, 1, 'only the real request may be counted');

    // An empty JavaScript allow-list is a gate that scans nothing.
    const empty = check([]);
    assert.equal(empty.problems[0]?.kind, 'empty');

    // A CommonJS-scoped `.js` is a declared module with no ES module requests,
    // so the gate must decide its scope the way Node does instead of parsing it
    // as ESM (which would reject a top-level `return`).
    fs.mkdirSync(path.join(scratch, 'cjs'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'cjs', 'package.json'), '{"type":"commonjs"}\n');
    fs.writeFileSync(path.join(scratch, 'cjs', 'legacy.js'), 'if (true) { return; }\nmodule.exports = { ok: 1 };\n');
    const legacy = check(['cjs/legacy.js']);
    assert.deepEqual(legacy.problems, []);
    assert.equal(legacy.requestsChecked, 0);

    // A `.js` whose scope declares no `type` is not CommonJS: Node detects module
    // syntax and loads it as ESM, so its requests are real and must be checked.
    // The variants below are the ways a manifest can say "not CommonJS" without
    // saying "module": no field, a byte order mark, an unrecognised value, and a
    // key spelled with escapes - which Node's own reader does not recognise as
    // `type` at all, even though a JSON parser decodes it.
    const typeless = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-syntax-gate-typeless-'));
    try {
      const scoped = (name, manifest) => {
        const directory = path.join(typeless, name);
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'package.json'), manifest);
        fs.writeFileSync(path.join(directory, 'a.js'), "import x from './missing.js';\nexport default x;\n");
        return `${name}/a.js`;
      };
      const entries = [
        scoped('typeless', '{}\n'),
        scoped('bom', '\uFEFF{}\n'),
        scoped('unknown-type', '{"type":"other"}\n'),
        scoped('escaped-key', '{"t\\u0079pe":"commonjs"}\n'),
      ];
      const detected = checkShippedModules({ root: typeless, entries });
      assert.equal(detected.requestsChecked, entries.length, 'every request Node resolves must be read');
      assert.deepEqual(detected.problems.map((problem) => problem.kind), ['import', 'import', 'import', 'import']);
    } finally {
      fs.rmSync(typeless, { recursive: true, force: true });
    }

    // A manifest Node refuses (invalid JSON, a non-string `type`) is reported by
    // `node --check` itself: Node cannot determine the file's format, so the file
    // fails before any request could be read.
    fs.mkdirSync(path.join(scratch, 'broken'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'broken', 'package.json'), '{not json\n');
    fs.writeFileSync(path.join(scratch, 'broken', 'a.js'), "import x from './target.js';\nexport default x;\n");
    const broken = check(['broken/a.js']);
    assert.equal(broken.problems.length, 1);
    assert.match(broken.problems[0].detail, /Invalid package config/);

    // The reported reason is Node's diagnostic title, not the source line that
    // precedes it - `Error: )` is the source here, `SyntaxError` is the message.
    write('odd.js', 'Error: )\n');
    const odd = check(['a/odd.js']);
    assert.equal(odd.problems.length, 1);
    assert.match(odd.problems[0].detail, /^SyntaxError:/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('CI clean install and upload select only the pinned candidate when historical tarballs coexist', () => {
  const steps = loadWorkflow('ci.yml').jobs.package.steps;
  const pin = JSON.parse(fs.readFileSync(path.join(repoRoot, 'release', 'manifest.json'), 'utf8'));
  const resolve = steps.find((step) => step.id === 'pinned-artifact');
  const doctor = steps.find((step) => String(step.run).includes('doctor.mjs'));
  const upload = steps.find((step) => String(step.uses).startsWith('actions/upload-artifact@'));
  const reference = '${{ steps.pinned-artifact.outputs.tarball }}';
  assert.equal(doctor.env.TARBALL, reference);
  assert.deepEqual(upload.with.path.trim().split('\n'), [reference, 'release/SHA256SUMS', 'release/manifest.json', 'dist/manifest.json']);
  assert.equal(upload.with['if-no-files-found'], 'error');

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ci-pin-'));
  try {
    // Add an invalid historical candidate to a fixture checkout: selection
    // must ignore it rather than unpack it or pass multiple paths to tar.
    fs.cpSync(path.join(repoRoot, 'release'), path.join(scratch, 'release'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'release', 'historical-candidate.tgz'), 'not an archive');
    fs.cpSync(path.join(repoRoot, 'scripts', 'release'), path.join(scratch, 'scripts', 'release'), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(scratch, 'package.json'));
    const output = path.join(scratch, 'github-output');
    execFileSync('bash', ['-c', resolve.run], { cwd: scratch, env: { ...process.env, GITHUB_OUTPUT: output } });
    const selected = fs.readFileSync(output, 'utf8').trim();
    assert.equal(selected, `tarball=release/${pin.filename}`);
    const run = doctor.run.replaceAll('/tmp/clean-', `${scratch}/clean-`);
    execFileSync('bash', ['-c', run], { cwd: scratch, env: { ...process.env, TARBALL: selected.slice('tarball='.length) } });
    const installed = JSON.parse(fs.readFileSync(path.join(scratch, 'clean-install', 'package', 'package.json'), 'utf8'));
    assert.equal(installed.version, pin.version);
    assert.equal(fs.existsSync(path.join(scratch, 'clean-install', 'package', 'node_modules')), false);
    const report = JSON.parse(fs.readFileSync(path.join(scratch, 'clean-report.json'), 'utf8'));
    assert.equal(report.checks.some((check) => check.level === 'blocked'), false);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('the release workflow only publishes a draft of the verified artifact, never to npm', () => {
  const release = loadWorkflow('release.yml');
  const runs = releaseWorkflowRuns();
  assert.match(runs, /gh release create "\$tag" --draft/);
  // The draft is created with `--prerelease` only for a tag that carries a
  // pre-release component: an RC can never become the repository's "latest"
  // release, and a stable tag is published as a plain release.
  assert.match(runs, /--prerelease/);
  // The released bytes are the committed ones, verified — never a fresh build,
  // because npm's compression differs between npm versions.
  assert.match(runs, /npm run release:verify/);
  assert.match(runs, /gh release upload "\$tag" "release\/\$artifact"/);
  // Execute both asset steps with a local gh substitute. Historical tarballs
  // coexist, but only the manifest-selected bytes may be uploaded/downloaded.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-pin-'));
  try {
    fs.cpSync(path.join(repoRoot, 'release'), path.join(scratch, 'release'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'release', 'dsh-evolution-historical.tgz'), 'not an archive');
    fs.cpSync(path.join(repoRoot, 'scripts', 'release'), path.join(scratch, 'scripts', 'release'), { recursive: true });
    fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(scratch, 'package.json'));
    const bin = path.join(scratch, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'gh'), `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GH_CALLS, JSON.stringify(args) + '\\n');
if (args[1] === 'download') {
  const filename = args[args.indexOf('--pattern') + 1];
  const dir = args[args.indexOf('--dir') + 1];
  fs.copyFileSync(path.join('release', filename), path.join(dir, filename));
}
`, { mode: 0o755 });
    const callsFile = path.join(scratch, 'calls.jsonl');
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GH_CALLS: callsFile };
    for (const step of release.jobs.release.steps.filter((step) => /gh release (upload|download)/.test(step.run || ''))) {
      const run = step.run.replaceAll('/tmp/uploaded', path.join(scratch, 'uploaded'));
      execFileSync('bash', ['-c', run], { cwd: scratch, env: { ...env, RELEASE_TAG: 'v-local-test' } });
    }
    const calls = fs.readFileSync(callsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const pin = JSON.parse(fs.readFileSync(path.join(scratch, 'release', 'manifest.json'), 'utf8'));
    assert.deepEqual(calls.find((args) => args[1] === 'upload'), ['release', 'upload', 'v-local-test', `release/${pin.filename}`, 'release/SHA256SUMS', 'release/manifest.json']);
    assert.deepEqual(calls.filter((args) => args[1] === 'download').map((args) => args[args.indexOf('--pattern') + 1]), [pin.filename, 'SHA256SUMS', 'manifest.json']);
    assert.deepEqual(fs.readdirSync(path.join(scratch, 'uploaded')).sort(), [pin.filename, 'SHA256SUMS', 'manifest.json'].sort());
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  assert.equal(/npm run release:pack/.test(runs), false, 'the release workflow must not rebuild the published artifact');
  const serialized = JSON.stringify(release);
  for (const forbidden of ['npm publish', 'NODE_AUTH_TOKEN', 'NPM_TOKEN', '--provenance']) {
    assert.equal(serialized.includes(forbidden), false, `the release workflow must not contain ${forbidden}`);
  }
  assert.deepEqual(release.permissions, { contents: 'write' });
});

test('the release workflow cannot overwrite an existing release asset', () => {
  const release = loadWorkflow('release.yml');
  const runs = releaseWorkflowRuns();
  // `--clobber` on an upload is exactly the silent replacement this forbids.
  for (const line of runs.split('\n')) {
    if (!line.includes('gh release upload')) continue;
    assert.equal(line.includes('--clobber'), false, `the upload must not clobber: ${line.trim()}`);
  }
  assert.match(runs, /refusing to overwrite/, 'the workflow must refuse an already-populated release');
  assert.match(runs, /gh release view "\$tag" --json assets/, 'the release guard must inspect the existing assets');
  // Both the guard and the upload only run for a real publish, never a dry run.
  const dryRunGuards = release.jobs.release.steps.filter((step) => /dry_run != 'true'/.test(String(step.if)));
  assert.ok(dryRunGuards.length >= 3, 'guard, create/upload and post-upload verification must be skipped on a dry run');
});

test('the release workflow verifies the tag, the commit, the pin and the checksums', () => {
  const release = loadWorkflow('release.yml');
  const runs = releaseWorkflowRuns();
  // The tag arrives through `env:` so a caller-supplied value is data, not code.
  assert.match(runs, /verify-provenance\.mjs --tag "\$RELEASE_TAG"/);
  assert.equal(runs.includes('steps.tag.outputs.tag'), false);
  assert.match(JSON.stringify(release), /--require-source-commit/);
  // A tag may only publish a tree that builds the pinned content exactly, so
  // the release path runs the strict package mode. Provenance independently
  // refuses a tag whose tree content differs from the pin.
  assert.match(runs, /npm run pack:check -- --release/);
  assert.match(runs, /npm run release:verify/);
  assert.match(runs, /sha256sum --check SHA256SUMS/);
  // The bytes GitHub ends up serving are downloaded back and re-verified.
  assert.match(runs, /gh release download "\$tag"/);
  assert.match(runs, /verify-artifact\.mjs "\/tmp\/uploaded\/\$artifact"/);
  assert.match(runs, /diff -u release\/SHA256SUMS/);
  // The provenance check walks history, so the checkout cannot be shallow.
  const checkout = release.jobs.release.steps.find((step) => String(step.uses).startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0);
});

test('code scanning runs CodeQL against main and pull requests', () => {
  const codeql = loadWorkflow('codeql.yml');
  const analyze = codeql.jobs.analyze;
  assert.ok(analyze, 'codeql.yml must declare an analyze job');
  assert.equal(analyze.permissions['security-events'], 'write');
  assert.deepEqual(analyze.strategy.matrix.language, ['javascript-typescript']);
  const uses = usedActions(codeql);
  assert.ok(uses.some((ref) => ref.startsWith('github/codeql-action/init@')), 'codeql.yml must initialize CodeQL');
  assert.ok(uses.some((ref) => ref.startsWith('github/codeql-action/analyze@')), 'codeql.yml must analyze');
  assert.ok(codeql.on.push, 'code scanning must run on main');
  assert.ok(codeql.on.pull_request, 'code scanning must run on pull requests');
});

test('every action runs on the Node.js 24 runtime', () => {
  // The Node.js 20 action runtime is deprecated; a `@v4`-or-older checkout,
  // setup-node, upload-artifact, pnpm/action-setup or CodeQL action would
  // reintroduce the runner warning this repository just removed.
  const node20 = /action-setup@v[1-4]$|^(actions\/(checkout|setup-node|upload-artifact)@v[1-4]|github\/codeql-action\/(init|analyze)@v[1-3])$/;
  for (const name of fs.readdirSync(workflowsDir)) {
    if (!/\.ya?ml$/.test(name)) continue;
    for (const uses of usedActions(loadWorkflow(name))) {
      assert.equal(node20.test(uses), false, `${name} still uses a Node.js 20 action runtime: ${uses}`);
    }
  }
});

test('the workflows pin the current supported action majors', () => {
  const expected = {
    'ci.yml': ['actions/checkout@v7', 'actions/setup-node@v7', 'actions/upload-artifact@v7', 'pnpm/action-setup@v6'],
    'release.yml': ['actions/checkout@v7', 'actions/setup-node@v7'],
    'codeql.yml': ['actions/checkout@v7', 'github/codeql-action/init@v4', 'github/codeql-action/analyze@v4'],
  };
  for (const [name, refs] of Object.entries(expected)) {
    assert.deepEqual([...new Set(usedActions(loadWorkflow(name)))].sort(), [...refs].sort(), `${name} action pins changed`);
  }
});

test('no workflow runs on pull_request_target or with write permissions by default', () => {
  for (const name of fs.readdirSync(workflowsDir)) {
    if (!/\.ya?ml$/.test(name)) continue;
    const workflow = loadWorkflow(name);
    assert.equal(Boolean(workflow.on?.pull_request_target), false, `${name} must not use pull_request_target`);
    assertNoWriteAll(name, workflow);
  }
});

test('the write-all guard rejects a workflow that actually requests it', () => {
  // Positive control: the guard must fail on the value it forbids, otherwise it
  // is decoration. These fixtures never touch the repository's real workflows.
  assert.throws(
    () => assertNoWriteAll('fixture.yml', { permissions: 'write-all', jobs: { release: { steps: [] } } }),
    /must not request write-all for the workflow/,
  );
  assert.throws(
    () => assertNoWriteAll('fixture.yml', { permissions: { contents: 'read' }, jobs: { release: { permissions: 'write-all', steps: [] } } }),
    /must not request write-all for the job/,
  );
  assert.doesNotThrow(() => assertNoWriteAll('fixture.yml', { permissions: { contents: 'write' }, jobs: { release: { steps: [] } } }));
});

test('the shipped-file parse gate runs when it is reached through an alias', () => {
  // The gate used to compare the entry path by spelling (`path.resolve(argv[1])`
  // against `fileURLToPath(import.meta.url)`), so a symbolic link to it — or a
  // checkout reached through one — read as "imported, not executed": it parsed
  // nothing, printed nothing and exited 0. In the `package` job, where this is
  // the first step, that is indistinguishable from a clean tree. The comparison
  // is now by real path, exactly as `pack.mjs`, `publish-artifact.mjs`,
  // `pin-relation.mjs` and `verify-provenance.mjs` do it.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-syntax-gate-alias-'));
  try {
    const alias = path.join(scratch, 'shipped-file-parse-gate.mjs');
    fs.symlinkSync(path.join(repoRoot, 'scripts', 'release', 'verify-syntax.mjs'), alias);

    // A successful aliased run reports the summary it reports when executed
    // directly, so "it ran" is not satisfied by an entry point that exits 0.
    const output = execFileSync(process.execPath, [alias], { cwd: repoRoot, encoding: 'utf8' });
    const match = /^shipped-file parse gate: ok - (\d+) declared entries, (\d+) modules parsed, (\d+) static relative requests resolved$/m.exec(output);
    assert.ok(match, `an aliased invocation must still run the gate, but it printed ${JSON.stringify(output)}`);
    assert.equal(Number(match[1]), expectedEntries().length, 'the aliased run reads the same allow-list');
    assert.ok(Number(match[2]) > 0, 'the aliased run still parses the declared modules');

    // And a refusal still propagates: an unknown argument exits 2 and says so,
    // which is `main()` running, not a silent no-op.
    const refused = spawnSync(process.execPath, [alias, '--not-a-flag'], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(refused.status, 2, `an aliased invocation must reach the argument gate (stdout ${JSON.stringify(refused.stdout)})`);
    assert.match(refused.stderr, /unknown argument/);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
