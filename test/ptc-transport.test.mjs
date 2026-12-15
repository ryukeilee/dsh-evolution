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
import { isPtcDirectCallRefusalText } from '../scripts/acceptance/lib/ptc-refusal-match.js';

const refusal = (
  toolName,
  { info = { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' }, prefix = '', wording = 'legacy' } = {},
) => ({
  isError: true,
  error: {
    message: wording === 'rc2'
      ? `${prefix}unknown tool "${toolName}"; tools you can call directly: run_code`
      : `${prefix}unknown tool "${toolName}": only \`run_code\` is callable directly — call \`${toolName}\` from inside a \`run_code\` program instead`,
    ...(info === undefined ? {} : { info }),
  },
});

test('the official PTC direct-call refusal is recognized for the exact tool', () => {
  assert.notEqual(ptcDirectCallRefusal(refusal('read'), 'read'), null);
  // A host that prefixes the pipeline context still carries the same shape.
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { prefix: 'runtime refused: ' }), 'read'), null);
  // Older hosts may project only the message; the name-bound shape still holds.
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { info: undefined }), 'read'), null);
  // `0.3.0-rc.2` changed the executor wording; both shapes stay recognized.
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { wording: 'rc2' }), 'read'), null);
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { wording: 'rc2', prefix: 'Error: ' }), 'read'), null);
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { wording: 'rc2', info: undefined }), 'read'), null);
});

test('the 0.3.0-rc.2 refusal wording stays bound to the exact tool and classification', () => {
  assert.equal(ptcDirectCallRefusal(refusal('other', { wording: 'rc2' }), 'read'), null);
  assert.equal(ptcDirectCallRefusal(
    { isError: true, error: { message: 'Error: unknown tool "read"; tools you can call directly: run_code' } },
    'read',
  ) !== null, true);
  assert.equal(ptcDirectCallRefusal(refusal('read', { wording: 'rc2', info: { name: 'Error', code: 'E_TOOL' } }), 'read'), null);
  assert.equal(ptcDirectCallRefusal(refusal('read', { wording: 'rc2', info: { name: 'ToolNotFoundError', code: 'E_OTHER' } }), 'read'), null);
  assert.equal(ptcDirectCallRefusal({
    isError: false,
    error: { message: 'unknown tool "read"; tools you can call directly: run_code' },
  }, 'read'), null);
  assert.equal(ptcDirectCallRefusal({
    isError: true,
    error: { message: 'policy: tools you can call directly: run_code' },
  }, 'read'), null);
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

test('the acceptance probe refusal matcher stays bound to the requested tool and wording', () => {
  // Both host wordings are recognized for the exact requested tool, including
  // the rendered `Error: ` prefix a probe receives.
  assert.equal(isPtcDirectCallRefusalText('readonly_git_file', 'Error: unknown tool "readonly_git_file"; tools you can call directly: run_code'), true);
  assert.equal(isPtcDirectCallRefusalText(
    'evolution_plan',
    'unknown tool "evolution_plan": only `run_code` is callable directly — call `evolution_plan` from inside a `run_code` program instead',
  ), true);
  // A policy or unrelated error that only quotes the sentence must not trigger
  // the registry-definition fallback.
  assert.equal(isPtcDirectCallRefusalText('readonly_git_file', 'policy denied: tools you can call directly: run_code'), false);
  assert.equal(isPtcDirectCallRefusalText('readonly_git_file', 'policy: only `run_code` is callable directly'), false);
  // A policy error quoting the complete refusal sentence for the same tool is
  // still not the executor's refusal: the message shape must be the whole text.
  assert.equal(isPtcDirectCallRefusalText('read', 'policy quoted refusal: unknown tool "read"; tools you can call directly: run_code'), false);
  assert.equal(isPtcDirectCallRefusalText('read', 'policy quoted refusal: unknown tool "read": only `run_code` is callable directly'), false);
  assert.equal(isPtcDirectCallRefusalText('read', 'unknown tool "read"; tools you can call directly: run_code (extra)'), false);
  assert.equal(isPtcDirectCallRefusalText('read', 'Error: Error: unknown tool "read"; tools you can call directly: run_code'), false);
  assert.equal(isPtcDirectCallRefusalText('readonly_git_file', 'Error: unknown tool "other"; tools you can call directly: run_code'), false);
  assert.equal(isPtcDirectCallRefusalText('readonly_git_file', 'Error: unknown tool "other": only `run_code` is callable directly'), false);
  // The tool name is matched literally, not as a regular expression.
  assert.equal(isPtcDirectCallRefusalText('a.b', 'Error: unknown tool "axb"; tools you can call directly: run_code'), false);
  assert.equal(isPtcDirectCallRefusalText('a.b', 'Error: unknown tool "a.b"; tools you can call directly: run_code'), true);
  assert.equal(isPtcDirectCallRefusalText('', 'unknown tool ""; tools you can call directly: run_code'), false);
  assert.equal(isPtcDirectCallRefusalText('read', undefined), false);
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
