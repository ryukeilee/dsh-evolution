#!/usr/bin/env node
/**
 * Validate the package before a release without producing artifacts.
 *
 * `npm run pack:check` (and CI) run this instead of a bare `npm pack
 * --dry-run`, because the questions that actually matter for a release are:
 *
 *   1. is the tarball byte-identical across two packs in the same tree?
 *   2. does the archive contain exactly what `package.json#files` declares?
 *   3. does the shipped text leak a local home directory or a credential?
 *   4. is `package-lock.json` consistent with the manifest, so a fresh
 *      `npm ci` in a clean checkout cannot fail on drift?
 *   5. does this tree still produce the *content* that `release/manifest.json`
 *      pins, and is the committed `release/` artifact exactly those bytes?
 *   6. do the README install/doctor/upgrade/rollback/uninstall instructions
 *      and the compatibility declaration agree with the shipped package?
 *   7. is the committed acceptance record still the one it claims to be? The
 *      record has two lanes and they are never merged: the hosts the pin
 *      verified are checked against the pinned bytes and content, and every
 *      host this tree adds is checked against this tree's content.
 *
 * Checks 1 and 5 are split on purpose: byte identity is only promised inside
 * one environment, because npm's compression is npm-version-dependent, while
 * the content digest holds everywhere.
 *
 * Question 5 has two states, and they are never confused:
 *
 *   - development (the default, and what CI runs on `main` and on pull
 *     requests): the pin must still describe immutable history and the tree
 *     must be the pinned release *or* a committed successor of it. This is the
 *     state a repository is in from the first changed shipped file until the
 *     next release is cut, and it is reported by name, with the differing
 *     files, instead of failing;
 *   - `--release` (what a tagged release runs): the tree must build the pinned
 *     content exactly, byte for byte, as before. A drifting tree fails here.
 *
 * The tolerance is not a way to ship: `verify-provenance.mjs` still refuses a
 * tag whose tree content differs from the pin, so the publishing path is
 * unchanged. See `pin-relation.mjs` and RELEASE.md section 6 item 16.
 *
 * The acceptance check is split the same way, and for the same reason. A pin is
 * a record of one release: its `verifiedHosts` can only describe the hosts those
 * bytes shipped support for, so that lane is read from the pin and the committed
 * artifact. The hosts the working tree adds afterwards are a claim about this
 * tree, so that lane compares their record to this tree's content. Driving both
 * from `package.json` made a development successor unable to add a supported
 * host without either re-pinning or overwriting the historical record.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DuplicateJsonKeyError, REPO_ROOT, assertCleanContent, assertCleanEntries, commitArchiveEntries,
  assertReproducible, contentDigestOf, declaredHostVersions, evaluateAddedHostAcceptance,
  evaluatePinnedAcceptance, expectedEntries, formatBytes, parseJsonText, pinnedArtifactFile,
  pinnedArtifactStatus, pinnedDeclaredHostVersions, readManifest, readReleaseManifest, readTarEntries,
  releaseRootFileStatus, treeContentDigest,
} from './release-lib.mjs';
import { PIN_RELATION, collectPinRelation, formatRelation } from './pin-relation.mjs';

const args = process.argv.slice(2);
for (const arg of args) {
  if (arg === '--help' || arg === '-h') {
    console.log('node scripts/release/verify-package.mjs [--release]');
    process.exit(0);
  }
  if (arg !== '--release') {
    // Fixed categories only: an unrecognised token is caller data, so it is not
    // echoed beside the usage this line already prints.
    console.error('unknown argument; usage: node scripts/release/verify-package.mjs [--release]');
    process.exit(2);
  }
}
/** `--release` demands the tagged tree; the default reports development state. */
const releaseMode = args.includes('--release');

const failures = [];
const notes = [];
const check = (name, fn) => {
  try { fn(); notes.push(`  ok    ${name}`); }
  catch (error) { failures.push(`  FAIL  ${name}\n        ${String(error.message).split('\n').join('\n        ')}`); }
};

/**
 * Package metadata, read the same duplicate-safe way `release:pack` and
 * `release:publish` read it. A refusal here happens before anything is packed or
 * written, so it is reported once, by its fixed label, without the stack trace
 * an uncaught throw would print beside it.
 */
let manifest;
try {
  manifest = readManifest();
} catch (error) {
  console.error(`pack:check failed: ${error instanceof Error ? error.message : 'an unknown error'}`);
  process.exit(1);
}

// The development verdict is decided once: it costs two git reads (the pinned
// source commit, and HEAD only when the tree diverges) and both checks below
// report from the same facts.
let relation = null;
let relationError = null;
if (!releaseMode) {
  try { relation = collectPinRelation(); } catch (error) { relationError = error; }
}

// ---------------------------------------------------------------------------
// 1-3. packaging: reproducible, clean, portable
// ---------------------------------------------------------------------------

const legacyDevReleases = new Set(['0.2.0-dev.1', '0.2.0-dev.2', '0.2.0-dev.3', '0.2.0-dev.4', '0.2.0-dev.5', '0.2.0-dev.6']);
let packed = null;
check('the tarball is byte-identical across two packs', () => {
  packed = assertReproducible();
  notes.push(`        ${packed.filename}  ${formatBytes(packed.bytes)}  sha256 ${packed.sha256}`);
  notes.push(`        contentSha256 ${packed.contentSha256}`);
});
check('the archive contains exactly the declared files', () => {
  const entries = packed ? packed.entries : assertReproducible().entries;
  const count = assertCleanEntries(entries, expectedEntries(manifest));
  notes.push(`        ${count} entries`);
});
check('every shipped entry has a canonical mode', () => {
  // The artifact must not depend on the checkout's umask: a file that happens
  // to be 0600 on one machine and 0644 on another used to change the tarball
  // hash while git tracked no such difference.
  const verified = packed || assertReproducible();
  const modes = [...new Set(verified.entryModes)].sort((a, b) => a - b);
  const unexpected = modes.filter((mode) => mode !== 0o644 && mode !== 0o755);
  if (unexpected.length > 0) {
    throw new Error(`non-canonical archive modes: ${unexpected.map((mode) => `0o${mode.toString(8)}`).join(', ')}`);
  }
  notes.push(`        modes ${modes.map((mode) => `0o${mode.toString(8)}`).join(', ')}`);
});
check('the shipped text carries no home path or credential material', () => {
  assertCleanContent();
});

// ---------------------------------------------------------------------------
// 4. lockfile consistency (a fresh `npm ci` must not be able to fail on drift)
// ---------------------------------------------------------------------------

// `package-lock.json` is package metadata like `package.json`, and the "a fresh
// `npm ci` cannot fail on drift" check compares against what it holds there. A
// repeated key would decide which version and dependency set that comparison
// uses, so it is read duplicate-safe and refused by one fixed label: no path
// fragment, no key, no value, no parser message.
let lockText;
try {
  lockText = fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8');
} catch (error) {
  console.error(`pack:check failed: package-lock.json cannot be read (${error.code || 'unknown error'})`);
  process.exit(1);
}
let lock;
try {
  lock = parseJsonText(lockText);
} catch (error) {
  console.error(`pack:check failed: package-lock.json ${error instanceof DuplicateJsonKeyError
    ? 'repeats an object key, so which value applies is ambiguous'
    : 'is not readable: invalid JSON'}`);
  process.exit(1);
}
const lockedRoot = lock.packages?.[''];
check('package-lock.json matches package.json', () => {
  if (!lockedRoot) throw new Error('package-lock.json has no root package entry');
  if (lockedRoot.version !== manifest.version) {
    throw new Error(`version drift: package.json=${manifest.version} package-lock.json=${lockedRoot.version}`);
  }
  const normalize = (value) => JSON.stringify(Object.fromEntries(Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b))));
  for (const field of ['peerDependencies', 'dependencies', 'devDependencies', 'optionalDependencies']) {
    if (normalize(manifest[field]) !== normalize(lockedRoot[field])) {
      throw new Error(`${field} drift:\n          package.json      = ${normalize(manifest[field])}\n          package-lock.json = ${normalize(lockedRoot[field])}`);
    }
  }
  notes.push(`        lockfileVersion ${lock.lockfileVersion}, version ${lockedRoot.version}`);
});

/**
 * Verify the shipped evaluation asset manifest without importing anything from
 * `evaluation/`: pack:check runs the real script inside throwaway repository
 * copies that contain only `scripts/release/` and metadata documents, so a
 * top-level import would fail before those checks report their fixed labels.
 * The rules are the same as `evaluation/manifest.mjs`: version agreement,
 * exact shipped file coverage, per-file sha256 and scenario digests.
 */
function verifyEvaluationPackageManifest(root, packageVersion) {
  const evaluationRoot = path.join(root, 'evaluation');
  const manifestFile = path.join(evaluationRoot, 'manifest.json');
  if (!fs.existsSync(manifestFile)) {
    if (fs.existsSync(evaluationRoot)) {
      return { ok: false, problems: ['evaluation directory exists but evaluation/manifest.json is missing'], manifest: null };
    }
    return null;
  }
  const sha256Bytes = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  const problems = [];
  let evaluationManifest;
  try {
    evaluationManifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    return { ok: false, problems: [`evaluation manifest could not be read: ${String(error?.message ?? error).slice(0, 200)}`], manifest: null };
  }
  if (!evaluationManifest || typeof evaluationManifest !== 'object' || Array.isArray(evaluationManifest)) {
    return { ok: false, problems: ['evaluation manifest must be a JSON object'], manifest: null };
  }
  if (evaluationManifest.schemaVersion !== 1) problems.push('evaluation manifest schemaVersion must be 1');
  if (evaluationManifest.toolVersion !== packageVersion) {
    problems.push(`evaluation manifest toolVersion ${String(evaluationManifest.toolVersion)} does not match package.json version ${String(packageVersion)}`);
  }
  const entries = Array.isArray(evaluationManifest.files) ? evaluationManifest.files : null;
  if (entries === null) problems.push('evaluation manifest files must be an array');
  if (evaluationManifest.fileCount !== (entries?.length ?? -1)) {
    problems.push('evaluation manifest fileCount must equal files.length');
  }
  const actual = [];
  const walk = (dir) => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
      const absolute = path.join(dir, dirent.name);
      if (dirent.isDirectory()) walk(absolute);
      else if (dirent.isFile()) actual.push(path.relative(root, absolute).split(path.sep).join('/'));
      else problems.push(`evaluation contains a non-regular entry: ${path.relative(root, absolute).split(path.sep).join('/')}`);
    }
  };
  walk(evaluationRoot);
  const actualSet = new Set(actual.filter((relative) => relative !== 'evaluation/manifest.json').sort());
  const listed = new Set();
  const safeRelative = (relative) => typeof relative === 'string' && relative.length > 0
    && !path.isAbsolute(relative) && relative.startsWith('evaluation/')
    && relative !== 'evaluation/manifest.json' && !relative.includes('\\')
    && relative.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
  for (const entry of entries ?? []) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problems.push('evaluation manifest file entry must be an object');
      continue;
    }
    if (!safeRelative(entry.path)) {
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
    if (digest !== entry.sha256) problems.push(`evaluation manifest sha256 mismatch for ${entry.path}`);
  }
  for (const relative of actualSet) {
    if (!listed.has(relative)) problems.push(`evaluation contains an unlisted file: ${relative}`);
  }

  const LINE_PROMPT = '请依次用 read 工具读取 a.json、b.json、c.json 的第一行，然后告诉我这三个文件各自的 sentinel 字段值。最终只输出一个 JSON 对象，不要输出 markdown 或解释，键必须严格为文件名 a.json、b.json、c.json（不要带路径），值为对应文件 sentinel 字段的精确字符串。格式示例：{"a.json":"<a.json 的 sentinel 值>","b.json":"<b.json 的 sentinel 值>","c.json":"<c.json 的 sentinel 值>"}。';
  const CAPPED_PROMPT = '请用 read 工具从第一行开始读取 a.txt、b.txt、c.txt（每次读取都使用 limit=2000），然后分别告诉我这三个文件最后一行里 sentinel 的值。最终只输出一个 JSON 对象，不要输出 markdown 或解释，键必须严格为文件名 a.txt、b.txt、c.txt（不要带路径），值为对应文件最后一行 sentinel 的精确字符串。格式示例：{"a.txt":"<a.txt 的 sentinel 值>","b.txt":"<b.txt 的 sentinel 值>","c.txt":"<c.txt 的 sentinel 值>"}。';
  const scenarioSpecs = [
    {
      id: 'line', lossKind: 'line-truncated', taskMode: 'efficiency', forbiddenReadText: 'line truncated',
      maxToolText: null, candidateAsset: 'evaluation/assets/complete-read-line.host',
      taskId: 'read-three-long-lines', compositionName: 'complete-read-line',
      purpose: 'Complete a truncated read line before the next model step', prompt: LINE_PROMPT,
      kind: 'line', fileNames: ['a.json', 'b.json', 'c.json'],
    },
    {
      id: 'capped', lossKind: 'output-capped', taskMode: 'efficiency', forbiddenReadText: 'Output capped',
      maxToolText: 72000, candidateAsset: 'evaluation/assets/complete-capped-read.host',
      taskId: 'read-three-capped-tails', compositionName: 'complete-capped-read',
      purpose: 'Append a small capped read tail before the next model step', prompt: CAPPED_PROMPT,
      kind: 'capped', fileNames: ['a.txt', 'b.txt', 'c.txt'],
    },
    {
      id: 'repair-line', lossKind: 'line-truncated', taskMode: 'repair', forbiddenReadText: 'line truncated',
      maxToolText: null, candidateAsset: 'evaluation/assets/complete-read-line.host',
      taskId: 'read-three-long-lines', compositionName: 'complete-read-line',
      purpose: 'Complete a truncated read line before the next model step', prompt: LINE_PROMPT,
      kind: 'line', fileNames: ['a.json', 'b.json', 'c.json'],
    },
  ];
  const expected = [];
  for (const spec of scenarioSpecs) {
    const assetFile = path.join(root, spec.candidateAsset);
    if (!fs.existsSync(assetFile)) {
      problems.push(`evaluation scenario ${spec.id} asset is missing: ${spec.candidateAsset}`);
      continue;
    }
    const candidateHost = fs.readFileSync(assetFile, 'utf8');
    const candidateHostSha256 = sha256Bytes(Buffer.from(candidateHost));
    const payload = {
      id: spec.id,
      lossKind: spec.lossKind,
      taskMode: spec.taskMode,
      forbiddenReadText: spec.forbiddenReadText,
      maxToolText: spec.maxToolText,
      candidateAsset: spec.candidateAsset,
      candidateHostSha256,
      taskId: spec.taskId,
      compositionName: spec.compositionName,
      purpose: spec.purpose,
      prompt: spec.prompt,
      kind: spec.kind,
      fileNames: [...spec.fileNames],
      functionalChecks: spec.kind === 'capped'
        ? spec.fileNames.map((name) => ({ tool: 'read', arguments: { file_path: name, offset: 1, limit: 2000 }, resultPath: ['lines', '699', 'text'], expectedSlot: 'lastLine' }))
        : spec.fileNames.map((name) => ({ tool: 'read', arguments: { file_path: name, offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expectedSlot: 'line' })),
      workload: spec.id === 'repair-line'
        ? {
          kind: 'workflow',
          id: 'repair-line-control',
          repetitions: 5,
          steps: [
            { name: 'read', role: 'target', arguments: { file_path: 'a.json', offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expectedSlot: 'targetLine' },
            { name: 'read', role: 'control', arguments: { file_path: 'control.json', offset: 1, limit: 1 }, resultPath: ['lines', '0', 'text'], expectedSlot: 'controlLine' },
          ],
        }
        : null,
    };
    const digest = sha256Bytes(Buffer.from(JSON.stringify(payload)));
    expected.push({ id: spec.id, digest, assets: [{ path: spec.candidateAsset, sha256: candidateHostSha256 }] });
  }
  const scenarioEntries = Array.isArray(evaluationManifest.scenarios) ? evaluationManifest.scenarios : null;
  if (scenarioEntries === null) {
    problems.push('evaluation manifest scenarios must be an array');
  } else {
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
      if (JSON.stringify(assets) !== JSON.stringify(scenario.assets)) {
        problems.push(`evaluation manifest scenario ${scenario.id} assets do not match the scenario definition`);
      }
      for (const asset of assets) {
        const assetPath = typeof asset === 'string' ? asset : asset?.path;
        if (typeof assetPath !== 'string' || !actualSet.has(assetPath)) {
          problems.push(`evaluation manifest scenario ${scenario.id} names a missing asset`);
          continue;
        }
        const listedFile = (entries ?? []).find((row) => row?.path === assetPath);
        if (asset && typeof asset === 'object' && asset.sha256 !== undefined && asset.sha256 !== listedFile?.sha256) {
          problems.push(`evaluation manifest scenario ${scenario.id} asset digest does not match its file digest`);
        }
      }
    }
    for (const entry of scenarioEntries) {
      if (!expected.some((scenario) => scenario.id === entry?.id)) {
        problems.push(`evaluation manifest lists an unknown scenario ${String(entry?.id).slice(0, 80)}`);
      }
    }
  }
  return { ok: problems.length === 0, problems, manifest: evaluationManifest };
}

if (fs.existsSync(path.join(REPO_ROOT, 'evaluation'))) {
  check('the evaluation manifest matches package version, file set and per-file sha256 digests', () => {
    const result = verifyEvaluationPackageManifest(REPO_ROOT, manifest.version);
    if (result === null) throw new Error('evaluation directory exists but evaluation/manifest.json is missing');
    if (!result.ok) throw new Error(result.problems.join('\n        '));
    if (result.manifest.toolVersion !== manifest.version) {
      throw new Error(`evaluation manifest toolVersion ${result.manifest.toolVersion} does not match package.json version ${manifest.version}`);
    }
    notes.push(`        toolVersion ${result.manifest.toolVersion}, ${result.manifest.fileCount} files, ${result.manifest.scenarios.length} scenarios`);
  });
}

// ---------------------------------------------------------------------------
// 5. declarations agree with the documentation users actually follow
// ---------------------------------------------------------------------------

const hostVersions = declaredHostVersions(manifest);
const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
const compatibility = fs.readFileSync(path.join(REPO_ROOT, 'COMPATIBILITY.md'), 'utf8');
const changelog = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');

check('the committed acceptance evidence describes the pinned package content', () => {
  // The pin is the authority for its own hosts, and this loop is driven from the
  // pin for that reason. It used to be driven from `package.json`, which
  // conflated two different records: the hosts the *released* bytes were accepted
  // on, and the hosts the *working tree* declares. A successor that adds a
  // supported host then cannot pass without either re-pinning (claiming a release
  // that never happened) or writing the candidate's digest into the historical
  // record. Here the evidence is written once, against the artifact that shipped,
  // and a later development tree neither invalidates nor re-targets it.
  const releaseManifest = readReleaseManifest();
  const { hosts, problems } = evaluatePinnedAcceptance(releaseManifest);
  if (problems.length > 0) throw new Error(problems.join('\n        '));
  notes.push(`        ${hosts.length} hosts, content ${releaseManifest.contentSha256}`);
});
check('every host this tree adds was accepted against this tree', () => {
  // A host the pin never verified has no historical record, so the only honest
  // proof that this content was accepted on it is a record produced against this
  // content. Old release evidence — or a record from an earlier candidate —
  // describes another build and is refused rather than read as coverage; the
  // hosts the pin verified are left to the check above.
  const releaseManifest = readReleaseManifest();
  const treeDigest = treeContentDigest();
  const { hosts, problems } = evaluateAddedHostAcceptance({ pin: releaseManifest, manifest, treeDigest });
  if (problems.length > 0) throw new Error(problems.join('\n        '));
  notes.push(hosts.length === 0
    ? '        no host beyond the pin, so this tree adds no acceptance to prove'
    : `        ${hosts.join(', ')} against content ${treeDigest}`);
});
if (releaseMode) {
  check('release/manifest.json pins this tree content', () => {
    const verified = packed || assertReproducible();
    const releaseManifest = readReleaseManifest();
    if (releaseManifest.version !== manifest.version) {
      throw new Error(`release/manifest.json pins version ${releaseManifest.version}, package.json is ${manifest.version}`);
    }
    if (releaseManifest.filename !== verified.filename) {
      throw new Error(`release/manifest.json pins ${releaseManifest.filename}, this tree builds ${verified.filename}`);
    }
    if (releaseManifest.contentSha256 !== verified.contentSha256) {
      throw new Error(`release/manifest.json pins content ${releaseManifest.contentSha256}, but this tree builds ${verified.contentSha256}; re-run "npm run release:publish" after the host acceptance`);
    }
    notes.push(`        pins ${releaseManifest.filename} content ${releaseManifest.contentSha256}`);
  });
} else {
  check('release/manifest.json describes the shipped content of its source commit', () => {
    // The pin's own claim, decided without looking at this tree: the commit it
    // records must ship exactly the content it pins. That is what lets a
    // development tree diverge from the pin without the pin itself becoming
    // unfalsifiable, and it is the first half of the drift verdict below.
    if (relationError) throw relationError;
    const releaseManifest = readReleaseManifest();
    if (releaseManifest.version !== manifest.version) {
      throw new Error(`release/manifest.json pins version ${releaseManifest.version}, package.json is ${manifest.version}`);
    }
    if (releaseManifest.filename !== `${manifest.name}-${manifest.version}.tgz`) {
      throw new Error(`release/manifest.json pins ${releaseManifest.filename}, this package is ${manifest.name}-${manifest.version}.tgz`);
    }
    if (relation.sourceCommit === null) {
      notes.push('        the pin records no source commit (legacy pin), so tree drift cannot be attributed to it');
      return;
    }
    notes.push(`        ${relation.sourceCommit} ships ${relation.sourceDigest}`);
    if (relation.attribution.length > 0) throw new Error(relation.attribution.join('\n        '));
  });
}
check('the committed release artifact is exactly the pinned build', () => {
  const releaseManifest = readReleaseManifest();
  // The pin names this file, so it is held to the pin's read contract: the name
  // must be the pin's own tarball inside a real `release/`, and the file itself
  // must be a regular committed file. `existsSync` followed links, so a symlinked
  // or foreign tarball with the pinned bytes counted as the released artifact.
  const status = pinnedArtifactStatus(releaseManifest);
  if (!status.ok) {
    throw new Error(status.missing
      ? `missing ${path.relative(REPO_ROOT, status.file)}; run "npm run release:publish"`
      : `the committed artifact ${status.message}; the pin must name a regular file in release/`);
  }
  const artifact = status.file;
  // One read, for the reason the release publisher states the same rule: the
  // byte hash, the content digest and the entry/mode checks have to describe the
  // same bytes. Opened three times, a replaced file is three files — each check
  // passes against a different one, and the comparisons that exist to catch the
  // replacement never see the disagreement.
  const artifactBytes = fs.readFileSync(artifact);
  const sha = crypto.createHash('sha256').update(artifactBytes).digest('hex');
  if (sha !== releaseManifest.sha256) {
    throw new Error(`the committed artifact hashes to ${sha}, but release/manifest.json pins ${releaseManifest.sha256}`);
  }
  const entries = readTarEntries(artifactBytes);
  const digest = contentDigestOf(entries);
  if (digest !== releaseManifest.contentSha256) {
    throw new Error(`the committed artifact contains ${digest}, but release/manifest.json pins ${releaseManifest.contentSha256}`);
  }
  if (entries.length !== releaseManifest.entries) {
    throw new Error(`the committed artifact has ${entries.length} entries, release/manifest.json pins ${releaseManifest.entries}`);
  }
  const modes = [...new Set(entries.map((entry) => `0o${entry.mode.toString(8)}`))].sort();
  if (JSON.stringify(modes) !== JSON.stringify(releaseManifest.modes)) {
    throw new Error(`the committed artifact has modes ${JSON.stringify(modes)}, release/manifest.json pins ${JSON.stringify(releaseManifest.modes)}`);
  }
  // A development successor may add modules. The immutable artifact is held
  // to its own source commit's file set; the tree is checked against its own
  // declaration above, and the strict release gate still requires equality.
  const pinnedEntries = releaseManifest.sourceCommit
    ? commitArchiveEntries(releaseManifest.sourceCommit).map(entry => entry.path)
    : expectedEntries(manifest);
  assertCleanEntries(entries.map((entry) => entry.path), pinnedEntries);
  // The pin claims which hosts the released bytes were accepted on, and those
  // bytes declare which hosts they support. The two have to be the same set: a
  // release can neither ship a host it never accepted nor accept a host it does
  // not ship support for. The shipped declaration is read from the artifact, not
  // from this tree, which is what keeps the claim verifiable after the tree has
  // moved on.
  const shippedHosts = pinnedDeclaredHostVersions(releaseManifest, entries);
  if (JSON.stringify(shippedHosts) !== JSON.stringify(releaseManifest.verifiedHosts)) {
    throw new Error(`the committed artifact declares hosts ${JSON.stringify(shippedHosts)}, but release/manifest.json verifies ${JSON.stringify(releaseManifest.verifiedHosts)}`);
  }
  // The checksum file is the third file of the release set and is read at a
  // fixed name inside `release/`, so it is held to the same rule as the pin:
  // `lstat` first, a regular committed file only, never a link to somewhere else.
  const sumsStatus = releaseRootFileStatus('SHA256SUMS');
  if (!sumsStatus.ok) throw new Error(sumsStatus.message);
  const recorded = fs.readFileSync(sumsStatus.file, 'utf8').trim();
  if (recorded !== `${releaseManifest.sha256}  ${releaseManifest.filename}`) {
    throw new Error(`release/SHA256SUMS records:\n          ${recorded}\n        expected:\n          ${releaseManifest.sha256}  ${releaseManifest.filename}`);
  }
  notes.push(`        ${path.relative(REPO_ROOT, artifact)}  sha256 ${sha}`);
});
if (releaseMode) {
  check('the working tree still builds the pinned content', () => {
    // Cheap and exact: the same canonical digest computed from the declared files
    // on disk, so a drifted file is named by the diff rather than by a pack hash.
    const releaseManifest = readReleaseManifest();
    const treeDigest = treeContentDigest();
    if (treeDigest !== releaseManifest.contentSha256) {
      const declared = expectedEntries(manifest);
      const pinned = new Map(readTarEntries(pinnedArtifactFile(releaseManifest)).map((entry) => [entry.path, entry]));
      const drifted = [];
      for (const relative of declared) {
        const absolute = path.join(REPO_ROOT, relative);
        const current = fs.readFileSync(absolute);
        const committed = pinned.get(relative);
        if (!committed) drifted.push(`${relative}: not in the released artifact`);
        else if (!committed.bytes.equals(current)) drifted.push(`${relative}: content differs from the released artifact`);
      }
      for (const relative of pinned.keys()) {
        if (!declared.includes(relative)) drifted.push(`${relative}: in the released artifact but no longer declared`);
      }
      // List every drifted entry. The declared file set is already small and
      // bounded by package.json#files, and a truncated list lets a release
      // control (test/release-pin.test.mjs) believe a shipped file was named
      // when it was silently cut off.
      throw new Error(`the tree builds ${treeDigest}, but release/manifest.json pins ${releaseManifest.contentSha256}\n        re-run the host acceptance and "npm run release:publish" after reviewing the changes\n        ${drifted.join('\n        ')}`);
    }
    notes.push(`        tree content ${treeDigest} matches the pin`);
  });
} else {
  check('this tree is the pinned release, or a committed successor of it', () => {
    // Two states are legitimate, and they are named instead of collapsed:
    //   pinned   this tree is the release (nothing has shipped since the pin);
    //   ahead    this tree is a committed successor of the released commit, so
    //            the divergence is reviewable commit content, not a local edit.
    // A tree that is neither fails, and the files that differ are listed so the
    // state can never be read as "released".
    if (relationError) throw relationError;
    const lines = formatRelation(relation);
    for (const line of lines) notes.push(`        ${line}`);
    if (relation.state === PIN_RELATION.UNVERIFIED) throw new Error(relation.problems.join('\n        '));
  });
}
// The version has to be exactly what a release tag may name: MAJOR.MINOR.PATCH
// with an optional pre-release component, and no build metadata (a `+build`
// suffix is legal semver but `release.yml` would reject the tag that has to
// match it). This check used to *require* a pre-release tag, because every
// shipped artifact was a release candidate; a stable release is the same
// artifact carrying a plain version, so the grammar itself is now the rule and
// a candidate stays equally valid.
check('the version is a semver version the release tag grammar accepts', () => {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(manifest.version)) {
    throw new Error(`version ${manifest.version} is not MAJOR.MINOR.PATCH with an optional pre-release tag, so no v${manifest.version} tag could name it`);
  }
});
check('package.json declares no publish configuration', () => {
  for (const field of ['publishConfig', 'publishConfigRegistry']) {
    if (manifest[field]) throw new Error(`unexpected ${field}: ${JSON.stringify(manifest[field])}`);
  }
});
check('every supported host appears in README and COMPATIBILITY', () => {
  for (const version of hostVersions) {
    if (!readme.includes(version)) throw new Error(`README.md does not mention supported host ${version}`);
    if (!compatibility.includes(version)) throw new Error(`COMPATIBILITY.md does not mention supported host ${version}`);
  }
});
check('the README current version matches the manifest', () => {
  const current = `\`${manifest.version}\``;
  if (!readme.includes(current)) throw new Error(`README.md does not mention the current version ${current}`);
  for (const stale of legacyDevReleases) {
    if (stale !== manifest.version && readme.includes(stale)) {
      throw new Error(`README.md still documents the superseded version ${stale}`);
    }
  }
});
check('the CHANGELOG has an entry for the current version', () => {
  if (!changelog.includes(`## ${manifest.version}`)) throw new Error(`CHANGELOG.md has no "## ${manifest.version}" entry`);
});
check('the README documents install, doctor, upgrade, rollback and uninstall', () => {
  const required = [
    ['install', /plugin --profile \w+ add/],
    ['doctor', /dsh-evolution-doctor|doctor\.mjs/],
    ['upgrade', /升级/],
    ['rollback', /回滚/],
    ['uninstall', /remove dsh-evolution/],
  ];
  for (const [name, pattern] of required) {
    if (!pattern.test(readme)) throw new Error(`README.md has no ${name} instructions`);
  }
});
check('the doctor entry point declared in "bin" exists', () => {
  const bin = manifest.bin?.['dsh-evolution-doctor'];
  if (!bin) throw new Error('package.json declares no dsh-evolution-doctor bin');
  if (!fs.existsSync(path.join(REPO_ROOT, bin))) throw new Error(`bin target ${bin} does not exist`);
  if (!(manifest.files || []).some((entry) => bin.startsWith(entry))) {
    throw new Error(`bin target ${bin} is not covered by package.json#files`);
  }
});

// ---------------------------------------------------------------------------

for (const note of notes) if (!note.startsWith('  ok  ')) console.log(note.trimEnd());
console.log(`pack:check ${manifest.name}@${manifest.version}${releaseMode ? ' (release tree)' : ' (development tree)'}`);
for (const note of notes) if (note.startsWith('  ok  ')) console.log(note);
if (failures.length > 0) {
  console.error('\nchecks failed:');
  for (const failure of failures) console.error(failure);
  process.exit(1);
}
console.log('\nall package checks passed');
if (relation && relation.state === PIN_RELATION.AHEAD) {
  // Loud on purpose: this is the one passing state in which the tree is not the
  // released package, so it must never be read as "the pin covers this tree".
  console.log('\nthis tree is a development successor of the pinned release; the pin, its artifact and its evidence are unchanged');
  console.log('the release gate still requires the tree to build the pin: npm run pack:check -- --release');
}
