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
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROBE = path.join(HERE, 'probes', 'web-turn-probe.mjs');
const PINNED_HOST = '0.2.2-rc.5';
const PROVIDER = 'deepseek-official';
const MODEL = 'deepseek-flash';
// Basenames that mean another build or maintenance job is competing for the
// machine. Only the executable name is read (`comm`), never a full command
// line, so no other process's arguments are inspected.
const NOISY = new Set(['du', 'pnpm', 'brew', 'install', 'node-gyp', 'make', 'cc', 'ld', 'codesign', 'rsync', 'xcodebuild']);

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
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
if (options.help || !options.runtime || !options.home) {
  process.stdout.write('node scripts/benchmarks/r16-web-turn.mjs --runtime <dir> --home <DSH_HOME> [--rounds 8] [--turns-per-boot 5] [--load-limit 2.5] [--attempts 4] [--turn-shape full] [--variants evolution,host-only] [--out file] [--jsonl file] [--keep]\n');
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
// disturb a live install.
const formalHome = path.join(os.homedir(), '.dsh');
if (options.home === formalHome || options.home.startsWith(`${formalHome}${path.sep}`)) {
  throw new Error(`refusing the formal DSH_HOME (${formalHome}); pass an isolated home`);
}

const cli = path.join(options.runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
if (!fs.existsSync(cli)) throw new Error(`${options.runtime} does not contain @deepseek-ai/dsh/lib/bin.js`);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const hostVersion = readJson(path.join(options.runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')).version;
if (hostVersion !== PINNED_HOST) throw new Error(`host ${hostVersion} is not the pinned ${PINNED_HOST}; a second host needs its own baseline, never a mixed one`);
const bundleVersion = readJson(path.join(options.home, 'profiles', 'web', 'node_modules', 'dsh-evolution', 'package.json')).version;
const baseManifest = readJson(path.join(options.home, 'profiles', 'web', 'package.json'));
if (!(baseManifest.dsh?.profile?.bundles || []).includes('dsh-evolution')) {
  throw new Error('the given home does not select dsh-evolution in its web profile');
}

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
for (const variant of variants) fs.cpSync(options.home, variant.copy, { recursive: true, verbatimSymlinks: true });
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
      for (const sample of samples) records.push({ round, boot: sequence, ...sample });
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

process.stdout.write(`${JSON.stringify({ summary }, null, 2)}\n`);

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

if (options.jsonl) {
  fs.mkdirSync(path.dirname(options.jsonl), { recursive: true });
  fs.writeFileSync(options.jsonl, `${records.map((row) => JSON.stringify(row)).join('\n')}\n`);
}
if (options.out) {
  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  fs.writeFileSync(options.out, `${JSON.stringify({ ...summary, boots: boots.map(({ stderr, ...rest }) => rest) }, null, 2)}\n`);
}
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
