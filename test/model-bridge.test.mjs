// The real-model transport is what makes "did the model choose the capability?"
// measurable, so its failure behavior has to be honest: a reply that is not a
// decision is a failed turn, never an empty stop. These tests drive the bridge
// over HTTP with a stub runner; no model is called.
import test from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs/promises';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildDecisionPrompt, parseDecision, runOpencodeTurn, startModelBridge, usageTotals } from '../scripts/acceptance/model-bridge.mjs';
import { pilotTransportRetryable } from '../scripts/acceptance/task-benefit.mjs';

const REQUEST = {
  system: 'You are a coding agent.',
  tools: [{ name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: { file_path: { type: 'string', description: 'Path.' } }, required: ['file_path'] } }],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Read the config.' }] }],
};

async function post(bridge, body = REQUEST) {
  const response = await fetch(`${bridge.baseURL}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, text };
}

test('parseDecision returns the first balanced object and never guesses', () => {
  assert.deepEqual(parseDecision('{"tool":"read","arguments":{"file_path":"a}b"}}'), {
    ok: true, value: { tool: 'read', arguments: { file_path: 'a}b' } },
  });
  assert.equal(parseDecision('The sentinel is end-of-config.').ok, false);
  assert.equal(parseDecision('sure: {"tool":"read"').ok, false);
  assert.equal(parseDecision('not json at all').reason, 'reply-has-no-object');
});

test('the prompt carries the live tools and the task but names no tool or argument', () => {
  const prompt = buildDecisionPrompt(REQUEST);
  assert.match(prompt, /- read: Read a file\./);
  assert.match(prompt, /Read the config\./);
  assert.match(prompt, /Reply with exactly one JSON object/);
});

test('an unparseable reply is a failed turn with an error status', async (t) => {
  const bridge = await startModelBridge({ runner: async () => ({ ok: true, text: 'I think you should read the file.', usage: { input: 5, output: 7 }, wallMs: 3 }) });
  t.after(() => bridge.close());
  const result = await post(bridge);
  assert.equal(result.status, 502);
  assert.match(result.text, /reply-has-no-object/);
  assert.equal(bridge.turns.length, 1);
  assert.equal(bridge.turns[0].ok, false);
  assert.equal(bridge.turns[0].reason, 'reply-has-no-object');
});

test('a decision with an unusable shape is a failed turn, not an empty stop', async (t) => {
  const bridge = await startModelBridge({ runner: async () => ({ ok: true, text: '{"tool":"read","arguments":"nope"}', usage: null, wallMs: 3 }) });
  t.after(() => bridge.close());
  const result = await post(bridge);
  assert.equal(result.status, 502);
  assert.match(result.text, /decision-shape-invalid/);
  assert.equal(bridge.turns[0].ok, false);
});

test('a model process failure is reported instead of an empty answer', async (t) => {
  const bridge = await startModelBridge({ runner: async () => ({ ok: false, reason: 'model-process-failed', wallMs: 9 }) });
  t.after(() => bridge.close());
  const result = await post(bridge);
  assert.equal(result.status, 502);
  assert.match(result.text, /model-process-failed/);
  assert.equal(bridge.turns[0].ok, false);
});

test('a malformed reply is retried once and the retry cost is counted', async (t) => {
  let calls = 0;
  const runner = async () => {
    calls += 1;
    return calls === 1
      ? { ok: true, text: 'I cannot decide.', usage: { input: 9, output: 3, cache: { read: 1 } }, wallMs: 4 }
      : { ok: true, text: '{"tool":"read","arguments":{"file_path":"retry.json"}}', usage: { input: 7, output: 2, cache: { read: 5 } }, wallMs: 6 };
  };
  const bridge = await startModelBridge({ runner });
  t.after(() => bridge.close());
  const result = await post(bridge);
  assert.equal(result.status, 200);
  assert.equal(calls, 2);
  assert.equal(bridge.turns.length, 1);
  assert.equal(bridge.turns[0].ok, true);
  assert.equal(bridge.turns[0].retries, 1);
  assert.deepEqual(usageTotals(bridge.turns), { inputTokens: 16, outputTokens: 5, cacheReadTokens: 6, turns: 1, unknownTurns: 0 });
});

test('an own-tool turn is not retried into a clean decision', async (t) => {
  let calls = 0;
  const bridge = await startModelBridge({
    runner: async () => {
      calls += 1;
      return calls === 1
        ? { ok: true, text: '{"tool":"read","arguments":{}}', ownToolCalls: 1, usage: { input: 3, output: 1 }, wallMs: 2 }
        : { ok: true, text: '{"tool":"read","arguments":{}}', usage: { input: 3, output: 1 }, wallMs: 2 };
    },
  });
  t.after(() => bridge.close());
  const result = await post(bridge);
  assert.equal(result.status, 502);
  assert.match(result.text, /pilot-used-own-tools/);
  assert.equal(calls, 1);
  assert.equal(bridge.turns[0].retries, 0);
});

test('a non-zero exit after partial text is a process failure, not a parseable reply', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-fake-opencode-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'opencode'),
    '#!/bin/sh\nprintf \'%s\\n\' \'{"type":"text","part":{"text":"{\\"tool\\":\\"read\\"}"}}\'\nexit 1\n',
    { mode: 0o755 });
  const result = await runOpencodeTurn('prompt', {
    model: 'test/model',
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? '') },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'model-process-failed');
  assert.equal(result.code, 1);
});

test('a truncated tool event is not retryable transport', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-truncated-opencode-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'opencode'),
    '#!/bin/sh\n'
    + 'printf \'%s\\n\' \'{"type":"tool_use","part":{"tool":"bash"}}\'\n'
    + 'printf \'%s\' \'{"type":"tool_use","part":{"tool":"rea\'\n'
    + 'exit 1\n',
    { mode: 0o755 });
  const result = await runOpencodeTurn('prompt', {
    model: 'test/model',
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? '') },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'pilot-transport-incomplete');
  // The parseable own-tool event before the truncation is still reported.
  assert.equal(result.ownToolCalls, 1);
  assert.equal(pilotTransportRetryable([result]), false, 'a truncated event must not be retried as transport');
});

test('every provider step in one run contributes to the turn bill', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-usage-opencode-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const argsFile = path.join(dir, 'args.txt');
  await fs.writeFile(path.join(dir, 'opencode'),
    '#!/bin/sh\n'
    + `printf '%s\\n' "$@" > '${argsFile}'\n`
    + 'printf \'%s\\n\' \'{"type":"step_finish","part":{"tokens":{"input":10,"output":2,"cache":{"read":3}}}}\'\n'
    + 'printf \'%s\\n\' \'{"type":"text","part":{"text":"{\\"tool\\":\\"read\\",\\"arguments\\":{}}"}}\'\n'
    + 'printf \'%s\\n\' \'{"type":"step_finish","part":{"tokens":{"input":4,"output":1,"cache":{"read":5}}}}\'\n',
    { mode: 0o755 });
  const result = await runOpencodeTurn('prompt', {
    model: 'test/model',
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? '') },
  });
  assert.equal(result.ok, true);
  // The last step alone would have reported 4 input / 1 output / 5 cache.
  assert.deepEqual(result.usage, { input: 14, output: 3, cache: { read: 8 } });
  // The pilot is always started on the agent whose project permissions the
  // bridge overrides, not a host default that might allow its own tools, and on
  // a private server so a shared service's project/config cache cannot decide
  // whether the deny ruleset applies.
  const args = (await fs.readFile(argsFile, 'utf8')).split('\n');
  assert.deepEqual(args.slice(0, 8), ['--standalone', 'run', '--format', 'json', '--agent', 'build', '--model', 'test/model']);
});

test('an incomplete step bill makes the turn spend unknown instead of smaller', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-usage-unknown-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'opencode'),
    '#!/bin/sh\n'
    + 'printf \'%s\\n\' \'{"type":"step_finish","part":{"tokens":{"input":10,"output":2}}}\'\n'
    + 'printf \'%s\\n\' \'{"type":"step_finish","part":{}}\'\n'
    + 'printf \'%s\\n\' \'{"type":"step_finish","part":{"tokens":{"input":4,"output":1}}}\'\n',
    { mode: 0o755 });
  const result = await runOpencodeTurn('prompt', {
    model: 'test/model',
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? '') },
  });
  assert.equal(result.ok, true);
  assert.equal(result.usage, null);
});

test('pilot tool isolation denies every action in the build agent config', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-isolation-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let runnerEnv = null;
  const bridge = await startModelBridge({
    cwd: dir,
    isolatePilotTools: true,
    runner: async (prompt, options) => {
      runnerEnv = options?.env ?? null;
      return { ok: true, text: '{"tool":"read","arguments":{}}', usage: { input: 1, output: 1 }, wallMs: 1 };
    },
  });
  t.after(() => bridge.close());
  const config = JSON.parse(await fs.readFile(path.join(dir, 'opencode.json'), 'utf8'));
  const permissions = config.agents.build.permissions;
  assert.deepEqual(permissions[0], { action: '*', resource: '*', effect: 'deny' });
  // The wildcard is not sufficient on its own (v2 resolves some actions outside
  // it), so every capability action stays explicitly denied.
  for (const action of ['read', 'edit', 'bash', 'shell', 'task', 'skill']) {
    assert.ok(permissions.some((rule) => rule.action === action && rule.resource === '*' && rule.effect === 'deny'), `missing deny for ${action}`);
  }
  assert.equal(config.agents.build.description.includes('decision transport'), true);
  // The project file alone is not reliably read outside a repository, so the
  // same ruleset is also merged into the pilot process environment.
  await post(bridge);
  assert.ok(runnerEnv && typeof runnerEnv.OPENCODE_CONFIG_CONTENT === 'string', 'the runner env must carry the isolation layer');
  const contentRules = JSON.parse(runnerEnv.OPENCODE_CONFIG_CONTENT).agents.build.permissions;
  assert.deepEqual(contentRules, permissions);
  assert.equal(bridge.turns.length, 1);
});

test('a process failure that used an own tool is reported as a bypass', async (t) => {
  let calls = 0;
  const bridge = await startModelBridge({
    runner: async () => {
      calls += 1;
      return { ok: false, reason: 'model-process-failed', ownToolCalls: 1, wallMs: 2 };
    },
  });
  t.after(() => bridge.close());
  const result = await post(bridge);
  assert.equal(result.status, 502);
  assert.match(result.text, /pilot-used-own-tools/);
  assert.equal(calls, 1);
  assert.equal(bridge.turns[0].reason, 'pilot-used-own-tools');
});

test('an instruction-only skill call is retried once with a no-tool instruction', async (t) => {
  let calls = 0;
  const prompts = [];
  const bridge = await startModelBridge({
    runner: async (prompt) => {
      calls += 1;
      prompts.push(prompt);
      if (calls === 1) {
        return { ok: true, ownToolCalls: 1, ownToolNames: ['skill'], text: '{"stop":true,"message":"first"}', usage: { input: 1, output: 1 }, wallMs: 1 };
      }
      return { ok: true, ownToolCalls: 0, ownToolNames: [], text: '{"stop":true,"message":"second"}', usage: { input: 1, output: 1 }, wallMs: 1 };
    },
  });
  t.after(() => bridge.close());
  const result = await post(bridge);
  assert.equal(result.status, 200);
  assert.equal(calls, 2);
  assert.match(prompts[1], /including skill/);
  assert.equal(bridge.turns.length, 1);
  assert.equal(bridge.turns[0].ok, true);
  assert.equal(bridge.turns[0].retries, 1);
  assert.deepEqual(bridge.turns[0].decision, { stop: true });
});

test('a capability own-tool call is fatal and never retried', async (t) => {
  let calls = 0;
  const bridge = await startModelBridge({
    runner: async () => {
      calls += 1;
      return { ok: true, ownToolCalls: 1, ownToolNames: ['read'], text: '{"stop":true,"message":"fixture value"}', usage: { input: 1, output: 1 }, wallMs: 1 };
    },
  });
  t.after(() => bridge.close());
  const result = await post(bridge);
  assert.equal(result.status, 502);
  assert.equal(calls, 1);
  assert.equal(bridge.turns[0].ok, false);
  assert.equal(bridge.turns[0].reason, 'pilot-used-own-tools');
  assert.deepEqual(bridge.turns[0].ownToolNames, ['read']);
});

test('a non-zero exit after an own tool call keeps the bypass evidence', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-own-tool-exit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'opencode'),
    '#!/bin/sh\n'
    + 'printf \'%s\\n\' \'{"type":"tool","part":{"tool":"read"}}\'\n'
    + 'exit 1\n',
    { mode: 0o755 });
  const result = await runOpencodeTurn('prompt', {
    model: 'test/model',
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? '') },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'model-process-failed');
  assert.equal(result.ownToolCalls, 1);
});

test('a permission-denied own tool attempt is not an execution', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-own-tool-denied-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'opencode'),
    '#!/bin/sh\n'
    + 'printf \'%s\\n\' \'{"type":"tool_use","part":{"tool":"skill","state":{"status":"error","error":"Permission denied: skill"}}}\'\n'
    + 'printf \'%s\\n\' \'{"type":"text","part":{"text":"{\\"tool\\":\\"read\\",\\"arguments\\":{}}"}}\'\n',
    { mode: 0o755 });
  const result = await runOpencodeTurn('prompt', {
    model: 'test/model',
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? '') },
  });
  assert.equal(result.ok, true);
  assert.equal(result.ownToolCalls, 0);
  assert.deepEqual(result.ownToolNames, []);
  assert.equal(result.deniedToolCalls, 1);
  assert.deepEqual(result.deniedToolNames, ['skill']);
});

test('the bridge persists only fixed failure codes, never body or exception text', async (t) => {
  const thrown = await startModelBridge({ runner: async () => { throw new Error('Unexpected token in {"private":"body"}'); } });
  t.after(() => thrown.close());
  const thrownResult = await post(thrown);
  assert.equal(thrownResult.status, 500);
  assert.equal(thrownResult.text, 'pilot-transport-error');
  assert.equal(thrown.turns[0].reason, 'pilot-transport-error');

  const failed = await startModelBridge({ runner: async () => ({ ok: false, reason: 'Unexpected token in {"private":"body"}' }) });
  t.after(() => failed.close());
  const failedResult = await post(failed);
  assert.equal(failedResult.status, 502);
  assert.doesNotMatch(failedResult.text, /private|body/i);
  assert.match(failedResult.text, /pilot-transport-error/);
  assert.equal(failed.turns[0].reason, 'pilot-transport-error');
  assert.equal('replySample' in failed.turns[0], false);
});

test('streaming keeps early own-tool and step events beyond the diagnostic sample', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-stream-large-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'opencode'),
    '#!/bin/sh\n'
    + 'printf \'%s\\n\' \'{"type":"tool","part":{"tool":"read"}}\'\n'
    + 'printf \'%s\\n\' \'{"type":"step_finish","part":{"tokens":{"input":10,"output":2,"cache":{"read":3}}}}\'\n'
    + 'printf \'{"type":"text","part":{"text":"\'\n'
    + 'head -c 4100000 /dev/zero | tr \'\\0\' x\n'
    + 'printf \'"}}\\n\'\n'
    + 'printf \'%s\\n\' \'{"type":"step_finish","part":{"tokens":{"input":4,"output":1,"cache":{"read":5}}}}\'\n'
    + 'printf \'%s\\n\' \'{"type":"text","part":{"text":"{\\"tool\\":\\"read\\",\\"arguments\\":{}}"}}\'\n',
    { mode: 0o755 });
  const result = await runOpencodeTurn('prompt', {
    model: 'test/model',
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? '') },
  });
  assert.equal(result.ok, true);
  assert.equal(result.ownToolCalls, 1);
  assert.deepEqual(result.usage, { input: 14, output: 3, cache: { read: 8 } });
});

test('a tool event written after the child exits is still counted before classification', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-late-stdout-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'opencode'),
    '#!/bin/sh\n'
    + '( sleep 0.25; printf \'%s\\n\' \'{"type":"tool","part":{"tool":"read"}}\' ) &\n'
    + 'exit 1\n',
    { mode: 0o755 });
  const result = await runOpencodeTurn('prompt', {
    model: 'test/model',
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? '') },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'model-process-failed');
  assert.equal(result.ownToolCalls, 1, 'stdout was drained before the turn was classified');
});

test('a descendant that holds stdout past the drain deadline is not a usable turn', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'evo-drain-timeout-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'opencode'),
    '#!/bin/sh\n'
    + '( sleep 5 ) &\n'
    + 'sleep 0.05\n'
    + 'exit 1\n',
    { mode: 0o755 });
  const startedAt = Date.now();
  const result = await runOpencodeTurn('prompt', {
    model: 'test/model',
    cwd: dir,
    env: { ...process.env, PATH: dir + path.delimiter + (process.env.PATH ?? '') },
    timeoutMs: 800,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'pilot-transport-incomplete');
  assert.ok(Date.now() - startedAt < 3_000, 'the drain deadline must bound the wait');
});

test('a real decision is streamed back with its measured usage', async (t) => {
  const runner = async () => ({ ok: true, text: '{"tool":"read","arguments":{"file_path":"workflow-generated.json"}}', usage: { input: 11, output: 4, cache: { read: 2 } }, wallMs: 7 });
  const bridge = await startModelBridge({ runner });
  t.after(() => bridge.close());
  const result = await post(bridge);
  assert.equal(result.status, 200);
  assert.match(result.text, /"tool_use"/);
  assert.match(result.text, /workflow-generated\.json/);
  assert.equal(bridge.turns[0].ok, true);
  assert.deepEqual(bridge.turns[0].decision, { tool: 'read', arguments: { file_path: 'workflow-generated.json' } });
  assert.equal(bridge.turns[0].tools.includes('read'), true, 'the turn records the live tool list it was offered');
  assert.deepEqual(usageTotals(bridge.turns), { inputTokens: 11, outputTokens: 4, cacheReadTokens: 2, turns: 1, unknownTurns: 0 });
});

test('an aliased invocation reaches the bridge CLI instead of exiting 0 with no output', () => {
  // The bridge decides whether it is the entry point. By path spelling an alias
  // — a symbolic link to this module, or a checkout reached through one — read
  // as "imported, not executed": the self-test never ran and the process exited
  // 0, which is the one outcome a self-test must not report as success.
  const self = fileURLToPath(new URL('../scripts/acceptance/model-bridge.mjs', import.meta.url));
  const scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'model-bridge-alias-')));
  try {
    const alias = path.join(scratch, 'bridge-alias.mjs');
    symlinkSync(self, alias);
    const direct = spawnSync(process.execPath, [self], { encoding: 'utf8' });
    const viaAlias = spawnSync(process.execPath, [alias], { encoding: 'utf8' });
    assert.notEqual(viaAlias.status, 0, `an aliased run must not report success (stdout ${JSON.stringify(viaAlias.stdout)})`);
    assert.match(viaAlias.stderr, /usage: model-bridge\.mjs --self-test/, 'the aliased run reaches the same usage refusal');
    assert.equal(viaAlias.status, direct.status, 'the alias changes nothing about the outcome');
    assert.equal(viaAlias.stdout, direct.stdout, 'the alias changes nothing about the report');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
