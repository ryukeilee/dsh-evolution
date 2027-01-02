import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
// A legacy snapshot is user data of unknown size: one knowledge file can be
// arbitrarily large, so neither hashing nor copying may read a payload file
// whole. The manifest records only a payload's sha256 and its byte count, so the
// bytes themselves are never needed after they are digested.
const CHUNK_BYTES = 1024 * 1024;

/** Hash a regular file and count it, without retaining its contents. */
async function digestFile(target) {
  const handle = await fs.open(target, 'r');
  const sha = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let bytes = 0;
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      sha.update(buffer.subarray(0, bytesRead));
      bytes += bytesRead;
    }
  } finally { await handle.close(); }
  return { sha256: sha.digest('hex'), bytes };
}

/** Write every byte of `bytes`, so a short write cannot pass for a full copy. */
async function writeFully(handle, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, null);
    if (!bytesWritten) throw new Error('Import write made no progress');
    offset += bytesWritten;
  }
}

/**
 * The flags a legacy source is opened with at copy time.
 *
 * `O_NOFOLLOW` is what keeps the scan's symlink refusal in force while the bytes
 * are read: with plain `O_RDONLY` a source swapped for a link after the scan is
 * followed, and the resulting digest mismatch does not clean up — a failed
 * verification deliberately preserves its staging directory, so bytes read from
 * outside the snapshot would stay on disk. Writing `?? 0` therefore turned a
 * missing constant into a silent downgrade to `open`, which is not acceptable
 * for a path that refuses links everywhere else. The refusal is mandatory: a
 * runtime without the constant is rejected before anything is staged.
 *
 * `constants` is a parameter only so that refusal can be exercised on a platform
 * that does provide `O_NOFOLLOW`; every caller in this module passes the default.
 */
function sourceOpenFlags(constants = fs.constants) {
  const { O_RDONLY, O_NOFOLLOW } = constants;
  // A platform that defines it as 0 gives it no meaning at all (0 is `O_RDONLY`,
  // i.e. "follow whatever is there"), so it counts as absent.
  if (!Number.isInteger(O_NOFOLLOW) || O_NOFOLLOW === 0) {
    throw new Error(`Refusing to import: this platform has no usable O_NOFOLLOW, so a legacy source swapped for a symbolic link after the scan would be followed instead of refused. Nothing was staged; run the import on a platform that can open a source without following links.`);
  }
  return O_RDONLY | O_NOFOLLOW;
}

/**
 * Copy `source` to a new `output` while hashing the bytes actually read.
 *
 * The digest therefore describes the copy, not a separate earlier read: the
 * source is opened once, its bytes are never held, and the caller still compares
 * this digest and a read-back of `output` against the digest recorded when the
 * source was scanned. `flags` carries `O_NOFOLLOW`, which keeps the scan's
 * symlink refusal in force at copy time, so a source swapped for a link is
 * refused instead of followed.
 */
async function copyWithDigest(source, output, flags) {
  let input;
  try { input = await fs.open(source, flags); }
  catch (error) {
    if (error?.code === 'ELOOP') throw new Error(`Source symlink refused: ${source}`);
    throw error;
  }
  let target;
  let failure = null;
  try {
    target = await fs.open(output, 'wx', 0o600);
    const sha = crypto.createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await input.read(buffer, 0, CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      sha.update(buffer.subarray(0, bytesRead));
      await writeFully(target, buffer.subarray(0, bytesRead));
    }
    return sha.digest('hex');
  } catch (error) { failure = error; throw error; }
  finally {
    // Both handles are released on every path. Closing the target used to be
    // awaited first, so a target close that rejected skipped the source close
    // entirely and leaked its descriptor for a copy that had already failed. Each
    // close is now contained on its own, and the first error chronologically still
    // wins: a cleanup failure never replaces the reason the copy failed.
    let closeFailure = null;
    for (const handle of [target, input]) {
      if (!handle) continue;
      try { await handle.close(); } catch (error) { closeFailure ??= error; }
    }
    if (closeFailure && !failure) throw closeFailure;
  }
}
const HELP = `Usage: node scripts/import-evolution-data.mjs <preset-snapshot> <destination> [dockyard-snapshot]

  <preset-snapshot>     read-only legacy preset snapshot directory
  <destination>         Evolution data root to write; must be outside the snapshot
  [dockyard-snapshot]   optional legacy Dockyard snapshot directory
`;
/**
 * Release the migration lock only while the path still holds the file this
 * import created.
 *
 * The lock is a cooperative marker (`wx`), not a lease: two cooperating
 * importers never replace each other's entry, so an entry at this path that is
 * not the file `open` returned belongs to whoever wrote it and is left where it
 * is. The identity of the opened file object is what pins "this run's lock"; the
 * content cannot, because the lock carries no owner record. Returns what
 * happened so the caller can report a replacement instead of hiding it.
 */
async function releaseOwnLock(lockPath, identity) {
  let current;
  try { current = await fs.lstat(lockPath, { bigint: true }); }
  catch (error) { if (error?.code === 'ENOENT') return 'missing'; throw error; }
  if (!current.isFile() || String(current.dev) !== identity.dev || String(current.ino) !== identity.ino) return 'replaced';
  await fs.unlink(lockPath);
  return 'released';
}

/**
 * Resolve the deepest existing ancestor and re-append the components that do not
 * exist yet, so a destination that is created later still gets a canonical
 * location. Returns the lexical path when nothing can be resolved.
 */
function canonicalPathSync(target) {
  const absolute = path.resolve(target);
  const missing = [];
  let current = absolute;
  for (;;) {
    try { return path.join(realpathSync(current), ...missing.slice().reverse()); }
    catch (error) {
      if (error?.code !== 'ENOENT') return absolute;
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

export async function importEvolutionData({ presetSnapshot, dockyardSnapshot, destination, constants = fs.constants }) {
  // Decided before any path is resolved or created: a platform that cannot refuse
  // a link at copy time cannot import safely, and finding that out after the stage
  // directory exists would leave a partial copy of the snapshot behind.
  const sourceFlags = sourceOpenFlags(constants);
  presetSnapshot = path.resolve(presetSnapshot);
  destination = path.resolve(destination);
  // This is a filesystem-identity guard, not a string guard. The source root can
  // be reached through a symlink (macOS /tmp -> /private/tmp), and the destination
  // is created later, so both sides are compared at their real location as well
  // as lexically; otherwise an alias let the import write into the snapshot it
  // is only supposed to read.
  const sourceRoot = canonicalPathSync(presetSnapshot);
  const destinationRoot = canonicalPathSync(destination);
  if (destinationRoot === sourceRoot || destinationRoot.startsWith(`${sourceRoot}${path.sep}`)) throw new Error('Destination must be outside the source snapshot');
  if (destination === presetSnapshot || destination.startsWith(`${presetSnapshot}${path.sep}`)) throw new Error('Destination must be outside the source snapshot');
  const files = new Map();
  async function add(source, target) {
    const stat = await fs.lstat(source);
    if (stat.isSymbolicLink()) throw new Error(`Source symlink refused: ${source}`);
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(source)).sort()) await add(path.join(source, name), path.join(target, name));
    } else if (stat.isFile()) {
      const digest = await digestFile(source);
      // A collision is two sources claiming one target with different content.
      // Content equality is decided by (sha256, size), which is the same
      // identity the manifest records and `importId` is built from; the bytes
      // used to be compared directly only because they were already in memory.
      const prior = files.get(target);
      if (prior && (prior.sha256 !== digest.sha256 || prior.bytes !== digest.bytes)) throw new Error(`Import target collision: ${target}`);
      files.set(target, { source, sha256: digest.sha256, bytes: digest.bytes });
    } else throw new Error(`Unsupported source: ${source}`);
  }
  const memory = JSON.parse(await fs.readFile(path.join(presetSnapshot, 'knowledge/evolution-memory.json'), 'utf8'));
  if (memory.schema !== 1 || !Array.isArray(memory.entries)) throw new Error('Unsupported orchestrator memory format');
  try {
    const journal = JSON.parse(await fs.readFile(path.join(presetSnapshot, '.evolution-promotion/journal.json'), 'utf8'));
    if (!['stable-committed', 'committed'].includes(journal.phase)) throw new Error(`Pending legacy promotion requires explicit recovery before import: ${journal.phase}`);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await add(path.join(presetSnapshot, 'knowledge'), 'legacy-source/preset/knowledge');
  await add(path.join(presetSnapshot, 'EVOLUTION.md'), 'legacy-source/preset/EVOLUTION.md');
  await add(path.join(presetSnapshot, 'knowledge/evolution-memory.json'), 'evolution-memory.json');
  await add(path.join(presetSnapshot, 'EVOLUTION.md'), 'EVOLUTION.md');
  const archiveRoot = path.join(presetSnapshot, 'knowledge/archive');
  // A preset that never archived an experiment has no archive directory at all,
  // which is the same "nothing to copy" a year without `experiments` already is.
  // Reading it unguarded aborted the whole import with a raw ENOENT, so a
  // perfectly importable preset (knowledge and protocol, no archived experiment)
  // could never be migrated. Missing means empty here, exactly one level down.
  let years = [];
  try { years = (await fs.readdir(archiveRoot)).sort(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const year of years) {
    if (!/^\d{4}$/.test(year)) continue;
    const experiments = path.join(archiveRoot, year, 'experiments');
    try { await add(experiments, 'archive/experiments'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (dockyardSnapshot) {
    const state = JSON.parse(await fs.readFile(path.join(dockyardSnapshot, 'state.json'), 'utf8'));
    if (!state.evolution || !state.desiredState || Object.keys(state).some(k => !['schema', 'evolution', 'desiredState'].includes(k))) throw new Error('Dockyard snapshot must contain only approved Evolution partitions');
    await add(path.resolve(dockyardSnapshot), 'dockyard');
  }
  const manifestFiles = [...files.entries()].map(([target, value]) => ({ target, sha256: value.sha256, bytes: value.bytes })).sort((a, b) => a.target.localeCompare(b.target, 'en-US'));
  const importId = hash(JSON.stringify(manifestFiles));
  const manifestPath = path.join(destination, 'migration-manifest.json');
  // The completion state of the destination, read as one decision: a matching
  // manifest is `already-imported` evidence, while an existing destination
  // without one is a refusal. `null` means nothing has been published yet.
  async function readCompletion() {
    try {
      const existing = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      if (existing.importId !== importId) throw new Error('Destination was imported from different source content; refusing to merge or overwrite');
      // The active memory may legitimately evolve. Verify immutable source copies,
      // but do not overwrite current runtime data on an idempotent repeat.
      for (const file of existing.files.filter(file => file.target.startsWith('legacy-source/'))) {
        if ((await digestFile(path.join(destination, file.target))).sha256 !== file.sha256) throw new Error(`Immutable import evidence changed: ${file.target}`);
      }
      return { status: 'already-imported', importId, files: existing.files.length };
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    try { await fs.lstat(destination); throw new Error('Destination already exists without a matching completed import; refusing overwrite'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return null;
  }
  const completed = await readCompletion();
  if (completed) return completed;
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  // Serialize publication, and take the lock before anything is staged: a
  // competing importer that already holds it must fail here with no second copy
  // of the import left beside the destination. `wx` neither replaces nor inspects
  // the entry it finds, so an interrupted import's lock stays where the operator
  // can see it.
  const lockPath = `${destination}.migration.lock`;
  let lock;
  try { lock = await fs.open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error?.code === 'EEXIST') throw new Error(`A migration lock already exists at ${lockPath}; another import owns it or an earlier import was interrupted, so this run staged nothing`);
    throw error;
  }
  // Pin the entry this run created by the file object `open` returned. The entry
  // is opened exclusively, so this identity is available before anything can
  // replace it, and the release below compares the path against it.
  const opened = await lock.stat({ bigint: true });
  const lockIdentity = { dev: String(opened.dev), ino: String(opened.ino) };
  const stage = `${destination}.migration-${crypto.randomUUID()}`;
  let failure = null;
  try {
    // The pre-lock read cannot see an import that finished between it and this
    // acquire: the winning importer's release is what made the path free. Re-read
    // the completion state before staging anything, so this run returns
    // `already-imported` instead of staging a copy the publication must refuse.
    const completedAfterLock = await readCompletion();
    if (completedAfterLock) return completedAfterLock;
    await fs.mkdir(stage, { mode: 0o700 });
    for (const [target, value] of files) {
      const output = path.join(stage, target);
      await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
      // Both sides of the comparison are read in bounded chunks: the digest of
      // the copy (`copied`) and a read-back of what actually landed (`written`).
      const copied = await copyWithDigest(value.source, output, sourceFlags);
      const written = (await digestFile(output)).sha256;
      if (copied !== value.sha256 || written !== value.sha256) throw new Error(`Import changed or failed verification: ${target}; staging preserved at ${stage}`);
    }
    await fs.writeFile(path.join(stage, 'migration-manifest.json'), JSON.stringify({ schema: 1, importId, importedAt: new Date().toISOString(), files: manifestFiles,
      boundaries: ['No legacy journal/ownership activation', 'No legacy promoted code execution', 'No old environment writes', 'Dockyard data preserved, engine integration pending'] }, null, 2), { flag: 'wx', mode: 0o600 });
    try { await fs.lstat(destination); throw new Error('Destination appeared during import; staged evidence preserved'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.rename(stage, destination);
  } catch (error) { failure = error; throw error; }
  finally {
    await lock.close();
    const release = await releaseOwnLock(lockPath, lockIdentity);
    // A replacement is reported, never removed and never hidden. When this run
    // already failed, its own error is the one the caller needs, so the
    // replacement is surfaced only for a run that otherwise succeeded.
    if (release === 'replaced' && !failure) throw new Error(`The migration lock at ${lockPath} was replaced by another process while this import ran; it was left in place (the import itself completed)`);
  }
  return { status: 'imported', importId, files: manifestFiles.length, memoryEntries: memory.entries.length };
}

// Compared by real path, not by URL spelling, exactly as the release CLIs do.
// Node resolves this module to its real path, so a caller's alias — a symbolic
// link to this script — kept the entry URL distinct from `import.meta.url`. The
// URL comparison then said "not invoked directly", and this importer skipped the
// Usage check as well as the import and exited 0: indistinguishable from a
// completed migration.
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(self);
  } catch {
    return path.resolve(entry) === path.resolve(self);
  }
})();
if (invokedDirectly) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) process.stdout.write(HELP);
  else {
    const [presetSnapshot, destination, dockyardSnapshot] = args;
    if (!presetSnapshot || !destination) throw new Error('Usage: node import-evolution-data.mjs <preset-snapshot> <destination> [dockyard-snapshot]');
    console.log(JSON.stringify(await importEvolutionData({ presetSnapshot, destination, dockyardSnapshot })));
  }
}
