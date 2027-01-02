#!/usr/bin/env node
/**
 * Compatibility wrapper for the acceptance runners and tests. The single
 * implementation is the shipped `evaluation/producer.mjs`; this file keeps all
 * named exports and the historical CLI (including through a symbolic link).
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProducerCli } from '../../evaluation/producer.mjs';

export * from '../../evaluation/producer.mjs';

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
  await runProducerCli({ label: 'task-benefit.mjs' });
}
