// Regression coverage for the projection/snapshot paths that used to rebuild
// the same list (or the same normalized query) more than once per call. The
// assertions are behavioural: the values and shapes must not change, so a later
// refactor cannot trade correctness for the saved work.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EvolutionMemory } from "../../lib/orchestrator.js";
import { EvolutionObservationStore } from "../../lib/dockyard-domain/observation.js";
import { EvolutionStrategyMemory } from "../../lib/dockyard-domain/continuous/strategy.js";
import { CapabilityRegistry } from "../../lib/dockyard-domain/governance/capability-registry.js";

function observationStore(entries) {
  const store = new EvolutionObservationStore({
    memory: { recordObservation: async () => null, recordKnowledgeEvent: async () => null, stateStore: null },
  });
  store.entries = entries;
  return store;
}

test("observation list normalizes a primitive query once without changing the filter result", () => {
  const store = observationStore([
    { id: "a", patternKey: "request-timeout", observedAt: "2026-10-07T00:00:00.000Z" },
    { id: "b", patternKey: "request-<n>-timeout", observedAt: "2026-10-07T00:00:01.000Z" },
    { id: "c", patternKey: "other", observedAt: "2026-10-07T00:00:02.000Z" },
  ]);
  assert.deepEqual(store.list({ patternKey: "request-12-timeout" }).map((entry) => entry.id), ["b"]);
  assert.deepEqual(store.list({ patternKey: "REQUEST-TIMEOUT" }).map((entry) => entry.id), ["a"]);
  assert.deepEqual(store.list({ patternKey: null }).map((entry) => entry.id), ["a", "b", "c"]);
  assert.deepEqual(store.list({ patternKey: "" }).map((entry) => entry.id), ["a", "b", "c"]);
  assert.deepEqual(store.list().map((entry) => entry.id), ["a", "b", "c"]);
  // A non-primitive query keeps the per-entry call, so a stateful `toString`
  // sees exactly the same number of invocations as before.
  let calls = 0;
  const query = { toString() { calls += 1; return "other"; } };
  assert.deepEqual(store.list({ patternKey: query }).map((entry) => entry.id), ["c"]);
  assert.equal(calls, 3);
  // The returned entries are detached copies.
  store.list()[0].id = "mutated";
  assert.equal(store.entries[0].id, "a");
});

test("strategy snapshot reports counts for the lists it returns", () => {
  const memory = new EvolutionStrategyMemory({ maxEntries: 10 });
  memory.list = () => [{ id: "s-1" }, { id: "s-2" }];
  memory.listMutations = () => [{ id: "m-1" }];
  const snapshot = memory.snapshot();
  assert.deepEqual(snapshot.strategies.map((entry) => entry.id), ["s-1", "s-2"]);
  assert.deepEqual(snapshot.mutations.map((entry) => entry.id), ["m-1"]);
  assert.equal(snapshot.count, 2);
  assert.equal(snapshot.mutationCount, 1);
  // An empty projection still reports zeroes rather than undefined.
  memory.list = () => [];
  memory.listMutations = () => [];
  assert.deepEqual(memory.snapshot(), { strategies: [], mutations: [], count: 0, mutationCount: 0 });
});

test("capability snapshot counts active lifecycle states in the capabilities it returns", () => {
  const registry = Object.create(CapabilityRegistry.prototype);
  registry.store = { data: { capabilities: [
    { id: "c-1", lifecycleState: "active" },
    { id: "c-2", lifecycleState: "promoted" },
    { id: "c-3", lifecycleState: "archived" },
  ] } };
  const snapshot = registry.snapshot();
  assert.deepEqual(snapshot.capabilities.map((entry) => entry.id), ["c-1", "c-2", "c-3"]);
  assert.equal(snapshot.activeCount, 2);
  registry.store = { data: { capabilities: [] } };
  assert.deepEqual(registry.snapshot(), { capabilities: [], activeCount: 0 });
});

test("failure memory retains on record and load without changing the public snapshots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "domain-retain-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "evolution-memory.json");
  const memory = new EvolutionMemory({ file, maxEntries: 2 });
  memory.record({ problem: "one", at: "2026-10-07T00:00:01.000Z" });
  memory.record({ problem: "two", at: "2026-10-07T00:00:02.000Z" });
  const recorded = memory.record({ problem: "three", at: "2026-10-07T00:00:03.000Z" });
  assert.equal(recorded.duplicate, false);
  assert.equal(recorded.entry.problem, "three");
  // Recording still trims to `maxEntries`, oldest first.
  assert.deepEqual(memory.snapshot().entries.map((entry) => entry.problem), ["two", "three"]);
  // A repeated record is deduplicated, counted and moved to the newest slot.
  const repeated = memory.record({ problem: "two", at: "2026-10-07T00:00:04.000Z" });
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.entry.count, 2);
  assert.deepEqual(memory.snapshot().entries.map((entry) => entry.problem), ["three", "two"]);
  // The returned entry is detached from the retained state.
  repeated.entry.count = 99;
  assert.equal(memory.snapshot().entries.find((entry) => entry.problem === "two").count, 2);
  // `compact()` keeps returning the post-trim snapshot, and `load()` stays trimmed.
  assert.deepEqual(memory.compact().entries.map((entry) => entry.problem), ["three", "two"]);
  const reloaded = new EvolutionMemory({ file, maxEntries: 2 });
  assert.deepEqual(reloaded.load().entries.map((entry) => entry.problem), ["three", "two"]);
  assert.equal(JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(file, "utf8"))).entries.length, 2);
});

// `redact()` built its projection with `output[entryKey] = normalized`, which for
// an own key named `__proto__` - which `JSON.parse()` really creates, so a
// caller's request metadata can carry one - reaches `Object.prototype`'s
// `__proto__` setter instead of defining a property. `safeRecord()` therefore
// dropped the payload and made it the projection's prototype: every later field
// read inherited it, and `authority.js` stringifies `safeRecord(metadata)` into
// its irreversible-risk scan, so a marker hidden under that key was invisible to
// the scan and the action it should have required confirmation for stayed
// allowed. The pairs are now defined with `Object.fromEntries()`.
test("governance redaction keeps an own __proto__ key visible to the risk scan", async () => {
  const { safeRecord, readonlyProjection } = await import("../../lib/dockyard-domain/governance/helpers.js");
  const { containsIrreversibleRisk } = await import("../../lib/dockyard-domain/governance/trust-root.js");
  const { decideEvolutionAction } = await import("../../lib/dockyard-domain/governance/authority.js");
  const metadata = JSON.parse('{"__proto__":{"git-reset-hard":true},"note":"harmless"}');
  const safe = safeRecord(metadata);
  assert.ok(Object.hasOwn(safe, "__proto__"), "the key must survive redaction as an own property");
  assert.equal(Object.getPrototypeOf(safe), Object.prototype, "the payload must not become the projection prototype");
  assert.deepEqual(Object.keys(safe).sort(), ["__proto__", "note"]);
  assert.equal(safe["git-reset-hard"], undefined, "a field the payload did not own at this level is not readable");
  assert.equal(JSON.stringify(safe), '{"__proto__":{"git-reset-hard":true},"note":"harmless"}');
  // The serialized form the risk scan reads carries the payload again, so the
  // marker reaches the decision instead of being dropped by the redactor.
  assert.equal(containsIrreversibleRisk(JSON.stringify(safeRecord({ metadata: {} }))), false);
  assert.equal(containsIrreversibleRisk(JSON.stringify(safe)), true);
  const request = { kind: "capability.promote", target: "capability:demo", metadata };
  assert.equal(decideEvolutionAction(request).allowed, false);
  assert.ok(decideEvolutionAction(request).reasons.includes("explicit_user_confirmation_required_for_irreversible_risk"));
  // An explicit confirmation still satisfies exactly that requirement.
  assert.equal(decideEvolutionAction({ ...request, confirmation: true }).allowed, true);
  // Redaction still drops a sensitive key and still returns a detached value.
  assert.deepEqual(safeRecord({ apiKey: "x", ok: 1 }), { ok: 1 });
  const projected = readonlyProjection(safe);
  assert.equal(projected.note, "harmless");
  assert.equal(projected["__proto__"]["git-reset-hard"], true);
  assert.throws(() => { projected.note = "changed"; }, (error) => error.code === "E_MUTATION_AUTHORITY_REQUIRED");
});

// Fixed-byte pin for the projection above: a payload with no own `__proto__` key
// must redact exactly as the assignment-based implementation did, and this file's
// baselines depend on that shape.
test("governance redaction without an own __proto__ key keeps the pre-fix bytes", async () => {
  const { safeRecord } = await import("../../lib/dockyard-domain/governance/helpers.js");
  const corpus = [
    {},
    { a: 1, b: "two", c: true, d: null },
    { metrics: { latency: 12, successRate: 0.5 }, nested: { deep: [1, 2, { x: "y" }] } },
    { constructor: "ordinary own key", toString: 1, valueOf: [2] },
    { plain_key: "x", token: "y", keep: 1 },
    { date: new Date("2026-10-12T00:00:00.000Z"), error: new Error("boom") },
  ];
  const pinned = [
    "{}",
    '{"a":1,"b":"two","c":true,"d":null}',
    '{"metrics":{"latency":12,"successRate":0.5},"nested":{"deep":[1,2,{"x":"y"}]}}',
    '{"constructor":"ordinary own key","toString":1,"valueOf":[2]}',
    '{"plain_key":"x","keep":1}',
    '{"date":"2026-10-12T00:00:00.000Z","error":{"name":"Error","message":"boom"}}',
  ];
  assert.deepEqual(corpus.map((payload) => JSON.stringify(safeRecord(payload))), pinned);
});

// The redactor compared a key against its needle list without normalizing the
// spelling, so only the one form each needle was written in was caught: `apiKey`
// was dropped and `api_key` / `api-key` were copied through. The key name is
// normalized the way `memory.js` and `observation.js` already do it.
test("governance redaction catches every separator spelling of a credential key", async () => {
  const { safeRecord } = await import("../../lib/dockyard-domain/governance/helpers.js");
  const dropped = ["apiKey", "api_key", "api-key", "API KEY", "accessToken", "access-token", "refreshToken", "refresh_token", "privateKey", "private_key", "password", "clientSecret"];
  for (const key of dropped) assert.deepEqual(safeRecord({ [key]: "SECRET", keep: 1 }), { keep: 1 }, key);
  // The governance needle list keeps `token`, as it always has.
  assert.deepEqual(safeRecord({ token: "SECRET", keep: 1 }), { keep: 1 });
  // An ordinary key that merely contains no needle is still copied.
  assert.deepEqual(safeRecord({ keyword: "hi", keys: [1, 2] }), { keyword: "hi", keys: [1, 2] });
});

// `memory.js` is the domain write boundary: `#append()` redacts the record it is
// handed through `safeRecord()`, so the same spelling-only comparison put a
// credential into `state.json` and the cold archive under every separator
// spelling, and `privateKey` was missed outright because its needle was absent.
// `redact()` drops such a field (`undefined`, not a marker), and that stays: the
// durable shape of a record does not change here.
test("domain memory drops every separator spelling of a credential key before it is persisted", async (t) => {
  const { writeFile, readFile } = await import("node:fs/promises");
  const { EvolutionMemory: DomainMemory } = await import("../../lib/dockyard-domain/index.js");
  const root = await mkdtemp(join(tmpdir(), "domain-credential-spelling-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "state.json");
  let aggregate = { schema: 6, evolution: {} };
  const stateStore = {
    filePath: file,
    load: async () => structuredClone(aggregate),
    update: async (updater) => {
      aggregate = updater(structuredClone(aggregate));
      await writeFile(file, JSON.stringify(aggregate));
      return aggregate;
    },
  };
  const memory = new DomainMemory({ stateStore, mutationAuthority: { assertMutation() {} } });
  await memory.load();
  const secrets = {
    api_key: "sk-live-A", "api-key": "sk-live-B", "API KEY": "sk-live-C",
    privateKey: "sk-live-D", private_key: "sk-live-E", "private-key": "sk-live-F",
  };
  const row = await memory.recordLineage({ id: "lin-1", lineageId: "L", generation: 1,
    evidence: { ...secrets, keep: 1, keys: [1, 2], keyword: "hi" } });
  // Dropped, not replaced: the field is gone from the returned row.
  assert.deepEqual(row.evidence, { keep: 1, keys: [1, 2], keyword: "hi" });
  const durable = await readFile(file, "utf8");
  for (const [key, value] of Object.entries(secrets)) {
    assert.equal(durable.includes(value), false, `${key} must not reach the durable state file`);
  }
  // A payload that owns `__proto__` keeps it as an own data property, and the
  // credential nested under it is dropped rather than promoted to the prototype.
  const ownProto = JSON.parse('{"__proto__":{"private_key":"sk-live-G"},"keep":1}');
  const protoRow = await memory.recordLineage({ id: "lin-2", lineageId: "L", generation: 2, evidence: ownProto });
  assert.ok(Object.hasOwn(protoRow.evidence, "__proto__"), "the key must survive as an own property");
  assert.equal(Object.getPrototypeOf(protoRow.evidence), Object.prototype, "the payload must not become the projection prototype");
  assert.deepEqual(JSON.parse(JSON.stringify(protoRow.evidence)), JSON.parse('{"__proto__":{},"keep":1}'));
  assert.equal((await readFile(file, "utf8")).includes("sk-live-G"), false);
});

// Cluster A1: `redact()` in `memory.js` returned an Error's message verbatim, so
// a credential embedded in the text of an Error object was copied into both the
// returned row and the durable state file. The observation boundary already runs
// its text pass over an Error message; the memory boundary must redact it too
// while keeping the non-sensitive part of the message.
test("domain memory redacts credential shapes inside an Error message before returning and persisting", async (t) => {
  const { writeFile, readFile } = await import("node:fs/promises");
  const { EvolutionMemory: DomainMemory } = await import("../../lib/dockyard-domain/index.js");
  const root = await mkdtemp(join(tmpdir(), "domain-error-redaction-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "state.json");
  let aggregate = { schema: 6, evolution: {} };
  const stateStore = {
    filePath: file,
    load: async () => structuredClone(aggregate),
    update: async (updater) => {
      aggregate = updater(structuredClone(aggregate));
      await writeFile(file, JSON.stringify(aggregate));
      return aggregate;
    },
  };
  const memory = new DomainMemory({ stateStore, mutationAuthority: { assertMutation() {} } });
  await memory.load();
  const error = new Error("boom api_key=sk-live-ERRORMSG Authorization: Bearer sk-live-BEARER");
  const row = await memory.recordLineage({
    id: "lin-error", lineageId: "L", generation: 1, evidence: { error },
  });
  assert.ok(row.evidence.error.message.includes("boom"), "the non-sensitive part of the message must stay readable");
  assert.equal(row.evidence.error.message.includes("sk-live-ERRORMSG"), false, "the returned row must not carry the api_key value");
  assert.equal(row.evidence.error.message.includes("sk-live-BEARER"), false, "the returned row must not carry the bearer value");
  const durable = await readFile(file, "utf8");
  assert.equal(durable.includes("sk-live-ERRORMSG"), false, "the durable state file must not carry the api_key value");
  assert.equal(durable.includes("sk-live-BEARER"), false, "the durable state file must not carry the bearer value");

  // Control: the observation boundary already redacts an Error message.
  const observation = new EvolutionObservationStore({
    memory: {
      async load() {}, history() { return []; }, async recordObservation(value) { return value; },
      async recordKnowledgeEvent() {}, get hasColdHistory() { return false; },
    },
    clock: () => new Date("2026-10-12T00:00:00.000Z"),
  });
  const observed = await observation.record({
    type: "tool/error", problem: "error redaction", componentId: "plugin:error", evidence: { error },
  });
  assert.ok(observed.evidence.error.message.includes("boom"));
  assert.equal(JSON.stringify(observed).includes("sk-live-ERRORMSG"), false);
  assert.equal(JSON.stringify(observed).includes("sk-live-BEARER"), false);
});

// Cluster A2: `redact()` used one global WeakSet as the cycle guard, so a shared
// non-circular reference at a second path was reported as "[Circular]". The DAG
// must expand at both paths; only a true self-reference stays circular.
test("domain memory keeps a shared object at both DAG positions and only marks true cycles circular", async (t) => {
  const { EvolutionMemory: DomainMemory } = await import("../../lib/dockyard-domain/index.js");
  const root = await mkdtemp(join(tmpdir(), "domain-dag-redaction-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let aggregate = { schema: 6, evolution: {} };
  const stateStore = {
    filePath: join(root, "state.json"),
    load: async () => structuredClone(aggregate),
    update: async (updater) => { aggregate = updater(structuredClone(aggregate)); return aggregate; },
  };
  const memory = new DomainMemory({ stateStore, mutationAuthority: { assertMutation() {} } });
  await memory.load();
  const shared = { host: "example", note: "same" };
  const row = await memory.recordLineage({
    id: "lin-dag", lineageId: "L", generation: 1, evidence: { first: shared, second: shared },
  });
  assert.deepEqual(row.evidence.first, shared);
  assert.deepEqual(row.evidence.second, shared);
  assert.equal(JSON.stringify(row.evidence).includes("[Circular]"), false, "a shared reference is not a cycle");
  const cycle = { label: "loop" };
  cycle.self = cycle;
  const cyclic = await memory.recordLineage({
    id: "lin-cycle", lineageId: "L", generation: 2, evidence: { cycle },
  });
  assert.equal(cyclic.evidence.cycle.self, "[Circular]", "a true self-reference must stay circular");
});
