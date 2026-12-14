// Preload for the `revalidate` read-once regression.
//
// `docs/revalidation.md` requires the adopted receipt digest to equal the digest
// of the evidence file the operator reviewed: "只采纳已审阅的证据" is the whole
// point of that entry point. The evidence file belongs to the operator, so the
// command cannot lock it; what it can do is read it once and use those bytes for
// both the parsed report and the recorded digest. This hook makes a second read
// of the same path return different bytes and counts the reads, so a command
// that parses one snapshot and digests another cannot pass unnoticed. A command
// that reads once never sees the replacement.
import fs from 'node:fs';

const target = process.env.EVIDENCE_SWAP_PATH;
const replacementPath = process.env.EVIDENCE_SWAP_REPLACEMENT;
const countPath = process.env.EVIDENCE_SWAP_COUNT;

if (target && replacementPath && countPath) {
  const readFileSync = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function patchedReadFileSync(file, ...rest) {
    if (String(file) === target) {
      reads += 1;
      fs.writeFileSync(countPath, String(reads));
      if (reads > 1) return readFileSync.call(this, replacementPath, ...rest);
    }
    return readFileSync.call(this, file, ...rest);
  };
}
