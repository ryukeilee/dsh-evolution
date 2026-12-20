// The guard's non-blocking composition diagnostic crosses the credential
// boundary: a throwing getter in exec.arguments and a secret-bearing error
// message must never reach ctx.emit or the host logger raw.
import assert from 'node:assert/strict';
import test from 'node:test';
import { apply } from '../lib/guard.js';

function ctx() {
  const emitted = [];
  return {
    emitted,
    on(name, listener) { if (name === 'tools/post-execute') this.listener = listener; },
    emit(...args) { emitted.push(args); },
    logger: { warn(...args) { emitted.push(['warn', ...args]); } },
    storageDomain: {},
    inject() {},
  };
}

test('a secret-bearing error in a non-blocking diagnostic is redacted', () => {
  const c = ctx();
  apply(c, {});
  c.listener({ arguments: { file_path: '/repo/agent.cordis.yml' } }, {}, () => {});
  // Force the diagnostic's own catch: a throwing getter while reading arguments.
  const hostile = { get file_path() { throw new Error('SECRET_token=abc123 leaked'); } };
  c.listener({ arguments: hostile }, {}, () => {});
  const serialized = JSON.stringify(c.emitted);
  assert.equal(serialized.includes('abc123'), false);
  assert.ok(c.emitted.some((entry) => entry[0] === 'composition/diagnostic' && entry[1].filePath === null));
  assert.ok(c.emitted.some((entry) => typeof entry[1]?.error === 'string' && entry[1].error.includes('[redacted]')));
});

test('a file path carrying a credential is redacted in the error branch', () => {
  const c = ctx();
  apply(c, {});
  const hostilePath = '/tmp/agent-presets/SECRET_token=abc123/agent.cordis.yml';
  const args = {
    file_path: hostilePath,
    get content() { throw new Error('diagnostic input failed'); },
  };
  c.listener({ arguments: args }, {}, () => {});
  const serialized = JSON.stringify(c.emitted);
  assert.equal(serialized.includes('abc123'), false);
  assert.ok(serialized.includes('[redacted]'));
});

test('a credential that starts after the projection bound is still redacted', () => {
  const c = ctx();
  apply(c, {});
  const args = {
    get file_path() { throw new Error('diagnostic input failed'); },
    // The getter above forces the catch branch; the file path is read after the
    // throw and must be redacted before the 200-character projection.
  };
  Object.defineProperty(args, 'file_path', { value: `/tmp/agent-presets/${'x'.repeat(185)}SECRET_token=abcdefghij/agent.cordis.yml`, configurable: true });
  // Use a hostile proxy so simulateResult throws before sampling file_path.
  const hostile = new Proxy(args, { get(target, key) { if (key === 'content') throw new Error('boom'); return target[key]; } });
  c.listener({ arguments: hostile }, {}, () => {});
  assert.equal(JSON.stringify(c.emitted).includes('abc123'), false);
});

test('a throwing getter cannot escape the diagnostic listener', () => {
  const c = ctx();
  apply(c, {});
  const hostile = { get file_path() { throw new Error('boom'); } };
  assert.doesNotThrow(() => c.listener({ arguments: hostile }, {}, () => {}));
});

test('a rejecting composition diagnostic logger leaves no unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason?.message ?? String(reason));
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const [name, logger] of [
      ['rejecting', { warn() { return Promise.reject(new Error('logger rejected')); } }],
      ['throwing', { warn() { throw new Error('logger threw'); } }],
      ['throwing-getter', { get warn() { throw new Error('logger getter threw'); } }],
    ]) {
      const listeners = new Map();
      const c = {
        on(event, listener) { listeners.set(event, listener); },
        logger,
      };
      apply(c, {});
      const post = listeners.get('tools/post-execute');
      assert.equal(typeof post, 'function', `${name}: post-execute listener registered`);
      assert.doesNotThrow(() => post({
        arguments: {
          file_path: `${process.cwd()}/.agent-presets/diagnostic/agent.cordis.yml`,
          content: '- id: other\n',
        },
      }, {}, () => {}), `${name}: diagnostic never throws`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(unhandled, [], `${name}: a logger rejection stays contained`);
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
