#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import yaml from 'js-yaml';

const BEGIN = '# BEGIN dsh-evolution shared experience';
const END = '# END dsh-evolution shared experience';
const PATCH_FORMAT_ERROR = 'Profile patch must be a single valid YAML entry list; preserve the file and resolve it manually';
const PATCH_REWRITE_ERROR = 'Profile patch could not be safely rewritten; preserve the file and resolve it manually';
const FLOW_PATCH_ERROR = 'Flow-style profile patch requires manual conversion to a block list';
const JsExpr = new yaml.Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  resolve: data => typeof data === 'string',
  construct: data => ({ __jsExpr: data }),
});
const PATCH_SCHEMA = yaml.JSON_SCHEMA.extend(JsExpr);

function isContentFree(text) {
  return text.split('\n').every((raw) => {
    const line = raw.replace(/\r$/, '');
    const trimmed = line.trim();
    return trimmed === '' || trimmed.startsWith('#')
      || /^---[ \t]*(?:#.*)?$/.test(line) || /^\.\.\.[ \t]*(?:#.*)?$/.test(line) || line.startsWith('%');
  });
}

function parsePatchRows(text) {
  let parsed;
  try { parsed = yaml.load(text, { schema: PATCH_SCHEMA }); }
  catch { throw new Error(PATCH_FORMAT_ERROR); }
  if (Array.isArray(parsed)) return parsed;
  if ((parsed === undefined || parsed === null) && isContentFree(text)) return [];
  throw new Error(PATCH_FORMAT_ERROR);
}

function stripEmptyFlowList(text) {
  const pattern = /^([ \t]*(?:---[ \t]+)?)\[\]([ \t]*(?:#.*)?)(?=\r?$)/m;
  if (!pattern.test(text)) throw new Error(FLOW_PATCH_ERROR);
  return text.replace(pattern, '$1$2');
}

function blockSequenceIndent(text) {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (line.startsWith('%')) continue;
    if (/^---[ \t]*(?:#.*)?$/.test(line)) continue;
    if (/^\.\.\.[ \t]*(?:#.*)?$/.test(line)) continue;
    const match = /^([ \t]*)-(?:[ \t]|$)/.exec(line);
    return match ? { indent: match[1], line: trimmed } : { indent: null, line: trimmed };
  }
  return { indent: '', line: null };
}

function insertManagedBlock(text, block) {
  const lines = text.split('\n');
  let markerOffset = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].replace(/\r$/, '');
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^\.\.\.[ \t]*(?:#.*)?$/.test(line)) {
      let offset = 0;
      for (let prior = 0; prior < index; prior += 1) offset += lines[prior].length + 1;
      markerOffset = offset;
    }
    break;
  }
  if (markerOffset >= 0) {
    const before = text.slice(0, markerOffset);
    const after = text.slice(markerOffset);
    return before + (before && !before.endsWith('\n') ? '\n' : '') + block + '\n' + after;
  }
  return text + (text.endsWith('\n') || !text ? '' : '\n') + block + '\n';
}

function managedBlock(profile, indent = '') {
  const rows = [
    ['hmr', true],
    ['evolution-experience', false],
    ['evolution-experience-history', profile === 'desktop'],
    ['evolution-orchestrator', profile !== 'desktop'],
    ['evolution-promoted-consumer', profile === 'desktop'],
    ['evolution-desktop-task-host', profile !== 'desktop'],
    ['evolution-desktop-task-client', profile !== 'acp'],
  ];
  const body = rows.map(([id, disabled]) =>
    `${indent}- id: ${id}\n${indent}  disabled: ${disabled}`).join('\n');
  return `${BEGIN}\n${body}\n${END}`;
}

function blockRows(block, allowEmpty = false) {
  let parsed;
  try { parsed = yaml.load(block, { schema: PATCH_SCHEMA }); }
  catch { throw new Error(PATCH_REWRITE_ERROR); }
  if (Array.isArray(parsed)) return parsed;
  if (allowEmpty && (parsed === undefined || parsed === null) && isContentFree(block)) return [];
  throw new Error(PATCH_REWRITE_ERROR);
}

function removeContiguous(rows, slice) {
  if (slice.length === 0) return rows.slice();
  for (let start = 0; start + slice.length <= rows.length; start += 1) {
    if (slice.every((row, offset) => isDeepStrictEqual(rows[start + offset], row))) {
      return rows.slice(0, start).concat(rows.slice(start + slice.length));
    }
  }
  return null;
}

function validateRewrite(previousRows, oldBlock, next, block) {
  let nextRows;
  try { nextRows = yaml.load(next, { schema: PATCH_SCHEMA }); }
  catch { throw new Error(PATCH_REWRITE_ERROR); }
  if (!Array.isArray(nextRows)) throw new Error(PATCH_REWRITE_ERROR);
  const oldRows = oldBlock === null ? [] : blockRows(oldBlock, true);
  const newRows = blockRows(block);
  if (nextRows.length !== previousRows.length - oldRows.length + newRows.length) throw new Error(PATCH_REWRITE_ERROR);
  const withoutOld = removeContiguous(previousRows, oldRows);
  const withoutNew = removeContiguous(nextRows, newRows);
  if (!withoutOld || !withoutNew || !isDeepStrictEqual(withoutOld, withoutNew)) throw new Error(PATCH_REWRITE_ERROR);
}
/**
 * The one attempt order, shared by the plan and the readback.
 *
 * Order is not semantics: each profile is installed by its own official CLI
 * invocation and the run is explicitly not atomic. It decides only what is
 * already installed when one profile fails, and which profile wins the
 * reference-version tie in the readback. The Desktop profile is
 * Electron-managed, so the ordinary official CLI refuses it (`diagnostics.js`
 * names the same fact in its remediation); attempting it first used to stop the
 * whole run before acp/web, leaving nothing installed. Two different orders
 * would also let the plan and the summary disagree about the same run.
 * This order is a fact about today's CLIs, not about the profiles: it holds
 * only while the ordinary `dsh` is the CLI that refuses Desktop. If a future
 * Desktop-managed CLI refuses `acp`/`web` instead, the asymmetry has flipped
 * and the order must come from the resolved `--cli`, not from this literal.
 */
export const SETUP_PROFILES = ['acp', 'web', 'desktop'];
const HELP = `dsh-evolution-setup

Usage:
  dsh-evolution-setup --tarball <package.tgz> [--home <DSH_HOME>] [--cli <official dsh>] [--apply]

  --tarball <path>  locally built package to install (required)
  --home <dir>      DSH_HOME to configure (default: $DSH_HOME or ~/.dsh)
  --cli <path>      official dsh CLI (default: Desktop runtime CLI when present)
  --apply           install and rewrite the managed profile patches
  --help, -h        print this help
`;
export function managedPatch(previous, profile) {
  const begin = previous.indexOf(BEGIN);
  const end = previous.indexOf(END);
  if ((begin < 0) !== (end < 0) || (begin >= 0 && (end < begin
    || previous.indexOf(BEGIN, begin + BEGIN.length) >= 0 || previous.indexOf(END, end + END.length) >= 0))) {
    throw new Error('Ambiguous managed patch; preserve the file and resolve its markers manually');
  }
  const previousRows = parsePatchRows(previous);
  // Official patches replace config wholesale; role selection uses only entry
  // enabled flags, leaving every config (including expressions) intact.
  // Desktop owns the single Evolution kernel and the ACP -> Desktop task host;
  // the ACP profile owns the coordination tool and the promoted-plugin consumer.
  // The Web profile only consumes shared plugins and deliberately mounts neither
  // the kernel nor the ACP control surface.
  if (begin >= 0) {
    const oldBlock = previous.slice(begin, end + END.length);
    const indentMatch = /^([ \t]*)-(?:[ \t]|$)/m.exec(oldBlock);
    const block = managedBlock(profile, indentMatch ? indentMatch[1] : '');
    const next = previous.slice(0, begin) + block + previous.slice(end + END.length);
    validateRewrite(previousRows, oldBlock, next, block);
    return next;
  }
  let base = previous;
  let indent = '';
  if (previousRows.length === 0) {
    // Official fresh profiles use a flow-style empty list. Appending block
    // entries after `[]` would make invalid YAML. Preserve comments and remove
    // only that empty-list token; refuse other flow documents without rewriting.
    if (!isContentFree(previous)) {
      base = stripEmptyFlowList(previous);
      if (!isContentFree(base)) throw new Error(PATCH_REWRITE_ERROR);
    }
  } else {
    const detected = blockSequenceIndent(previous);
    if (detected.indent === null) {
      if (detected.line?.startsWith('[')) throw new Error(FLOW_PATCH_ERROR);
      throw new Error(PATCH_REWRITE_ERROR);
    }
    indent = detected.indent;
  }
  const block = managedBlock(profile, indent);
  const next = insertManagedBlock(base, block);
  validateRewrite(previousRows, null, next, block);
  return next;
}

export function setupPlan({ home, tarball, cli }) {
  if (!path.isAbsolute(home) || !path.isAbsolute(tarball)) throw new Error('Absolute home and tarball paths required');
  if (!fs.statSync(tarball).isFile()) throw new Error('Tarball required');
  const sha256 = createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
  // A file dependency is cached by path. Rebuilding the same development
  // filename must not be mistaken for an already installed older package.
  const artifact = path.join(home, 'storages', 'evolution-package-cache', `${sha256}.tgz`);
  return SETUP_PROFILES.map(profile => {
    const file = path.join(home, 'profiles', profile, 'cordis.patch.yml');
    const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    return { profile, file, previous, next: managedPatch(previous, profile),
      command: cli, args: ['plugin', '--profile', profile, 'add', artifact], artifact, sha256,
      role: profile === 'desktop' ? 'existing manual Evolution + shared collection/recall + ACP task host'
        : profile === 'acp' ? 'shared collection/recall + promoted-plugin consumer + ACP control tool'
          : 'shared collection/recall + promoted-plugin consumer' };
  });
}

/**
 * Read back what the official CLI actually installed in every target profile.
 * Installation is deliberately not atomic, so a partial run must report which
 * profiles still lag instead of only where the failure was noticed. Unreadable
 * manifests are reported as unknown, never fatal to the readback itself.
 */
export function installedVersionSummary(home, profiles, statuses = {}) {
  const rows = profiles.map((profile) => {
    const file = path.join(home, 'profiles', profile, 'node_modules', 'dsh-evolution', 'package.json');
    let installedVersion = null;
    let error = null;
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Missing and empty versions are the same fact; never report an empty
      // string as an installed version.
      installedVersion = typeof value?.version === 'string' && value.version ? value.version : null;
      if (!installedVersion) error = 'MISSING_VERSION';
    } catch (cause) {
      // SyntaxError.message quotes the corrupt manifest's own bytes, which may
      // be user data. Report a fixed code instead.
      error = cause instanceof SyntaxError ? 'PARSE_ERROR' : String(cause?.code || 'UNREADABLE');
    }
    return { profile, installedVersion, error, status: statuses[profile] || 'completed' };
  });
  const counts = new Map();
  for (const row of rows) if (row.installedVersion) counts.set(row.installedVersion, (counts.get(row.installedVersion) || 0) + 1);
  const referenceVersion = [...counts.entries()].sort((left, right) =>
    right[1] - left[1] || rows.findIndex((row) => row.installedVersion === left[0]) - rows.findIndex((row) => row.installedVersion === right[0]))[0]?.[0] ?? null;
  const skewed = new Set(rows.filter((row) => row.installedVersion).map((row) => row.installedVersion)).size > 1;
  // A profile whose install/configuration did not finish is unfinished even
  // when its old version happens to be the majority version.
  const unfinished = rows.filter((row) => row.status !== 'completed' || row.installedVersion === null || (referenceVersion && row.installedVersion !== referenceVersion))
    .map((row) => ({ profile: row.profile, installedVersion: row.installedVersion, error: row.error, status: row.status }));
  return { profiles: rows, referenceVersion, skewed, unfinished };
}

function main(argv) {
  const options = { home: process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), apply: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--apply') options.apply = true;
    else if (['--home', '--tarball', '--cli'].includes(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) throw new Error(`${arg} requires a value`);
      options[arg.slice(2)] = value;
      i += 1;
    } else throw new Error('Usage: dsh-evolution-setup --tarball <package.tgz> [--home <DSH_HOME>] [--cli <official dsh>] [--apply]');
  }
  if (options.help) { process.stdout.write(HELP); return; }
  if (!options.tarball) throw new Error('--tarball is required; this command never publishes a release');
  const desktopCli = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
  options.cli ||= fs.existsSync(desktopCli) ? desktopCli : 'dsh';
  const home = path.resolve(options.home);
  const profiles = SETUP_PROFILES;
  const statuses = Object.fromEntries(profiles.map((profile) => [profile, 'not-attempted']));
  let plan = null;
  let installError = null;
  try {
    plan = setupPlan({ ...options, home, tarball: path.resolve(options.tarball) });
  } catch (error) {
    // A dry run still fails before any install; --apply reports a failed plan
    // through the same readback wrap-up as an install failure.
    if (!options.apply) throw error;
    installError = `Setup planning failed: ${error.message}`;
  }
  if (plan) console.log(JSON.stringify({ apply: options.apply, home, profiles: plan.map(({ profile, file, role, command, args }) => ({ profile, file, role, command, args })) }, null, 2));
  if (!options.apply) return;
  if (plan) {
    let currentProfile = null;
    try {
      const bytes = fs.readFileSync(path.resolve(options.tarball));
      if (createHash('sha256').update(bytes).digest('hex') !== plan[0].sha256) throw new Error('Package changed after planning; nothing installed');
      const artifact = plan[0].artifact;
      fs.mkdirSync(path.dirname(artifact), { recursive: true, mode: 0o700 });
      let created = false;
      try {
        const descriptor = fs.openSync(artifact, 'wx', 0o600);
        created = true;
        try { fs.writeFileSync(descriptor, bytes); fs.fsyncSync(descriptor); }
        finally { fs.closeSync(descriptor); }
      } catch (error) {
        if (error.code !== 'EEXIST') {
          // This run created the entry and did not finish writing it; removing
          // its own partial bytes keeps the next run from refusing the cache
          // as a pre-existing digest mismatch. An existing entry is preserved.
          if (created) { try { fs.unlinkSync(artifact); } catch { /* report the original failure */ } }
          throw error;
        }
      }
      if (!fs.readFileSync(artifact).equals(bytes)) throw new Error('Cached package disagrees with its digest; preserving it for inspection');
      // Official plugin management owns dependency registration. Apply each
      // owned override only after success; report partial progress instead of
      // pretending a multi-profile install is an atomic DSH transaction.
      for (const item of plan) {
        currentProfile = item.profile;
        const result = spawnSync(item.command, item.args, { env: { ...process.env, DSH_HOME: home }, stdio: 'inherit' });
        if (result.error || result.status !== 0) {
          const done = plan.filter((row) => statuses[row.profile] === 'completed').map((row) => row.profile);
          throw new Error(`Installation stopped at ${item.profile}; ${done.length > 0 ? `completed: ${done.join(', ')}` : 'no profile was completed'}`);
        }
        const current = fs.existsSync(item.file) ? fs.readFileSync(item.file, 'utf8') : '';
        // The official CLI may create the profile's stock patch on first
        // install. Recompute over that file, preserving all user entries, and
        // only create the temporary file once the rewrite has been validated.
        const next = managedPatch(current, item.profile);
        const temporary = `${item.file}.${randomUUID()}.tmp`;
        const descriptor = fs.openSync(temporary, 'wx', 0o600);
        try { fs.writeFileSync(descriptor, next); fs.fsyncSync(descriptor); }
        finally { fs.closeSync(descriptor); }
        fs.renameSync(temporary, item.file);
        if (process.platform !== 'win32') {
          const directory = fs.openSync(path.dirname(item.file), 'r');
          try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
        }
        statuses[item.profile] = 'completed';
        console.log(`${item.profile}: configured; restart this entry to apply (HMR disabled)`);
      }
    } catch (error) {
      // Install, configuration and packaging failures all reach the same
      // wrap-up so every target profile is read back and named as unfinished.
      if (currentProfile) statuses[currentProfile] = 'failed';
      installError = error.message;
    }
  }
  // Read back every target profile after the loop, including after a failed
  // plan or a partial run, so the operator sees an explicit per-profile summary
  // and the exact profiles still needing work.
  const summary = installedVersionSummary(home, profiles, statuses);
  console.log(JSON.stringify({ installSummary: summary, ...(installError ? { installError } : {}) }, null, 2));
  if (installError || summary.skewed || summary.unfinished.length > 0) {
    if (installError) console.error(installError);
    // Execution status and version consistency are separate facts: a profile
    // can finish installing and still differ from the reference version.
    const executionIncomplete = summary.profiles.filter((row) => row.status !== 'completed' || row.installedVersion === null);
    const versionOutliers = summary.profiles.filter((row) =>
      row.installedVersion !== null && row.installedVersion !== summary.referenceVersion);
    console.error(`Profile execution status: ${summary.profiles.map((row) =>
      `${row.profile}=${row.status} (${row.installedVersion ?? 'unknown'})`).join(', ')}`);
    if (summary.skewed) {
      console.error(`Installed versions are skewed (reference ${summary.referenceVersion}); differing profiles: ${versionOutliers.map((row) =>
        `${row.profile}=${row.installedVersion}`).join(', ')}`);
    } else if (summary.referenceVersion) {
      console.error(`Installed versions are consistent (reference ${summary.referenceVersion})`);
    } else {
      console.error('Installed versions are unavailable');
    }
    if (executionIncomplete.length > 0) {
      console.error(`unfinished profiles: ${executionIncomplete.map((row) =>
        `${row.profile}=${row.installedVersion ?? 'unknown'}`).join(', ')}`);
    }
    process.exitCode = 1;
  }
}

const isEntryPoint = (() => {
  try { return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isEntryPoint) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
