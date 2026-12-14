// The shared PTC refusal and envelope bridge.
//
// The predicate must accept only the executor's own direct-call refusal, bound
// to the exact tool name and (when present) to its structured ToolNotFoundError
// classification. An ordinary tool or policy error that quotes the sentence
// keeps its original path.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools';
import {
  PTC_WRAPPED_VALUE,
  ptcDirectCallRefusal,
  ptcKernelCallProgram,
  ptcWrappedEnvelope,
} from '../lib/ptc-transport.js';
import { TOOL_NAME_PATTERN } from '../lib/desktop-task-protocol.js';

const refusal = (toolName, { info = { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' }, prefix = '' } = {}) => ({
  isError: true,
  error: {
    message: `${prefix}unknown tool "${toolName}": only \`run_code\` is callable directly — call \`${toolName}\` from inside a \`run_code\` program instead`,
    ...(info === undefined ? {} : { info }),
  },
});

/**
 * A real `dsh-tools` registry, so "this name is registered" is official output
 * rather than a claim made here. The registry decides whether a refusal for a
 * name can exist at all, so the name-syntax cases below are only meaningful
 * against it.
 */
function registry() {
  const ctx = new Context();
  ctx.provide('systemPrompt', { tools() {}, section() {}, getSectionOrder() { return 0; } });
  return new ToolRuntime(ctx, { mode: 'native' });
}

test('the official PTC direct-call refusal is recognized for the exact tool', () => {
  assert.notEqual(ptcDirectCallRefusal(refusal('read'), 'read'), null);
  // A host that prefixes the pipeline context still carries the same shape.
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { prefix: 'runtime refused: ' }), 'read'), null);
  // Older hosts may project only the message; the name-bound shape still holds.
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { info: undefined }), 'read'), null);
});

test('the refusal is bound to every name a caller can hand the bridge', () => {
  // The Desktop host's name syntax (the task protocol) accepts a leading
  // underscore. Rejecting it here made the host read the executor's own refusal
  // as an ordinary tool error and never take the official `run_code` path.
  assert.notEqual(ptcDirectCallRefusal(refusal('_text_stats'), '_text_stats'), null);
  assert.notEqual(ptcDirectCallRefusal(refusal('_read'), '_read'), null);
  // A probe names its steps by `normalizeProbeScenario`'s syntax, which accepts
  // a colon. Importing the task protocol's pattern here refused the colon, so a
  // scenario step naming a registered `tool:name` lost its `run_code` fallback.
  assert.notEqual(ptcDirectCallRefusal(refusal('tool:name'), 'tool:name'), null);
  assert.notEqual(ptcDirectCallRefusal(refusal('team:policy'), 'team:policy'), null);
  // The binding is still exact: a refusal that names another tool is not this
  // tool's refusal, however similar the syntax is.
  assert.equal(ptcDirectCallRefusal(refusal('tool:other'), 'tool:name'), null);
  assert.notEqual(ptcDirectCallRefusal(refusal('a.b-c_d'), 'a.b-c_d'), null);
});

test('a name no caller can produce is still not a refusal this bridge attributes', () => {
  // Neither caller grammar accepts these, so they cannot reach the bridge at
  // all; the bound keeps a quoted sentence from being attributed to one.
  const unattributable = [
    '', ' ', 'read now', 'a/b', 'a\\b', '../escape', '.hidden', '-dash',
    ':colon', '\ttab', 'read\u0000', 'émoji', 'a'.repeat(129),
  ];
  for (const name of unattributable) {
    assert.equal(ptcDirectCallRefusal(refusal(name), name), null, `${JSON.stringify(name)} must not be attributed`);
  }
});

// The bridge and the task protocol must stay *different* rules. The protocol
// validates a request's input names, so it refuses a colon; the bridge matches
// a name that is already registered, and the registry accepts a colon. Merging
// them in either direction is a defect: importing the protocol's pattern lost
// the `run_code` fallback for a registered colon tool, and widening the
// protocol would let a plan name a tool the canary descriptor and the client's
// confirm path were never checked against.
test('the bridge accepts more names than the task protocol, on purpose', () => {
  // Accepted by both: the protocol's grammar with no colon.
  for (const name of ['read', '_text_stats', '_read', 'a.b-c', 'evolution_propose', 'run_code', 'UPPER']) {
    assert.equal(TOOL_NAME_PATTERN.test(name), true, `${JSON.stringify(name)} is a protocol name`);
    assert.notEqual(ptcDirectCallRefusal(refusal(name), name), null, `${JSON.stringify(name)} is bound by both`);
  }
  // Reachable only through a probe scenario: registered, and named with a colon.
  for (const name of ['tool:name', 'team:policy', 'a:b:c']) {
    assert.equal(TOOL_NAME_PATTERN.test(name), false, `${JSON.stringify(name)} must stay refused by the protocol`);
    assert.notEqual(ptcDirectCallRefusal(refusal(name), name), null, `${JSON.stringify(name)} must still reach run_code`);
  }
  // Reachable only through the task protocol: `_`-leading is not a probe name.
  assert.equal(TOOL_NAME_PATTERN.test('_text_stats'), true);
  assert.notEqual(ptcDirectCallRefusal(refusal('_text_stats'), '_text_stats'), null);
});

// The end of the path the reviewer asked for: a registered colon-named tool is
// not dropped when the executor refuses its direct call — the caller re-issues
// the same call inside a `run_code` program, and that program reaches the tool
// body through the official registry.
test('a registered colon-named tool is rerouted through run_code', async () => {
  const runtime = registry();
  const bodies = [];
  const dispose = runtime.register(defineTool({
    name: 'tool:name',
    description: 'colon-named fixture',
    parameters: { text: { type: 'string', required: true } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { characters: { type: 'integer', required: true } } },
      render: (_args, value) => [{ type: 'text', text: String(value.characters) }],
    },
    async execute({ text }) {
      bodies.push(text);
      return { characters: text.length };
    },
  }));
  assert.notEqual(runtime.get('tool:name'), undefined, 'the official registry resolves a colon name');

  // The executor refuses the model-direct call; recognizing it is the whole
  // condition for taking the official transport instead.
  const recognized = ptcDirectCallRefusal(refusal('tool:name'), 'tool:name');
  assert.equal(typeof recognized, 'string', 'the refusal for a registered colon name is recognized');

  const program = ptcKernelCallProgram('tool:name', { text: 'abc' });
  assert.ok(program.includes('await tools["tool:name"](args)'), 'the program addresses the tool by its registered name');
  const runCode = new Function('tools', `return (async () => {\n${program}\n})();`);
  const tools = new Proxy({}, { get: (_target, name) => async (args) => {
    const definition = runtime.get(name);
    return definition === undefined || definition === null ? undefined : definition.execute(args);
  } });
  const envelope = await runCode(tools);
  assert.deepEqual(ptcWrappedEnvelope({ logs: [], result: envelope }), { [PTC_WRAPPED_VALUE]: { characters: 3 } });
  assert.deepEqual(bodies, ['abc'], 'the registered tool body ran through the transport');

  dispose();
  assert.equal(runtime.get('tool:name'), undefined, 'the registration is the fixture\'s own');
});

test('an ordinary error quoting the refusal phrase is not recognized', () => {
  assert.equal(ptcDirectCallRefusal({ isError: true, error: { message: 'policy: only `run_code` is callable directly' } }, 'read'), null);
  assert.equal(ptcDirectCallRefusal({
    isError: true,
    error: { message: 'unknown tool "other": only `run_code` is callable directly — call `other` from inside a `run_code` program instead' },
  }, 'read'), null);
  assert.equal(ptcDirectCallRefusal(refusal('read', { info: { name: 'Error', code: 'E_TOOL' } }), 'read'), null);
  assert.equal(ptcDirectCallRefusal(refusal('read', { info: { name: 'ToolNotFoundError', code: 'E_OTHER' } }), 'read'), null);
  assert.equal(ptcDirectCallRefusal({ isError: false, error: { message: 'unknown tool "read": only `run_code` is callable directly' } }, 'read'), null);
  assert.equal(ptcDirectCallRefusal(refusal('read'), '../escape'), null);
});

test('the kernel wrapper parses arguments as JSON, preserving own __proto__ keys', () => {
  const args = JSON.parse('{"label":"x","__proto__":{"polluted":true}}');
  const program = ptcKernelCallProgram('evolution_propose', args);
  const parsed = /const args = JSON\.parse\(("(?:[^"\\]|\\.)*")\);/.exec(program);
  assert.ok(parsed, 'the program parses its JSON text before calling the tool');
  const delivered = JSON.parse(JSON.parse(parsed[1]));
  assert.equal(Object.hasOwn(delivered, '__proto__'), true, 'the own data key survives');
  assert.deepEqual(Object.keys(delivered), ['label', '__proto__']);
  assert.equal(delivered.polluted, undefined, 'the prototype was not polluted');
  assert.equal(program.includes('await tools["evolution_propose"](args)'), true);
});

test('the wrapper envelope is unwrapped only through its sentinel', () => {
  assert.deepEqual(ptcWrappedEnvelope({ logs: [], result: { [PTC_WRAPPED_VALUE]: { ok: true } } }), { [PTC_WRAPPED_VALUE]: { ok: true } });
  assert.equal(ptcWrappedEnvelope({ logs: [], result: { unrelated: true } }), null);
  assert.equal(ptcWrappedEnvelope({ logs: [] }), null);
  assert.equal(ptcWrappedEnvelope({ logs: [], result: { logs: [] } }), null);
  // A tool value containing the envelope keys is not itself the envelope.
  assert.deepEqual(
    ptcWrappedEnvelope({ logs: [], result: { [PTC_WRAPPED_VALUE]: { result: { logs: [] } } } }),
    { [PTC_WRAPPED_VALUE]: { result: { logs: [] } } },
  );
});
