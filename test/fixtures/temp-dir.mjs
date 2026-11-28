import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Teardown roots are removed last through one LIFO stack per test. Do not add a
// bare t.after that expects to run after removal: plain t.after hooks are FIFO,
// so such a hook must be registered after this helper installs its hook. Prefer
// onTeardown() when the ordering relative to root removal matters.
const teardownStates = new WeakMap();

function probeDelayMs() {
  const raw = process.env.EVOLUTION_TEMP_DIR_PROBE_MS;
  if (!raw || !/^\d+$/.test(raw)) return null;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

function teardownState(t) {
  let state = teardownStates.get(t);
  if (state) return state;

  state = { steps: [], roots: [] };
  teardownStates.set(t, state);
  t.after(async () => {
    const errors = [];
    for (let index = state.steps.length - 1; index >= 0; index -= 1) {
      try {
        await state.steps[index]();
      } catch (error) {
        errors.push(error);
      }
    }

    const probeMs = probeDelayMs();
    if (probeMs !== null) {
      await new Promise((resolve) => { setTimeout(resolve, probeMs); });
      const rebuilt = state.roots.filter((root) => fs.existsSync(root));
      if (rebuilt.length > 0) {
        errors.unshift(new Error(`temp-dir-probe: rebuilt after teardown: ${rebuilt.join(', ')}`));
      }
    }

    // Preserve a lone error's identity; report multiple failures together only
    // after every teardown step has run.
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, `teardown failed (${errors.length} errors): ${errors[0].message}`);
    }
  });
  return state;
}

export function onTeardown(t, fn) {
  teardownState(t).steps.push(fn);
}

export function tempDir(t, prefix = 'temp-dir-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const state = teardownState(t);
  state.roots.push(root);
  onTeardown(t, () => removeTree(root));
  return root;
}

export function removeTree(root) {
  // Retries only absorb periodic host recreation; the fix is the teardown order.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}
