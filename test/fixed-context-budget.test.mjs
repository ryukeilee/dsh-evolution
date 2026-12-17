// The model-facing registration is paid on every model request of a session.
//
// This test pins the three properties the fixed-context reduction is allowed to
// change without giving back:
//   1. the tool names and the parameter *structure* (keys, types, required sets)
//      are unchanged - only prose and descriptions were compressed. The one
//      approved exception is the Propose–Probe–Compose extension, which adds
//      `evolution_plan` and `evolution_probe` and the optional propose fields
//      pinned below;
//   2. the fixed text stays inside 80% of the bytes measured on origin/main
//      `25d6200`, extended by the measured allowance for those two tools (see
//      the constants and formula below; `docs/performance/axis-token-audit.md`
//      holds the ruler and `docs/performance/fixed-context-token-reduction-20261109.md`
//      the reduction and the real-provider token measurement);
//   3. every safety/authorization/lifecycle fact the old text carried is still
//      discoverable in the combined model-facing text (system + descriptions +
//      compiled parameter JSON) after whitespace normalization - the old and new
//      texts wrap lines differently, so a raw `includes` would be a false pass.
//
// The capture goes through `scripts/benchmarks/fixed-context/fixture.mjs`, which
// mounts the official Tools/SystemPrompt plugins and calls the production
// `apply()`, so the compiled schemas here are the ones a host registers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { fixture } from '../scripts/benchmarks/fixed-context/fixture.mjs';
import { EVOLUTION_TOOLS } from '../lib/registration.js';

/** Measured UTF-8 bytes per request on origin/main `25d6200`, audit ruler:
 *  systemText + per-tool name + description + compact parameters JSON. */
const ORIGIN_FIELDS_BYTES = 9716;
/** Same fields plus the compact tool array envelope (`JSON.stringify`). */
const ORIGIN_WIRE_BYTES = 10147;

/** Approved fixed-context allowance for the two new tools.
 *
 *  `evolution_plan` and `evolution_probe` are an approved capability extension
 *  (Propose–Probe–Compose), not a regression of the fixed-context reduction: the
 *  origin reduction left only 98 B of fields headroom, so any new tool surface
 *  necessarily exceeds the untouched 80% target. The allowance is the smallest
 *  value that keeps the *same* 20% reduction target over the extended baseline,
 *  re-measured with the fixture in this file on 2026-11-11 after the probe
 *  safety sentence (including delegation/background refusal) was added:
 *
 *    text   = 2577 B (systemText, 12 tools registered)
 *    fields = systemText + names + descriptions + compiled parameter JSON
 *           = 10217 B;
 *    wire   = systemText + JSON.stringify({name, description, parameters}[])
 *           = 10734 B;
 *    allowance = ceil(ceil((actual - floor(origin * 0.8)) / 0.8) / 50) * 50
 *              = 3100 B fields / 3300 B wire (rounded up once more to leave a
 *                small wording headroom: 3150 / 3350).
 *
 *  The 2026-11-11 cross-entry sharing extension adds the optional
 *  `evolution_promote.targetProfiles` approval scope (acp/web, which is never
 *  implied by `confirmation:true`) plus one system-prompt sentence stating that
 *  only a stable commit publishes it and that consumers re-verify digest,
 *  services and host compatibility before mounting. That is a capability
 *  extension, and the measured allowance above keeps the same "20% smaller than
 *  the extended baseline" target instead of an unbounded budget.
 *
 *  The 2026-11-13 unified self-evolution review extension replaces the
 *  evolution_plan description with the stable+experience review and adds one
 *  self-evolution section to the system text (revalidate before any source
 *  change, smallest fix for a current-host failure, restart without a source
 *  change, operator action, explicit no-action). Re-measured with the fixture in
 *  this file on 2026-11-13:
 *
 *    text   = 3819 B (systemText, 12 tools registered)
 *    fields = systemText + names + descriptions + compiled parameter JSON
 *           = 11740 B;
 *    wire   = systemText + JSON.stringify({name, description, parameters}[])
 *           = 12257 B;
 *    allowance = ceil(ceil((actual - floor(origin * 0.8)) / 0.8) / 50) * 50
 *              = 5000 B fields / 5200 B wire (rounded up once more to leave a
 *                small wording headroom: 5050 / 5250).
 *
 *  The 2026-11-17 honest-benefit extension adds the optional
 *  `evolution_propose.benefitModel` (workflow | capability), so a workflow-goal
 *  proposal can require a probe-proven workflow before/after. Re-measured with
 *  the fixture in this file on 2026-11-17:
 *
 *    text   = 3819 B (unchanged);
 *    fields = 11902 B;
 *    wire   = 12419 B;
 *    allowance = ceil(ceil((actual - floor(origin * 0.8)) / 0.8) / 50) * 50
 *              = 5200 B fields / 5400 B wire.
 *
 *  The paired-workload schema adds kind, candidateName, resultPath and expected.
 *  Measured 2026-11-17: fields 12122 B / wire 12639 B (text unchanged); the
 *  same formula yields 5450 B fields / 5700 B wire.
 *
 *  The 2026-11-18 task-coupled verification extension adds
 *  `evolution_propose.improvement` (tool | context-policy),
 *  `evolution_measure.taskId`, and `evolution_measure.observation.taskBenefit`
 *  (the paired real-session artifact a workflow claim is bound to). Measured
 *  with the fixture in this file on 2026-11-18: text 3819 B (unchanged),
 *  fields 12427 B, wire 12944 B; the same formula yields 5850 B fields /
 *  6050 B wire. No prose was added, so the budget is not widened for wording.
 *
 *  The 2026-11-23 usage-evidence extension adds one sentence to the system text:
 *  a `review-retirement` action names the evidence and the reversible command and
 *  waits for the owner; the agent never disables a published plugin itself.
 *  Measured with the fixture in this file on 2026-11-23:
 *
 *    text   = 4077 B (systemText, 12 tools registered);
 *    fields = 12685 B;
 *    wire   = 13202 B;
 *    allowance = ceil(ceil((actual - floor(origin * 0.8)) / 0.8) / 50) * 50
 *              = 6150 B fields / 6400 B wire.
 *
 *  The 2026-11-24 canary-obligation extension adds the optional
 *  `evolution_promote.canaryVerification` descriptor (functional check binding
 *  and per-experiment observation floor) and `evolution_canary_observe.verificationKind`.
 *  Measured with the fixture in this file on 2026-11-24: text 4077 B (unchanged),
 *  fields 13338 B, wire 13855 B. The follow-up review added the independent
 *  `evolution_promote.canaryWindow` floor so tool-form tasks also honor their
 *  declared observation count; re-measured fields 13514 B / wire 14031 B.
 *  The same formula yields 7200 B fields / 7400 B wire, rounded up once more
 *  for wording headroom.
 *
 *  The 2026-12-16 multi-check validation extension adds the bounded optional
 *  `evolution_promote.canaryVerification.checks` array (1-8 read-only checks)
 *  so a multi-file task can carry every declared functional check through the
 *  kernel journal. Without increasing the 2026-11-24 allowance, the added
 *  schema omits a duplicate nested description and the directly touched
 *  `evolution_promote` descriptions are shortened. Measured with this fixture
 *  on 2026-12-16: text 4077 B (unchanged), fields 13506 B, wire 14023 B, both
 *  inside the existing 13572 B / 14077 B budgets. The parameter structure pin
 *  changes only by the new optional `checks` array; the single-check fields and
 *  historical schedule stay unchanged.
 *
 *  So the assertion below is still "at least 20% smaller than the extended
 *  baseline", not an unbounded budget. Adding prose or another tool must stay
 *  inside the existing allowance or be justified to the owner before raising it. */
const FIELDS_ALLOWANCE_BYTES = 7250;
const WIRE_ALLOWANCE_BYTES = 7450;
const BASELINE_FIELDS_BYTES = ORIGIN_FIELDS_BYTES + FIELDS_ALLOWANCE_BYTES;
const BASELINE_WIRE_BYTES = ORIGIN_WIRE_BYTES + WIRE_ALLOWANCE_BYTES;

/** The accepted budget is the 20% reduction target, not the measured candidate. */
const FIELDS_BUDGET = Math.floor(BASELINE_FIELDS_BYTES * 0.8);
const WIRE_BUDGET = Math.floor(BASELINE_WIRE_BYTES * 0.8);

// Parameter *semantics* are frozen: same names, types, item shapes, nesting and
// required sets as origin/main `25d6200`. Descriptions are deliberately not part
// of this pin - they are the prose that was compressed - so re-adding a
// description or rewording one does not require editing this fixture.
// Recompute only for an intended parameter-semantics change.
const EXPECTED_PARAMETER_STRUCTURE = JSON.parse(`{
 "evolution_doctor": {"required":[],"properties":{"repair":{"type":"boolean"},"composition":{"type":"boolean"}}},
 "evolution_history": {"required":[],"properties":{"collection":{"type":"string"},"limit":{"type":"number"},"query":{"type":"string"},"target":{"type":"string"},"impactScope":{"type":"array","items":{"type":"string"}}}},
 "evolution_maintain": {"required":[],"properties":{"dryRun":{"type":"boolean"},"confirmation":{"type":"boolean"},"archives":{"type":"boolean"},"log":{"type":"boolean"},"retainRecords":{"type":"number"}}},
 "evolution_runtime_inspect": {"required":[],"properties":{}},
 "evolution_plan": {"required":[],"properties":{"focus":{"type":"string"},"minOccurrences":{"type":"number"},"limit":{"type":"number"}}},
 "evolution_propose": {"required":["why","target","impactScope","successMetrics"],"properties":{"why":{"type":"string"},"target":{"type":"string"},"impactScope":{"type":"array","items":{"type":"string"}},"successMetrics":{"type":"array","items":{"type":"string"}},"risk":{"type":"string"},"strategy":{"type":"string"},"rootCause":{"type":"string"},"benefitModel":{"type":"object","required":[],"properties":{"kind":{"type":"string"},"metric":{"type":"string"}}},"improvement":{"type":"string"},"lossKinds":{"type":"array","items":{"type":"string"}},"targets":{"type":"object","required":[],"properties":{"components":{"type":"array","items":{"type":"string"}},"plugins":{"type":"array","items":{"type":"string"}},"configurations":{"type":"array","items":{"type":"string"}}}}}},
 "evolution_trial": {"required":["experimentId","composition"],"properties":{"experimentId":{"type":"string"},"idPrefix":{"type":"string"},"composition":{"type":"object","required":["name","purpose","code"],"properties":{"name":{"type":"string"},"purpose":{"type":"string"},"code":{"type":"object","required":["host"],"properties":{"host":{"type":"string"},"client":{"type":"string"}}}}}}},
  "evolution_probe": {"required":["experimentId","phase","scenario"],"properties":{"experimentId":{"type":"string"},"phase":{"type":"string"},"scenario":{"type":"object","required":["id","steps"],"properties":{"id":{"type":"string"},"description":{"type":"string"},"kind":{"type":"string"},"repetitions":{"type":"number"},"steps":{"type":"array","items":{"type":"object","required":["name"],"properties":{"name":{"type":"string"},"arguments":{"type":"json"},"role":{"type":"string"},"absentInBaseline":{"type":"boolean"},"candidateName":{"type":"string"},"resultPath":{"type":"array","items":{"type":"string"}},"expected":{"type":"json"}}}}}}}},
 "evolution_measure": {"required":["experimentId","observation"],"properties":{"experimentId":{"type":"string"},"taskId":{"type":"string"},"observation":{"type":"object","required":["solvesProblem"],"properties":{"solvesProblem":{"type":"boolean"},"sideEffects":{"type":"array","items":{"type":"string"}},"orphanResources":{"type":"array","items":{"type":"string"}},"performanceChange":{"type":"json"},"errorChange":{"type":"json"},"metrics":{"type":"object"},"beforeMetrics":{"type":"object"},"afterMetrics":{"type":"object"},"observationWindow":{"type":"json"},"sampleCount":{"type":"number"},"benefitEvidence":{"type":"string"},"repeatable":{"type":"boolean"},"regressionPassed":{"type":"boolean"},"reversible":{"type":"boolean"},"cleanupEvidence":{"type":"string"},"taskBenefit":{"type":"json"}}}}},
 "evolution_revert": {"required":["experimentId"],"properties":{"experimentId":{"type":"string"}}},
 "evolution_promote": {"required":["experimentId"],"properties":{"experimentId":{"type":"string"},"confirmation":{"type":"boolean"},"targetProfiles":{"type":"array","items":{"type":"string"}},"canaryVerification":{"type":"object","required":[],"properties":{"tool":{"type":"string"},"arguments":{"type":"object"},"resultPath":{"type":"array","items":{"type":"string"}},"expected":{"type":"json"},"checks":{"type":"array","items":{"type":"object","required":[],"properties":{"tool":{"type":"string"},"arguments":{"type":"object"},"resultPath":{"type":"array","items":{"type":"string"}},"expected":{"type":"json"}}}},"observations":{"type":"number"},"workload":{"type":"json"},"samples":{"type":"json"}}},"canaryWindow":{"type":"number"}}},
 "evolution_canary_observe": {"required":["experimentId","startupVerified","componentHealth","dependenciesPresent","metricRegression","barrier"],"properties":{"experimentId":{"type":"string"},"startupVerified":{"type":"boolean"},"componentHealth":{"type":"string"},"dependenciesPresent":{"type":"boolean"},"metricRegression":{"type":"boolean"},"metrics":{"type":"object"},"evidence":{"type":"object"},"verificationKind":{"type":"string"},"barrier":{"type":"object","required":["id","reached"],"properties":{"id":{"type":"string"},"reached":{"type":"boolean"}}}}}
}`);

function shapeOf(schema) {
  if (schema && schema.type === 'object' && schema.properties && typeof schema.properties === 'object') {
    return {
      type: 'object',
      required: schema.required ?? [],
      properties: Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, shapeOf(value)])),
    };
  }
  if (schema && schema.type === 'array') return { type: 'array', items: shapeOf(schema.items ?? {}) };
  // `normalizeSchema` projects the author-side `type: "json"` (and any untyped
  // description-only node) to an unconstrained JSON schema.
  return { type: (schema && schema.type) || 'json' };
}

function structureOf(tools) {
  return Object.fromEntries(tools.map((tool) => [tool.name, {
    required: tool.parameters.required ?? [],
    properties: Object.fromEntries(Object.entries(tool.parameters.properties ?? {}).map(([key, value]) => [key, shapeOf(value)])),
  }]));
}

const utf8 = (value) => Buffer.byteLength(value, 'utf8');

/** Every must-preserve fact from the pre-reduction text, as one assertion row.
 *  `matcher` is a RegExp or a predicate over the normalized combined text. */
const CONTRACT = [
  ['no second runtime', /second registry/i, /effect tracker/i],
  ['official disposer rule', /ctx\.effect\(\)/, /ctx\.on\(\)/, /disposer/i],
  ['root-cause rule', /root-cause experiment/i],
  ['lifecycle order', (text) => ['evolution_runtime_inspect', 'evolution_propose', 'evolution_trial',
    'evolution_measure', 'evolution_revert', 'evolution_promote']
    .map((name) => text.indexOf(name))
    .every((index, position, indexes) => index >= 0 && (position === 0 || index > indexes[position - 1]))],
  ['discovery order includes plan and probe', (text) => ['evolution_plan', 'evolution_propose',
    'evolution_probe', 'evolution_trial', 'evolution_measure', 'evolution_revert', 'evolution_promote']
    .map((name) => text.indexOf(name))
    .every((index, position, indexes) => index >= 0 && (position === 0 || index > indexes[position - 1]))],
  ['plan is a read-only unified stable and experience review', /one read-only review/i, /previously published stable plugins/i, /evidence-ranked (Cordis-plugin )?candidates/i],
  ['plan never starts an experiment by itself', /returns an explicit no-action result/i, /starts no experiment/i],
  ['revalidation precedes source changes', /revalidation after a host change/i, /never edit, regenerate or re-promote its source/i],
  ['incompatible stable plugins use the smallest fix through the existing gates', /proven incompatible or failed on the current host/i, /smallest fix/i, /baseline probe, trial, candidate probe/i],
  ['no-action stops instead of inventing a plugin', /nextActions is empty/i, /report no-action and stop/i, /never invent a plugin, target or benefit/i],
  ['Desktop remains the only promotion authority', /Promotion is Desktop-only/i, /targetProfiles approves acp\/web/i],
  ['probe runs its scenarios through the official tool pipeline', /runs each fixed probe scenario/i, /official tool pipeline/i, /raw samples/i],
  ['measure derives its metrics from probe samples', /derives before\/after metrics/i, /ignores caller-supplied metrics/i],
  ['conclusions are written back with applicability', /experiment conclusion/i, /DSH\/Cordis applicability/i, /same conditions/i],
  ['proven-ineffective strategy is refused', /proven ineffective/i, /same target and applicability/i, /refused/i],
  ['strict order wording', /(exactly in this order|strict order)/i],
  ['dispose through Cordis first', /dispose through Cordis/i],
  ['promotion is Host-only', /Host-only/i],
  ['trial is approval-aware', /approval-aware/i],
  ['all promotion gates', /(every gate|eight)/i, /runtime recovery/i],
  ['owner confirmation required', /owner confirmation/i],
  ['stable commit from barriers', /stable commit/i, /startup/i, /dependencies/i],
  ['promotion persists a durable row/archive pointer for the next session', /durable Plugin row/i, /archive pointer/i, /next session/i],
  ['rollback to last known good', /last known good/i],
  ['recall is advisory', /advisory/i],
  ['recall trigger', /experienceRecall/, /evolution_history/, /query/i],
  ['no repeat without a new hypothesis', /new hypothesis/i],
  ['maintain is the only capacity operation', /only capacity operation/i, /(never a schedule|owner action)/i],
  ['maintain requires confirmation: true', /confirmation: true/i],
  ['evidence externalized before log discard', /externaliz/i, /event.log prefix/i],
  ['maintain refuses without discarding', /without discarding anything/i, /unreadable/i, /pending transaction/i],
  ['unreadable log is refused', /unreadable log/i],
  ['markers pruned behind a retention floor', /markers behind a durable retention floor/i],
  ['authenticated log bytes', /authenticated log bytes/i],
  ['unconfirmed promote is an owner decision', /(owner-confirmation result|read-only confirmation request)/i],
  ['beforeMetrics is the baseline', /baseline metrics (captured )?before the trial/i],
  ['afterMetrics is post-window', /after the (trial )?observation window/i],
  ['doctor repairs are safe and idempotent, journal rollback needs restart', /idempotent/i, /promotion-journal/i],
  ['revert proves the runtime signature', /signature/i, /baseline/i],
  ['trial is owned by the Host Runner', /Host Runner/i],
  ['history is bounded and non-sensitive', /bounded/i, /non-sensitive/i],
  ['observationWindow accepts a string or positive number', /string or positive number/i],
];

test('fixed model context keeps its contract and stays inside the 20% budget', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'evolution-fixed-context-'));
  let captured;
  try {
    captured = await fixture(root);
    const { text, tools } = captured;

    await t.test('the declared tool surface and parameter structure are unchanged', () => {
      assert.deepEqual(tools.map((tool) => tool.name).sort(), [...EVOLUTION_TOOLS].sort());
      assert.deepEqual(structureOf(tools), EXPECTED_PARAMETER_STRUCTURE);
      for (const tool of tools) {
        assert.ok(tool.description.length > 0, `${tool.name}: description stays model-visible`);
      }
    });

    await t.test('the fixed context is at least 20% smaller than the origin/main baseline', () => {
      const fieldsBytes = utf8(text) + tools.reduce((total, tool) =>
        total + utf8(tool.name) + utf8(tool.description) + utf8(JSON.stringify(tool.parameters)), 0);
      const wire = tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
      const wireBytes = utf8(text) + utf8(JSON.stringify(wire));
      assert.ok(fieldsBytes <= FIELDS_BUDGET,
        `fixed fields ${fieldsBytes} B exceed the ${FIELDS_BUDGET} B budget (baseline ${BASELINE_FIELDS_BYTES} B)`);
      assert.ok(wireBytes <= WIRE_BUDGET,
        `compact wire envelope ${wireBytes} B exceeds the ${WIRE_BUDGET} B budget (baseline ${BASELINE_WIRE_BYTES} B)`);
    });

    await t.test('every safety, authorization and lifecycle fact is still discoverable', () => {
      const combined = [text, ...tools.map((tool) =>
        `${tool.name} ${tool.description} ${JSON.stringify(tool.parameters)}`)].join(' ').replace(/\s+/g, ' ');
      for (const [fact, ...matchers] of CONTRACT) {
        const present = matchers.every((matcher) =>
          typeof matcher === 'function' ? matcher(combined) : matcher.test(combined));
        assert.ok(present, `missing: ${fact}`);
      }
    });
  } finally {
    await captured?.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
