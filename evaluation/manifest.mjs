#!/usr/bin/env node
/**
 * Version and per-file digest manifest for the shipped evaluation assets.
 *
 * Every CLI start and `pack:check` verify that `evaluation/manifest.json`
 * matches the installed package version, covers exactly the files actually
 * shipped under `evaluation/` (except itself), and pins each file's sha256 and
 * each reusable scenario digest. Missing, modified, extra or version-drifted
 * files fail closed with a non-zero exit.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_ROOT, scenarioManifestEntries } from './scenarios.mjs';

export const EVALUATION_ROOT = path.join(PACKAGE_ROOT, 'evaluation');
export const MANIFEST_PATH = path.join(EVALUATION_ROOT, 'manifest.json');
export const MANIFEST_SCHEMA_VERSION = 1;

const sha256Bytes = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function walkFiles(root) {
  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        files.push(absolute);
      } else {
        throw new Error(`evaluation contains a non-regular entry: ${path.relative(PACKAGE_ROOT, absolute).split(path.sep).join('/')}`);
      }
    }
  };
  walk(root);
  return files;
}

export function listEvaluationFiles({ root = PACKAGE_ROOT } = {}) {
  const evaluationRoot = path.join(root, 'evaluation');
  return walkFiles(evaluationRoot)
    .map((absolute) => path.relative(root, absolute).split(path.sep).join('/'))
    .filter((relative) => relative !== 'evaluation/manifest.json')
    .sort();
}

export function buildEvaluationManifest({ root = PACKAGE_ROOT } = {}) {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const files = listEvaluationFiles({ root }).map((relative) => ({
    path: relative,
    sha256: sha256Bytes(fs.readFileSync(path.join(root, relative))),
  }));
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    toolVersion: packageJson.version,
    fileCount: files.length,
    files,
    scenarios: scenarioManifestEntries(),
  };
}

function safeRelativePath(relative) {
  if (typeof relative !== 'string' || relative.length === 0) return false;
  if (path.isAbsolute(relative)) return false;
  const parts = relative.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  if (relative === 'evaluation/manifest.json') return false;
  return relative.startsWith('evaluation/') && !relative.includes('\\');
}

export function verifyEvaluationManifest({ root = PACKAGE_ROOT, manifestPath = path.join(root, 'evaluation', 'manifest.json') } = {}) {
  const problems = [];
  const read = (relative) => fs.readFileSync(path.join(root, relative));
  const packageJson = JSON.parse(read('package.json').toString('utf8'));
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return { ok: false, problems: [`evaluation manifest could not be read: ${String(error?.message ?? error).slice(0, 200)}`], manifest: null };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, problems: ['evaluation manifest must be a JSON object'], manifest: null };
  }
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    problems.push(`evaluation manifest schemaVersion must be ${MANIFEST_SCHEMA_VERSION}`);
  }
  if (manifest.toolVersion !== packageJson.version) {
    problems.push(`evaluation manifest toolVersion ${String(manifest.toolVersion)} does not match package.json version ${String(packageJson.version)}`);
  }
  const entries = Array.isArray(manifest.files) ? manifest.files : null;
  if (entries === null) problems.push('evaluation manifest files must be an array');
  if (manifest.fileCount !== (entries?.length ?? -1)) {
    problems.push('evaluation manifest fileCount must equal files.length');
  }
  const actual = listEvaluationFiles({ root });
  const actualSet = new Set(actual);
  const listed = new Set();
  for (const entry of entries ?? []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push('evaluation manifest file entry must be an object');
      continue;
    }
    if (!safeRelativePath(entry.path)) {
      problems.push(`evaluation manifest path is not a safe package-relative evaluation path: ${String(entry.path).slice(0, 120)}`);
      continue;
    }
    if (listed.has(entry.path)) {
      problems.push(`evaluation manifest lists a duplicate path: ${entry.path}`);
      continue;
    }
    listed.add(entry.path);
    if (!actualSet.has(entry.path)) {
      problems.push(`evaluation manifest lists a missing or unshipped file: ${entry.path}`);
      continue;
    }
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      problems.push(`evaluation manifest sha256 is invalid for ${entry.path}`);
      continue;
    }
    const digest = sha256Bytes(fs.readFileSync(path.join(root, entry.path)));
    if (digest !== entry.sha256) {
      problems.push(`evaluation manifest sha256 mismatch for ${entry.path}`);
    }
  }
  for (const relative of actual) {
    if (!listed.has(relative)) problems.push(`evaluation contains an unlisted file: ${relative}`);
  }
  const scenarioEntries = Array.isArray(manifest.scenarios) ? manifest.scenarios : null;
  if (scenarioEntries === null) {
    problems.push('evaluation manifest scenarios must be an array');
  } else {
    const expected = scenarioManifestEntries();
    const actualById = new Map(scenarioEntries.map((entry) => [entry?.id, entry]));
    if (actualById.size !== scenarioEntries.length) problems.push('evaluation manifest scenarios contain duplicate or invalid ids');
    for (const scenario of expected) {
      const entry = actualById.get(scenario.id);
      if (!entry) {
        problems.push(`evaluation manifest is missing scenario ${scenario.id}`);
        continue;
      }
      if (entry.digest !== scenario.digest) problems.push(`evaluation manifest scenario digest mismatch for ${scenario.id}`);
      const assets = Array.isArray(entry.assets) ? entry.assets : [];
      if (assets.length === 0) problems.push(`evaluation manifest scenario ${scenario.id} lists no assets`);
      for (const asset of assets) {
        const assetPath = typeof asset === 'string' ? asset : asset?.path;
        if (typeof assetPath !== 'string' || !actualSet.has(assetPath)) {
          problems.push(`evaluation manifest scenario ${scenario.id} names a missing asset`);
          continue;
        }
        const listedFile = (entries ?? []).find((row) => row?.path === assetPath);
        if (asset && typeof asset === 'object' && asset.sha256 !== undefined) {
          if (asset.sha256 !== listedFile?.sha256) {
            problems.push(`evaluation manifest scenario ${scenario.id} asset digest does not match its file digest`);
          }
        }
      }
    }
    for (const entry of scenarioEntries) {
      if (!expected.some((scenario) => scenario.id === entry?.id)) {
        problems.push(`evaluation manifest lists an unknown scenario ${String(entry?.id).slice(0, 80)}`);
      }
    }
  }
  return { ok: problems.length === 0, problems, manifest };
}

export function writeEvaluationManifest({ root = PACKAGE_ROOT } = {}) {
  const target = path.join(root, 'evaluation', 'manifest.json');
  const manifest = buildEvaluationManifest({ root });
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  fs.writeFileSync(target, text, { mode: 0o644 });
  return { path: target, manifest, text };
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write('node evaluation/manifest.mjs --verify|--write\n');
    return 0;
  }
  if (argv.length === 1 && argv[0] === '--write') {
    try {
      const written = writeEvaluationManifest();
      process.stdout.write(JSON.stringify({ ok: true, manifest: 'evaluation/manifest.json', toolVersion: written.manifest.toolVersion, fileCount: written.manifest.fileCount }, null, 2) + '\n');
      return 0;
    } catch (error) {
      process.stderr.write(`evaluation manifest write failed: ${String(error?.message ?? error).slice(0, 400)}\n`);
      return 1;
    }
  }
  if (argv.length === 1 && argv[0] === '--verify') {
    const result = verifyEvaluationManifest();
    if (!result.ok) {
      for (const problem of result.problems) process.stderr.write(`evaluation manifest: ${problem}\n`);
      return 1;
    }
    process.stdout.write(JSON.stringify({
      ok: true,
      toolVersion: result.manifest.toolVersion,
      fileCount: result.manifest.fileCount,
      scenarioCount: result.manifest.scenarios.length,
    }, null, 2) + '\n');
    return 0;
  }
  process.stderr.write('usage: node evaluation/manifest.mjs --verify|--write\n');
  return 2;
}

const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(entry) === fs.realpathSync(self);
  } catch {
    return path.resolve(entry) === path.resolve(self);
  }
})();
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
