#!/usr/bin/env node
/**
 * Ship-time parse gate: every file `package.json#files` declares must parse,
 * and every relative module specifier it contains must resolve to a shipped
 * file.
 *
 * Why this exists: CI's only paths into `lib/` are the unit suite, a doctor run
 * and `pack:check`'s byte digests, and all three walk the import closure of a
 * test or entry point. A shipped module with no importer is therefore never
 * loaded by anything - six governance modules were in exactly that position
 * when this gate was added - so a syntax error or a renamed relative import in
 * one of them reached the tarball with every check still green.
 *
 * What it does not do: bare specifiers (`zod`, `js-yaml`, host packages) are
 * not resolved, because whether a bare specifier resolves depends on the
 * installed tree, not on this repository. Paths assembled at runtime are
 * equally out of reach.
 *
 * The allow-list is read through `expectedEntries()`, the same function
 * `pack:check`, `release:pack` and the pin checks use, so "what ships" has one
 * definition.
 *
 * Exit codes: 0 every declared module parses and resolves, 1 a problem was
 * found, 2 the gate could not run (bad invocation).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { REPO_ROOT, expectedEntries } from './release-lib.mjs';

const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

/** A diagnostic line is bounded: it ends up in a terminal and in a CI log. */
const DETAIL_BOUND = 400;

/**
 * Tokens after which a `/` begins a regular expression rather than a division.
 * Anything else (an identifier, a number, `)`, `]`, a string) ends a value, so
 * `/` there is division.
 */
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'case', 'do', 'else', 'yield', 'await', 'throw',
]);
const REGEX_PUNCTUATION = new Set([
  '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^',
]);

const isIdentifierStart = (char) => /[A-Za-z_$\u0080-\uffff]/.test(char);
const isIdentifierPart = (char) => /[A-Za-z0-9_$\u0080-\uffff]/.test(char);

/**
 * Every module specifier written as a string literal in `source`, in source
 * order: `import x from 'spec'`, `export ... from 'spec'`, `import 'spec'` and
 * `import('spec')`.
 *
 * One forward scan over the source. It skips line and block comments, string
 * and template literals (including `${...}` substitutions, which it follows as
 * code) and regex literals, and it records a literal only when the immediately
 * preceding significant token is `from`, `import`, or `(` right after
 * `import`. A property that happens to be named `from` therefore cannot be
 * mistaken for one: the token before its literal is `:`.
 *
 * Regex detection uses the previous token, so a mis-read can only hide
 * specifiers, never invent a path. That asymmetry is deliberate: the gate
 * reports how many specifiers it resolved, so a scan that silently stopped
 * finding them is visible instead of looking like a pass.
 */
export function moduleSpecifiers(source) {
  const specifiers = [];
  const length = source.length;
  // Frames for the template literals we are inside: `template` is raw text,
  // `code` is the inside of a `${...}` substitution. An empty stack is
  // ordinary top-level code.
  const frames = [];
  let index = 0;
  let previous = '';
  let previous2 = '';

  const advance = (token) => {
    previous2 = previous;
    previous = token;
  };

  const readQuoted = (quote) => {
    let cursor = index + 1;
    let value = '';
    while (cursor < length) {
      const char = source[cursor];
      if (char === '\\') {
        value += source.slice(cursor, cursor + 2);
        cursor += 2;
        continue;
      }
      if (char === quote) return { value, end: cursor + 1 };
      value += char;
      cursor += 1;
    }
    // An unterminated literal is a syntax error; `node --check` reports it, and
    // there is nothing left to scan here.
    return { value, end: length };
  };

  while (index < length) {
    const frame = frames.length ? frames[frames.length - 1] : null;

    if (frame && frame.kind === 'template') {
      const char = source[index];
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === '`') {
        frames.pop();
        index += 1;
        advance('`');
        continue;
      }
      if (char === '$' && source[index + 1] === '{') {
        frames.push({ kind: 'code', braces: 0 });
        index += 2;
        advance('${');
        continue;
      }
      index += 1;
      continue;
    }

    const char = source[index];

    // Whitespace separates tokens and is never a token itself: `import x from
    // './y.js'` must see `from` as the token before the literal.
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\f' || char === '\v') {
      index += 1;
      continue;
    }

    // comments
    if (char === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index + 2);
      index = end === -1 ? length : end + 1;
      continue;
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? length : end + 2;
      continue;
    }
    // regex literal
    if (char === '/' && (previous === '' || REGEX_PRECEDING(previous))) {
      let cursor = index + 1;
      let inClass = false;
      while (cursor < length) {
        const next = source[cursor];
        if (next === '\\') {
          cursor += 2;
          continue;
        }
        if (next === '[') inClass = true;
        else if (next === ']') inClass = false;
        else if (next === '/' && !inClass) {
          cursor += 1;
          break;
        } else if (next === '\n') break;
        cursor += 1;
      }
      index = cursor;
      advance(')');
      continue;
    }

    if (char === '"' || char === "'") {
      const quoted = readQuoted(char);
      if (previous === 'from' || previous === 'import' || (previous === '(' && previous2 === 'import')) {
        specifiers.push(quoted.value);
      }
      index = quoted.end;
      advance("'");
      continue;
    }

    if (char === '`') {
      frames.push({ kind: 'template' });
      index += 1;
      advance('`');
      continue;
    }

    if (isIdentifierStart(char)) {
      let cursor = index + 1;
      while (cursor < length && isIdentifierPart(source[cursor])) cursor += 1;
      advance(source.slice(index, cursor));
      index = cursor;
      continue;
    }

    if (frame && frame.kind === 'code') {
      if (char === '{') frame.braces += 1;
      else if (char === '}') {
        if (frame.braces === 0) {
          frames.pop();
          index += 1;
          advance('}');
          continue;
        }
        frame.braces -= 1;
      }
    }

    // Every other significant character is its own token.
    advance(char);
    index += 1;
  }

  return specifiers;

  function REGEX_PRECEDING(token) {
    return REGEX_KEYWORDS.has(token) || REGEX_PUNCTUATION.has(token);
  }
}

function bounded(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > DETAIL_BOUND ? flat.slice(0, DETAIL_BOUND) + '...' : flat;
}

/** `node --check` on one file: null when it parses, a bounded reason otherwise. */
function syntaxProblem(absolute) {
  const result = spawnSync(process.execPath, ['--check', absolute], { encoding: 'utf8', timeout: 120000 });
  if (result.status === 0) return null;
  const text = (result.stderr || '') + ' ' + (result.stdout || '');
  const first = text.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 3).join(' ');
  return bounded(first) || 'node --check exited with ' + (result.status ?? result.signal);
}

/**
 * Parse every declared JavaScript module and resolve its relative specifiers
 * against `root` (default: this repository).
 *
 * Returns the counts the gate reports plus one record per problem, so the
 * caller decides how to print and what the exit code is.
 */
export function checkShippedModules({ root = REPO_ROOT, entries = expectedEntries() } = {}) {
  const modules = entries.filter((entry) => SCRIPT_EXTENSIONS.has(path.extname(entry)));
  const problems = [];
  let specifiersChecked = 0;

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
    let source;
    try {
      source = fs.readFileSync(absolute, 'utf8');
    } catch (error) {
      problems.push({ file: relative, kind: 'unreadable', detail: bounded(error?.code || 'read failed') });
      continue;
    }
    for (const specifier of moduleSpecifiers(source)) {
      if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
      // Node does not decode escapes in a module specifier; a relative path
      // written with one is not one this gate can resolve.
      if (specifier.includes('\\')) continue;
      specifiersChecked += 1;
      const target = path.resolve(path.dirname(absolute), specifier);
      let ok = false;
      try {
        ok = fs.statSync(target).isFile();
      } catch {
        ok = false;
      }
      if (!ok) {
        problems.push({ file: relative, kind: 'import', detail: `'${specifier}' does not resolve to a file` });
      }
    }
  }

  if (modules.length === 0) {
    problems.push({ file: 'package.json', kind: 'empty', detail: 'the allow-list declares no JavaScript module to parse' });
  }

  return { declared: entries.length, modules: modules.length, specifiersChecked, problems };
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(
      'node scripts/release/verify-syntax.mjs\n\n'
      + 'Parses every JavaScript module in the package.json#files allow-list with\n'
      + '`node --check` and resolves each relative module specifier it contains.\n\n'
      + 'Exit codes: 0 clean, 1 a declared module does not parse or does not resolve,\n'
      + '2 the gate could not run.\n',
    );
    return 0;
  }
  const unknown = argv.filter((arg) => arg !== '--help' && arg !== '-h');
  if (unknown.length > 0) {
    process.stderr.write('unknown argument: ' + bounded(unknown[0]) + '\n');
    return 2;
  }

  let report;
  try {
    report = checkShippedModules();
  } catch (error) {
    process.stderr.write('the syntax gate could not read the allow-list: ' + bounded(error?.message) + '\n');
    return 2;
  }

  for (const problem of report.problems) {
    process.stderr.write(problem.file + ': ' + problem.kind + ': ' + problem.detail + '\n');
  }
  const summary = report.declared + ' declared entries, ' + report.modules + ' modules parsed, '
    + report.specifiersChecked + ' relative imports resolved';
  if (report.problems.length > 0) {
    process.stderr.write('shipped-file parse gate: FAILED (' + report.problems.length + ' problem(s)) - ' + summary + '\n');
    return 1;
  }
  process.stdout.write('shipped-file parse gate: ok - ' + summary + '\n');
  return 0;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) process.exit(main(process.argv.slice(2)));
