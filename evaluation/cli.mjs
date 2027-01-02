#!/usr/bin/env node
/**
 * Explicit operator CLI for real workload evaluation shipped inside the
 * release tarball (`dsh-evolution-evaluate`). It is not a host plugin: it is
 * never loaded by Cordis, never registers a host tool, and only runs when an
 * operator invokes it (no automatic run, no scheduler, no daemon).
 *
 * Subcommands:
 *   scenarios   list the packaged representative scenarios (model-free)
 *   prepare     write a fresh isolated workspace (model-free)
 *   check       verify a workspace and path/home rules (model-free)
 *   validate    verify an artifact with the shared binding + kernel (model-free)
 *   run         explicit one-shot real paired run: one pilot isolation preflight
 *               plus 2×runs paired sessions through the local model bridge
 *
 * Every invocation first verifies `evaluation/manifest.json` against the
 * installed package version and per-file digests; missing, tampered, extra or
 * version-drifted files fail closed with a non-zero exit.
 */
import crypto from 'node:crypto';
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyEvaluationManifest } from './manifest.mjs';
import { listScenarios } from './scenarios.mjs';
import { checkWorkspace, prepareWorkspace } from './prepare.mjs';
import { validateTaskEvidenceArtifact } from './verify.mjs';

const USAGE = `dsh-evolution-evaluate <command> [options]

Commands:
  scenarios
      List packaged representative scenarios and digests (model-free).
  prepare --scenario <line|capped|repair-line> --work <dir> [--task-id <id>] [--runs 3-5]
      Generate fresh random sentinels and a protocol-valid workspace (model-free).
  check --workspace <dir> [--home <isolated-home>] [--channel-home <dir>] [--out <file>]
      Verify task/plan/candidate binding, scenario digest and path/home rules (model-free).
  validate --workspace <dir> --artifact <file> [--binary <desktop-binary>]
      Verify an artifact with the shared Desktop binding rules and kernel gates (model-free).
  run --workspace <dir> --home <isolated-home> (--channel-home <dsh-home>|--out <file>)
      [--replace] [--binary <desktop-binary>] [--cli <dsh-cli>] [--runs 3-5]
      [--model <model>] [--concurrency 1-5] [--serial]
      Explicit one-shot real paired evaluation: one pilot isolation preflight plus
      2×runs real paired sessions. It never runs automatically. Existing complete
      evidence is refused unless --replace is explicit.
`;

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parseOptions(argv, { values = [], flags = [], positional = 0 } = {}) {
  const options = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (flags.includes(arg)) {
      options[arg.slice(2)] = true;
      continue;
    }
    if (values.includes(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new CliError(`${arg} needs a value`, 2);
      options[arg.slice(2)] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--')) throw new CliError(`unknown option: ${arg}`, 2);
    if (options._.length >= positional) throw new CliError(`unexpected argument: ${arg}`, 2);
    options._.push(arg);
  }
  return options;
}

function assertManifest() {
  const result = verifyEvaluationManifest();
  if (!result.ok) {
    throw new CliError(`evaluation manifest verification failed: ${result.problems.join('; ').slice(0, 600)}`);
  }
  return result.manifest;
}

async function loadProducer() {
  return import('./producer.mjs');
}

function defaultTaskId() {
  return `desktop-task-eval-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function parseRuns(value, fallback) {
  if (value === undefined) return fallback;
  if (!/^[3-5]$/.test(value)) throw new CliError('--runs must be 3 through 5', 2);
  return Number(value);
}

async function checkPathSafety({ home, channelHome, outFile, taskId }) {
  if (channelHome !== undefined && outFile !== undefined) {
    throw new CliError('--channel-home and --out are two different artifact authorities; use only one');
  }
  const producer = await loadProducer();
  let verifiedHome = null;
  if (home !== undefined) {
    verifiedHome = producer.assertIsolatedHome(home);
  }
  if (outFile !== undefined) {
    if (verifiedHome === null) throw new CliError('--out requires an isolated --home so containment can be verified');
    const target = await producer.resolveArtifactTarget({ home: verifiedHome, taskId, outFile });
    if (target.channel !== null) throw new CliError('--out must stay inside the isolated home');
    return { home: verifiedHome, target };
  }
  if (channelHome !== undefined) {
    if (typeof channelHome !== 'string' || !path.isAbsolute(channelHome)) {
      throw new CliError('--channel-home must be an absolute existing directory');
    }
    if (verifiedHome === null) {
      const root = await fs.realpath(channelHome).catch(() => null);
      const stat = root === null ? null : await fs.stat(root).catch(() => null);
      if (root === null || stat === null || stat.isDirectory() !== true || root !== path.resolve(channelHome)) {
        throw new CliError('--channel-home must be an existing canonical directory');
      }
      return { home: null, target: { taskId, channel: root, outFile: path.join(root, 'storages', 'evolution', 'desktop-tasks', 'task-evidence', `${taskId}.json`) } };
    }
    const target = await producer.resolveArtifactTarget({ home: verifiedHome, taskId, channelHome });
    return { home: verifiedHome, target };
  }
  return { home: verifiedHome, target: null };
}

async function commandScenarios() {
  return {
    output: { ok: true, modelCalls: 0, scenarios: listScenarios() },
    code: 0,
  };
}

async function commandPrepare(options) {
  const scenarioId = options.scenario;
  if (typeof scenarioId !== 'string' || scenarioId === '') throw new CliError('prepare requires --scenario <line|capped|repair-line>', 2);
  if (typeof options.work !== 'string' || options.work === '') throw new CliError('prepare requires --work <dir>', 2);
  const taskId = options['task-id'] ?? defaultTaskId();
  const runs = parseRuns(options.runs, 3);
  const report = await prepareWorkspace({ scenarioId, taskId, runs, work: options.work });
  return { output: report, code: 0 };
}

async function commandCheck(options) {
  if (typeof options.workspace !== 'string' || options.workspace === '') throw new CliError('check requires --workspace <dir>', 2);
  const verified = await checkWorkspace({ workspace: options.workspace });
  const safety = await checkPathSafety({
    home: options.home,
    channelHome: options['channel-home'],
    outFile: options.out,
    taskId: verified.binding.taskId,
  });
  if (safety.target?.channel !== null && safety.target?.channel !== undefined) {
    // Confirm the channel directory is still a real directory at the end of
    // validation, not a path swapped after resolution.
    const stat = await fs.lstat(safety.target.channel).catch(() => null);
    if (stat === null || stat.isDirectory() !== true || stat.isSymbolicLink()) {
      throw new CliError('the channel home must be an existing real directory');
    }
  }
  return {
    output: {
      ok: true,
      modelCalls: 0,
      workspace: verified.workspace,
      scenario: {
        id: verified.scenario.id,
        digest: verified.scenario.digest,
        lossKind: verified.scenario.lossKind,
        taskMode: verified.scenario.taskMode,
        ...(verified.scenario.maxToolText === null ? {} : { maxToolText: verified.scenario.maxToolText }),
      },
      binding: {
        ok: true,
        scenarioId: verified.binding.scenarioId,
        scenarioDigest: verified.binding.scenarioDigest,
        taskId: verified.binding.taskId,
        runs: verified.binding.runs,
        taskSha256: verified.binding.taskSha256,
        planSha256: verified.binding.planSha256,
        candidateHostSha256: verified.binding.candidateHostSha256,
        ...(verified.binding.maxToolText === undefined ? {} : { maxToolText: verified.binding.maxToolText }),
      },
      ...(safety.home === null ? {} : { home: safety.home }),
      ...(safety.target?.channel ? { channelHome: safety.target.channel } : {}),
      ...(safety.target?.channel === null && safety.target?.outFile ? { outFile: safety.target.outFile } : {}),
    },
    code: 0,
  };
}

async function commandValidate(options) {
  if (typeof options.workspace !== 'string' || options.workspace === '') throw new CliError('validate requires --workspace <dir>', 2);
  if (typeof options.artifact !== 'string' || options.artifact === '') throw new CliError('validate requires --artifact <file>', 2);
  const report = await validateTaskEvidenceArtifact({
    workspace: options.workspace,
    artifactFile: options.artifact,
    binary: options.binary,
  });
  return { output: report, code: 0 };
}

async function existingCompleteArtifact(file) {
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    return value !== null && typeof value === 'object' && !Array.isArray(value) && value.complete === true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    return false;
  }
}

async function commandRun(options) {
  if (typeof options.workspace !== 'string' || options.workspace === '') throw new CliError('run requires --workspace <dir>', 2);
  if (typeof options.home !== 'string' || options.home === '') throw new CliError('run requires an isolated --home <dir>', 2);
  if (options['channel-home'] === undefined && options.out === undefined) {
    throw new CliError('run requires either --channel-home <dsh-home> or --out <artifact.json>', 2);
  }
  if (options['channel-home'] !== undefined && options.out !== undefined) {
    throw new CliError('--channel-home and --out are mutually exclusive', 2);
  }
  const verified = await checkWorkspace({ workspace: options.workspace });
  if (options.runs !== undefined && parseRuns(options.runs, verified.binding.runs) !== verified.binding.runs) {
    throw new CliError(`--runs must match the prepared workspace run count ${verified.binding.runs}`, 2);
  }
  const safety = await checkPathSafety({
    home: options.home,
    channelHome: options['channel-home'],
    outFile: options.out,
    taskId: verified.binding.taskId,
  });
  if (safety.target === null) throw new CliError('run requires an artifact target', 2);
  const replace = options.replace === true;
  // Refuse an existing complete artifact before the producer reads a binary,
  // runs the pilot isolation preflight, or spends a model call.
  if (!replace && await existingCompleteArtifact(safety.target.outFile)) {
    throw new CliError('refusing to overwrite an existing complete task evidence artifact; pass --replace to run again');
  }
  const producer = await loadProducer();
  // The workspace was verified by checkWorkspace; re-check it is still the same
  // real, canonical directory before the preflight or any model call runs. The
  // run uses it as the ACP session cwd without writing to it.
  const sessionCwd = await producer.resolveSessionCwd(verified.workspace);
  // Re-verify the same resolved target/complete guard inside the producer so a
  // re-pointed path during the run cannot bypass it.
  let concurrency;
  if (options.concurrency !== undefined) {
    if (!/^[1-9]$/.test(options.concurrency)) throw new CliError('--concurrency must be 1 through 5', 2);
    concurrency = Number(options.concurrency);
  }
  const scenario = verified.scenario;
  const result = await producer.produceTaskBenefit({
    home: safety.home,
    sessionCwd,
    taskId: verified.binding.taskId,
    task: verified.task,
    candidateHost: verified.candidateHost,
    improvement: verified.plan.proposal.improvement ?? 'context-policy',
    runs: verified.binding.runs,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.binary === undefined ? {} : { binary: options.binary }),
    ...(options.cli === undefined ? {} : { cli: options.cli }),
    ...(verified.binding.maxToolText === undefined ? {} : { maxToolText: verified.binding.maxToolText }),
    ...(scenario.maxToolText === null ? {} : { maxToolText: scenario.maxToolText }),
    artifactTarget: safety.target,
    refuseComplete: !replace,
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(options.serial === true ? { serial: true } : {}),
    log: (line) => process.stderr.write(`[evaluate] ${line}\n`),
  });
  return {
    output: {
      ok: result.ok,
      workspace: verified.workspace,
      sessionCwd: result.report.sessionCwd,
      modelCalls: result.report.modelCalls,
      usage: result.report.usage,
      artifactFile: result.artifactFile,
      artifact: { complete: result.artifact.complete === true, taskId: result.artifact.taskId },
      report: result.report,
    },
    code: result.ok === true ? 0 : 1,
  };
}

async function runCli(argv) {
  try {
    // Every CLI launch verifies the shipped manifest before doing any work.
    assertManifest();
    if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) {
      process.stdout.write(USAGE);
      return argv.length === 0 ? 2 : 0;
    }
    const [command, ...rest] = argv;
    if (command === 'scenarios') {
      parseOptions(rest);
      const result = await commandScenarios();
      process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`);
      return result.code;
    }
    if (command === 'prepare') {
      const options = parseOptions(rest, { values: ['--scenario', '--work', '--task-id', '--runs'] });
      const result = await commandPrepare(options);
      process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`);
      return result.code;
    }
    if (command === 'check') {
      const options = parseOptions(rest, {
        values: ['--workspace', '--home', '--channel-home', '--out', '--binary', '--cli'],
      });
      const result = await commandCheck(options);
      process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`);
      return result.code;
    }
    if (command === 'validate') {
      const options = parseOptions(rest, { values: ['--workspace', '--artifact', '--binary'] });
      const result = await commandValidate(options);
      process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`);
      return result.code;
    }
    if (command === 'run') {
      const options = parseOptions(rest, {
        values: ['--workspace', '--home', '--channel-home', '--out', '--binary', '--cli', '--runs', '--model', '--concurrency'],
        flags: ['--replace', '--serial'],
      });
      const result = await commandRun(options);
      process.stdout.write(`${JSON.stringify(result.output, null, 2)}\n`);
      return result.code;
    }
    throw new CliError(`unknown command: ${String(command).slice(0, 80)}`, 2);
  } catch (error) {
    const message = String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 600);
    process.stderr.write(`dsh-evolution-evaluate: ${message}\n`);
    return error instanceof CliError ? error.exitCode : 1;
  }
}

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
  process.exit(await runCli(process.argv.slice(2)));
}

export { runCli };
