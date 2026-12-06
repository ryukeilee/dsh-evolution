#!/usr/bin/env node
/**
 * Complete-Web-turn benchmark: the same three-model-round turn, with and
 * without the Evolution bundle selected in the Web profile.
 *
 * A turn here is what a Web user waits for: prompt admitted through the official
 * `sessionController` Remote service, one successful real `read`, one failing
 * real `read` (the error path the experience collector observes), final
 * assistant text, agent idle again. The model is a deterministic loopback SSE
 * stub, so no real provider is called and every turn has the same shape.
 *
 * Three variants are measured:
 *   evolution         the prepared home, bundle selected
 *   host-only         a copy of the same home with `dsh-evolution` removed from
 *                     `dsh.profile.bundles`; only the bundle's own work vanishes
 *   evolution-repeat  a second independent copy of the evolution home (A/A)
 *
 * Stub time is recorded by the runner and subtracted per sample, so a host
 * sample never absorbs the fixture's own work. A turn whose window was polluted
 * by unrelated machine load is excluded and reported, never counted.
 *
 * Usage:
 *   node --max-old-space-size=4096 scripts/benchmarks/r16-web-turn.mjs \
 *     --runtime <dir with @deepseek-ai/dsh installed> --home <isolated DSH_HOME> \
 *     [--rounds 8] [--turns-per-boot 5] [--load-limit 2.5] \
 *     [--out docs/performance/<name>.json] [--jsonl <name>.jsonl] [--keep]
 *
 * The home must be an isolated one with this bundle installed and selected in
 * its web profile. This script refuses the formal `~/.dsh` and never writes to
 * the home it is given: every variant boots a copy.
 */
import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE = path.join(HERE, 'probes', 'web-turn-probe.mjs');
const PINNED_HOST = '0.2.2-rc.5';
const PINNED_BUNDLE = '0.2.25';
const PROVIDER = 'deepseek-official';
const MODEL = 'deepseek-flash';
// Basenames that mean another build or maintenance job is competing for the
// machine. Only the executable name is read (`comm`), never a full command
// line, so no other process's arguments are inspected.
const NOISY = new Set(['du', 'pnpm', 'brew', 'install', 'node-gyp', 'make', 'cc', 'ld', 'codesign', 'rsync', 'xcodebuild']);

// ---------------------------------------------------------------------------
// Fail-closed guards.
//
// Every one of these is a pure function of its arguments so `--self-check`
// exercises the real decision procedure instead of a parallel copy. None of them
// prints a resolved target: a symlink that leaves its tree must be named by its
// own in-tree path, never by the absolute path it escapes to.

const sha256File = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sha256Text = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const isInside = (child, parent) => child === parent || child.startsWith(`${parent}${path.sep}`);

/**
 * Resolve a path whose tail may not exist yet, so an output directory created
 * later cannot be a symlink that smuggles the write elsewhere.
 */
function realpathLoose(target) {
  const missing = [];
  let current = path.resolve(target);
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Walk `root` without following links. Every symbolic link must resolve inside
 * the tree's own real root; a link is never traversed, so a directory link
 * cannot walk the scanner out of the tree.
 */
function inspectTree(root) {
  const rootReal = fs.realpathSync(root);
  const problems = [];
  let links = 0;
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        links += 1;
        const raw = fs.readlinkSync(abs);
        let target = null;
        try { target = fs.realpathSync(abs); } catch { target = null; }
        if (target === null) problems.push({ path: relPath, reason: 'broken-link' });
        else if (!isInside(target, rootReal)) {
          problems.push({ path: relPath, reason: path.isAbsolute(raw) ? 'escape-absolute' : 'escape-relative' });
        }
        continue;
      }
      if (entry.isDirectory()) walk(abs, relPath);
    }
  };
  walk(rootReal, '');
  return { rootReal, links, problems };
}

function assertTree(root, label) {
  const { rootReal, links, problems } = inspectTree(root);
  if (problems.length > 0) {
    const listed = problems.slice(0, 3).map((item) => `${item.path} (${item.reason})`).join(', ');
    throw new Error(`${label} failed its symlink containment check: ${problems.length} problem(s), e.g. ${listed}`);
  }
  return { rootReal, links };
}

function assertIsolatedRoots({ homeReal, formalHomeReal }) {
  if (homeReal === formalHomeReal) throw new Error('refusing the formal DSH_HOME; pass an isolated home');
  if (isInside(homeReal, formalHomeReal)) throw new Error('refusing a directory inside the formal DSH_HOME; pass an isolated home');
  if (isInside(formalHomeReal, homeReal)) throw new Error('refusing a directory that contains the formal DSH_HOME; pass an isolated home');
}

function assertOutputOutside(targetReal, formalHomeReal, label) {
  if (isInside(targetReal, formalHomeReal)) throw new Error(`refusing to write ${label} inside the formal DSH_HOME`);
}

function assertPinnedVersions({ host, bundle }) {
  if (host !== PINNED_HOST) throw new Error(`host ${host} is not the pinned ${PINNED_HOST}; a second host needs its own baseline, never a mixed one`);
  if (bundle !== PINNED_BUNDLE) throw new Error(`bundle ${bundle} is not the pinned ${PINNED_BUNDLE}; a second bundle needs its own baseline, never a mixed one`);
}

/**
 * Write one output channel without ever following the final path component.
 *
 * The parent directory was already resolved and checked, but the file itself may
 * be a link that would redirect the write. `O_NOFOLLOW` makes the kernel refuse
 * that case instead of resolving it, so no check-then-open window exists. The
 * descriptor is then required to be a regular file before anything is truncated
 * or written, and `O_NONBLOCK` keeps an unusual final component from blocking the
 * open. `O_NONBLOCK` has no effect on regular files, so normal truncate-and-write
 * behaviour is unchanged.
 */
function writeOutput(file, text, label) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let descriptor;
  try {
    descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT
      | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o644);
  } catch (error) {
    // Report the channel and the reason class only: a resolved target may live
    // outside the tree this run was told to stay in.
    if (error.code === 'ELOOP') throw new Error(`${label}: refusing to write through a symlink (final-component-symlink)`);
    if (error.code === 'EISDIR' || error.code === 'ENXIO') throw new Error(`${label}: refusing to write to something that is not a regular file (not-a-regular-file)`);
    throw new Error(`${label}: cannot open the output file (${error.code ?? 'unknown'})`);
  }
  try {
    if (!fs.fstatSync(descriptor).isFile()) {
      throw new Error(`${label}: refusing to write to something that is not a regular file (not-a-regular-file)`);
    }
    fs.ftruncateSync(descriptor, 0);
    const buffer = Buffer.from(text, 'utf8');
    let written = 0;
    while (written < buffer.length) written += fs.writeSync(descriptor, buffer, written, buffer.length - written);
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Compare one recorded digest against the bytes on disk. Read-only by design: a
 * drifted sample is reported, never rewritten.
 */
function checkArtifactDigest({ file, sha256, samples }) {
  if (!fs.existsSync(file)) return { file, ok: false, problem: 'missing' };
  const actual = sha256File(file);
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').filter((line) => line !== '').length;
  if (actual !== sha256) return { file, ok: false, problem: `sha256 ${actual} != recorded ${sha256}` };
  if (samples !== undefined && rows !== samples) return { file, ok: false, problem: `${rows} rows != recorded ${samples}` };
  return { file, ok: true, rows };
}

/**
 * `--self-check`: exercise every fail-closed guard against synthetic trees under
 * one throwaway directory. No real home, no real profile, no private path is
 * named or consulted, and nothing here can be used to bypass a real guard.
 */
function selfCheck() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r16-web-turn-selfcheck-'));
  const results = [];
  const ok = (name, fn) => {
    try { fn(); results.push({ name, ok: true }); }
    catch (error) { results.push({ name, ok: false, error: String(error?.message || error) }); }
  };
  const rejects = (name, fn, pattern) => ok(name, () => {
    try { fn(); } catch (error) {
      const message = String(error?.message || error);
      if (pattern !== undefined && !pattern.test(message)) throw new Error(`rejected with an unexpected message: ${message}`);
      return;
    }
    throw new Error('the guard accepted input it must reject');
  });
  try {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'payload.txt'), 'outside the tree\n');

    const good = path.join(root, 'good');
    fs.mkdirSync(path.join(good, 'nested', 'deeper'), { recursive: true });
    fs.writeFileSync(path.join(good, 'nested', 'deeper', 'file.txt'), 'inside\n');
    fs.symlinkSync(path.join('nested', 'deeper', 'file.txt'), path.join(good, 'relative-inside'));
    fs.symlinkSync(path.join(good, 'nested', 'deeper', 'file.txt'), path.join(good, 'absolute-inside'));
    ok('tree: in-tree relative and absolute links pass', () => {
      const report = assertTree(good, 'synthetic tree');
      if (report.links !== 2) throw new Error(`expected 2 links, saw ${report.links}`);
    });

    const escapeRelative = path.join(root, 'escape-relative');
    fs.mkdirSync(path.join(escapeRelative, 'nested'), { recursive: true });
    fs.symlinkSync(path.join('..', '..', 'outside', 'payload.txt'), path.join(escapeRelative, 'nested', 'out'));
    rejects('tree: relative escape is rejected', () => assertTree(escapeRelative, 'synthetic tree'), /escape-relative/);

    const escapeAbsolute = path.join(root, 'escape-absolute');
    fs.mkdirSync(escapeAbsolute);
    fs.symlinkSync(path.join(outside, 'payload.txt'), path.join(escapeAbsolute, 'out'));
    rejects('tree: absolute escape is rejected', () => assertTree(escapeAbsolute, 'synthetic tree'), /escape-absolute/);

    const broken = path.join(root, 'broken');
    fs.mkdirSync(broken);
    fs.symlinkSync(path.join('nested', 'gone.txt'), path.join(broken, 'dangling'));
    rejects('tree: broken link is rejected', () => assertTree(broken, 'synthetic tree'), /broken-link/);

    // The error must name the offending in-tree path only, never the absolute
    // target it escapes to.
    ok('tree: rejection does not print the out-of-tree target', () => {
      try { assertTree(escapeAbsolute, 'synthetic tree'); } catch (error) {
        if (String(error.message).includes(fs.realpathSync(outside))) throw new Error('the message leaked the out-of-tree target');
        return;
      }
      throw new Error('the guard accepted input it must reject');
    });

    const formal = path.join(root, 'formal-home');
    fs.mkdirSync(path.join(formal, 'storages'), { recursive: true });
    rejects('roots: the formal home itself is rejected',
      () => assertIsolatedRoots({ homeReal: fs.realpathSync(formal), formalHomeReal: fs.realpathSync(formal) }), /formal DSH_HOME/);
    rejects('roots: a directory inside the formal home is rejected',
      () => assertIsolatedRoots({ homeReal: fs.realpathSync(path.join(formal, 'storages')), formalHomeReal: fs.realpathSync(formal) }), /inside the formal/);
    rejects('roots: a parent of the formal home is rejected',
      () => assertIsolatedRoots({ homeReal: fs.realpathSync(root), formalHomeReal: fs.realpathSync(formal) }), /contains the formal/);
    ok('roots: an unrelated sibling directory is accepted',
      () => assertIsolatedRoots({ homeReal: fs.realpathSync(outside), formalHomeReal: fs.realpathSync(formal) }));

    rejects('outputs: a path inside the formal home is rejected',
      () => assertOutputOutside(fs.realpathSync(path.join(formal, 'storages')), fs.realpathSync(formal), '--out'), /inside the formal/);
    ok('outputs: a path outside the formal home is accepted',
      () => assertOutputOutside(fs.realpathSync(outside), fs.realpathSync(formal), '--out'));

    // Output-channel writes: the two positive cases a run depends on, then the
    // refusal paths. Synthetic files inside this throwaway directory only.
    ok('outputs: a new file is created and reads back identically', () => {
      const target = path.join(root, 'written', 'new.jsonl');
      writeOutput(target, 'first line\nsecond line\n', '--jsonl');
      if (fs.readFileSync(target, 'utf8') !== 'first line\nsecond line\n') throw new Error('the bytes did not round-trip');
    });
    ok('outputs: an existing regular file is truncated and rewritten', () => {
      const target = path.join(root, 'written', 'reused.json');
      writeOutput(target, 'a much longer previous body\n'.repeat(20), '--out');
      writeOutput(target, 'short\n', '--out');
      if (fs.readFileSync(target, 'utf8') !== 'short\n') throw new Error('the previous bytes were not truncated');
    });
    rejects('outputs: a symlinked final component is rejected', () => {
      const target = path.join(root, 'written', 'linked.json');
      fs.symlinkSync(path.join(outside, 'payload.txt'), target);
      writeOutput(target, 'x\n', '--out');
    }, /final-component-symlink/);
    ok('outputs: the refused write leaves the link target untouched and unnamed', () => {
      const target = path.join(root, 'written', 'linked-again.json');
      const victim = path.join(outside, 'payload.txt');
      const before = fs.readFileSync(victim, 'utf8');
      fs.symlinkSync(victim, target);
      try { writeOutput(target, 'x\n', '--out'); } catch (error) {
        const message = String(error.message);
        if (message.includes(fs.realpathSync(outside))) throw new Error('the message leaked the link target');
        if (fs.readFileSync(victim, 'utf8') !== before) throw new Error('the refused write reached the link target');
        return;
      }
      throw new Error('the writer accepted a symlinked final component');
    });
    rejects('outputs: a directory as the final component is rejected', () => {
      const target = path.join(root, 'written', 'adirectory');
      fs.mkdirSync(target, { recursive: true });
      writeOutput(target, 'x\n', '--out');
    }, /not-a-regular-file/);

    ok('pins: the pinned host and bundle are accepted',
      () => assertPinnedVersions({ host: PINNED_HOST, bundle: PINNED_BUNDLE }));
    rejects('pins: a different host is rejected',
      () => assertPinnedVersions({ host: '0.0.0-other', bundle: PINNED_BUNDLE }), /not the pinned/);
    rejects('pins: a different bundle is rejected',
      () => assertPinnedVersions({ host: PINNED_HOST, bundle: '0.0.0-other' }), /not the pinned/);

    ok('paths: a path below an unresolved tail resolves through its real ancestor', () => {
      const real = path.join(root, 'real-dir');
      fs.mkdirSync(real);
      const link = path.join(root, 'linked-dir');
      fs.symlinkSync(real, link);
      const resolved = realpathLoose(path.join(link, 'not-yet', 'file.jsonl'));
      if (!isInside(resolved, fs.realpathSync(real)) || !resolved.endsWith(path.join('not-yet', 'file.jsonl'))) {
        throw new Error('the unresolved tail was not re-appended through the real ancestor');
      }
    });

    ok('provenance: a digest catches a one-byte drift', () => {
      const sample = path.join(root, 'sample.jsonl');
      fs.writeFileSync(sample, '{"a":1}\n{"a":2}\n');
      const recorded = sha256File(sample);
      if (!checkArtifactDigest({ file: sample, sha256: recorded, samples: 2 }).ok) throw new Error('a clean file did not verify');
      fs.appendFileSync(sample, '{"a":3}\n');
      if (checkArtifactDigest({ file: sample, sha256: recorded, samples: 2 }).ok) throw new Error('a drifted file still verified');
    });

    ok('provenance: the summary digest is reproducible with the field cleared', () => {
      const payload = { provenance: { artifacts: { summary: { sha256: null } } }, value: 1 };
      const digest = sha256Text(`${JSON.stringify(payload, null, 2)}\n`);
      payload.provenance.artifacts.summary.sha256 = digest;
      const written = `${JSON.stringify(payload, null, 2)}\n`;
      const reread = JSON.parse(written);
      reread.provenance.artifacts.summary.sha256 = null;
      if (sha256Text(`${JSON.stringify(reread, null, 2)}\n`) !== digest) throw new Error('the summary digest did not reproduce');
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const failed = results.filter((row) => !row.ok);
  process.stdout.write(`${JSON.stringify({ selfCheck: { mode: 'synthetic-only', tempRoot: 'mkdtemp', checks: results.length, failed: failed.length, results } }, null, 2)}\n`);
  if (failed.length > 0) process.stderr.write(`${failed.length} self-check(s) failed\n`);
  return failed.length;
}

/**
 * `--verify-samples`: recompute the recorded digests of the committed raw samples.
 * Read-only; a drifted or missing sample exits non-zero and is never rewritten.
 */
function verifyProvenance(recordArgument) {
  const repoRoot = path.resolve(HERE, '..', '..');
  const record = recordArgument ?? path.join(repoRoot, 'docs', 'performance', 'r16-web-turn-provenance.md');
  const display = path.relative(repoRoot, record);
  const label = display.startsWith('..') ? path.basename(record) : display;
  if (!fs.existsSync(record)) {
    process.stderr.write(`no provenance record at ${label}\n`);
    return 1;
  }
  const text = fs.readFileSync(record, 'utf8');
  const block = text.match(/```json\n([\s\S]*?)\n```/);
  if (!block) {
    process.stderr.write('the provenance record has no ```json manifest block\n');
    return 1;
  }
  let manifest;
  try { manifest = JSON.parse(block[1]); } catch (error) {
    process.stderr.write(`the provenance manifest is not valid JSON: ${error.message}\n`);
    return 1;
  }
  const rows = (manifest.artifacts ?? []).map((artifact) => {
    const file = path.resolve(repoRoot, artifact.path);
    const verdict = checkArtifactDigest({ file, sha256: artifact.sha256, samples: artifact.samples });
    // A summary artifact prints a digest it computed with its own field cleared;
    // reproduce that, then re-hash the file as written.
    if (verdict.ok && artifact.summarySha256 !== undefined) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const published = parsed?.provenance?.artifacts?.summary?.sha256 ?? null;
      parsed.provenance.artifacts.summary.sha256 = null;
      if (sha256Text(`${JSON.stringify(parsed, null, 2)}\n`) !== published) {
        return { path: artifact.path, ok: false, problem: 'the embedded summary digest does not reproduce' };
      }
    }
    return { path: artifact.path, ok: verdict.ok, problem: verdict.problem ?? null, rows: verdict.rows ?? null };
  });
  const failed = rows.filter((row) => !row.ok);
  process.stdout.write(`${JSON.stringify({ verifySamples: { record: label, checked: rows.length, failed: failed.length, rows } }, null, 2)}\n`);
  if (failed.length > 0) process.stderr.write(`${failed.length} sample file(s) drifted from the provenance record\n`);
  return failed.length;
}

function parseArgs(argv) {
  const options = { rounds: 8, turnsPerBoot: 5, loadLimit: 2.5, attempts: 4, turnShape: 'full', keep: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) throw new Error(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === '--runtime') options.runtime = path.resolve(value());
    else if (arg === '--home') options.home = path.resolve(value());
    else if (arg === '--rounds') options.rounds = Number(value());
    else if (arg === '--turns-per-boot') options.turnsPerBoot = Number(value());
    else if (arg === '--load-limit') options.loadLimit = Number(value());
    else if (arg === '--attempts') options.attempts = Number(value());
    else if (arg === '--turn-shape') options.turnShape = value();
    else if (arg === '--variants') options.variants = value().split(',').map((name) => name.trim()).filter(Boolean);
    else if (arg === '--out') options.out = path.resolve(value());
    else if (arg === '--jsonl') options.jsonl = path.resolve(value());
    else if (arg === '--provenance') options.provenance = path.resolve(value());
    else if (arg === '--validate-home') options.validateHome = true;
    else if (arg === '--self-check') options.selfCheck = true;
    else if (arg === '--verify-samples') options.verifySamples = true;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
// `--self-check` and `--verify-samples` are read-only modes: no runtime, no home,
// no host process. They run before anything else can touch a real path.
if (options.selfCheck) {
  const failed = selfCheck();
  process.exit(failed === 0 ? 0 : 1);
}
if (options.verifySamples) {
  const failed = verifyProvenance(options.provenance);
  process.exit(failed === 0 ? 0 : 1);
}
// Read-only: apply the same isolation and containment guards a run would apply to
// a prepared home, without copying, booting or writing anything.
if (options.validateHome) {
  if (!options.home) {
    process.stderr.write('--validate-home requires --home <DSH_HOME>\n');
    process.exit(2);
  }
  try {
    const formalHomeReal = realpathLoose(path.join(os.homedir(), '.dsh'));
    const homeReal = realpathLoose(options.home);
    assertIsolatedRoots({ homeReal, formalHomeReal });
    const report = assertTree(homeReal, 'the given home');
    process.stdout.write(`${JSON.stringify({ validateHome: { ok: true, symlinksChecked: report.links, problems: [] } }, null, 2)}\n`);
    process.exit(0);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ validateHome: { ok: false, error: String(error?.message || error) } }, null, 2)}\n`);
    process.exit(1);
  }
}
if (options.help || !options.runtime || !options.home) {
  process.stdout.write('node scripts/benchmarks/r16-web-turn.mjs --runtime <dir> --home <DSH_HOME> [--rounds 8] [--turns-per-boot 5] [--load-limit 2.5] [--attempts 4] [--turn-shape full] [--variants evolution,host-only] [--out file] [--jsonl file] [--keep]\n       node scripts/benchmarks/r16-web-turn.mjs --validate-home --home <DSH_HOME>\n       node scripts/benchmarks/r16-web-turn.mjs --self-check\n       node scripts/benchmarks/r16-web-turn.mjs --verify-samples [--provenance docs/performance/r16-web-turn-provenance.md]\n');
  process.exit(options.help ? 0 : 2);
}
if (!Number.isSafeInteger(options.rounds) || options.rounds < 1) throw new Error('--rounds must be an integer >= 1');
if (!Number.isSafeInteger(options.turnsPerBoot) || options.turnsPerBoot < 1) throw new Error('--turns-per-boot must be an integer >= 1');
if (!Number.isFinite(options.loadLimit) || options.loadLimit <= 0) throw new Error('--load-limit must be a positive number');
if (!Number.isSafeInteger(options.attempts) || options.attempts < 1) throw new Error('--attempts must be an integer >= 1');
// The shapes exist to attribute the turn's cost: `no-tools` is the fixed
// per-turn overhead, and each longer shape adds exactly one model round plus one
// tool result, so consecutive differences price one result at a time.
const SHAPES = {
  'no-tools': ['text'],
  'one-success': ['ok', 'text'],
  'two-success': ['ok', 'ok', 'text'],
  'one-failure': ['fail', 'text'],
  full: ['ok', 'fail', 'text'],
};
if (SHAPES[options.turnShape] === undefined) throw new Error(`--turn-shape must be one of ${Object.keys(SHAPES).join(', ')}`);
const ACTIONS = SHAPES[options.turnShape];

// A benchmark that touched the formal home would both report unreal numbers and
// disturb a live install. Every input is resolved first, so a symlink cannot make
// an isolated-looking path name a directory it is not.
const formalHomeReal = realpathLoose(path.join(os.homedir(), '.dsh'));
const homeReal = realpathLoose(options.home);
const runtimeReal = realpathLoose(options.runtime);
assertIsolatedRoots({ homeReal, formalHomeReal });
// Output paths are checked through their parent directory: the file itself does
// not exist yet and `fs.mkdirSync` would follow a link in that directory.
if (options.out) assertOutputOutside(realpathLoose(path.dirname(options.out)), formalHomeReal, '--out');
if (options.jsonl) assertOutputOutside(realpathLoose(path.dirname(options.jsonl)), formalHomeReal, '--jsonl');

const cli = path.join(runtimeReal, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
if (!fs.existsSync(cli)) throw new Error(`${options.runtime} does not contain @deepseek-ai/dsh/lib/bin.js`);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const hostVersion = readJson(path.join(runtimeReal, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')).version;
const bundleVersion = readJson(path.join(homeReal, 'profiles', 'web', 'node_modules', 'dsh-evolution', 'package.json')).version;
// Host and bundle are pinned together: either one drifting invalidates the
// comparison, so neither is read and merely reported.
assertPinnedVersions({ host: hostVersion, bundle: bundleVersion });
const baseManifest = readJson(path.join(homeReal, 'profiles', 'web', 'package.json'));
if (!(baseManifest.dsh?.profile?.bundles || []).includes('dsh-evolution')) {
  throw new Error('the given home does not select dsh-evolution in its web profile');
}
// The source tree is validated before anything is copied or booted: a link that
// leaves it would make every "isolated" clone point back at shared state.
const sourceTree = assertTree(homeReal, 'the given home');

function loadSnapshot() {
  const noisy = [];
  const listing = spawnSync('ps', ['-axo', 'pid,pcpu,comm'], { encoding: 'utf8' });
  for (const line of (listing.stdout || '').split('\n').slice(1)) {
    const match = line.trim().match(/^(\d+)\s+([\d.]+)\s+(.+)$/);
    if (!match) continue;
    const name = path.basename(match[3].trim());
    if (NOISY.has(name)) noisy.push(name);
  }
  return { load1: os.loadavg()[0], noisy: [...new Set(noisy)].sort() };
}

function cleanWindow() {
  const snapshot = loadSnapshot();
  return { ...snapshot, clean: snapshot.load1 <= options.loadLimit && snapshot.noisy.length === 0 };
}

// ---------------------------------------------------------------------------
// Deterministic local model stub.
//
// A turn is three rounds. Which round a request belongs to is derived from what
// the host already sent, not from stub-side counters: a request whose last
// message is a fresh user turn is round 1, and a later round is identified by the
// tool_use id it answered. Every round's id carries a per-run serial so ids stay
// unique inside one session.

const fixture = { turn: 0, serial: 0, readTool: null, calls: [] };
let requestSerial = 0;

function createStub(paths) {
  return http.createServer(async (req, res) => {
    const beganAt = performance.now();
    let body = '';
    for await (const chunk of req) body += chunk;
    let input = {};
    try { input = JSON.parse(body); } catch { /* the SSE error path reports it */ }
    const tools = Array.isArray(input.tools) ? input.tools : [];
    const readTool = tools.find((tool) => tool.name === 'read')
      || tools.find((tool) => /^read(_file)?$/.test(tool.name))
      || tools.find((tool) => /read.*file|file.*read/i.test(tool.name));
    if (readTool) fixture.readTool = readTool.name;

    const messages = Array.isArray(input.messages) ? input.messages : [];
    const lastBlocks = Array.isArray(messages.at(-1)?.content) ? messages.at(-1).content : [];
    const answered = [...lastBlocks].reverse().find((block) => block.type === 'tool_result');
    // The answered tool_use id names the step it was, so the next action is
    // `ACTIONS[step]` and the fixture stays stateless across turns.
    const answeredStep = answered === undefined ? 0 : Number((String(answered.tool_use_id || '').match(/:s(\d+)$/) || [])[1] ?? 0);
    const action = ACTIONS[answeredStep];
    const step = answeredStep + 1;

    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    send('message_start', {
      message: {
        id: `r16-stub-${fixture.calls.length}`, type: 'message', role: 'assistant', model: MODEL,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    });

    // A request without the read tool (for example a title generation request) is
    // answered with plain text instead of a tool call it never offered.
    const useTool = readTool !== undefined && (action === 'ok' || action === 'fail');
    if (useTool) {
      const properties = Object.keys(readTool.input_schema?.properties ?? {});
      const pathKey = properties.find((key) => /path|file/i.test(key)) ?? properties[0];
      // Round 1 reads a real file; round 2 reads an absent one, so the host's own
      // error path runs and the experience collector sees a failing tool result.
      const target = action === 'ok' ? paths.fixture : paths.missing;
      send('content_block_start', {
        index: 0,
        content_block: { type: 'tool_use', id: `r16-t${fixture.turn}-${++fixture.serial}:s${step}`, name: readTool.name, input: {} },
      });
      send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ [pathKey]: target }) } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } });
    } else {
      send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Benchmark turn finished.' } });
      send('content_block_stop', { index: 0 });
      send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    }
    send('message_stop', {});
    res.end();
    // `finish` is the flush boundary, so the stub's own cost is its handling of
    // this request and none of the host's work on the other side of the wire.
    res.on('finish', () => {
      fixture.calls.push({
        step: useTool ? action : 'text',
        beganAt,
        endedAt: performance.now(),
        // The model request's own size: the bundle's tool schema is part of what
        // a turn pays on every round, so it is measured, not assumed.
        bytes: Buffer.byteLength(body),
        toolsBytes: Buffer.byteLength(JSON.stringify(tools)),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Variant preparation.

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-evolution-webturn-'));
const workReal = fs.realpathSync(work);
const sessionDir = path.join(work, 'session');
fs.mkdirSync(sessionDir, { recursive: true });
const fixturePath = path.join(sessionDir, 'fixture.txt');
fs.writeFileSync(fixturePath, 'r16 complete-web-turn fixture\n');
const stubPaths = { fixture: fixturePath, missing: path.join(sessionDir, 'absent.txt') };

const ALL_VARIANTS = [
  { name: 'evolution', copy: path.join(work, 'home-evolution'), evolution: true },
  { name: 'host-only', copy: path.join(work, 'home-host-only'), evolution: false },
  { name: 'evolution-repeat', copy: path.join(work, 'home-evolution-repeat'), evolution: true },
];
const variants = options.variants === undefined ? ALL_VARIANTS : ALL_VARIANTS.filter((variant) => options.variants.includes(variant.name));
if (variants.length === 0) throw new Error(`--variants selected nothing; known: ${ALL_VARIANTS.map((variant) => variant.name).join(', ')}`);
for (const variant of variants) fs.cpSync(sourceTree.rootReal, variant.copy, { recursive: true, verbatimSymlinks: true });
// Each clone is validated again after the copy, and its root must be inside this
// run's temporary work directory. `verbatimSymlinks` is what makes the second
// check load-bearing: an absolute link keeps pointing at the source it was
// copied from, which is outside the clone.
for (const variant of variants) {
  const clone = assertTree(variant.copy, `clone ${variant.name}`);
  if (!isInside(clone.rootReal, workReal)) {
    throw new Error(`clone ${variant.name} is outside this run's work directory`);
  }
}
// Only the bundle selection changes: the package stays installed, so the diff is
// the bundle's own startup, subscription and tool registration work.
const hostOnlyManifest = path.join(work, 'home-host-only', 'profiles', 'web', 'package.json');
const hostOnly = readJson(hostOnlyManifest);
hostOnly.dsh.profile.bundles = hostOnly.dsh.profile.bundles.filter((name) => name !== 'dsh-evolution');
fs.writeFileSync(hostOnlyManifest, `${JSON.stringify(hostOnly, null, 2)}\n`);

const stub = createStub(stubPaths);
await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
const stubPort = stub.address().port;

function writeOverlay(variant) {
  const file = path.join(work, `${variant.name}.patch.yml`);
  // `- id: hmr / disabled: true` is the official overlay form for disabling a
  // base-bundle row; with the service absent the host applies profile changes on
  // restart instead of reconciling them live.
  fs.writeFileSync(file, [
    '- id: hmr',
    '  disabled: true',
    '- id: llm-deepseek',
    '  config:',
    `    baseURL: http://127.0.0.1:${stubPort}`,
    '    apiKeyEnv: R16_WEB_TURN_KEY',
    '- insert:',
    '    - id: r16-web-turn-bench',
    `      name: '${pathToFileURL(PROBE).href}'`,
    '',
  ].join('\n'));
  return file;
}

// ---------------------------------------------------------------------------
// One boot: spawn, wait until the Web server announces itself, then drive turns.

function open(variant, overlay) {
  return new Promise((resolve) => {
    const spawnedAt = performance.now();
    const child = fork(cli, ['--profile', 'web', '--patch', overlay, '--', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      cwd: sessionDir,
      env: { ...process.env, DSH_HOME: variant.copy, R16_WEB_TURN_KEY: 'local-fixture-only' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const pending = new Map();
    const state = { readyMs: null, identity: null, stderr: '', stdoutTail: '', exited: false, closed: false };
    let reference = 0;
    let resolveReady;
    const ready = new Promise((done) => { resolveReady = done; });
    const maybeReady = () => {
      if (state.readyMs !== null && state.identity !== null) resolveReady();
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      state.stdoutTail = (state.stdoutTail + chunk).slice(-4000);
      if (state.readyMs === null && /dsh web: http:\/\//.test(state.stdoutTail)) state.readyMs = performance.now() - spawnedAt;
      maybeReady();
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { state.stderr = (state.stderr + chunk).slice(-8000); });
    child.on('message', (message) => {
      if (message?.reply !== undefined) {
        const handler = pending.get(message.reply.id);
        if (handler) { pending.delete(message.reply.id); handler(message.reply); }
        return;
      }
      if (message?.ready) { state.identity = message.identity; maybeReady(); }
    });
    child.on('exit', (code, signal) => {
      state.exited = true;
      state.exit = `${code ?? signal}`;
      for (const handler of pending.values()) handler({ error: `host exited during the run: ${state.exit}` });
      pending.clear();
      resolveReady();
    });

    const send = (message) => new Promise((accept, reject) => {
      if (state.exited) { reject(new Error(`host already exited: ${state.exit}`)); return; }
      const id = ++reference;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${message.op} timed out`));
      }, 240000);
      pending.set(id, (row) => {
        clearTimeout(timer);
        if (row.error) reject(new Error(row.error));
        else accept(row.result ?? row.identity);
      });
      child.send({ ...message, id });
    });

    const close = async () => {
      if (state.closed) return;
      state.closed = true;
      if (state.exited) return;
      child.kill('SIGTERM');
      const exited = await Promise.race([
        new Promise((done) => child.once('exit', () => done(true))),
        new Promise((done) => setTimeout(() => done(false), 4000)),
      ]);
      if (!exited) child.kill('SIGKILL');
      await Promise.race([
        new Promise((done) => child.once('exit', done)),
        new Promise((done) => setTimeout(done, 2000)),
      ]);
    };

    const timeout = setTimeout(resolveReady, 180000);
    ready.then(() => clearTimeout(timeout));
    resolve({ child, send, ready, state, close });
  });
}

async function driveTurns(handle, variant) {
  const samples = [];
  let sessionId = null;
  let discarded = 0;
  for (let index = 0; index < options.turnsPerBoot; index += 1) {
    // A polluted window is discarded and the turn is re-run, up to a bound. A
    // turn is never shortened into a quieter sample: either its whole window was
    // clean or its numbers are thrown away.
    let record = null;
    for (let attempt = 0; attempt < options.attempts && record === null; attempt += 1) {
      fixture.turn = index;
      const windowBefore = cleanWindow();
      const stubBefore = fixture.calls.length;
      const result = await handle.send({
        op: 'run',
        sessionId,
        requestId: `${variant.name}-${index}-${attempt}-${++requestSerial}`,
        cwd: sessionDir,
        provider: PROVIDER,
        model: MODEL,
        prompt: 'Read the fixture file, then report what happened.',
      });
      sessionId = result.sessionId;
      const windowAfter = cleanWindow();
      const turn = result.sample;
      const stubCalls = fixture.calls.slice(stubBefore);
      const stubWallMs = stubCalls.reduce((total, call) => total + (call.endedAt - call.beganAt), 0);
      const polluted = !windowBefore.clean || !windowAfter.clean;
      record = {
        variant: variant.name,
        phase: index === 0 ? 'cold' : 'warm',
        turnIndex: index,
        attempt,
        turnWallMs: turn.turnWallMs,
        admitMs: turn.admitMs,
        stubWallMs,
        stubCalls: stubCalls.length,
        stubSteps: stubCalls.map((call) => call.step).join(','),
        modelRequestBytes: stubCalls.reduce((total, call) => total + (call.bytes ?? 0), 0),
        // The tool-schema share is the same on every round of a turn, so take it
        // from the first call instead of multiplying it.
        toolSchemaBytes: stubCalls[0]?.toolsBytes ?? null,
        // The host's own wall time: what the turn cost once the fixture's work is
        // removed. A decomposition, not a disjoint partition.
        hostOnlyWallMs: turn.turnWallMs - stubWallMs,
        firstToolCallMs: turn.firstToolCallMs,
        toolCalls: turn.toolCalls,
        toolErrors: turn.toolErrors,
        toolMs: turn.toolMs,
        toolCallNames: (turn.toolCallNames || []).join(','),
        cpuUserMs: turn.cpuUserMs,
        cpuSystemMs: turn.cpuSystemMs,
        cpuMs: turn.cpuUserMs + turn.cpuSystemMs,
        rssBeforeMiB: turn.rssBeforeMiB,
        rssAfterMiB: turn.rssAfterMiB,
        heapUsedAfterMiB: turn.heapUsedAfterMiB,
        load1Before: windowBefore.load1,
        load1After: windowAfter.load1,
        noisyBefore: windowBefore.noisy.join(','),
        noisyAfter: windowAfter.noisy.join(','),
        excluded: polluted ? (windowBefore.noisy.length + windowAfter.noisy.length > 0 ? 'unrelated-process' : 'machine-load') : null,
      };
      if (polluted) {
        discarded += 1;
        record = null;
      }
    }
    if (record === null) throw new Error(`turn ${index} of ${variant.name} was polluted in all ${options.attempts} attempts`);
    samples.push(record);
  }
  return { samples, sessionId, discarded };
}

// ---------------------------------------------------------------------------

const overlays = Object.fromEntries(variants.map((variant) => [variant.name, writeOverlay(variant)]));
const startedAt = new Date().toISOString();
const initialLoad = loadSnapshot();
process.stdout.write(`${JSON.stringify({ startedAt, node: process.version, host: hostVersion, bundle: bundleVersion, load: initialLoad, stubPort })}\n`);

const records = [];
const boots = [];
let sequence = 0;
let discardedWindows = 0;
for (let round = 0; round < options.rounds; round += 1) {
  // Alternate the order every round so a drift in machine state cannot favour
  // one variant.
  const order = round % 2 === 0 ? variants : [...variants].reverse();
  for (const variant of order) {
    sequence += 1;
    const windowBefore = cleanWindow();
    const handle = await open(variant, overlays[variant.name]);
    try {
      await handle.ready;
      if (handle.state.readyMs === null || handle.state.identity === null) {
        boots.push({ round, variant: variant.name, error: 'host never announced the web server and its surface', stderr: handle.state.stderr.slice(-600) });
        process.stdout.write(`${JSON.stringify({ round, variant: variant.name, error: 'not ready', stderr: handle.state.stderr.slice(-300) })}\n`);
        continue;
      }
      const { samples, sessionId, discarded } = await driveTurns(handle, variant);
      discardedWindows += discarded;
      boots.push({ round, variant: variant.name, bootMs: handle.state.readyMs, identity: handle.state.identity, sessionId, samples: samples.length, discarded, load1: windowBefore.load1 });
      // Every new sample carries the three version facts, so a committed raw
      // file can prove its own environment without a sidecar.
      for (const sample of samples) records.push({ node: process.version, host: hostVersion, bundle: bundleVersion, round, boot: sequence, ...sample });
      const last = samples.at(-1);
      process.stdout.write(`${JSON.stringify({ round, variant: variant.name, bootMs: Math.round(handle.state.readyMs), warmTurns: samples.length - 1, turnWallMs: Math.round(last.turnWallMs), hostOnlyWallMs: Math.round(last.hostOnlyWallMs), cpuMs: Math.round(last.cpuMs), rssMiB: Math.round(last.rssAfterMiB), stubSteps: last.stubSteps, tools: last.toolCallNames, errors: last.toolErrors })}\n`);
    } catch (error) {
      boots.push({ round, variant: variant.name, error: String(error?.message || error), stderr: handle.state.stderr.slice(-600) });
      process.stdout.write(`${JSON.stringify({ round, variant: variant.name, error: String(error?.message || error), stderr: handle.state.stderr.slice(-300) })}\n`);
    } finally {
      await handle.close();
    }
  }
}
await new Promise((resolve) => stub.close(resolve));

const identities = boots.filter((row) => row.identity).map((row) => ({ variant: row.variant, ...row.identity }));
// A/B is only meaningful if the variants really differed: prove the service and
// tool surface, never assume the bundle selection took effect.
const evolutionIdentity = identities.find((row) => row.variant === 'evolution');
const hostOnlyIdentity = identities.find((row) => row.variant === 'host-only');
const problems = [];
if (!evolutionIdentity) problems.push('no evolution boot reported its surface');
else {
  if (evolutionIdentity.experienceService !== true) problems.push('evolution boot has no experience service');
  if (!evolutionIdentity.evolutionTools.includes('evolution_history')) problems.push('evolution boot does not expose evolution_history');
}
if (!hostOnlyIdentity) problems.push('no host-only boot reported its surface');
else {
  if (hostOnlyIdentity.experienceService !== false) problems.push('host-only boot still has the experience service');
  if (hostOnlyIdentity.evolutionTools.length !== 0) problems.push(`host-only boot still exposes ${hostOnlyIdentity.evolutionTools.join(',')}`);
}
if (identities.some((row) => row.hmr !== false)) problems.push('a boot left the hmr service enabled');

const percentile = (values, p) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length === 1) return sorted[0];
  const rank = (sorted.length - 1) * p;
  const low = Math.floor(rank);
  const high = Math.min(sorted.length - 1, low + 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (rank - low);
};
const stats = (values) => {
  if (values.length === 0) return { n: 0, p50: null, p95: null, min: null, max: null };
  return { n: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95), min: Math.min(...values), max: Math.max(...values) };
};

const usable = records.filter((row) => !row.excluded);
const variantSummary = (name, phase) => {
  const rows = usable.filter((row) => row.variant === name && row.phase === phase);
  const only = (pick) => stats(rows.map(pick).filter((value) => typeof value === 'number' && Number.isFinite(value)));
  return {
    turns: rows.length,
    turnWallMs: only((row) => row.turnWallMs),
    hostOnlyWallMs: only((row) => row.hostOnlyWallMs),
    stubWallMs: only((row) => row.stubWallMs),
    admitMs: only((row) => row.admitMs),
    firstToolCallMs: only((row) => row.firstToolCallMs),
    toolMs: only((row) => row.toolMs),
    cpuMs: only((row) => row.cpuMs),
    rssAfterMiB: only((row) => row.rssAfterMiB),
    heapUsedAfterMiB: only((row) => row.heapUsedAfterMiB),
    modelRequestBytes: only((row) => row.modelRequestBytes),
    toolSchemaBytes: only((row) => row.toolSchemaBytes),
    // Spread of the shape, so a silent change in the fixture is visible.
    roundsSeen: [...new Set(rows.map((row) => row.stubCalls))].sort(),
    toolCallsSeen: [...new Set(rows.map((row) => row.toolCalls))].sort(),
    toolErrorsSeen: [...new Set(rows.map((row) => row.toolErrors))].sort(),
  };
};
const bootSummary = (name) => {
  const rows = boots.filter((row) => row.variant === name && typeof row.bootMs === 'number' && !row.error);
  return { boots: rows.length, bootMs: stats(rows.map((row) => row.bootMs)) };
};

const summary = {
  startedAt,
  finishedAt: new Date().toISOString(),
  node: process.version,
  host: hostVersion,
  bundle: bundleVersion,
  // Everything needed to re-derive which Node binary and which artifacts this
  // run belongs to. `summary.sha256` is null while hashing and set afterwards,
  // which is what makes it verifiable: a checker clears the field and re-hashes.
  provenance: {
    node: { version: process.version, execPath: process.execPath, binarySha256: sha256File(fs.realpathSync(process.execPath)) },
    host: { version: hostVersion },
    bundle: { version: bundleVersion },
    sourceHome: { symlinksChecked: sourceTree.links },
    artifacts: {
      jsonl: options.jsonl ? { path: options.jsonl, sha256: null, samples: records.length } : null,
      summary: options.out ? { path: options.out, sha256: null } : null,
    },
  },
  platform: `${process.platform}-${process.arch}`,
  provider: PROVIDER,
  model: MODEL,
  design: {
    rounds: options.rounds,
    turnsPerBoot: options.turnsPerBoot,
    loadLimit: options.loadLimit,
    coldDefinition: 'first turn after boot in a fresh session',
    warmDefinition: 'subsequent turns of the same session in the same host process',
    turnShape: options.turnShape,
    turnActions: ACTIONS,
    turnShapeFull: 'model round 1 -> successful real read; round 2 -> failing real read; round 3 -> final text',
    stubAttribution: 'stubWallMs is measured in the runner from request receipt to response flush; hostOnlyWallMs = turnWallMs - stubWallMs',
    percentiles: 'linear interpolation between closest ranks (R-7)',
  },
  load: { before: initialLoad, after: loadSnapshot() },
  variants: identities,
  problems,
  // Turn windows discarded for machine load or an unrelated build/maintenance
  // process, then re-run. Never counted in any statistic.
  discardedWindows,
  boot: Object.fromEntries(variants.map((variant) => [variant.name, bootSummary(variant.name)])),
  cold: Object.fromEntries(variants.map((variant) => [variant.name, variantSummary(variant.name, 'cold')])),
  warm: Object.fromEntries(variants.map((variant) => [variant.name, variantSummary(variant.name, 'warm')])),
};
const delta = (left, right) => {
  const a = summary.warm[left]?.hostOnlyWallMs;
  const b = summary.warm[right]?.hostOnlyWallMs;
  if (!a || !b || a.p50 === null || b.p50 === null) return null;
  return {
    hostOnlyP50Ms: a.p50 - b.p50,
    hostOnlyP50Ratio: b.p50 === 0 ? null : a.p50 / b.p50,
    hostOnlyP95Ms: a.p95 - b.p95,
    cpuP50Ms: (summary.warm[left]?.cpuMs.p50 ?? 0) - (summary.warm[right]?.cpuMs.p50 ?? 0),
    cpuP95Ms: (summary.warm[left]?.cpuMs.p95 ?? 0) - (summary.warm[right]?.cpuMs.p95 ?? 0),
  };
};
const aaEffect = delta('evolution', 'evolution-repeat');
const abEffect = delta('evolution', 'host-only');
summary.attribution = {
  // A/A is the noise floor: one configuration measured in two independent home
  // copies. An A/B difference that overlaps it is not resolvable.
  controlAa: aaEffect,
  effectAb: abEffect,
  resolvable: Boolean(aaEffect && abEffect) && Math.abs(abEffect.hostOnlyP50Ms) > Math.abs(aaEffect.hostOnlyP50Ms),
};

const failures = [
  ...boots.filter((row) => row.error).map((row) => ({ kind: 'boot', ...row })),
  ...problems.map((problem) => ({ kind: 'provenance', problem })),
];
// A failed sample fails the run instead of quietly shrinking a median. A polluted
// window is excluded on purpose and only reported.
const expectedWarm = options.rounds * Math.max(0, options.turnsPerBoot - 1);
const shortfall = variants
  .map((variant) => ({ variant: variant.name, warm: usable.filter((row) => row.variant === variant.name && row.phase === 'warm').length }))
  .filter((row) => row.warm < expectedWarm);

const payload = { ...summary, boots: boots.map(({ stderr, ...rest }) => rest) };
if (options.jsonl) {
  writeOutput(options.jsonl, `${records.map((row) => JSON.stringify(row)).join('\n')}\n`, '--jsonl');
  payload.provenance.artifacts.jsonl.sha256 = sha256File(options.jsonl);
}
if (options.out) {
  // Hash the summary exactly as it will be written, with this one field left
  // null, then publish the digest. A checker reproduces the same bytes by
  // clearing the field again.
  const digest = sha256Text(`${JSON.stringify(payload, null, 2)}\n`);
  payload.provenance.artifacts.summary.sha256 = digest;
  writeOutput(options.out, `${JSON.stringify(payload, null, 2)}\n`, '--out');
}
process.stdout.write(`${JSON.stringify({ summary, provenance: payload.provenance }, null, 2)}\n`);
if (!options.keep) fs.rmSync(work, { recursive: true, force: true });
else process.stdout.write(`work directory kept at ${work}\n`);

if (failures.length > 0) {
  process.stderr.write(`${failures.length} run failures: ${JSON.stringify(failures.slice(0, 3))}\n`);
  process.exitCode = 1;
} else if (shortfall.length > 0) {
  process.stderr.write(`usable warm samples below the requested ${expectedWarm}: ${JSON.stringify(shortfall)}\n`);
  process.exitCode = 1;
} else if (discardedWindows > 0) {
  process.stdout.write(`${discardedWindows} turn windows were discarded as polluted and re-run; none are in the reported data\n`);
}
