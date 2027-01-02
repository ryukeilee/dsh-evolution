#!/usr/bin/env node
/**
 * Compatibility wrapper for the acceptance runners and tests. The single
 * implementation lives in the shipped `evaluation/bridge.mjs`; this file keeps
 * every named export and the direct `--self-test` CLI reachable at the
 * historical path, including through a symbolic link.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBridgeSelfTestCli } from '../../evaluation/bridge.mjs';

export * from '../../evaluation/bridge.mjs';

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
  await runBridgeSelfTestCli({ label: 'model-bridge.mjs' });
}
