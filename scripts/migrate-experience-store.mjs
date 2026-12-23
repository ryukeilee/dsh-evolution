#!/usr/bin/env node
/**
 * One-time offline conversion of the unified shared experience store from
 * schema 1 (TEXT event identities) to schema 2 (32-byte BLOB identities in a
 * STRICT WITHOUT ROWID table).
 *
 * Normal plugin startup never converts storage. Stop Desktop, ACP and Web first:
 * this command takes an exclusive write transaction and rewrites the `events`
 * table. A private backup of the schema 1 database is written next to the store
 * by default, and every event id/digest plus every knowledge row is verified
 * before and after the swap. A failure leaves the schema 1 database untouched.
 *
 * Usage:
 * A dry run never modifies the database or writes a backup; SQLite may create or
 * reuse its own WAL/SHM sidecar files in the store directory, which are not
 * migration artifacts.
 *
 *   node scripts/migrate-experience-store.mjs --dry-run [--root <dir> | --home <DSH_HOME>]
 *   node scripts/migrate-experience-store.mjs [--root <dir> | --home <DSH_HOME>]
 *     [--backup <path>] [--no-backup] [--no-vacuum] [--json]
 *   node scripts/migrate-experience-store.mjs --install-conclusion-index [--dry-run]
  node scripts/migrate-experience-store.mjs --install-tool-scope-indexes [--dry-run]
 *     [--root <dir> | --home <DSH_HOME>] [--json]
 *
 * `--install-conclusion-index` is a separate explicit offline action: it adds
 * (idempotently) the conclusion partial index to a schema 1 or schema 2 store
 * without converting, changing `user_version`, writing a backup or deleting
 * data. Normal startup never installs it.
 *
 * Exit codes: 0 converted or nothing to do, 1 refused/unsafe (busy store,
 * unknown schema, bad input, existing mismatched backup), 2 failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveEvolutionPaths } from '../lib/diagnostics.js';
import { installConclusionIndex, installToolScopeIndexes, migrateSharedExperience } from '../lib/shared-experience-migration.js';

function parseArgs(argv) {
  const options = { json: false, help: false, dryRun: false, backup: true, vacuum: true, installConclusionIndex: false, installToolScopeIndexes: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (!next || next.startsWith('--')) throw new Error(`${arg} requires a value`);
      index += 1;
      return next;
    };
    if (arg === '--root' || arg === '--experience-root') options.root = value();
    else if (arg === '--home') options.home = value();
    else if (arg === '--backup') options.backup = path.resolve(value());
    else if (arg === '--no-backup') options.backup = false;
    else if (arg === '--no-vacuum') options.vacuum = false;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--install-conclusion-index') options.installConclusionIndex = true;
    else if (arg === '--install-tool-scope-indexes') options.installToolScopeIndexes = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.installConclusionIndex && options.installToolScopeIndexes) {
    throw new Error('--install-conclusion-index and --install-tool-scope-indexes are separate offline actions');
  }
  return options;
}

const HELP = `dsh-evolution-experience-migrate

Converts the shared SQLite store from schema 1 (TEXT event ids) to schema 2
(32-byte BLOB ids, STRICT WITHOUT ROWID). Stop Desktop, ACP and Web first.
The default backup is written next to the database as experience.sqlite.v1-backup.

Usage:
  node scripts/migrate-experience-store.mjs [--root <dir> | --home <DSH_HOME>]
  node scripts/migrate-experience-store.mjs --dry-run [--json]
  node scripts/migrate-experience-store.mjs --install-conclusion-index [--dry-run]
  node scripts/migrate-experience-store.mjs --install-tool-scope-indexes [--dry-run]

Options:
  --root <dir>       shared experience store directory (default: $DSH_HOME/storages/evolution-experience)
  --home <dir>       DSH_HOME used to resolve the default store directory
  --backup <path>    write the schema 1 backup to this path instead of the default
  --no-backup        do not keep a backup (refused for a pending conversion unless explicitly requested)
  --no-vacuum        convert without VACUUM; free pages and WAL are still checkpointed
  --install-conclusion-index
                     idempotently install the conclusion partial index on a schema 1
                     or schema 2 store without converting, changing user_version,
                     writing a backup or deleting data; the report gives exact
                     rollback SQL for the index this run installed (none if unchanged)
  --install-tool-scope-indexes
                     idempotently install the tool failure/recovery scope lookup indexes
                     on a schema 1 or schema 2 store without converting, changing
                     user_version, writing a backup or deleting data; the report gives
                     exact rollback SQL for only the indexes this run installed or
                     replaced (restoring a known legacy definition when replaced; none
                     when unchanged)
  --dry-run          read-only report; does not modify the database or write a backup
  --json             machine-readable report
`;

function resolveRoot(options) {
  if (options.root) return path.resolve(options.root);
  const { dshHome } = resolveEvolutionPaths({ dshHome: options.home });
  return path.join(dshHome, 'storages', 'evolution-experience');
}

function megabytes(bytes) {
  return `${(Number(bytes) / (1024 * 1024)).toFixed(2)} MiB`;
}

function percent(before, after) {
  const start = Number(before);
  const end = Number(after);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start <= 0) return null;
  return `${(100 * (start - end) / start).toFixed(1)}%`;
}

function reclaimLines(reclaimed) {
  const lines = [];
  const freed = Number(reclaimed?.freedPages ?? 0);
  const reclaimable = Number(reclaimed?.reclaimablePages ?? 0);
  if (freed > 0) {
    lines.push(`reclaimed free pages: ${freed}${reclaimable > freed ? ` of ${reclaimable} reclaimable` : ''}`);
  } else if (reclaimable > 0) {
    lines.push(`reclaimable free pages: ${reclaimable} (not reclaimed)`);
  }
  return lines;
}

function humanReport(report, options, root) {
  const lines = [`store: ${root}`];
  if (report.present === false || (report.missing === true)) {
    return lines.concat('no store database found; nothing to convert').join('\n') + '\n';
  }
  if (report.dryRun) {
    lines.push(`dry run, schema version: ${report.schemaVersion ?? 0}`);
    lines.push(`migration pending: ${report.pending === true}`);
    if (report.events !== undefined) lines.push(`rows: events ${report.events}, knowledge ${report.knowledge}`);
    if (report.bytes) {
      lines.push(`main database: ${megabytes(report.bytes.mainBytes)}, WAL: ${megabytes(report.bytes.walBytes)}`
        + `, events table+index: ${megabytes(report.bytes.eventsBytes ?? 0)}`);
    }
    return lines.join('\n') + '\n';
  }
  if (report.missing) return lines.concat('no store directory or database found; nothing to convert').join('\n') + '\n';
  if (report.empty) return lines.concat('the database is uninitialized; the next plugin start creates schema 2').join('\n') + '\n';
  if (report.alreadyMigrated) {
    lines.push(`already schema ${report.schemaVersion}; events ${report.events}, knowledge ${report.knowledge}`);
    lines.push(`vacuumed: ${report.reclaimed?.vacuumed === true}`);
    lines.push(...reclaimLines(report.reclaimed));
    for (const warning of report.warnings || []) lines.push(`warning: ${warning}`);
    return lines.join('\n') + '\n';
  }
  lines.push(`converted schema ${report.fromVersion} -> ${report.toVersion} in ${report.durationMs} ms`);
  lines.push(`events: ${report.events.before} rows, identity ${report.events.digest.slice(0, 16)}…`);
  lines.push(`knowledge: ${report.knowledge.before} rows, fingerprint ${report.knowledge.digest.slice(0, 16)}…`);
  const before = report.bytes?.before;
  const after = report.bytes?.after;
  if (before && after) {
    lines.push(`events table+index: ${megabytes(before.eventsBytes ?? 0)} -> ${megabytes(after.eventsBytes ?? 0)}`
      + ` (${percent(before.eventsBytes, after.eventsBytes) ?? 'n/a'} smaller)`);
    lines.push(`main database: ${megabytes(before.mainBytes)} -> ${megabytes(after.mainBytes)}`
      + ` (${percent(before.mainBytes, after.mainBytes) ?? 'n/a'} smaller)`);
    lines.push(`WAL after conversion: ${megabytes(after.walBytes)}; free pages after conversion: ${after.freelistCount}`);
  }
  lines.push(`vacuumed: ${report.reclaimed?.vacuumed === true}`);
  lines.push(...reclaimLines(report.reclaimed));
  if (report.backup) {
    lines.push(`schema 1 backup: ${report.backup.path} (${megabytes(report.backup.bytes)}${report.backup.reused ? ', reused' : ''})`);
    lines.push(`restore: stop all entries and replace the database with this backup file`);
  } else {
    lines.push('schema 1 backup: disabled (--no-backup)');
  }
  for (const warning of report.warnings || []) lines.push(`warning: ${warning}`);
  return lines.join('\n') + '\n';
}

function humanIndexReport(report, root) {
  const lines = [`store: ${root}`];
  if (report.missing === true) return lines.concat('no store database found; nothing to do').join('\n') + '\n';
  if (report.empty === true) return lines.concat('the database is uninitialized; nothing to install').join('\n') + '\n';
  if (report.dryRun) {
    lines.push(`dry run, schema version: ${report.schemaVersion}`);
    lines.push(`conclusion index ${report.index}: ${report.indexPresent ? 'present' : 'absent'}`
      + `${report.indexPresent ? '' : ' (would install)'}`);
    if (report.indexBytes !== null && report.indexBytes !== undefined) {
      lines.push(`index pages: ${megabytes(report.indexBytes)}`);
    }
    if (report.bytes) {
      lines.push(`main database: ${megabytes(report.bytes.mainBytes)}, WAL: ${megabytes(report.bytes.walBytes)}`);
    }
    return lines.join('\n') + '\n';
  }
  if (report.alreadyPresent) {
    lines.push(`conclusion index ${report.index} already present (schema ${report.schemaVersion}, user_version unchanged)`);
    if (report.indexBytes !== null && report.indexBytes !== undefined) {
      lines.push(`index pages: ${megabytes(report.indexBytes)}`);
    }
    return lines.join('\n') + '\n';
  }
  lines.push(`installed conclusion index ${report.index} on schema ${report.schemaVersion} in ${report.durationMs} ms`);
  lines.push(`user_version unchanged: ${report.userVersionBefore}; no schema conversion, backup or data deleted`);
  if (report.indexBytes !== null && report.indexBytes !== undefined) {
    lines.push(`index pages: ${megabytes(report.indexBytes)}`);
  }
  if (report.bytes?.before && report.bytes?.after) {
    lines.push(`main database: ${megabytes(report.bytes.before.mainBytes)} -> ${megabytes(report.bytes.after.mainBytes)}`);
  }
  const undo = report.rollback?.statements ?? [];
  if (undo.length > 0) lines.push(`undo: ${undo.join('; ')}`);
  return lines.join('\n') + '\n';
}

function humanToolScopeIndexReport(report, root) {
  const lines = [`store: ${root}`];
  if (report.missing === true) return lines.concat('no store database found; nothing to do').join('\n') + '\n';
  if (report.empty === true) return lines.concat('the database is uninitialized; nothing to install').join('\n') + '\n';
  if (report.dryRun) {
    lines.push(`dry run, schema version: ${report.schemaVersion}`);
    for (const name of report.indexes) {
      const state = report.indexStates[name];
      const detail = state.beforeDefinition === 'legacy'
        ? 'absent (known legacy definition, would replace)'
        : state.present ? 'present' : 'absent (would install)';
      lines.push(`tool scope index ${name}: ${detail}`);
      if (state.indexBytes !== null && state.indexBytes !== undefined) lines.push(`index pages: ${megabytes(state.indexBytes)}`);
    }
    if (report.bytes) {
      lines.push(`main database: ${megabytes(report.bytes.mainBytes)}, WAL: ${megabytes(report.bytes.walBytes)}`);
    }
    return lines.join('\n') + '\n';
  }
  if (report.alreadyPresent) {
    lines.push(`tool scope indexes already present (schema ${report.schemaVersion}, user_version unchanged)`);
    for (const name of report.indexes) {
      const bytes = report.indexBytes[name];
      if (bytes !== null && bytes !== undefined) lines.push(`${name} pages: ${megabytes(bytes)}`);
    }
    return lines.join('\n') + '\n';
  }
  const replaced = report.replacedIndexes ?? [];
  const newlyInstalled = report.installedIndexes.filter(name => !replaced.includes(name));
  if (newlyInstalled.length > 0 && replaced.length === 0) {
    lines.push(`installed tool scope indexes on schema ${report.schemaVersion} in ${report.durationMs} ms`);
  } else if (newlyInstalled.length === 0 && replaced.length > 0) {
    lines.push(`replaced tool scope index definitions on schema ${report.schemaVersion} in ${report.durationMs} ms`);
  } else {
    lines.push(`installed/replaced tool scope indexes on schema ${report.schemaVersion} in ${report.durationMs} ms`);
  }
  lines.push(`user_version unchanged: ${report.userVersionBefore}; no schema conversion, backup or data deleted`);
  for (const name of report.indexes) {
    const state = report.indexStates[name];
    if (state.replaced) lines.push(`replaced ${name} (known legacy definition)`);
    else if (state.installed) lines.push(`installed ${name}`);
    else if (state.alreadyPresent) lines.push(`already present ${name}`);
    const bytes = report.indexBytes[name];
    if (bytes !== null && bytes !== undefined) lines.push(`${name} pages: ${megabytes(bytes)}`);
  }
  if (report.bytes?.before && report.bytes?.after) {
    lines.push(`main database: ${megabytes(report.bytes.before.mainBytes)} -> ${megabytes(report.bytes.after.mainBytes)}`);
  }
  const undo = report.rollback?.statements ?? [];
  if (undo.length > 0) lines.push(`undo: ${undo.join('; ')}`);
  return lines.join('\n') + '\n';
}

function exitCodeFor(error) {
  const message = String(error?.message || error);
  if (/^E_EXPERIENCE_(MIGRATION|SCHEMA|UNKNOWN_DATABASE|PRIVATE)/.test(message)) return 1;
  if (error?.code === 'ENOENT' || error?.code === 'EACCES') return 2;
  return 2;
}

function main(argv) {
  let options;
  try { options = parseArgs(argv); }
  catch (error) { process.stderr.write(`${error.message}\n\n${HELP}`); return 1; }
  if (options.help) { process.stdout.write(HELP); return 0; }
  const root = resolveRoot(options);
  try {
    const result = options.installConclusionIndex
      ? installConclusionIndex(root, { dryRun: options.dryRun })
      : options.installToolScopeIndexes
        ? installToolScopeIndexes(root, { dryRun: options.dryRun })
        : migrateSharedExperience(root, {
          dryRun: options.dryRun, backup: options.backup, vacuum: options.vacuum,
        });
    if (options.json) process.stdout.write(`${JSON.stringify({ root, ...result }, null, 2)}\n`);
    else process.stdout.write(options.installConclusionIndex
      ? humanIndexReport(result, root)
      : options.installToolScopeIndexes
        ? humanToolScopeIndexReport(result, root)
        : humanReport(result, options, root));
    return 0;
  } catch (error) {
    const result = { root, error: String(error?.message || error), code: error?.code ?? null,
      migrationPhase: error?.migrationPhase ?? null };
    if (options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stderr.write(`migration failed at ${result.migrationPhase || 'start'}: ${result.error}\n`);
    return exitCodeFor(error);
  }
}

process.exitCode = main(process.argv.slice(2));
