import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importEvolutionData } from '../scripts/import-evolution-data.mjs';
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evolution-import-'));
  const source = path.join(root, 'source');
  await fs.mkdir(path.join(source, 'knowledge/archive/2026/experiments'), { recursive: true });
  await fs.writeFile(path.join(source, 'knowledge/evolution-memory.json'), JSON.stringify({ schema: 1, entries: [{ id: 'existing' }] }));
  await fs.writeFile(path.join(source, 'EVOLUTION.md'), '# Existing protocol\n');
  await fs.writeFile(path.join(source, 'knowledge/archive/2026/experiments/exp-1.md'), '# Experiment 1\n');
  return { root, source, destination: path.join(root, 'destination') };
}
test('repeat import never duplicates or overwrites evolved active memory', async () => {
  const f = await fixture();
  const first = await importEvolutionData({ presetSnapshot: f.source, destination: f.destination });
  assert.equal(first.status, 'imported');
  await fs.writeFile(path.join(f.destination, 'evolution-memory.json'), JSON.stringify({ schema: 1, entries: [{ id: 'existing' }, { id: 'new' }] }));
  const second = await importEvolutionData({ presetSnapshot: f.source, destination: f.destination });
  assert.equal(second.status, 'already-imported');
  assert.equal(JSON.parse(await fs.readFile(path.join(f.destination, 'evolution-memory.json'))).entries.length, 2);
});
test('a competing migration lock fails before staging and is left untouched', async () => {
  const f = await fixture();
  const lockPath = `${f.destination}.migration.lock`;
  await fs.writeFile(lockPath, '424242', { mode: 0o600 });
  await assert.rejects(importEvolutionData({ presetSnapshot: f.source, destination: f.destination }),
    /migration lock already exists/);
  assert.equal(await fs.readFile(lockPath, 'utf8'), '424242', 'the other import lock is never replaced or removed');
  const staged = async () => (await fs.readdir(f.root))
    .filter((name) => name.startsWith(`${path.basename(f.destination)}.migration-`));
  assert.deepEqual(await staged(), [], 'a refused import must not leave a staged copy of the source behind');
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });

  // Once the foreign lock is gone the import runs, and its own lock and stage
  // are released by the same finally that owns them.
  await fs.unlink(lockPath);
  assert.equal((await importEvolutionData({ presetSnapshot: f.source, destination: f.destination })).status, 'imported');
  assert.deepEqual(await staged(), []);
  await assert.rejects(fs.access(lockPath), { code: 'ENOENT' });
});
test('the release removes only the migration lock this import created', async () => {
  const f = await fixture();
  const lockPath = `${f.destination}.migration.lock`;
  const originalWriteFile = fs.writeFile;
  let injected = false;
  // While this run writes its manifest another process takes the path: this
  // import's lock is gone, so the replacement belongs to whoever wrote it, and
  // the injection then makes this run fail. The failure path must not remove it.
  fs.writeFile = async function injectedManifestWrite(target, ...rest) {
    if (!injected && String(target).endsWith('migration-manifest.json')) {
      injected = true;
      await fs.unlink(lockPath);
      await originalWriteFile.call(fs, lockPath, '424242', { flag: 'wx', mode: 0o600 });
      throw new Error('injected manifest failure');
    }
    return originalWriteFile.call(fs, target, ...rest);
  };
  try {
    await assert.rejects(importEvolutionData({ presetSnapshot: f.source, destination: f.destination }), /injected manifest failure/);
  } finally { fs.writeFile = originalWriteFile; }
  assert.equal(injected, true, 'the replacement must have happened while the manifest was written');
  assert.equal(await fs.readFile(lockPath, 'utf8'), '424242', 'a lock replaced during the import is left where its owner put it');
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
});

test('a second importer that lost the race returns already-imported without staging', async () => {
  const f = await fixture();
  const lockPath = `${f.destination}.migration.lock`;
  const originalOpen = fs.open;
  let raced = false;
  // The completion check runs before the lock is taken. This hook makes a
  // competing importer finish and release the path in between, so the loser's
  // pre-lock read is stale and only a re-read under its own lock can see the
  // completed import.
  fs.open = async function racedLockOpen(target, ...rest) {
    if (!raced && String(target) === lockPath) {
      raced = true;
      const winner = await importEvolutionData({ presetSnapshot: f.source, destination: f.destination });
      assert.equal(winner.status, 'imported');
    }
    return originalOpen.call(fs, target, ...rest);
  };
  let result;
  try { result = await importEvolutionData({ presetSnapshot: f.source, destination: f.destination }); }
  finally { fs.open = originalOpen; }
  assert.equal(raced, true, 'the competing import must complete before the lock is taken');
  assert.equal(result.status, 'already-imported', 'the stale pre-lock read must be rechecked under the lock');
  assert.equal(result.files, JSON.parse(await fs.readFile(path.join(f.destination, 'migration-manifest.json'), 'utf8')).files.length);
  assert.deepEqual((await fs.readdir(f.root)).filter((name) => name.startsWith(`${path.basename(f.destination)}.migration-`) && !name.endsWith('.lock')), [],
    'the losing importer must not leave a staged copy beside the destination');
  await assert.rejects(fs.access(lockPath), { code: 'ENOENT' }, 'the losing importer releases the lock it took');
});

/**
 * Run one import whose copy handles are wrapped so their closes can be counted
 * and made to reject.
 *
 * `copyWithDigest` opens its source with the numeric `O_RDONLY | O_NOFOLLOW`
 * flags and its staged target with `wx` inside the staging directory, so both are
 * identifiable without knowing the staging name. Every handle of that shape is
 * wrapped on every run, which makes a close observable whether or not it is
 * faulted; `source` / `target` decide which close rejects and `read` decides
 * whether the copy itself fails first. The migration lock is `wx` too but lives
 * beside the destination rather than inside the staging directory, so it is left
 * alone. Returns how many closes of each kind were attempted and the error the
 * import reported.
 */
async function importWithFaultyHandles(f, { target = false, source = false, read = false } = {}) {
  const originalOpen = fs.open;
  const closes = { target: 0, source: 0 };
  let readFaulted = false;
  fs.open = async function faultyHandleOpen(file, flags, ...rest) {
    const handle = await originalOpen.call(fs, file, flags, ...rest);
    const kind = typeof flags === 'number' ? 'source'
      : flags === 'wx' && String(file).includes('.migration-') ? 'target'
        : null;
    if (!kind) return handle;
    return {
      read: async (...args) => {
        if (kind === 'source' && read && !readFaulted) { readFaulted = true; throw new Error('injected source read failure'); }
        return handle.read(...args);
      },
      write: (...args) => handle.write(...args),
      close: async () => {
        closes[kind] += 1;
        await handle.close();
        if (kind === 'source' ? source : target) throw new Error(`injected ${kind} close failure`);
      },
    };
  };
  let error = null;
  try { await importEvolutionData({ presetSnapshot: f.source, destination: f.destination }); }
  catch (thrown) { error = thrown; }
  finally { fs.open = originalOpen; }
  return { error, closes };
}

test('a rejecting handle close never skips the other close or hides the first error', async () => {
  // `copyWithDigest` releases two handles in one `finally`. Closing the target
  // first, then the source, meant a target close that rejected skipped the source
  // close entirely: every failed copy leaked its source descriptor. Each close is
  // therefore contained on its own, while the first error chronologically is
  // still the one reported.
  const targetOnly = await importWithFaultyHandles(await fixture(), { target: true });
  assert.equal(targetOnly.closes.target, 1);
  assert.equal(targetOnly.closes.source, 1, 'a failing target close must not skip the source close');
  assert.equal(targetOnly.error?.message, 'injected target close failure', 'the first close error is reported as-is');

  const sourceOnly = await importWithFaultyHandles(await fixture(), { source: true });
  assert.equal(sourceOnly.closes.source, 1);
  assert.equal(sourceOnly.closes.target, 1, 'a failing source close must not skip the target close');
  assert.equal(sourceOnly.error?.message, 'injected source close failure');

  // Both reject: both are attempted and the target, closed first, stays the
  // reported reason instead of being replaced by the second failure.
  const both = await importWithFaultyHandles(await fixture(), { target: true, source: true });
  assert.equal(both.closes.target, 1);
  assert.equal(both.closes.source, 1);
  assert.equal(both.error?.message, 'injected target close failure');

  // A copy that already failed keeps its own reason: cleanup failures are
  // reported only for a copy that otherwise succeeded.
  const copyFailure = await importWithFaultyHandles(await fixture(), { target: true, source: true, read: true });
  assert.equal(copyFailure.closes.target, 1);
  assert.equal(copyFailure.closes.source, 1, 'a failed copy still releases both handles');
  assert.equal(copyFailure.error?.message, 'injected source read failure', 'a close failure never replaces the reason the copy failed');
});

test('changed source conflicts without overwriting destination', async () => {
  const f = await fixture();
  await importEvolutionData({ presetSnapshot: f.source, destination: f.destination });
  await fs.writeFile(path.join(f.source, 'EVOLUTION.md'), 'changed');
  await assert.rejects(importEvolutionData({ presetSnapshot: f.source, destination: f.destination }), /different source/);
  assert.equal(await fs.readFile(path.join(f.destination, 'EVOLUTION.md'), 'utf8'), '# Existing protocol\n');
});
test('pending legacy promotion fails closed and preserves source', async () => {
  const f = await fixture();
  await fs.mkdir(path.join(f.source, '.evolution-promotion'));
  await fs.writeFile(path.join(f.source, '.evolution-promotion/journal.json'), JSON.stringify({ phase: 'canary-observing' }));
  await assert.rejects(importEvolutionData({ presetSnapshot: f.source, destination: f.destination }), /explicit recovery/);
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
});

test('a payload file is therefore hashed and copied in bounded chunks, never read whole', async () => {
  // The importer used to read every source file into memory when it scanned the
  // snapshot, and to read it again - the source and the staged copy - when it
  // verified what it had written. Peak memory therefore scaled with the largest
  // file in the snapshot, and a legacy knowledge file has no size limit. Nothing
  // needs those bytes: the manifest records a payload's sha256 and its byte count
  // only, so both the digest and the copy are streamed. A whole-file read of a
  // payload path is refused here so the bounded behaviour cannot silently come
  // back while the import still reports success.
  const f = await fixture();
  const payload = path.join(f.source, 'knowledge', 'large.bin');
  const payloadBytes = Buffer.alloc(3 * 1024 * 1024, 0x41);
  await fs.writeFile(payload, payloadBytes);
  const stagedCopy = path.join(f.destination, 'legacy-source/preset/knowledge/large.bin');
  const wholeFileReads = [];
  const originalReadFile = fs.readFile;
  fs.readFile = async function trackedReadFile(target, ...rest) {
    wholeFileReads.push(String(target));
    return originalReadFile.call(fs, target, ...rest);
  };
  let first;
  let second;
  try {
    first = await importEvolutionData({ presetSnapshot: f.source, destination: f.destination });
    // The repeat import re-verifies the immutable evidence it already published,
    // which is the other place the whole file used to be read.
    second = await importEvolutionData({ presetSnapshot: f.source, destination: f.destination });
  } finally { fs.readFile = originalReadFile; }
  assert.equal(first.status, 'imported');
  assert.equal(second.status, 'already-imported');
  // The reads that must keep happening are the small JSON metadata documents.
  assert.ok(wholeFileReads.some((target) => target.endsWith('evolution-memory.json')),
    'the metadata documents are still read as documents');
  assert.deepEqual(wholeFileReads.filter((target) => target.endsWith('large.bin')), [],
    'a payload file must be digested and copied in bounded chunks, never read whole');
  // Bounded reading must not weaken the result: the staged bytes and the
  // recorded identity are exactly the source's.
  assert.deepEqual(await fs.readFile(stagedCopy), payloadBytes);
  const manifest = JSON.parse(await fs.readFile(path.join(f.destination, 'migration-manifest.json'), 'utf8'));
  const record = manifest.files.find((file) => file.target === 'legacy-source/preset/knowledge/large.bin');
  assert.deepEqual({ sha256: record.sha256, bytes: record.bytes }, {
    sha256: crypto.createHash('sha256').update(payloadBytes).digest('hex'),
    bytes: payloadBytes.length,
  });
});

test('a preset that never archived an experiment imports without an archive root', async () => {
  // A legacy preset that never archived anything has no `knowledge/archive` at
  // all. Every other optional part of the layout is already read as "nothing to
  // copy" (the `.evolution-promotion/journal.json` above, and a year without an
  // `experiments` directory); reading this one unguarded aborted the whole
  // import with a raw ENOENT before anything was staged, so such a preset could
  // never be migrated. Missing means empty, exactly like the level below it.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evolution-import-noarchive-'));
  try {
    const source = path.join(root, 'source');
    await fs.mkdir(path.join(source, 'knowledge'), { recursive: true });
    await fs.writeFile(path.join(source, 'knowledge/evolution-memory.json'), JSON.stringify({ schema: 1, entries: [{ id: 'existing' }] }));
    await fs.writeFile(path.join(source, 'EVOLUTION.md'), '# Existing protocol\n');
    await assert.rejects(fs.access(path.join(source, 'knowledge/archive')), { code: 'ENOENT' },
      'the fixture must not have an archive root');

    const destination = path.join(root, 'destination');
    const result = await importEvolutionData({ presetSnapshot: source, destination });
    assert.equal(result.status, 'imported');
    assert.equal(result.memoryEntries, 1);
    // Nothing about the missing directory leaks into the manifest: the import
    // holds exactly the files the source actually had.
    const manifest = JSON.parse(await fs.readFile(path.join(destination, 'migration-manifest.json'), 'utf8'));
    assert.deepEqual(manifest.files.map((file) => file.target).sort(), [
      'EVOLUTION.md',
      'evolution-memory.json',
      'legacy-source/preset/EVOLUTION.md',
      'legacy-source/preset/knowledge/evolution-memory.json',
    ]);
    assert.equal(await fs.readFile(path.join(destination, 'EVOLUTION.md'), 'utf8'), '# Existing protocol\n');
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(destination, 'evolution-memory.json'), 'utf8')).entries, [{ id: 'existing' }]);
    await assert.rejects(fs.access(path.join(destination, 'archive')), { code: 'ENOENT' },
      'no archive directory is invented for a source that had none');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

/**
 * Round 12 (D3): a runtime without `O_NOFOLLOW` silently degraded to a plain
 * `open`.
 *
 * The copy opened the source with `O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)`, so
 * a platform that does not export the constant opened the file like any other
 * open and followed whatever link was there. The digest mismatch that follows
 * does not make that harmless: a failed verification deliberately preserves its
 * staging directory, so bytes read from outside the snapshot would stay on disk.
 * The importer now refuses the run before it resolves or creates any path. These
 * tests pass an explicit `constants` table — the same seam every caller leaves at
 * its default — so the refusal is exercised without touching `fs.constants`.
 */
const NO_NOFOLLOW_REFUSAL = /no usable O_NOFOLLOW/;

test('the premise: plain O_RDONLY follows a source that was swapped for a link', async (t) => {
  if (!fs.constants || !fs.constants.O_NOFOLLOW) {
    t.skip('this platform has no O_NOFOLLOW, so the comparison cannot be made here');
    return;
  }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evolution-import-follow-'));
  try {
    const outside = path.join(root, 'outside.txt');
    const source = path.join(root, 'EVOLUTION.md');
    await fs.writeFile(outside, 'bytes from outside the snapshot\n');
    await fs.writeFile(source, '# in the snapshot\n');
    // What the scan approved, then the swap the copy must refuse.
    await fs.unlink(source);
    await fs.symlink(outside, source, 'file');
    // The degraded flags the importer used to compute when the constant is
    // missing: `undefined ?? 0` is exactly `O_RDONLY`.
    const degraded = fs.constants.O_RDONLY | (undefined ?? 0);
    const followed = await fs.open(source, degraded);
    assert.equal(await followed.readFile('utf8'), 'bytes from outside the snapshot\n',
      'without O_NOFOLLOW the open follows the link, which is why "?? 0" was a silent downgrade');
    await followed.close();
    // And the constant it degraded away from is what refuses it.
    await assert.rejects(fs.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW), { code: 'ELOOP' });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a runtime without O_NOFOLLOW is refused before anything is staged', async () => {
  const f = await fixture();
  // Nothing exists yet beside the source, so every assertion below is about what
  // the refusal did not create.
  assert.deepEqual((await fs.readdir(f.root)).sort(), ['source']);

  await assert.rejects(importEvolutionData({ presetSnapshot: f.source, destination: f.destination, constants: { O_RDONLY: 0 } }),
    NO_NOFOLLOW_REFUSAL, 'a missing constant must be a named refusal, not an ordinary open');
  // `0` is `O_RDONLY`: a host that spelled it that way would give the flag no
  // meaning, so it is refused the same way instead of being trusted.
  await assert.rejects(importEvolutionData({ presetSnapshot: f.source, destination: f.destination, constants: { O_RDONLY: 0, O_NOFOLLOW: 0 } }),
    NO_NOFOLLOW_REFUSAL);
  await assert.rejects(importEvolutionData({ presetSnapshot: f.source, destination: f.destination, constants: { O_RDONLY: 0, O_NOFOLLOW: 'not-a-flag' } }),
    NO_NOFOLLOW_REFUSAL);

  assert.deepEqual((await fs.readdir(f.root)).sort(), ['source'],
    'the refusal happens before the destination parent, the lock or the stage directory exists');
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
  await assert.rejects(fs.access(`${f.destination}.migration.lock`), { code: 'ENOENT' });

  // A repeat import that would have been `already-imported` is refused too: the
  // platform cannot import safely, so it must not report a completed migration.
  const originalOpen = fs.open;
  const numericFlags = [];
  fs.open = async function observedOpen(target, flags, ...rest) {
    if (typeof flags === 'number') numericFlags.push(flags);
    return originalOpen.call(fs, target, flags, ...rest);
  };
  let imported;
  try {
    imported = await importEvolutionData({ presetSnapshot: f.source, destination: f.destination });
    await assert.rejects(importEvolutionData({ presetSnapshot: f.source, destination: f.destination, constants: { O_RDONLY: 0 } }), NO_NOFOLLOW_REFUSAL);
  } finally { fs.open = originalOpen; }
  assert.equal(imported.status, 'imported');
  // With the platform's own constants every copy is still opened with the flag
  // combined into the numeric flags, unchanged by this refusal.
  assert.ok(numericFlags.length > 0, 'the copies must still open their source with numeric flags');
  for (const flags of numericFlags) assert.equal(flags & fs.constants.O_NOFOLLOW, fs.constants.O_NOFOLLOW,
    'every source copy is still opened with O_NOFOLLOW in force');
});

test('a source swapped for a link during the copy is still refused as a symlink', async (t) => {
  if (!fs.constants || !fs.constants.O_NOFOLLOW) {
    t.skip('this platform has no O_NOFOLLOW, so the copy cannot be exercised');
    return;
  }
  const f = await fixture();
  const outside = path.join(f.root, 'outside.txt');
  await fs.writeFile(outside, 'bytes from outside the snapshot\n');
  const swapped = path.join(f.source, 'EVOLUTION.md');
  const originalOpen = fs.open;
  let swapper = false;
  // The scan has already digested the real file; the swap lands in the window
  // between the scan and the copy's own open, which is the window the flag covers.
  fs.open = async function swapBeforeCopyOpen(target, flags, ...rest) {
    if (!swapper && typeof flags === 'number' && String(target) === swapped) {
      swapper = true;
      await fs.unlink(swapped);
      await fs.symlink(outside, swapped, 'file');
    }
    return originalOpen.call(fs, target, flags, ...rest);
  };
  let error = null;
  try { await importEvolutionData({ presetSnapshot: f.source, destination: f.destination }); }
  catch (thrown) { error = thrown; }
  finally {
    fs.open = originalOpen;
    await fs.unlink(swapped).catch(() => {});
    await fs.writeFile(swapped, '# Existing protocol\n');
  }
  assert.equal(swapper, true, 'the swap must have happened before the copy opened the source');
  assert.match(String(error?.message), /Source symlink refused/,
    'the existing ELOOP refusal is unchanged: a followed link is never silently copied');
  await assert.rejects(fs.access(f.destination), { code: 'ENOENT' });
});


test('the migration manifest importId and file order are stable across process locales', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evolution-import-locale-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await fs.mkdir(path.join(source, 'knowledge', 'lib'), { recursive: true });
  await fs.writeFile(path.join(source, 'knowledge', 'evolution-memory.json'), JSON.stringify({ schema: 1, entries: [{ id: 'existing' }] }));
  await fs.writeFile(path.join(source, 'knowledge', 'LICENSE'), 'MIT fixture\n');
  await fs.writeFile(path.join(source, 'knowledge', 'lib', 'a.js'), 'export const a = 1;\n');
  await fs.writeFile(path.join(source, 'EVOLUTION.md'), '# Existing protocol\n');
  const importer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'import-evolution-data.mjs');
  const locales = ['C', 'en_US.UTF-8', 'tr_TR.UTF-8'];
  const results = [];
  for (const [index, locale] of locales.entries()) {
    const destination = path.join(root, `destination-${index}`);
    const run = spawnSync(process.execPath, [importer, source, destination], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: locale, LANG: locale },
    });
    assert.equal(run.status, 0, `${locale}: ${run.stderr || run.stdout}`);
    const result = JSON.parse(run.stdout.trim());
    const manifest = JSON.parse(await fs.readFile(path.join(destination, 'migration-manifest.json'), 'utf8'));
    results.push({ locale, result, manifest });
  }
  const baseline = results[0];
  for (const row of results) {
    assert.equal(row.result.status, 'imported');
    assert.equal(row.result.importId, baseline.result.importId, `${row.locale}: importId must not depend on the process locale`);
    assert.deepEqual(row.manifest.files.map((file) => file.target), baseline.manifest.files.map((file) => file.target),
      `${row.locale}: manifest target order must not depend on the process locale`);
    assert.equal(row.manifest.importId, baseline.manifest.importId);
  }
  const targets = baseline.manifest.files.map((file) => file.target);
  assert.ok(targets.some((target) => target.endsWith('/LICENSE')));
  assert.ok(targets.some((target) => target.endsWith('/lib/a.js')));
});
