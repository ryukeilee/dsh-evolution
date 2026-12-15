// The shared PTC refusal and envelope bridge.
//
// The predicate must accept only the executor's own direct-call refusal, bound
// to the exact tool name and (when present) to its structured ToolNotFoundError
// classification. An ordinary tool or policy error that quotes the sentence
// keeps its original path.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PTC_LOG_RECORD_PREFIX,
  PTC_WRAPPED_VALUE,
  ptcDirectCallRefusal,
  ptcKernelCallProgram,
  ptcWrappedEnvelope,
} from '../lib/ptc-transport.js';
import { isPtcDirectCallRefusalText } from '../scripts/acceptance/lib/ptc-refusal-match.js';
import { callPlan } from '../scripts/acceptance/probes/task-benefit-plan-probe.mjs';
import { revalidationRunCodeProgram } from '../scripts/acceptance/probes/cross-entry-consumer-probe.mjs';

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
  // A one-letter rendered error prefix stays part of the confirmed shape; any
  // other preface makes it an ordinary message, not the executor's refusal.
  assert.notEqual(ptcDirectCallRefusal(refusal('read', { prefix: 'Error: ' }), 'read'), null);
  assert.equal(ptcDirectCallRefusal(refusal('read', { prefix: 'runtime refused: ' }), 'read'), null);
  assert.equal(ptcDirectCallRefusal(refusal('read', { prefix: 'policy quoted refusal: ' }), 'read'), null);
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
  // An ordinary error quoting the complete refusal sentence for the same tool
  // (even without structured info) is not the executor's refusal.
  assert.equal(ptcDirectCallRefusal({
    isError: true,
    error: { message: 'policy quoted refusal: unknown tool "read"; tools you can call directly: run_code' },
  }, 'read'), null);
  assert.equal(ptcDirectCallRefusal({
    isError: true,
    error: { message: 'policy quoted refusal: unknown tool "read": only `run_code` is callable directly' },
  }, 'read'), null);
  assert.equal(ptcDirectCallRefusal({
    isError: true,
    error: { message: 'unknown tool "read"; tools you can call directly: run_code (extra)' },
  }, 'read'), null);
  // Same negative for the acceptance probe matcher: quoted full sentence stays
  // on the batch-executor path.
  assert.equal(isPtcDirectCallRefusalText('read', 'policy quoted refusal: unknown tool "read"; tools you can call directly: run_code'), false);
  assert.equal(isPtcDirectCallRefusalText('read', 'unknown tool "read"; tools you can call directly: run_code (extra)'), false);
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

test('the rc.2 logs-only run_code projection carries the kernel value through a tagged record', async () => {
  const args = JSON.parse('{"label":"x","__proto__":{"polluted":true}}');
  const program = ptcKernelCallProgram('evolution_propose', args);
  const emitted = [];
  const inspect = (text) => { emitted.push(String(text) + '\n'); };
  const tools = {
    evolution_propose: async (received) => {
      assert.deepEqual(Object.keys(received), ['label', '__proto__']);
      return { ok: true, label: received.label };
    },
  };
  const run = new Function('tools', 'inspect', '"use strict"; return (async () => {\n' + program + '\n})()');
  await run(tools, inspect);
  // Statement-only program: no top-level `return` (scoped REPL rejects it).
  assert.equal(/^\s*return\b/m.test(program), false);
  // `0.3.0-rc.2` and persistent scoped-REPL hosts return only `{ logs, sandbox }`.
  assert.equal(emitted.length, 1);
  assert.ok(emitted[0].startsWith(PTC_LOG_RECORD_PREFIX));
  const envelope = { logs: emitted, sandbox: { mode: 'workspace-write', denied: false, enforcement: 'full' } };
  assert.deepEqual(ptcWrappedEnvelope(envelope), { [PTC_WRAPPED_VALUE]: { ok: true, label: 'x' } });
  // The same program repeated in one persistent lexical scope redeclares
  // nothing at top level (the async IIFE owns every declaration).
  const repeated = [];
  const runRepeated = new Function('tools', 'inspect', '"use strict"; return (async () => {\n' + program + '\n' + program + '\n})()');
  await runRepeated(tools, (text) => { repeated.push(String(text) + '\n'); });
  assert.equal(repeated.length, 2);
  // A missing/undefined tool value keeps its presence bit.
  const undefinedProgram = ptcKernelCallProgram('evolution_propose', {});
  const undefinedLogs = [];
  const runUndefined = new Function('tools', 'inspect', '"use strict"; return (async () => {\n' + undefinedProgram + '\n})()');
  await runUndefined({ evolution_propose: async () => undefined }, (text) => { undefinedLogs.push(String(text) + '\n'); });
  const undefinedWrapped = ptcWrappedEnvelope({ logs: undefinedLogs });
  assert.equal(Object.hasOwn(undefinedWrapped, PTC_WRAPPED_VALUE), true);
  assert.equal(undefinedWrapped[PTC_WRAPPED_VALUE], undefined);
});

test('the shared transport reads rc.2 probe records and rejects malformed tagged records', () => {
  const probe = (record) => ({ logs: [PTC_LOG_RECORD_PREFIX + JSON.stringify(record) + '\n'] });
  assert.deepEqual(
    ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'probe', ok: true, present: true, value: { ok: true } })),
    { [PTC_WRAPPED_VALUE]: true, ok: true, value: { ok: true } },
  );
  assert.deepEqual(
    ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'probe', ok: false, present: false, value: null })),
    { [PTC_WRAPPED_VALUE]: true, ok: false },
  );
  const failed = ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'probe', ok: true, present: false, value: null }));
  assert.equal(Object.hasOwn(failed, 'value'), true);
  assert.equal(failed.value, undefined);
  // Legacy `result` envelope still takes precedence when both are present.
  assert.deepEqual(
    ptcWrappedEnvelope({ logs: ['noise\n'], result: { [PTC_WRAPPED_VALUE]: 'legacy' } }),
    { [PTC_WRAPPED_VALUE]: 'legacy' },
  );
  // Missing, invalid, unrelated or incomplete records are not guessed.
  assert.equal(ptcWrappedEnvelope({ logs: ['unrelated output\n'] }), null);
  assert.equal(ptcWrappedEnvelope({ logs: [PTC_LOG_RECORD_PREFIX + '{broken\n'] }), null);
  assert.equal(ptcWrappedEnvelope(probe({ kind: 'kernel', present: true, value: 1 })), null);
  assert.equal(ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'unknown', present: true, value: 1 })), null);
  assert.equal(ptcWrappedEnvelope({ logs: [PTC_LOG_RECORD_PREFIX + JSON.stringify({ [PTC_WRAPPED_VALUE]: true, kind: 'kernel', present: true, value: 1 })] })[PTC_WRAPPED_VALUE], 1);
  // `present` must be boolean and `value` must be present; a false presence
  // must carry null, and malformed records fail closed.
  assert.equal(ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'kernel', value: 1 })), null);
  assert.equal(ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'kernel', present: 'true', value: 1 })), null);
  assert.equal(ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'kernel', present: true })), null);
  assert.equal(ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'probe', ok: true, value: 1 })), null);
  assert.equal(ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'kernel', present: false, value: 1 })), null);
  // A malformed later marker is not skipped in favour of an earlier valid one.
  const validLine = PTC_LOG_RECORD_PREFIX + JSON.stringify({ [PTC_WRAPPED_VALUE]: true, kind: 'kernel', present: true, value: 1 });
  assert.equal(ptcWrappedEnvelope({ logs: [validLine + '\n', PTC_LOG_RECORD_PREFIX + '{broken\n'] }), null);
  // A legitimate tool value containing the marker text still parses: the
  // marker is recognized only at the start of the tagged line.
  const markerInValue = { text: `prefix ${PTC_LOG_RECORD_PREFIX}{"fake":true}` };
  assert.deepEqual(
    ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true, kind: 'kernel', present: true, value: markerInValue })),
    { [PTC_WRAPPED_VALUE]: markerInValue },
  );
  // Control fields inherited through a polluted Object.prototype never count.
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, PTC_WRAPPED_VALUE);
  Object.defineProperty(Object.prototype, PTC_WRAPPED_VALUE, { value: true, configurable: true });
  try {
    const empty = { logs: [PTC_LOG_RECORD_PREFIX + '{}\n'] };
    assert.equal(ptcWrappedEnvelope(empty), null);
    Object.defineProperty(Object.prototype, 'kind', { value: 'kernel', configurable: true });
    Object.defineProperty(Object.prototype, 'present', { value: true, configurable: true });
    Object.defineProperty(Object.prototype, 'value', { value: { polluted: true }, configurable: true });
    assert.equal(ptcWrappedEnvelope(empty), null);
    assert.equal(ptcWrappedEnvelope(probe({ [PTC_WRAPPED_VALUE]: true })), null);
  } finally {
    for (const key of ['kind', 'present', 'value']) {
      if (key !== PTC_WRAPPED_VALUE) delete Object.prototype[key];
    }
    if (previous === undefined) delete Object.prototype[PTC_WRAPPED_VALUE];
    else Object.defineProperty(Object.prototype, PTC_WRAPPED_VALUE, previous);
  }
});

test('the task-benefit plan probe reads rc.2 logs and falls back to console without inspect', async () => {
  const plan = { ok: true, candidates: [{ id: 'candidate-1' }], selected: 'candidate-1' };
  const calls = [];
  const ctx = {
    tools: {
      execute: async ({ calls: batch }) => {
        const call = batch[0];
        calls.push(call);
        if (call.name !== 'run_code') {
          return { results: [{ callId: call.id, result: { isError: true, error: {
            message: 'unknown tool "evolution_plan"; tools you can call directly: run_code',
            info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
          } } }] };
        }
        const parsed = JSON.parse(call.arguments);
        assert.equal(/^\s*return\b/m.test(parsed.code), false);
        const logs = [];
        const tools = {
          evolution_plan: async (received) => {
            assert.deepEqual(received, { limit: 5 });
            return plan;
          },
        };
        // No `inspect` binding in this execution: the generated probe program
        // must fall back to `console.log` and still return the wrapped plan.
        const consoleProxy = { log: (...parts) => { logs.push(parts.map(String).join(' ') + '\n'); } };
        const run = new Function('tools', 'console', '"use strict"; return (async () => {\n' + parsed.code + '\n})()');
        await run(tools, consoleProxy);
        return { results: [{ callId: call.id, result: { isError: false, value: { logs, sandbox: { mode: 'workspace-write', denied: false, enforcement: 'full' } } } }] };
      },
    },
  };
  const outcome = await callPlan(ctx, {});
  assert.equal(outcome.transport, 'run_code');
  assert.deepEqual(outcome.value, plan);
  assert.equal(calls.filter((call) => call.name === 'run_code').length, 1);
  // Older hosts can still project the wrapped value inside a legacy result
  // envelope; the shared reader accepts it.
  const legacyCtx = {
    tools: {
      execute: async ({ calls: batch }) => {
        const call = batch[0];
        if (call.name !== 'run_code') {
          return { results: [{ callId: call.id, result: { isError: true, error: {
            message: 'unknown tool "evolution_plan": only `run_code` is callable directly — call `evolution_plan` from inside a `run_code` program instead',
            info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
          } } }] };
        }
        return { results: [{ callId: call.id, result: { isError: false, value: { logs: [], result: { [PTC_WRAPPED_VALUE]: plan } } } }] };
      },
    },
  };
  assert.deepEqual(await callPlan(legacyCtx, {}), { value: plan, transport: 'run_code' });
  // A malformed wrapper throws instead of reporting an empty/undefined plan.
  const brokenCtx = {
    tools: {
      execute: async ({ calls: batch }) => {
        const call = batch[0];
        if (call.name !== 'run_code') {
          return { results: [{ callId: call.id, result: { isError: true, error: {
            message: 'unknown tool "evolution_plan"; tools you can call directly: run_code',
            info: { name: 'ToolNotFoundError', code: 'UNKNOWN_TOOL' },
          } } }] };
        }
        return { results: [{ callId: call.id, result: { isError: false, value: { logs: ['unrelated output\n'] } } }] };
      },
    },
  };
  await assert.rejects(callPlan(brokenCtx, {}), /transport returned no wrapped plan/);
});

test('the revalidation probe run_code fallback works with console when inspect is unavailable', async () => {
  const program = revalidationRunCodeProgram('run_code_diagnose', { occurrences: 73, failures: 5 });
  const logs = [];
  const tools = { run_code_diagnose: async (args) => ({ ok: true, ...args }) };
  const consoleProxy = { log: (...parts) => { logs.push(parts.map(String).join(' ') + '\n'); } };
  const run = new Function('tools', 'console', '"use strict"; return (async () => {\n' + program + '\n})()');
  await run(tools, consoleProxy);
  assert.equal(/^\s*return\b/m.test(program), false);
  assert.deepEqual(
    ptcWrappedEnvelope({ logs, sandbox: { mode: 'workspace-write' } }),
    { [PTC_WRAPPED_VALUE]: { ok: true, occurrences: 73, failures: 5 } },
  );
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
