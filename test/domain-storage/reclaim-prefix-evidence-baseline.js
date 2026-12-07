// Reverse the reclaim's single-pass prefix evidence round before older pinned
// baselines reconstruct their trees.
//
// `planLogPrune()` now hands every row it authenticates to the caller
// (`onVerified`), so a reclaim projects the prefix it is about to discard from
// those records (`consumeVerified`) instead of decoding, parsing and verifying
// the same bytes a second time. That is the newest change to
// `lib/domain-storage.js`, so its three hunks have to be undone before any older
// round: the anchors and pins below describe the source without it. Each anchor
// must occur exactly once, and the reversed source is pinned to the commit this
// round started from, so a stale hunk cannot silently reconstruct something else.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const PINS = {
  "lib/domain-storage.js": "3260125f8af80ee1dfbaf52633e31392c7ae58a062752d660fa4888607a12631",
};

const HUNKS = [
  {
    file: "lib/domain-storage.js",
    post:
      "  /**\n   * The evidence the rows of one prefix carry, per experiment.\n   *\n   * It is the same projection the hydration chain reads (`readEventBridgeEvidence`\n   * via the shared index), applied to the rows that are about to be discarded.\n   * Only experiments the prefix actually mentions are considered: a record that\n   * another experiment's rows already carry loses nothing when this prefix goes.\n   *\n   * The rows are fed in by `planLogPrune()` as it authenticates them, so the\n   * discarded bytes are parsed and verified once for both the floor and this\n   * projection. `onVerified` therefore accepts only the records that function\n   * hands out; `entries()` reads the resulting state.\n   */\n  function prefixEvidenceFrom(writer) {\n    const index = createEventBridgeEvidenceIndex({ key: config.eventBridgeKey, trustedWriters: [writer] });\n    const mentioned = new Set();\n    return {\n      onVerified(verified) {\n        const routed = index.consumeVerified(verified);\n        if (routed) mentioned.add(routed.experimentId);\n      },\n      entries() {\n        const entries = [];\n        for (const experimentId of index.experimentIds()) {\n          if (!mentioned.has(experimentId)) continue;\n          const evidence = index.project(experimentId);\n          if (evidence) entries.push({ experimentId, evidence });\n        }\n        return entries;\n      },\n    };\n  }\n",
    pre:
      "  /**\n   * The evidence the rows of one prefix carry, per experiment.\n   *\n   * It is the same projection the hydration chain reads (`readEventBridgeEvidence`\n   * via the shared index), applied to the bytes that are about to be discarded.\n   * Only experiments the prefix actually mentions are considered: a record that\n   * another experiment's rows already carry loses nothing when this prefix goes.\n   */\n  function prefixEvidence(prefix, writer) {\n    const index = createEventBridgeEvidenceIndex({ key: config.eventBridgeKey, trustedWriters: [writer] });\n    const mentioned = new Set();\n    for (const line of prefix.toString('utf8').split('\\n')) {\n      const routed = index.consume(line);\n      if (routed) mentioned.add(routed.experimentId);\n    }\n    const entries = [];\n    for (const experimentId of index.experimentIds()) {\n      if (!mentioned.has(experimentId)) continue;\n      const evidence = index.project(experimentId);\n      if (evidence) entries.push({ experimentId, evidence });\n    }\n    return entries;\n  }\n",
  },
  {
    file: "lib/domain-storage.js",
    post:
      "    const logStat = fs.statSync(source.file, { bigint: true });\n    const evidenceIndex = prefixEvidenceFrom(writer);\n    const plan = planLogPrune({ buffer: source.bytes, key, writer, applied: recovered, retainRecords,\n      identity: { dev: logStat.dev, ino: logStat.ino }, onVerified: evidenceIndex.onVerified });\n    if (!plan) return { status: 'nothing-absorbed', bytes: source.bytes.length };\n    const evidence = evidenceIndex.entries();\n",
    pre:
      "    const logStat = fs.statSync(source.file, { bigint: true });\n    const plan = planLogPrune({ buffer: source.bytes, key, writer, applied: recovered, retainRecords,\n      identity: { dev: logStat.dev, ino: logStat.ino } });\n    if (!plan) return { status: 'nothing-absorbed', bytes: source.bytes.length };\n    const evidence = prefixEvidence(source.bytes.subarray(0, plan.prefixBytes), writer);\n",
  },
  {
    file: "lib/domain-storage.js",
    post:
      "            const logStat = fs.statSync(source.file, { bigint: true });\n            const evidenceIndex = prefixEvidenceFrom(eventBridgeWriterName());\n            const plan = planLogPrune({ buffer: source.bytes, key: config.eventBridgeKey, writer: eventBridgeWriterName(),\n              applied: domain.global.get().applied, retainRecords,\n              identity: { dev: logStat.dev, ino: logStat.ino }, onVerified: evidenceIndex.onVerified });\n            report.log = plan\n              ? { status: 'would-discard', bytes: source.bytes.length, discardedBytes: plan.prefixBytes, discardedRecords: plan.boundaryRecords,\n                  retainedBytes: plan.tail.bytes, prunedMarkers: plan.prunable.length,\n                  evidence: evidenceIndex.entries().length }\n",
    pre:
      "            const logStat = fs.statSync(source.file, { bigint: true });\n            const plan = planLogPrune({ buffer: source.bytes, key: config.eventBridgeKey, writer: eventBridgeWriterName(),\n              applied: domain.global.get().applied, retainRecords,\n              identity: { dev: logStat.dev, ino: logStat.ino } });\n            report.log = plan\n              ? { status: 'would-discard', bytes: source.bytes.length, discardedBytes: plan.prefixBytes, discardedRecords: plan.boundaryRecords,\n                  retainedBytes: plan.tail.bytes, prunedMarkers: plan.prunable.length,\n                  evidence: prefixEvidence(source.bytes.subarray(0, plan.prefixBytes), eventBridgeWriterName()).length }\n",
  },
];

export function reverseReclaimPrefixEvidenceRound(file, source) {
  if (PINS[file] === undefined) return source;
  for (const { file: target, post, pre } of HUNKS) {
    if (target !== file) continue;
    assert.equal(source.split(post).length - 1, 1, `${file}: reclaim prefix evidence reversal anchor must occur exactly once`);
    source = source.replace(post, pre);
  }
  assert.equal(createHash("sha256").update(source).digest("hex"), PINS[file],
    `${file}: reversed source must equal the commit this round started from`);
  return source;
}
