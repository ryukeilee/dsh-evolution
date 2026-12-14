// Injected through `NODE_OPTIONS=--require` so the doctor's top-level failure
// wrapper keeps a test, now that no fixture input reaches it any more.
//
// `detectProfile()` in `scripts/doctor.mjs` stats `<home>/profiles` before any
// guard (only the `readdirSync` right after it is inside a try/catch), so making
// that one stat throw is the smallest injection that still produces a genuinely
// uncaught error: the report is abandoned, `main()` rejects, and the entry point
// prints `doctor failed: <stack>` with exit code 3.
//
// The stub is scoped by an exact absolute path taken from the environment:
// `fs.existsSync` is patched only when that variable is set, and every other
// call is handed straight to the real implementation, so a run without it (and
// every other path inside a run that has it) behaves exactly as before.
const fs = require('node:fs');
const path = require('node:path');

const target = process.env.EVO_DOCTOR_THROW_STAT_ON;
if (typeof target === 'string' && target !== '') {
  const expected = path.resolve(target);
  const realExistsSync = fs.existsSync;
  fs.existsSync = function existsSync(candidate) {
    // Only a string path can be the one call under test; Buffer/URL inputs and
    // every other path are delegated, so no unrelated stat changes behaviour.
    if (typeof candidate === 'string' && path.resolve(candidate) === expected) {
      throw Object.assign(new Error(`EACCES: permission denied, stat '${candidate}'`), { code: 'EACCES', errno: -13 });
    }
    return realExistsSync.apply(this, arguments);
  };
}
