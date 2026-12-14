// The shared PTC refusal and envelope bridge.
//
// The predicate must accept only the executor's own direct-call refusal, bound
// to the exact tool name and (when present) to its structured ToolNotFoundError
// classification. An ordinary tool or policy error that quotes the sentence
// keeps its original path.
import test from 'node:test';
import assert from 'node:assert/strict';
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

test('the official PTC direct-call refusal is recognized for the exact tool', () => {
  assert.notEqual(ptcDirectCallRefusal(refusal('read'), 'read'), null);
  // A host that prefixes the pipeline context still carries the same shape.
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { prefix: 'runtime refused: ' }), 'read'), null);
  // Older hosts may project only the message; the name-bound shape still holds.
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { info: undefined }), 'read'), null);
});

test('the refusal is bound to every tool name the task protocol accepts', () => {
  // The task protocol accepts a leading underscore, so the executor's refusal
  // for such a name must be recognized instead of becoming an ordinary tool
  // error the host never retries through `run_code`.
  assert.notEqual(ptcDirectCallRefusal(refusal('_text_stats'), '_text_stats'), null);
  assert.notEqual(ptcDirectCallRefusal(refusal('_read'), '_read'), null);
  // Widening the leading character must not widen the binding: a name the
  // protocol rejects is still not a refusal this bridge can attribute.
  assert.equal(ptcDirectCallRefusal(refusal('_read'), '../escape'), null);
  assert.equal(ptcDirectCallRefusal(refusal('_read'), ''), null);
  assert.equal(ptcDirectCallRefusal(refusal('_read'), '_read extra'), null);
});

// The bridge and the task protocol must accept exactly the same tool names: a
// plan may only name a tool the protocol accepts, and a refusal may only be
// attributed to a name that can appear in a plan. The two patterns drifted once
// (this side carried a `:`), so the table is the pin: every name either side
// refuses, the other refuses too.
test('the protocol and the bridge accept exactly the same tool names', () => {
  const names = [
    // Accepted on both sides.
    'read', '_text_stats', '_read', 'a.b-c', 'evolution_propose', 'run_code',
    // Refused on both sides.
    'tool:name', 'team:policy', '', ' ', 'read now', 'a/b', '../escape', '9lives',
    '-leading-dash', 'a'.repeat(129),
  ];
  for (const name of names) {
    const accepted = TOOL_NAME_PATTERN.test(name);
    const recognized = ptcDirectCallRefusal(refusal(name), name) !== null;
    assert.equal(recognized, accepted,
      `${JSON.stringify(name)}: the protocol says ${accepted ? 'accepted' : 'refused'}, the bridge says ${recognized ? 'recognized' : 'ignored'}`);
  }
  // The one name the two sides disagreed on, stated on its own so a regression
  // names the case instead of only the table.
  assert.equal(TOOL_NAME_PATTERN.test('tool:name'), false);
  assert.equal(ptcDirectCallRefusal(refusal('tool:name'), 'tool:name'), null,
    'a colon is not part of the tool-name syntax on either side');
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
