#!/usr/bin/env node
/**
 * Ship-time parse gate: every file `package.json#files` declares must parse,
 * every static relative module request it contains must resolve to a file, and
 * that file must itself be shipped.
 *
 * Why this exists: CI's only paths into `lib/` are the unit suite, a doctor run
 * and `pack:check`'s byte digests, and all three walk the import closure of a
 * test or entry point. A shipped module with no importer is therefore never
 * loaded by anything - six governance modules were in exactly that position
 * when this gate was added - so a syntax error or a renamed relative import in
 * one of them reached the tarball with every check still green.
 *
 * How it reads module requests: Node's own parser. `node --check` decides
 * whether a file parses, and one child process holds `vm.SourceTextModule` over
 * every declared module to report its static requests. An earlier version of
 * this gate scanned the source text itself and got both directions wrong on
 * real code: a regular expression after `if (...)` hid the imports that
 * followed it (`if (x) /'/.test(s)`), and a regular expression containing a
 * quoted string invented one (`if (x) /[from './y.js']/.test(s)`). A parser
 * cannot make either mistake, and it reports the decoded request
 * (`"\u002e/x.js"` is `./x.js`), which is the value Node resolves.
 *
 * What it does not do:
 *  - `import('literal')` and paths assembled at runtime are not static module
 *    requests, so they are not checked;
 *  - bare specifiers (`zod`, `js-yaml`, host packages) are not resolved, because
 *    whether one resolves depends on the installed tree, not on this repository;
 *  - a file Node parses as CommonJS (`type: commonjs`, or a `.cjs` extension) has
 *    no ES module requests at all. A `.js` in a package that declares no `type`,
 *    or an unrecognised one, is ambiguous: Node detects module syntax first, so
 *    its requests are checked, and a file that does not parse as ESM is left to
 *    CommonJS as Node does.
 *
 * The allow-list is read through `expectedEntries()`, the same function
 * `pack:check`, `release:pack` and the pin checks use, so "what ships" has one
 * definition - including the rule that a shipped module may only import another
 * shipped file.
 *
 * Exit codes: 0 every declared module parses and resolves, 1 a problem was
 * found, 2 the gate could not run (bad invocation, or Node could not parse the
 * allow-list at all).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { REPO_ROOT, expectedEntries } from './release-lib.mjs';

const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

/**
 * How Node parses one declared file, using the same rule Node uses: an explicit
 * `.mjs`/`.cjs` extension, then the `type` of the nearest `package.json`.
 *
 * The rule is exhaustive on purpose, because every earlier version of it was a
 * hole:
 *  - `.mjs` is a module, `.cjs` is CommonJS;
 *  - `type: "module"` is a module, `type: "commonjs"` is CommonJS;
 *  - `type` absent, or any other string, is *ambiguous*: Node tries module syntax
 *    first (`--experimental-detect-module` is the default from Node 22) and only
 *    falls back to CommonJS when the file does not parse as one. Treating an
 *    ambiguous file as CommonJS reported no requests for a file Node really loads
 *    as ESM - `import x from './missing.js'` fails at load with
 *    ERR_MODULE_NOT_FOUND while a CommonJS-only reading sees nothing.
 *
 * A manifest `node --check` already refused (invalid JSON, a non-string `type`) is
 * reported by that check, so it never reaches this function with a live file; an
 * unreadable manifest is answered here as ambiguous rather than guessed at.
 *
 * A byte order mark is stripped before parsing: Node accepts one, and a manifest
 * `{}` behind a BOM was the second version of this same hole.
 */
function moduleScope(absolute, root) {
  const extension = path.extname(absolute);
  if (extension === '.mjs') return 'module';
  if (extension === '.cjs') return 'commonjs';
  const stopAt = path.resolve(root);
  let directory = path.dirname(absolute);
  for (;;) {
    const manifestPath = path.join(directory, 'package.json');
    if (fs.existsSync(manifestPath)) {
      let manifest;
      try {
        // A nested manifest is fixture or dependency data, not this package's
        // manifest, so the duplicate-key reader is not needed here.
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
      } catch {
        return 'ambiguous';
      }
      const type = manifest?.type;
      if (type === 'module') return 'module';
      if (type === 'commonjs') return 'commonjs';
      return 'ambiguous';
    }
    if (path.resolve(directory) === stopAt) break;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return 'ambiguous';
}

/** A diagnostic line is bounded: it ends up in a terminal and in a CI log. */
const DETAIL_BOUND = 400;

/**
 * The parse child. It reads `{ files }` from stdin and answers one record per
 * file: the static module requests Node's parser found, or the parser's refusal.
 * Keeping it in this file keeps the gate to a single shipped-tooling script; it
 * runs with `--experimental-vm-modules` because `vm.SourceTextModule` is the
 * only parser Node exposes without a dependency.
 */
const PARSE_CHILD = `
import fs from 'node:fs';
import vm from 'node:vm';

const { files } = JSON.parse(fs.readFileSync(0, 'utf8'));
const results = [];
for (const file of files) {
  try {
    const source = fs.readFileSync(file, 'utf8');
    const module = new vm.SourceTextModule(source, { identifier: file });
    results.push({ file, specifiers: [...module.dependencySpecifiers] });
  } catch (error) {
    results.push({
      file,
      error: {
        name: String((error && error.name) || 'Error'),
        message: String((error && error.message) || error).slice(0, 400),
      },
    });
  }
}
process.stdout.write(JSON.stringify({ results }));
`;

function bounded(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > DETAIL_BOUND ? flat.slice(0, DETAIL_BOUND) + '...' : flat;
}

/** `node --check` on one file: null when it parses, a bounded reason otherwise. */
function syntaxProblem(absolute) {
  const result = spawnSync(process.execPath, ['--check', absolute], { encoding: 'utf8', timeout: 120000 });
  if (result.status === 0) return null;
  const text = ((result.stderr || '') + '\n' + (result.stdout || '')).slice(0, 8192);
  const lines = text.split('\n');
  // Node prints the location and the caret before the message; the message is the
  // useful part ("SyntaxError: Unexpected token", "Error: Invalid package config").
  const named = lines.find((line) => /^[A-Za-z]{0,40}Error\b/.test(line));
  const fallback = lines.map((line) => line.trim()).filter(Boolean).slice(0, 3).join(' ');
  return bounded(named || fallback) || 'node --check exited with ' + (result.status ?? result.signal);
}

/**
 * The static module requests of every given file, from Node's parser.
 *
 * Throws when the parser itself cannot run: a gate that cannot parse its input
 * must fail loudly, never report an empty request list as a clean result.
 */
function moduleRequests(files) {
  const result = spawnSync(
    process.execPath,
    ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '-e', PARSE_CHILD],
    {
      input: JSON.stringify({ files }),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 600000,
    },
  );
  if (result.status !== 0) {
    const detail = bounded(result.stderr || result.error?.message || 'no output');
    throw new Error('the module parser could not run (' + (result.status ?? result.signal) + '): ' + detail);
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error('the module parser produced no readable output');
  }
  if (!parsed || !Array.isArray(parsed.results) || parsed.results.length !== files.length) {
    throw new Error('the module parser answered a different file list than it was given');
  }
  return parsed.results;
}

/** A declared entry's relative posix path, as `expectedEntries()` spells it. */
function declaredPath(root, absolute) {
  return path.relative(root, absolute).split(path.sep).join('/');
}

/**
 * Parse every declared JavaScript module and resolve its static relative
 * requests against `root` (default: this repository).
 *
 * Returns the counts the gate reports plus one record per problem, so the caller
 * decides how to print and what the exit code is.
 */
export function checkShippedModules({ root = REPO_ROOT, entries = expectedEntries() } = {}) {
  const declared = new Set(entries);
  const modules = entries.filter((entry) => SCRIPT_EXTENSIONS.has(path.extname(entry)));
  const problems = [];
  let requestsChecked = 0;

  const syntaxChecked = [];
  for (const relative of modules) {
    const absolute = path.join(root, relative);
    if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) {
      problems.push({ file: relative, kind: 'missing', detail: 'the allow-list declares a file that is not in the tree' });
      continue;
    }
    const syntax = syntaxProblem(absolute);
    if (syntax) {
      problems.push({ file: relative, kind: 'syntax', detail: syntax });
      continue;
    }
    syntaxChecked.push({ relative, absolute });
  }

  // One parser pass over everything that already parses, so a request is read
  // from the same bytes Node will read. An explicitly CommonJS file is the one
  // scope that has no ES module requests at all.
  const esm = syntaxChecked
    .map((entry) => ({ ...entry, scope: moduleScope(entry.absolute, root) }))
    .filter((entry) => entry.scope !== 'commonjs');
  if (esm.length > 0) {
    const results = moduleRequests(esm.map((entry) => entry.absolute));
    const byFile = new Map(results.map((record) => [record.file, record]));
    for (const entry of esm) {
      const record = byFile.get(entry.absolute);
      if (!record) {
        problems.push({ file: entry.relative, kind: 'parse', detail: 'the parser answered no request list for this file' });
        continue;
      }
      if (record.error) {
        // An ambiguous `.js` may legitimately be CommonJS; Node falls back to it
        // when module syntax does not parse, so only an explicit module scope
        // makes a parse failure this gate's problem.
        if (entry.scope === 'ambiguous') continue;
        problems.push({
          file: entry.relative,
          kind: 'parse',
          detail: bounded(record.error.name + ': ' + record.error.message),
        });
        continue;
      }
      // A record that names the file but carries no request list would otherwise
      // read as "this module imports nothing", which is exactly the silent pass
      // this gate exists to prevent.
      if (!Array.isArray(record.specifiers)) {
        problems.push({ file: entry.relative, kind: 'parse', detail: 'the parser answered no request list for this module' });
        continue;
      }
      for (const specifier of record.specifiers) {
        if (typeof specifier !== 'string') {
          problems.push({ file: entry.relative, kind: 'parse', detail: 'a module request was not a string' });
          continue;
        }
        if (!specifier.startsWith('./') && !specifier.startsWith('../') && !specifier.startsWith('/')) continue;
        requestsChecked += 1;
        const target = resolveRequest(entry.absolute, specifier);
        if (!target) {
          problems.push({ file: entry.relative, kind: 'import', detail: `'${bounded(specifier)}' does not resolve to a file` });
          continue;
        }
        const shipped = declaredPath(root, target);
        if (!declared.has(shipped)) {
          problems.push({
            file: entry.relative,
            kind: 'unshipped',
            detail: `'${bounded(specifier)}' resolves to ${shipped}, which package.json#files does not ship`,
          });
        }
      }
    }
  }

  if (modules.length === 0) {
    problems.push({ file: 'package.json', kind: 'empty', detail: 'the allow-list declares no JavaScript module to parse' });
  }

  return { declared: entries.length, modules: modules.length, requestsChecked, problems };
}

/**
 * Resolve one module request the way Node does: a file URL relative to the
 * importing file. Returns the absolute file path, or null when the request does
 * not name an existing file. Query and fragment are dropped before the file
 * check, because they do not select a different file on disk.
 */
function resolveRequest(importer, specifier) {
  let url;
  try {
    url = new URL(specifier, pathToFileURL(importer));
  } catch {
    return null;
  }
  if (url.protocol !== 'file:') return null;
  url.search = '';
  url.hash = '';
  let target;
  try {
    target = fileURLToPath(url);
  } catch {
    return null;
  }
  try {
    return fs.statSync(target).isFile() ? target : null;
  } catch {
    return null;
  }
}

function main(argv) {
  const helpers = ['--help', '-h'];
  if (argv.some((arg) => helpers.includes(arg))) {
    process.stdout.write(
      'node scripts/release/verify-syntax.mjs\n\n'
      + 'Parses every JavaScript module in the package.json#files allow-list with\n'
      + '`node --check`, resolves each static relative module request with Node\'s\n'
      + 'parser, and requires the resolved file to be shipped.\n\n'
      + 'Exit codes: 0 clean, 1 a declared module does not parse, does not resolve or\n'
      + 'imports a file the package does not ship, 2 the gate could not run.\n',
    );
    return 0;
  }
  const unknown = argv.filter((arg) => !helpers.includes(arg));
  if (unknown.length > 0) {
    process.stderr.write('unknown argument: ' + bounded(unknown[0]) + '\n');
    return 2;
  }

  let report;
  try {
    report = checkShippedModules();
  } catch (error) {
    process.stderr.write('the syntax gate could not run: ' + bounded(error?.message) + '\n');
    return 2;
  }

  for (const problem of report.problems) {
    process.stderr.write(problem.file + ': ' + problem.kind + ': ' + problem.detail + '\n');
  }
  const summary = report.declared + ' declared entries, ' + report.modules + ' modules parsed, '
    + report.requestsChecked + ' static relative requests resolved';
  if (report.problems.length > 0) {
    process.stderr.write('shipped-file parse gate: FAILED (' + report.problems.length + ' problem(s)) - ' + summary + '\n');
    return 1;
  }
  process.stdout.write('shipped-file parse gate: ok - ' + summary + '\n');
  return 0;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
