# Compatibility and blocking dependencies

This repository is the sole development home of the `dsh-evolution` DSH bundle.
It is designed to run only through the official DSH plugin mechanism. This file
records every external dependency, legacy adapter, and unresolved blocker so
none of them is hidden behind an implicit patch.

## Supported versions

### Unified experience development boundary

The bundle includes a runner-independent collector and a dedicated local
SQLite experience adapter, using Node's built-in `node:sqlite`. The `0.2.20`
pinned artifact contains it. Desktop retains the complete manual Evolution flow;
ACP and Web are configured for collection and shared recall only. CLI/TUI is
outside this task. Profile installation does not prove runtime compatibility.

The existing core domain/archive root remains exclusive to Desktop. The
collector does not open `evolution_domain`, change storage-json routing, or
share journal/claim/canary state. Old free-text knowledge is retained in place;
only allowlisted metadata from authenticated structured Evolution facts can be
additively published on restart. Offline free-text legacy history is not
automatically available from ACP/Web. Shared recall remains advisory.

Current evidence and outstanding entry checks are recorded in
`docs/design/unified-experience.md`. The dedicated ACP acceptance drives real
stdio and the official Agent/tool pipeline with a loopback deterministic model
transport; it does not inject simulated host events. Its synthetic provider
usage is not a billing-token measurement. Desktop UI acceptance is separate
from Web host acceptance and must not be inferred from it.

The Desktop task host uses the official `run_code` transport when the
selected agent preset is PTC, and `evolution_probe`'s workload steps use the
same shared bridge (`lib/ptc-transport.js`): a direct step call refused by the
executor is re-issued inside a `run_code` program with the same JSON arguments,
and a transport failure is recorded as an error sample with the uniform
`E_EVOLUTION_PROBE_TRANSPORT` code (the host classification is kept in
`transportCode`). The shared refusal predicate binds the exact tool name and
the executor's `ToolNotFoundError` / `UNKNOWN_TOOL` classification when present,
so an ordinary tool error that quotes the sentence keeps its own path. A pair
containing a transport failure, or a PTC execution cancelled or timed out before
it measured the tool, is insufficient evidence: it records neither a benefit nor
a regression/no-benefit conclusion. Program preparation failures (unparsable
arguments or a missing SDK binding) fail the program as transport failures, and
a caught `ToolCallError` is marked `unmeasured` because that interface cannot
prove the tool body ran. An invalid pair is also kept out of the advisory
evaluator, and a confirmed promotion's gate rejection and its successful revert
both use `learn: false` (no failure memory, no `failure-learned`, no durable
failure fingerprint), so `measure`/`promote`/`revert` all stay
`insufficient-evidence`. Both call sites accept both `dsh-tools` PTC refusal
wordings observed on verified hosts: older hosts (through `0.3.0-rc.1` /
`0.2.2-rc.x`) send ``unknown tool "<name>": only `run_code` is callable directly``
with an optional `` — call `<name>` from inside a `run_code` program instead``
clause, while `0.3.0-rc.2` changed the executor message to ``unknown tool
"<name>"; tools you can call directly: run_code`` (also observed with an
`Error: ` prefix). The shared predicate accepts either wording only as the whole message (one
optional rendered `Error: ` prefix, no other preface or trailing text), bound to
the exact tool name and, when present, the same `ToolNotFoundError` / `UNKNOWN_TOOL`
classification; an ordinary tool error that quotes either sentence keeps its own
path. Both call sites accept the two official `run_code` runtime program formats
observed on verified hosts: the function-body format and `0.3.0-rc.2`'s default
`persistent-in-memory` scoped-REPL (whose runtime rejects a top-level `return`
with `Return statement is not allowed here`). The wrapper programs are
statement-only async IIFEs (`await (async () => { ... })();`) with no top-level
`return` and no top-level lexical declarations, so they execute in both formats
and repeated runs in one persistent scoped-REPL session do not redeclare
bindings. The value travels through one tagged JSON record emitted via the
official captured-output binding (`inspect`, with `console.log` as the fallback)
and returned in `{ logs, outputTruncated?, sandbox? }`; the 0.3.3, 0.4.0, 0.4.1, 0.4.2 and 0.5.0 programs do not
rely on program completion. The real `0.3.0-rc.3` / `0.3.0-rc.4` / `0.4.0-rc.1` /
`0.4.0-rc.2` host probes confirm the same shipped default: `programFormat: "scoped-repl"`,
retained state, a top-level `return` rejected as `CODE_RUN_FAILED`
(`Return statement is not allowed here`), and scoped-REPL allowing a top-level
lexical name to be declared again in a later call; the wrapper still owns no
top-level lexical declaration. DSH `0.4.0-rc.1` removed the plain REPL mode
(only scoped-REPL remains), and its host probe confirms the same wrapper and
captured-output transport still pass; `0.4.0-rc.2` keeps the same dependency set
and module generation with only the new-text-file POSIX mode difference described
below. `ptcWrappedEnvelope` still prefers a legacy `result`
wrapper when present and otherwise parses the tagged record from `logs` with the
existing line-start marker, own-control-field and fail-closed rules. A missing or
malformed projection surfaces as a failed task or a failed probe sample, never
as a silent native fallback or a guessed value. The wrapper programs are
TypeScript, matching the self-evolution preset; a Python PTC flavor is outside
this fix.

| Component | Range |
| --- | --- |
| DSH | `0.2.0-rc.2`, `0.2.1-alpha.1`, `0.2.1-rc.2`, `0.2.2-rc.1`, `0.2.2-rc.2`, `0.2.2-rc.3`, `0.2.2-rc.4`, `0.2.2-rc.5`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.4.0-rc.1` or `0.4.0-rc.2` (exact alternatives, enforced by `peerDependencies`; `0.2.2-rc.1` through `0.2.2-rc.5` require the host `hmr` row disabled, see [The upstream HMR transaction gap](#the-upstream-hmr-transaction-gap-on-022-rc1); `0.3.0-rc.1` through `0.4.0-rc.2` are accepted in that same deployment shape without a host defect being claimed for them) |
| Include | `@deepseek-ai/cordis-plugin-include` exact alternatives `1.0.9`, `1.0.10-alpha.1`, `1.0.10-alpha.2`, `1.0.10`, `~1.1.0`, `1.2.0`, `1.2.1` or `1.3.0` (DSH `0.3.0-rc.3` and `0.3.0-rc.4` declare `~1.2.1`; DSH `0.4.0-rc.1` and `0.4.0-rc.2` declare `~1.3.0`) |
| Node | `^22.19.0 || >=24.0.0` for this bundle. Host requirements are separate and not ours to relax: DSH `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`, `0.4.0-rc.1` and `0.4.0-rc.2` declare `^24.22.3 || >=26.13.1`, DSH `0.2.2-rc.5` declares `>=24.9.0` |
| Bundle format | `dsh.bundle.patch` + profile `dsh.profile.bundles` |
| Retention floor (`0.2.19` ↔ `0.2.20`) | `0.2.19` cannot open an ambiguous floor written by a `0.2.20` reclaim; ordinary floors interoperate both ways ([docs/compatibility/retention-floor.md](https://github.com/ryukeilee/dsh-evolution/blob/main/docs/compatibility/retention-floor.md)) |

Every listed DSH version is verified by a real install run, not by widening a
range. `SUPPORTED_DSH_VERSIONS` in `lib/diagnostics.js` is derived from the
declared alternatives, so a version can only appear there after the acceptance
below passes; a host outside the list is reported `blocked` by `host.version`
with `verified: false`, never accepted silently.

`0.5.0` is the stable successor of `0.4.2`: it appends the thirteenth exact DSH
host `0.4.0-rc.1` (the twelve existing exact hosts through `0.3.0-rc.4` are unchanged,
and `0.2.0-rc.2` through `0.3.0-rc.4` retain their earlier module generations),
adds Include `1.3.0` and names Cordis `~4.3.0` explicitly in the peer range
(the latter is already covered by the existing `^4.0.1`; the range is declarative
and was tested on the resolved `4.3.0`). On `0.4.0-rc.1` the resolved generation
is Cordis `4.3.0`, Include `1.3.0`, loader `1.3.0`, `dsh-tools` /
`dsh-cordis-host-runner` `0.4.0-rc.1` and `js-yaml` `4.3.3`; the bundle's
`engines.node` remains `^22.19.0 || >=24.0.0` while the host itself declares
`^24.22.3 || >=26.13.1` (the isolated acceptance ran on Node 26.15.1). The
host's Cordis 4.3 `EventOptions`, fiber `committed`/`inertia`/`signal`/`task`
fields, dot-to-colon service-name normalization, Include 1.3 entry-YAML codec
and `refresh()` commit seam, `getAll()` catalogue and official
`@deepseek-ai/dsh-tool-registry-ptc` are compatible; the bundle's no-schema,
no-tool-surface, no-authorization and no-gate changes remain unchanged. The
post-`0.4.1` fixes already in `0.4.2` plus the new adapter audit are recorded in
`CHANGELOG.md`; the HMR-enabled hosts (`0.2.0-rc.2`, `0.2.1-alpha.1`,
`0.2.1-rc.2`) still require `application: "applied"` with live switches on both
sides, while `0.2.2-rc.1` through `0.2.2-rc.5` and `0.3.0-rc.1` through
`0.4.0-rc.1` keep the `--no-hmr` deployment shape.

`0.7.0` is the stable successor of `0.6.0`: it appends the fourteenth exact DSH
host `0.4.0-rc.2` and carries three main-chain quality fixes plus two main-chain
performance fixes recorded in `CHANGELOG.md`. `0.4.0-rc.2` has the same
dependency set and module generation as `0.4.0-rc.1` (Cordis `~4.3.0` resolved to
`4.3.0`, Include `~1.3.0` resolved to `1.3.0`, loader `1.3.0`, `js-yaml ^4.3.2`,
host `engines.node: ^24.22.3 || >=26.13.1`); its only observed behavioral
difference is that newly created text files carry POSIX mode `0644`. The bundle
`engines` remains `^22.19.0 || >=24.0.0`. `peerDependencies` only appends
`|| 0.4.0-rc.2` to the exact `@deepseek-ai/dsh`, `@deepseek-ai/dsh-cordis-host-runner`
and `@deepseek-ai/dsh-tools` alternatives; Include, Cordis and `js-yaml` ranges
are unchanged. `lib/cordis-compat.js` only updates the `ToolsService.getAll`
contract note to cover `0.4.0-rc.2`; runtime logic, persistence schema, 12-tool
surface and parameters, authorization source, eight unconditional promotion
gates, Host-only promotion, Cordis trust root and `package.json#files` whitelist
are unchanged. The changed `lib/` modules are `cordis-compat`, `desktop-task-client`,
`event-log-checkpoint`, `orchestrator`, `promoted-consumer` and `promoted-sharing`:
the rollback receipt carries a bounded redacted canary projection (with a minimal
canary fallback under the 2 MiB cap so the crash-window rebuilt archive keeps
`## Canary`), `planLogPrune()` counts the `keep` quota over non-empty complete
records only, `delegate` rejects an existing corrupt/unreadable same-id state
with `E_DESKTOP_TASK_ID_CONFLICT` without writing an orphan request or changing
state bytes, promoted reads bound allocation by file size, and the consumer
projects previous activation rows once into a first-wins map passed to
`evaluateSharedRecord` and both fallbacks. Performance data and its non-memory
boundary: `docs/performance/main-chain-read-buffer-and-row-index-20270101.md`.
The same fourteen exact hosts use the acceptance shape described below (three
HMR-enabled hosts and eleven `--no-hmr` hosts, with `0.4.0-rc.2` using
`--no-hmr --experience-evolution` on Node `24.x` and the rc.3 contract plus
`o4-custom-preset-tool-registration` probes); per-host results are recorded in
`docs/evidence/dsh-<host>.json` and bound by `release/manifest.json`.

`0.8.0` is the stable successor of `0.7.0` and keeps the same fourteen exact
DSH hosts with unchanged host ranges, adapter hooks and blocking diagnostics;
it adds no host, removes no host and does not relax `engines` or
`peerDependencies`. The shipped `evaluation/` directory and
`dsh-evolution-evaluate` CLI are an explicit operator tool, not a host runtime
plugin: they are not loaded by Cordis, are absent from `cordis.patch.yml`,
`exports` and the 12-tool surface, and introduce no new host interface
dependency. `evaluation/manifest.json` pins `toolVersion`, per-file sha256
digests and scenario digests, verified on every CLI launch and by
`pack:check`. A workspace created by `prepare` must be retained: `run` uses
it as the real session working directory (cwd) while `--home` stays a separate
temporary isolated DSH_HOME, and a later Desktop delegate must pass the same
workspace as its request `cwd` so functional checks and canary replay can read
the fixtures. `run` reports `modelCalls` (preflight retries plus all session
attempts) and `usage` (preflight, all session attempts including voided
retries, and total from the model bridge bill; missing usage is marked
incomplete rather than zero), with no budget pre-confirmation, token hard cap,
extra approval step or automatic run. Promotion records gain an optional additive, read-only
descriptive `evidenceScope` on the kernel decision plus an optional shared
published record projection and a bounded review projection; it never
participates in any gate or verdict. This changes no persistence schema or
schema version, tool surface or parameter shape, authorization source, the
eight unconditional gates, conditional gates (`workflowBenefit` / `taskBenefit`
/ `qualityControl`), owner `confirmation: true`, Host-only promotion or
Desktop authority. Old records without the field remain byte-identical, and
unverified/capability/self-report sources stay `insufficient-evidence` without
a scope. The installed-package host acceptance adds a model-free evaluation
CLI check (`scenarios`, `prepare`, `check`, `validate --help`, `modelCalls: 0`)
to the same fourteen-host matrix; the `0.8.0` immutable artifact, pin and
per-host evidence are generated and recorded by the release flow in
`RELEASE.md`, and the fixed point, summaries and per-host records are
authoritative in `release/manifest.json` and `docs/evidence/dsh-<host>.json`.

`0.6.0` is a quality release on top of `0.5.1`: it changes no host
interface, compatibility range, declared host set, persistence schema version,
tool surface or parameter shape, authorization source, or the eight
unconditional promotion gates; Host-only promotion, the Cordis trust root,
`engines` and `package.json#files` are unchanged as well. Its changed `lib/`
modules (`capability-usage`, `desktop-task-client`, `dockyard-domain/evaluator`,
`dockyard-domain/knowledge`, `experience-collector`, `experience-plan`,
`experience-recall`, `orchestrator`, `self-evolution-review`,
`shared-experience`) and `docs/audit/replay/capability-usage.mjs` carry the
M0–M11 quality plan recorded in `CHANGELOG.md`: promotion gates only accept
kernel-derived probe pairs or `validateTaskBenefit`-validated task-coupled
artifacts, while legacy self-reports stay in archives/diagnostics as
`insufficient-evidence` without durable failure learning; conclusions follow
the latest effective verdict and loss-kind scope; task and workflow evidence
gain deterministic paired statistics and insufficiency stratification; canary
observations carry explicit provenance; the advisory evaluator covers
task-coupled metrics; unified review adds bounded read-only
`signals`/`productionSignals` and up to three experience-candidate actions
while preserving blocking-stable priority; usage rescans preserve reviewed
assessments by `sourceSha256` with `assessmentCarried`; `evolution_plan` adds
`structuredAcceptance`, `evidenceStrength` and `scoringVersion: 2` with
`legacyScore` plus a bounded score bonus (the H-approved exception recorded in
SPEC §5.3); below-threshold clean successes persist as failure-bound outcome
checkpoints across restarts without faking recovery. All new fields are
additive and old stable records, archives and schema 1/2 databases remain
readable; ordinary opens never migrate or build indexes. The same thirteen
exact hosts keep the same acceptance shape (three HMR-enabled hosts and ten
`--no-hmr` hosts with base plus `--experience-evolution`). Base probes no
longer submit synthetic task-coupled artifacts as real-session evidence:
`core` asserts that a legacy self-report is refused by the gates and proves
failure-memory persistence with a real failing Trial; `promotion` uses real
kernel `evolution_probe` pairs (probe-registered, official concurrency-safe
fixture capabilities) on hosts with the official batch executor, while the
three hosts before `0.2.2-rc.1` verify the honest M1 outcome (legacy
self-report refused by `promotion-gate`, owner gate held, clean revert and no
promoted listener after restart). `cross-entry-promotion` and
`acp-desktop-task` also use real probe pairs; `--experience-evolution` and
the out-of-band task-benefit producer keep the real probe/task evidence paths.

`0.5.1` is a patch release on top of `0.5.0`: it changes no host
interface, compatibility range, declared host set, persistence schema, tool
surface, authorization source or promotion gate. Its five changed `lib/`
modules (`capability-usage`, `desktop-task-client`, `desktop-task-host`,
`orchestrator`, `shared-experience`) carry the merged #188 (F1–F6) and #189
(A–C) correctness fixes recorded in `CHANGELOG.md`; the PTC wrapper, tool
surface and host probes are unchanged from `0.5.0`. The same thirteen exact
hosts keep the same acceptance shape: the three HMR-enabled hosts
(`0.2.0-rc.2`, `0.2.1-alpha.1`, `0.2.1-rc.2`) and the ten `--no-hmr` hosts
(`0.2.2-rc.1` through `0.2.2-rc.5`, `0.3.0-rc.1` through `0.3.0-rc.4` and
`0.4.0-rc.1`), with the pinned evidence paths unchanged.

The acceptance is executable from this repository and its evidence is committed
alongside it:

```sh
npm run release:pack
node scripts/acceptance/run-host-acceptance.mjs --host 0.2.0-rc.2 --out /tmp/dsh-acceptance-0.2.0-rc.2.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.2.1-alpha.1 --out /tmp/dsh-acceptance-0.2.1-alpha.1.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.2.1-rc.2 --out /tmp/dsh-acceptance-0.2.1-rc.2.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.2.2-rc.1 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.2.2-rc.1.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.2.2-rc.2 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.2.2-rc.2.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.2.2-rc.3 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.2.2-rc.3.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.2.2-rc.4 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.2.2-rc.4.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.2.2-rc.5 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.2.2-rc.5.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.3.0-rc.1 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.3.0-rc.1.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.3.0-rc.2 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.3.0-rc.2.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.3.0-rc.3 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.3.0-rc.3.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.3.0-rc.4 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.3.0-rc.4.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.4.0-rc.1 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.4.0-rc.1.json
node scripts/acceptance/run-host-acceptance.mjs --host 0.4.0-rc.2 --no-hmr --experience-evolution --out /tmp/dsh-acceptance-0.4.0-rc.2.json
```

These explicit `--out` paths keep the committed `docs/evidence/` files intact.
Only a pin refresh intentionally rewrites the evidence the pin records.

Evidence: `docs/evidence/dsh-0.2.0-rc.2.json`,
`docs/evidence/dsh-0.2.1-alpha.1.json`,
`docs/evidence/dsh-0.2.1-rc.2.json`,
`docs/evidence/dsh-0.2.2-rc.1.json`,
`docs/evidence/dsh-0.2.2-rc.2.json`,
`docs/evidence/dsh-0.2.2-rc.3.json`,
`docs/evidence/dsh-0.2.2-rc.4.json`,
`docs/evidence/dsh-0.2.2-rc.5.json`, `docs/evidence/dsh-0.3.0-rc.1.json`,
`docs/evidence/dsh-0.3.0-rc.2.json`, `docs/evidence/dsh-0.3.0-rc.3.json`,
`docs/evidence/dsh-0.3.0-rc.4.json`,
`docs/evidence/dsh-0.4.0-rc.1.json` and
`docs/evidence/dsh-0.4.0-rc.2.json` (host scratch paths redacted; the
`0.4.0-rc.1` record was produced with `--no-hmr --experience-evolution
--cross-entry` and has 42 passing steps; the `0.4.0-rc.2` record is produced
with `--no-hmr --experience-evolution` and its final result is read from the
committed evidence file). Each file
records the `contentSha256` of the package it installed and the `sha256` of the
bytes it installed. `npm run pack:check` and `test/release-pin.test.mjs` keep the
two records apart instead of comparing every file to the pin: a host the pin
verified must still describe the pinned artifact (content *and* bytes), while a
host the pin never covered must describe the content this tree builds, because an
older build's record proves nothing about this one. `0.4.2` pinned the previous
twelve hosts; the `0.5.0` release added `0.4.0-rc.1` and pins all thirteen
hosts; the `0.5.1` and `0.6.0` release pins cover the same thirteen declared hosts.
`0.7.0` declares `0.4.0-rc.2` as the fourteenth host; its pin covers all
fourteen hosts including `0.4.0-rc.2` (the `0.6.0` pin keeps its thirteen).
`0.8.0` declares the same fourteen exact hosts; its pin, generated by the
release flow, covers the same fourteen hosts, and the fixed point, summaries
and per-host records are authoritative in `release/manifest.json` and
`docs/evidence/dsh-<host>.json`. A host's record only moves from
the added-host lane to the pinned lane when a new pin is cut.
The split is `release/manifest.json#verifiedHosts`, so it moves only when a new
pin is cut, never when the working tree changes. The harness is self-contained: it installs the
official host release itself, so a fresh checkout can re-derive every file. CI
runs the same command per host (`ci.yml` on `ubuntu-latest`).

The `0.2.2-rc.1` through `0.2.2-rc.5` runs record `hostLiveApply: "disabled"` and pass `--no-hmr`,
which adds the ordinary overlay row `- id: hmr` / `disabled: true` to every boot
and additionally requires each enable/disable to report
`application: "restart-required"` with `restartReason: "no-hmr"`, to observe no
HMR capability during the call, and to apply the saved selection on the next
boot. The reason is the upstream gap documented below, not a workaround of this
bundle's own checks: the same overlay form is what `@deepseek-ai/dsh-hmr`
documents for "disabling or omitting HMR applies changes on restart". All five
releases ship a byte-identical `dsh-hmr/lib/index.js`; `dsh-plugin-manager/lib/index.js`
is byte-identical from rc.2 through rc.5 (`33cbad2b…`) and differs in rc.1
(`6f0fdc6a…`), where the same sequence is present. The controlled
reproduction in `docs/evidence/hmr-022/` gives the same 3/3 diagnostic failure
with the barrier and 3/3 success once HMR is visible; the rc.5 control is
`docs/evidence/hmr-022/official-control-0.2.2-rc.5.json`.

On HMR-enabled hosts the acceptance probe waits for the host's `hmr` capability
to be observable (bounded, with an explicit timeout diagnostic) before issuing
any lifecycle action, then requires `application: "applied"` and an atomic
live switch. `0.2.1-rc.2` ships the same `PluginManager.configure()` / `reload()`
sequence and the same `Hmr.reconcileProfile()` guard as the hosts below, so an
HMR-enabled acceptance that issued a profile change during host startup could
hit the same upstream gap; its run stays HMR-enabled because the probe now waits
for readiness instead of modifying the profile in that window
(`docs/evidence/lifecycle-probe-hmr-readiness.md`).

### Retention-floor compatibility between `0.2.19` and `0.2.20`

Both versions keep the durable domain document at `schema: 1` and
`RETENTION_SCHEMA = 1`; `0.2.20` adds only two optional fields to the retention
floor's `log.prior` (`ambiguousPrefix: true` and `identity: { dev, ino }` with
string values), which `planLogPrune()` writes only for an ambiguous floor — a
non-empty retained tail whose keyed digest equals the corresponding file
prefix — and only when a file identity is supplied. Ordinary floors keep the
same field shape in both versions: `0.2.19` loads a `0.2.20` ordinary floor and
continues absorbing, and `0.2.20` loads a `0.2.19` floor because the new fields
are optional; a later `0.2.20` event-log reclaim requires a complete event log
(`0.2.19` can commit an ordinary floor whose retained tail holds an unverifiable
torn line, which loads under `0.2.20` but is refused at the next event-log
reclaim planning with `E_DOMAIN_EVENT_LOG_PARTIAL_TAIL`). `0.2.19` refuses to
open a `0.2.20` ambiguous floor while the domain opens: the official
`@deepseek-ai/dsh-storage-domain` validates the stored global against the spec
schema and throws a `DomainError` with code `invalid-record`; its cause is the
`ZodError`, and an entry in that error's `issues[]` has code `unrecognized_keys`
with path `[retention, log, prior]` for a committed floor or
`[pending, retention, log, prior]` for a pending floor. Validation happens
before any write to the stored domain document or the event-bridge log, so the
domain snapshot and the event-bridge log stay byte-for-byte unchanged. Do not
downgrade after a reclaim wrote an ambiguous floor: roll back before running a
reclaim, and after such a reclaim either stay on `0.2.20` or restore a
pre-reclaim data-root backup; do not delete or rewrite the floor to force a
downgrade ([docs/compatibility/retention-floor.md](https://github.com/ryukeilee/dsh-evolution/blob/main/docs/compatibility/retention-floor.md)).

### Cross-entry promoted plugin sharing

The bundle includes an opt-in cross-entry feature: a Desktop promotion that the owner explicitly approved
for `acp` / `web` can be mounted by those profiles after it commits stable. It adds no DSH version, no new host
support claim and no new promotion authority. The consumer is a separate lightweight bundle entry
(`dsh-evolution/promoted-consumer`, `lib/promoted-consumer.js`) that is enabled for `acp` / `web` and disabled on
`desktop` by `scripts/setup-experience.mjs`; it never runs the Evolution kernel (no orchestrator, Trial/Canary
state machine, domain storage, tool registration or model call), and it writes only its own per-profile
state and composition. The Desktop kernel is still the only publisher: only a stable canary commit produces a
publication record, and records carry the exact host identity the promotion was verified on. The `0.2.20`
pinned artifact contains this feature. See `docs/shared-plugins.md` and `README.md`.

The isolated host acceptance covers it on `0.2.2-rc.1` through `0.2.2-rc.5`: 31/31 steps pass in
`docs/evidence/cross-entry-0.2.2-rc.1.json` and `docs/evidence/cross-entry-0.2.2-rc.2.json`, and
35/35 in `docs/evidence/cross-entry-0.2.2-rc.3.json`, `docs/evidence/cross-entry-0.2.2-rc.4.json` and
`docs/evidence/cross-entry-0.2.2-rc.5.json` (isolated runtime and `$DSH_HOME`, HMR disabled, marker listener
executed exactly once per consumer boot, restart without a duplicate mount, incompatible record skipped,
tampered source skipped as invalid, per-profile revoke/enable, simulated host upgrade to
`pending-revalidation`, real ACP consumer, and preserved promoted sources/archives/experience data). That
acceptance has no Desktop binary, so it publishes from the full Evolution kernel booted on the Web profile
(recorded as `publisherProfile: "web"`) and then proves the Web and ACP consumer entries; the installed
production shape still runs the kernel only on Desktop. It is not a Desktop UI or Desktop-layout acceptance.
Reproduce it with:

```sh
npm run release:pack
node scripts/acceptance/run-host-acceptance.mjs --host 0.3.0-rc.1 --no-hmr --cross-entry \
  --tarball dist/dsh-evolution-0.3.0.tgz --out /tmp/dsh-cross-entry-0.3.0-rc.1.json
```
The recorded run is `docs/evidence/cross-entry-0.3.0-rc.1.json`; the same
scenario also has a `0.2.2-rc.5` record (`docs/evidence/cross-entry-0.2.2-rc.5.json`).
Those cross-entry records belong to the `0.3.0` pinned artifact; `0.3.1`,
`0.3.2`, `0.3.3`, `0.4.0`, `0.4.1` and `0.4.2` did not re-run `--cross-entry`.
The `0.5.0` `0.4.0-rc.1` isolated acceptance did include `--cross-entry` in the
same run (`docs/evidence/dsh-0.4.0-rc.1.json`, 42/42 steps), in addition to the
base, experience-evolution and session-boundary steps. `0.5.1` is a patch
release with no host-interface change; its pinned artifact is accepted across
the same thirteen hosts with the same base and `--experience-evolution` matrix
described above and records the results in `release/manifest.json` and
`docs/evidence/dsh-<host>.json`. `0.6.0` changes no host interface and keeps
the same thirteen-host base plus `--experience-evolution` matrix for its
pinned artifact; its base probes use honest lifecycle/failed-Trial and kernel
probe paths described above (old hosts verify legacy gate refusal and clean
revert instead of fabricating promotion evidence), while
`--experience-evolution` keeps real probe-derived evidence. `0.7.0` extends the
same base plus `--experience-evolution` matrix to fourteen hosts by adding
`0.4.0-rc.2` (same Cordis 4.3 / Include 1.3 / loader 1.3 generation as
`0.4.0-rc.1`, only the new-text-file `0644` behavior difference); its pin
covers all fourteen hosts, and per-host results are recorded in
`docs/evidence/dsh-<host>.json` and bound by `release/manifest.json`.
`0.8.0` keeps the same fourteen-host base plus `--experience-evolution` matrix
and additionally runs the model-free installed evaluation CLI check recorded
in the evidence `evaluation` field; its pin is generated by the release flow,
and the fixed point and per-host records are authoritative in
`release/manifest.json` and `docs/evidence/dsh-<host>.json`.

### Verified compatibility matrix

| Host | `@deepseek-ai/cordis` | `cordis-plugin-include` | `cordis-plugin-loader` | Verified |
| --- | --- | --- | --- | --- |
| `0.2.0-rc.2` | `4.0.5` | `1.0.10` | `1.0.6` | yes — `docs/evidence/dsh-0.2.0-rc.2.json` (full acceptance, 21/21 steps) |
| `0.2.1-alpha.1` | `4.0.5` | `1.0.10` | `1.0.6` | yes — `docs/evidence/dsh-0.2.1-alpha.1.json` (full acceptance, 21/21 steps) |
| `0.2.1-rc.2` | `4.0.5` | `1.0.10` | `1.0.6` | yes — `docs/evidence/dsh-0.2.1-rc.2.json` (full acceptance, 21/21 steps) |
| `0.2.2-rc.1` | `4.1.0` | `1.1.0` | `1.1.0` | yes — `docs/evidence/dsh-0.2.2-rc.1.json` (full acceptance, 25/25 steps, host `hmr` row disabled) |
| `0.2.2-rc.2` | `4.1.0` | `1.1.0` | `1.1.0` | yes — `docs/evidence/dsh-0.2.2-rc.2.json` (full acceptance, 25/25 steps, host `hmr` row disabled); `docs/evidence/cross-entry-0.2.2-rc.2.json` (cross-entry acceptance, 31/31 steps) |
| `0.2.2-rc.3` | `4.1.0` | `1.1.0` | `1.1.0` | yes — `docs/evidence/dsh-0.2.2-rc.3.json` (full acceptance, 25/25 steps, host `hmr` row disabled); `docs/evidence/cross-entry-0.2.2-rc.3.json` (cross-entry acceptance, 35/35 steps) |
| `0.2.2-rc.4` | `4.1.0` | `1.1.0` | `1.1.0` | yes — `docs/evidence/dsh-0.2.2-rc.4.json` (full acceptance, 25/25 steps, host `hmr` row disabled); `docs/evidence/cross-entry-0.2.2-rc.4.json` (cross-entry acceptance, 35/35 steps) |
| `0.2.2-rc.5` | `4.1.0` | `1.1.0` | `1.1.0` | yes — `docs/evidence/dsh-0.2.2-rc.5.json` (full acceptance, 25/25 steps, host `hmr` row disabled); `docs/evidence/cross-entry-0.2.2-rc.5.json` (cross-entry acceptance, 35/35 steps) |
| `0.3.0-rc.1` | `4.2.1` | `1.2.1` | `1.2.1` | yes — `docs/evidence/dsh-0.3.0-rc.1.json` (full acceptance, 25/25 steps, host `hmr` row disabled); `docs/evidence/cross-entry-0.3.0-rc.1.json` (cross-entry acceptance, 39/39 steps); the host-surface probe behind the two interface claims below is recorded in `docs/evidence/host-probe-0.3.0-rc.1-tool-surface.json` |
| `0.3.0-rc.2` | `4.2.1` | `1.2.1` | `1.2.1` | yes — `docs/evidence/dsh-0.3.0-rc.2.json` (full acceptance, 25/25 steps, host `hmr` row disabled) |
| `0.3.0-rc.3` | `4.2.1` | `1.2.1` | `1.2.1` | yes — `docs/evidence/dsh-0.3.0-rc.3.json` (full acceptance, 27/27 steps, host `hmr` row disabled; includes the rc.3 Standard/Chat tool-visibility and default persistent scoped-REPL PTC contract steps) |
| `0.3.0-rc.4` | `4.2.1` | `1.2.1` | `1.2.1` | yes — `docs/evidence/dsh-0.3.0-rc.4.json` (full acceptance, 28/28 steps, host `hmr` row disabled; includes the rc.3 Standard/Chat tool-visibility and default persistent scoped-REPL PTC contract steps plus the rc.4 Bash omitted/provided-description step) |
| `0.4.0-rc.1` | `4.3.0` | `1.3.0` | `1.3.0` | yes — `docs/evidence/dsh-0.4.0-rc.1.json` (full acceptance with `--no-hmr --experience-evolution --cross-entry`, 42/42 steps; includes Standard/Chat visibility, default scoped-REPL PTC, removed workflow-tool absence and the `o4-custom-preset-tool-registration` step; host `hmr` row disabled) |
| `0.4.0-rc.2` | `4.3.0` | `1.3.0` | `1.3.0` | yes — `docs/evidence/dsh-0.4.0-rc.2.json` (final result in the committed evidence file; `--no-hmr --experience-evolution`, 28-step structure including Standard/Chat visibility, default scoped-REPL PTC, removed workflow-tool absence and the `o4-custom-preset-tool-registration` step; host `hmr` row disabled) |

The `0.2.2-rc.1` through `0.2.2-rc.5` hosts, all four `0.3.0-rc.*` hosts,
`0.4.0-rc.1` and `0.4.0-rc.2` additionally run the experience-driven acceptance
(`--experience-evolution`, four separate processes over one `$DSH_HOME`): real
tool failures are recorded by the bundled collector, `evolution_plan` discovers
the recurring target from that shared experience, a paired baseline/candidate
probe is executed through the official tool pipeline, `evolution_measure`
derives the before/after metrics itself, a real benefit candidate is promoted
and survives a restart, an ineffective candidate is refused by the promotion
gates and reverted with proven runtime recovery, and a regression candidate is
refused by the regression gate. The acceptance also proves that the structured
conclusion (strategy, decision, measured delta, DSH/Cordis applicability) is
written back to the unified experience store and recalled after a restart, and
that the same strategy under the same applicability is then refused with
`strategy-already-proven-ineffective`. The older declared hosts do not expose
the official batch tool executor, so the harness refuses the flag there.

Probe steps are limited to tools whose official definition opts into the
concurrency-safe contract (`isConcurrencySafe(args) === true`, which forbids
mutating parent-owned state); write/edit/shell/unknown/`run_code`/`evolution_*`
steps are refused before any call, in both phases, as are delegation/background
entry points (`subagent`, `workflow`, `job_*`, `schedule_*`, `send_message`, ...),
network tools, session-transcript readers and profile/UI/permission tools: the
concurrency flag is only a parallel-dispatch contract and does not promise that
the call finishes its work inline (the real `subagent` returns an activation and
keeps working in the background). The Desktop Electron
applicability triple is resolved from exact official package manifests (the
sibling `@deepseek-ai/dsh`, the sibling or nested `@deepseek-ai/cordis`, and
this bundle's own `package.json`), with Electron's official
`process.resourcesPath` as the packaged-layout fallback; anything unprovable
stays `unknown`. Read-only real-Desktop Electron runs (Electron 44.7.0, Node 24.21.0) are
recorded in `docs/evidence/desktop-version-detection-0.2.2-rc.1.json`,
`docs/evidence/desktop-version-detection-0.2.2-rc.2.json`,
`docs/evidence/desktop-version-detection-0.2.2-rc.3.json` and
`docs/evidence/desktop-version-detection-0.2.2-rc.5.json`: they resolved DSH
`0.2.2-rc.1` / `0.2.2-rc.2` / `0.2.2-rc.3` / `0.2.2-rc.5`, Cordis `4.1.0` and the installed Evolution version,
matching the manifests read independently from the same install.

The unit suite is not run per host: `ci.yml` runs it in a separate job on Node
`22.19.0` and `24.x`, against the module versions locked in `package-lock.json`
(`4.0.4` / `1.0.9` / `1.0.5`, from the devDependency baseline pinned to the
`0.2.0-rc.2` host), not against the versions a host resolves today.

The whole acceptance is re-run per host against a fresh `$DSH_HOME`: official
`dsh plugin add` of the packed tarball, first boot, every tool registration
(the harness asserts the count `lib/registration.js` declares today),
core `inspect→propose→trial→measure→revert` with proven runtime recovery,
read-only CLI doctor over the official composition, restart recovery, real
promotion to `canary-observing` through a second confirmation gate, stable
commit at the startup barrier across a restart, canary rollback that removes
only the new candidate, disable/enable, uninstall/reinstall with data
retention, and a final doctor.

The committed `docs/evidence/` files describe the **pinned** build (the harness
covered its 9-tool surface); the harness now also asserts the 12-tool surface
this tree registers, and re-running it rewrites those files only as part of a
pin. They cover install, boot, the live tool surface, CLI doctor, the core flow, the official
pluginManager lifecycle, CLI uninstall/reinstall with data retention, the
README upgrade and rollback flows, real promotion, startup-canary commit across
a restart, canary rollback, and the final doctor. The unit suite covers
unsupported-host blocking, event-bridge fault injection and idempotent repair,
and restart recovery, and parses the CI workflows themselves;
`RELEASE.md` section 4 documents what this harness runs, and section 6 lists the
paths it does not cover.

At verification time npm's `alpha` tag pointed at `0.2.1-alpha.1` while
`latest`/`next` pointed at `0.2.0-rc.2`; both were accepted only after the run
above passed. Those tag values are a read-only observation of the registry made
for that date, not an input to the harness, which installs exact version
numbers.

The module versions above are the ones the three hosts resolve **now**. They
were observed by re-running the whole harness for all three hosts on
2026-10-17 (each run's `startedAt` and `hostModules` record; those runs are not
the committed `docs/evidence/` files). All three hosts resolved
`@deepseek-ai/cordis` `4.0.5`, `cordis-plugin-include` `1.0.10`,
`cordis-plugin-loader` `1.0.6` and `js-yaml` `4.3.2` — including
`0.2.1-alpha.1`, whose committed acceptance had recorded the `alpha.2` patch
level. The cause is the hosts' own ranges, which are tilde ranges over a patch
line (`0.2.0-rc.2` declares `~4.0.4` / `~1.0.9` / `~1.0.5`; `0.2.1-alpha.1`
declares `~4.0.5-alpha.1` / `~1.0.10-alpha.1`): a stable `4.0.5` is a higher
version than `4.0.5-alpha.2` and is still inside `~4.0.4`, so once the stable
patch releases were published npm resolved them. This package's own
`peerDependencies` accept every one of those versions (`^4.0.1` covers `4.0.5`,
the include alternatives list `1.0.10`, `^4.2.0` covers `4.3.2`) and the doctor
reports them in range. Every re-pin regenerates the committed
`docs/evidence/dsh-<host>.json` files, so what they record moves with the pin:
for the current pin all three record `4.0.5` / `1.0.10` / `1.0.6` / `4.3.3`
themselves. A statement about what they record therefore only holds for the pin
it names.

`0.2.1-rc.2` is likewise an exact declared version. The date here is the
`startedAt` of the 2026-10-17 run described above, not of a committed evidence
file (each re-pin rewrites those); the tag values are
**not** part of any evidence file — the acceptance harness never queries
dist-tags — but a separate read-only observation of the npm registry made for
that date. On that date npm's dist-tags were `latest: 0.2.0-rc.2`,
`next: 0.2.1-rc.2`, `alpha: 0.2.1-alpha.5`;
there is no `rc` tag, so `0.2.1-rc.2` was resolved by exact version number and
the acceptance below is the only thing that accepted it. It depends on the
**stable** `@deepseek-ai/cordis` `4.0.5`,
`@deepseek-ai/cordis-plugin-include` `1.0.10` and
`@deepseek-ai/cordis-plugin-loader` `1.0.6`. The already-declared cordis range
`^4.0.1` covers `4.0.5`, and `1.0.10` was added as an explicit alternative
because `1.0.9` is an exact match that does not cover `1.0.10`.

### Interface changes between the verified hosts

Measured by unpacking both releases from the registry and diffing the shipped
sources and type declarations, not by inference:

| Package | `0.2.0-rc.2` -> `0.2.1-alpha.1` | Effect on this bundle |
| --- | --- | --- |
| `@deepseek-ai/cordis` | `4.0.4` -> `4.0.5-alpha.1`: **zero source diff** | none |
| `@deepseek-ai/cordis-plugin-include` | `1.0.9` -> `1.0.10-alpha.1`: **zero source diff** | none |
| `@deepseek-ai/cordis` | `4.0.5-alpha.1` -> `4.0.5-alpha.2`: only `package.json` changed (its version and its own dependency ranges); every shipped source file is byte-identical | none |
| `@deepseek-ai/cordis-plugin-include` | `1.0.10-alpha.1` -> `1.0.10-alpha.2`: only `package.json` changed (its version and its own dependency ranges); every shipped source file is byte-identical | none |
| `@deepseek-ai/cordis-plugin-loader` | `1.0.6-alpha.1` -> `1.0.6-alpha.2`: only `package.json` changed (its version and its own dependency ranges); every shipped source file is byte-identical | none |
| `@deepseek-ai/cordis-plugin-loader` | `1.0.5` -> `1.0.6-alpha.1`: adds `Entry.moduleNamespace` (the raw import result, retained for HMR); `Entry`/`EntryGroup`/`EntryTree` members this bundle reads are unchanged | none |
| `@deepseek-ai/dsh-tools` | `lib/types/index.d.ts` identical | none |
| `@deepseek-ai/dsh-cordis-host-runner` | `lib/index.js` identical; `lib/typert.host.js` only registers new LLM-retry event types | none |
| `@deepseek-ai/dsh-storage-domain` | one JSDoc sentence changed | none |

| Package | `0.2.1-alpha.1` -> `0.2.1-rc.2` | Effect on this bundle |
| --- | --- | --- |
| `@deepseek-ai/cordis` | `4.0.5-alpha.2` -> `4.0.5`: **zero source diff**; only `package.json` changed (its own version and its peer ranges `include ~1.0.10`, `loader ~1.0.6`, `cosmokit ~1.8.6`) | none |
| `@deepseek-ai/cordis-plugin-include` | `1.0.10-alpha.2` -> `1.0.10`: `src/index.ts` and `lib/index.js` are byte-identical to the previous release; only `package.json` changed | none |
| `@deepseek-ai/dsh-storage-domain` | `0.2.0-rc.2` -> `0.2.1-rc.2`: one JSDoc sentence changed in each of `lib/index.js` and `types/index.d.ts` | none |
| `@deepseek-ai/dsh-storage-json` | `0.2.0-rc.2` -> `0.2.1-rc.2`: `lib/` is byte-identical | none |
| `@deepseek-ai/dsh-cordis-host-runner` | internal brand helpers renamed (`CordisDynamicPluginId` -> `brandCordisDynamicPluginId` and siblings); exported names and signatures are unchanged | none |
| `@deepseek-ai/dsh-tools` | removed `lib/invariant.js`, added `lib/ptc-calls.js`, and `PtcDispatchEventData` gained an optional `meta?: JsonValue`; `ToolsService.schemas()` / `get()` are unchanged | none |
| `@deepseek-ai/dsh` (the host itself) | `profile-boot` semantics changed: `initializeProfileFromDefault` now **replaces** an existing profile (staging directory + atomic rename) instead of only initializing a missing one, and `prepareProfile`'s `fromDefaultProfile` became a pre-start replacement | none on the surfaces this bundle reads; the acceptance runs the ordinary CLI install/upgrade/rollback paths (it never passes `--from-default-profile`), so the upstream profile-replacement branch itself is **not** covered by this repository's acceptance and is not on this bundle's dependency surface |

No compatibility adapter was added for the `0.2.1-alpha.1` -> `0.2.1-rc.2`
delta either, and the claim is narrower than "the whole table is additive":
**every surface this bundle actually reads** is unchanged by it (zero source
diff, purely additive, or comment-level only), so every interface listed at the
top of this file still exists with the same shape on `0.2.1-rc.2`. The two
remaining rows of that table are not on this bundle's dependency surface, so
they need no adapter for the same reason: `@deepseek-ai/dsh-tools` removed its
own `lib/invariant.js` (this bundle never imports it), and the host's
`--from-default-profile` replacement semantics are never exercised by the CLI
install/upgrade/rollback paths the acceptance runs.

No breaking change was found, so no compatibility adapter was added: this bundle
still modifies no DSH code, keeps no host fork, and hides no downgrade. The
`@deepseek-ai/cordis` `4.0.1` -> `4.0.4` delta that the previous release already
shipped over only changed `Fiber.update()`'s return value and one logger
exporter allocation; every surface in the table above is unchanged by it.

| Package | `0.2.1-rc.2` -> `0.2.2-rc.1` | Effect on this bundle |
| --- | --- | --- |
| `@deepseek-ai/cordis` | `4.0.5` -> `4.1.0`: **breaking lifecycle rename.** A fiber's active-service snapshot is `Fiber.committed` instead of `Fiber.store`, and a bound service implementation reports its owner fiber as `impl.ctx.fiber` instead of `impl.fiber`. `Fiber.getEffects()`, `Fiber.state/uid/inject/inertia`, `ctx.reflect.props/store`, `ctx.reflect._getImpl()` and `ctx.events._hooks` are still present. | adapted in `lib/cordis-compat.js#fiberIsActive` (reads `committed` when the fiber exposes it, `store` otherwise) and `lib/orchestrator.js#inspectServices` (`impl.fiber ?? impl.ctx?.fiber`). A legacy 4.0 fiber that owns an obsolete `store` while exposing `committed: undefined` stays inactive, so a 4.0 value cannot be read as a 4.1 one. `test/cordis-41-compat.test.mjs` pins both shapes and runs the real 4.1 lifecycle (`EVOLUTION_CORDIS_41_MODULE`) |
| `@deepseek-ai/cordis-plugin-include` | `1.0.10` -> `1.1.0`: adds a journal module and `lib/types/journal.d.ts`; `refresh()`, `root.data`, `EntryTree.resolve()/await()`, `Entry.fiber` remain the members this bundle mounts and refreshes through | none; re-verified by the acceptance promotion phases, and reported by `runtime.internal-api` at mount |
| `@deepseek-ai/cordis-plugin-loader` | `1.0.6` -> `1.1.0`: `lib/index.js` changed; `entries()` and `Entry.fiber/options/disabled` remain the layer this bundle reads | none; re-verified by `runtime.internal-api` and the acceptance |
| `@deepseek-ai/dsh-tools` | `0.2.1-rc.2` -> `0.2.2-rc.1`: adds `lib/pipeline.js`, a shared chunk module and `types/batch.d.ts`; `ToolsService.schemas()` and `get()` keep their signatures | none; the acceptance asserts the live 12-tool surface and calls every tool through the registry |
| `@deepseek-ai/dsh-cordis-host-runner` | `0.2.1-rc.2` -> `0.2.2-rc.1`: `lib/index.js` and `lib/typert.host.js` changed; `snapshot()/define()/run()/stop()/undefine()` remain the dynamic runner surface this bundle uses | none; the core acceptance flow starts and reverts a real trial through it |
| `@deepseek-ai/dsh-storage-domain`, `@deepseek-ai/dsh-storage-json` | `0.2.1-rc.2` -> `0.2.2-rc.1`: `lib/` changed in both | none on the ports this bundle opens (`stateStore`, `transaction`, `mutationAuthority`); covered by the full unit suite against the pinned devDependencies and by the host acceptance |
| `@deepseek-ai/dsh` (the host itself) | new `PluginManager` restart semantics without HMR (`application: "restart-required"`, `restartReason: "no-hmr"`) and the upstream startup transaction gap described below | the deployment this release accepts disables the `hmr` row; the gap is documented, not worked around |

The `0.2.1-rc.2` -> `0.2.2-rc.1` delta is the first one that needed an adapter
(two field reads), and it is the only code change in that release. Every other
row above is a surface the bundle already used and still finds live: the
acceptance boots the real host, asserts the 12-tool surface, and the final
doctor's `runtime.internal-api` reports each probed surface on the live fiber
tree. Nothing here is inferred from a type declaration alone.

The `0.2.2-rc.1` -> `0.2.2-rc.2` delta needs no adapter; it was accepted by
comparing the shipped packages and then re-running the full host acceptance:

| Package | `0.2.2-rc.1` -> `0.2.2-rc.2` | Effect on this bundle |
| --- | --- | --- |
| `@deepseek-ai/cordis`, `cordis-plugin-include`, `cordis-plugin-loader` | `4.1.0`, `1.1.0`, `1.1.0` in both releases; `lib/index.js` byte-identical | none; the surfaces in `lib/cordis-compat.js` are unchanged, and the live `runtime.internal-api` check passes |
| `@deepseek-ai/dsh-hmr` | `lib/index.js` byte-identical | none; the upstream startup gap below is unchanged, so `--no-hmr` is required here too |
| `@deepseek-ai/dsh-tools` | `checkGuards()` now returns a structured denial (`{ reason }`) and wraps a string denial; adds `ToolContextUnavailableError`; `defineTool`, `register`, `schemas`, `get` and the batch executor keep their contracts | none; `lib/guard.js` still returns a string, which the host wraps. Re-verified by the lifecycle and promotion phases |
| `@deepseek-ai/dsh-agent` | removes the create/resume runtime-owner field (`parentAgent` / `ownerAgent`), `AgentRegistry.isOwnedBy()`, `AgentRegistry.roots()` and the `enter()` owner argument; subagent Activations own runtime tree membership | no runtime use in this bundle; the acceptance probe that created a child Agent no longer passes `parentAgent` (it keeps `meta.parentSession`, the durable lineage) |
| `@deepseek-ai/dsh-agent-loop` | changes runtime-context/system-prompt framing and turn cancellation; `ctx.systemPrompt.section/assemble`, the Agent loop entry points and the `agent/error` / `tools/result` event modes this bundle observes are unchanged | none; the 25-step experience acceptance exercises real failures, collection, plan/probe/measure and restart recall |
| `@deepseek-ai/dsh-app-boot` | WSL platform admission and home-layer `.env` route names; bundle patch, loader and shutdown contracts unchanged | none |
| `@deepseek-ai/dsh-storage-domain`, `dsh-storage-json`, `dsh-cordis-host-runner` | `lib/index.js` byte-identical | none |

The new host is therefore declared only after its own real install, boot,
12-tool registration, core lifecycle, promotion/canary/rollback, experience
and cross-entry acceptance runs; the evidence files are listed in the matrix
above. The unchanged `dsh-hmr` byte is why the HMR deployment form is stated
for rc.1, rc.2 and rc.3 instead of being inferred from the release tag.

The `0.2.2-rc.2` -> `0.2.2-rc.3` delta needs no adapter either. Its source
diff adds the optional `@deepseek-ai/dsh-deepseek-chat-import` bundle and a few
client UI slots; the packages this bundle imports or consumes as services are
unchanged:

| Package | `0.2.2-rc.2` -> `0.2.2-rc.3` | Effect on this bundle |
| --- | --- | --- |
| `@deepseek-ai/dsh` | package version and its dependency pins move to rc.3; adds the optional `dsh-deepseek-chat-import` dependency; the CLI source and bundle/profile contract are unchanged | none; profiles and the official installer read the same patch and bundle contract |
| `@deepseek-ai/cordis`, `cordis-plugin-include`, `cordis-plugin-loader` | `4.1.0`, `1.1.0`, `1.1.0` in both releases; same package bytes | none; every surface in `lib/cordis-compat.js` is unchanged |
| `@deepseek-ai/dsh-tools`, `dsh-cordis-host-runner` | tarballs differ only in `package.json`; `lib/index.js` and the exported host contracts are byte-identical | none; tool registration, batch execution, the runner lifecycle and the sandbox helpers keep their contracts |
| `@deepseek-ai/dsh-storage-domain`, `dsh-storage-json` | tarballs differ only in `package.json`; `lib/index.js` is byte-identical | none; the domain adapter and storage-json routing are unchanged |
| `@deepseek-ai/dsh-hmr` | `lib/index.js` byte-identical | none; the upstream startup gap below is unchanged, so `--no-hmr` is required here too |
| `@deepseek-ai/dsh-deepseek-chat-import` | new optional bundle | not added to any profile by this bundle; the installer preserves the existing bundle chain |

The new host is therefore declared only after its own real install, boot,
12-tool registration, core lifecycle, promotion/canary/rollback, experience
and cross-entry acceptance runs; the evidence files are listed in the matrix
above. This is the same policy as the rc.2 expansion: no runtime source change
is invented when the shipped contract did not change, and no release is
accepted from a version string alone.

The `0.2.2-rc.3` -> `0.2.2-rc.4` and `0.2.2-rc.4` -> `0.2.2-rc.5` deltas
need no adapter either. `rc.4` adds only DSH's own upgrade-guide documentation
(the content-refusal error code change) and moves dependency pins; `rc.5`
changes DSH's documentation and `dsh-base`'s `cordis.patch.yml`, which removes
the fixed `web.searchProvider` default so `dsh-web` selects a provider per
model route. This bundle never sets that key and does not compose the web rows.
The packages it imports or consumes as services are unchanged:

| Package | `0.2.2-rc.3` -> `0.2.2-rc.4` -> `0.2.2-rc.5` | Effect on this bundle |
| --- | --- | --- |
| `@deepseek-ai/dsh` | package version and dependency pins move; the only source difference is the official upgrade-guide documentation | none; the CLI source and the bundle/profile contract are unchanged |
| `@deepseek-ai/cordis`, `cordis-plugin-include`, `cordis-plugin-loader` | `4.1.0`, `1.1.0`, `1.1.0` in all three releases; same package bytes | none; every surface in `lib/cordis-compat.js` is unchanged |
| `@deepseek-ai/dsh-tools`, `dsh-cordis-host-runner` | tarballs differ only in `package.json`; `lib/index.js` and the exported host contracts are byte-identical | none; tool registration, batch execution and the runner lifecycle keep their contracts |
| `@deepseek-ai/dsh-storage-domain`, `dsh-storage-json` | tarballs differ only in `package.json`; `lib/index.js` is byte-identical | none; the domain adapter and storage-json routing are unchanged |
| `@deepseek-ai/dsh-hmr`, `@deepseek-ai/dsh-plugin-manager` | `lib/index.js` byte-identical (`d4990a34…` and `33cbad2b…`) | none; the upstream startup gap below is unchanged, so `--no-hmr` is required here too |
| `@deepseek-ai/dsh-base` | `cordis.patch.yml` changes only in rc.5: the shared `web` row no longer fixes `searchProvider` | this bundle does not override or consume that row |
| `@deepseek-ai/dsh-web-app`, `dsh-acp-app`, `dsh-app-boot`, `dsh-official-bundles` | same package bytes across the three releases | none; the Web / ACP entry contracts and bundle composition are unchanged |

Both hosts are therefore declared only after their own real install, boot,
12-tool registration, core lifecycle, promotion/canary/rollback, experience
and cross-entry acceptance runs. This is the same policy as the rc.3 expansion:
no runtime source change is invented when the shipped contract did not change,
and no release is accepted from a version string alone.

#### `0.2.2-rc.5` -> `0.3.0-rc.1`: two renames on this bundle's read surface

This delta is the first in the range that breaks, not one that only moves pins.
Two packages this bundle reads renamed a binding it imported or called:

| Package | Rename | What it costs a caller | Fallback rule in this bundle |
| --- | --- | --- | --- |
| `@deepseek-ai/cordis-plugin-include` `1.1.0` -> `1.2.0` | `entryListSchema` (a js-yaml schema) is no longer exported; `parseEntryYaml()` / `stringifyEntryYaml()` are | a named ESM import is resolved at link time, so `import { entryListSchema } from …` fails before any code runs — on a `1.2.0` host it took the Desktop kernel and the ACP consumer down with it | `lib/promotion-include.js` imports the package as a namespace and resolves the codec once per mount: the official parse/serialize pair when both are functions, otherwise the previous js-yaml binding and its unchanged byte behaviour. A surface that is neither fails loudly with the missing export named instead of degrading to a default schema, and the official parse warnings (unknown tags, unresolved aliases) are not swallowed. Which codec answered is recorded in the adapter capabilities and in its own `SURFACES` entry, so `runtime.internal-api` reports it |
| `@deepseek-ai/dsh-tools` `0.2.2-rc.5` -> `0.3.0-rc.1` | `schemas(scope?, toolSet?)` is gone; `getAll(scope?)` replaces it | a caller that assumed `schemas()` observes no tools at all and reports the empty observation as a fact — the runtime inventory, the consumer's mount/release proof and the doctor all degrade the same way | `lib/cordis-compat.js` owns the one protocol: the method is chosen by presence only, the caller's scope is passed through unchanged (a scoped read that throws is never retried globally), a legacy `toolSet` goes straight to `schemas(scope, toolSet)` while `getAll(scope)` refuses one instead of returning an unfiltered superset, and the catalogue is projected onto `name`/`description`/`parameters` plus `deferLoading` only when it is exactly `true`. A host with neither method, an illegal result or an unprojectable definition is an explicit failure, never an empty list |

Readability is checked as its own fact, not inferred from presence. A host that
publishes `getAll()`/`schemas()` and fails the read (closed registry, non-array
result, refused definition) is treated as unreadable everywhere it matters: the
published `toolsRegistry` capability is `false`, so no record that needs the tool
surface mounts there; the consumer's release proof reports
`E_CONSUMER_TOOL_SURFACE_UNVERIFIABLE` instead of "nothing was left behind"; and
`runtime.capabilities` reports `present but unreadable: ctx.tools.<method>() did
not answer` and blocks, instead of calling the host functional because the method
exists. The same rule covers the **attribution window**: when the baseline read
succeeded and the read after our own mount/refresh fails on a host that does
publish a method, the session records the window as unobservable, so a later
readable catalogue cannot turn "we could not look" into "nothing was left". A
host with **no** method keeps its own answer (`toolsRegistry: false` first, and
`[]` for the window because it never had tool-surface evidence to give); the two
shapes are reported differently and never collapsed.

Both directions are covered by fixtures against the real packages: isolated
install prefixes for Include `1.1.0` and `1.2.0` (their Cordis peers conflict,
so they cannot share one) prove that the old named import is a `SyntaxError` on
`1.2.0`, that `1.1.0` still links, that both codecs round-trip plain rows,
`!!js` expressions, own `__proto__` keys and `[]`, that `1.2` reads existing
compositions to the same entry list, and that a real Include mount verifies and
refreshes on both (`test/promotion-official-include.test.mjs`,
`test/fixtures/include-compat/`; run with `EVOLUTION_INCLUDE_FIXTURES=required`).
The catalogue reader has one test per call site plus the failure shapes
(`test/cordis-compat.test.mjs`, `test/diagnostics.test.mjs`,
`test/promoted-consumer.test.mjs`,
`test/promoted-consumer-real-tree-boundary.test.mjs`).

The `0.3.0-rc.1` -> `0.3.0-rc.2` delta needs no adapter either: the `0.3.0`
acceptance recorded the same module generation on `0.3.0-rc.2` (Cordis `4.2.0`,
Include `1.2.0`, loader `1.2.0`, `js-yaml` `4.3.3`). The `0.4.0` rerun resolves
their floating `~4.2.0` / `~1.2.0` ranges to the latest patches `4.2.1` /
`1.2.1` (whose shipped files are byte-identical to `4.2.0` / `1.2.0` except
`package.json`); both hosts pass the full 25-step acceptance including the four
experience phases with `doctor-final` `healthy`
(`docs/evidence/dsh-0.3.0-rc.1.json`, `docs/evidence/dsh-0.3.0-rc.2.json`). The delta was accepted by the real
install run, not by a version string.

#### `0.3.0-rc.2` -> `0.3.0-rc.3`: scoped tool exposure, optional working-directory context, and version-only dependency bumps

Verified against the official immutable release
[`dsh-v0.3.0-rc.3`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.3),
the upstream tag diff between
[`dsh-v0.3.0-rc.2` and `dsh-v0.3.0-rc.3`](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.3.0-rc.2...dsh-v0.3.0-rc.3)
(713 changed files, mostly per-package version pins and snapshots), and the
published npm package contents of both releases. The matching migration guide
is [docs/upgrade-guide/v0.3.0-rc.2/chat-tools/guide.md](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/docs/upgrade-guide/v0.3.0-rc.2/chat-tools/guide.md).

| Package or area | `0.3.0-rc.2` -> `0.3.0-rc.3` | Effect on this bundle and its regression evidence |
| --- | --- | --- |
| `@deepseek-ai/dsh-tool-registry-native` | `src/index.ts` adds optional `config.allow: string[]` (`omit` offers all; empty offers none). An allow-list root wraps the native registry so `get(name, scope)` returns `undefined` outside the list and `getAll(scope)` filters every live registration to the allowed names; registrations and inclusions stay live | Standard keeps the deployment root and sees all 12 Evolution tools. Chat mounts its own root with `allow: [web_search, web_fetch]`, so `evolution_*` and `run_code` are absent from scoped reads and the official batch executor returns `UNKNOWN_TOOL` (`ToolNotFoundError`). This bundle only calls official `ctx.tools.register()` and never replaces a root or writes `preset-chat` config, so it cannot widen Chat. `lib/cordis-compat.js#readToolCatalogue(ctx, { scope })` already passes the viewing scope through unchanged and now has an allow-list regression in `test/cordis-compat.test.mjs`. The Desktop task host resolves tools through `ctx.tools.get(name, agent)` after mounting the selected preset; when Chat filters them out it fails closed with `E_DESKTOP_TOOL_UNAVAILABLE` and does not fall through to `run_code` (`test/desktop-task-host.test.mjs`). The rc.3 host probe records Standard: 12 Evolution tools visible and `evolution_plan` executes through the official pipeline; Chat: only the available Web tool(s) listed, Evolution/run_code lookups `undefined`, both direct calls `UNKNOWN_TOOL`, and the shared PTC refusal predicate does **not** match that policy error |
| Built-in `chat` preset (`@deepseek-ai/dsh-web-app`, `@deepseek-ai/dsh-sdk-preset`) | `presets/chat.patch.yml` adds `optional-working-directory-context` with `required: false`, latest-reminder, and its own `tool-registry-native` with `allow: [web_search, web_fetch]`; persona keeps `includeRuntimeContext: false`. The guide states excluded names return `UNKNOWN_TOOL` and that migration is to start a new Standard-mode session (or set `default: standard` in `sdk-preset`); a profile patch replacing `preset-chat.config.plugins` retains its own list | none of these rows belong to this bundle; it does not edit or replace them. The probe boots the real shipped presets. Tool availability is "when available": in the isolated no-credential acceptance home Chat listed only `web_fetch`, which still satisfies the allow-list restriction. Known host boundary from `@deepseek-ai/dsh-tools` README: a prompt section registered separately with `ctx.systemPrompt.section()` stays while its plugin is loaded even when its tool is restricted (only tool `guidance` follows tool availability); this bundle still registers its Evolution prompt section that way, while all Evolution tool definitions and calls are hidden in Chat |
| `@deepseek-ai/dsh-working-directory-context` | adds `Config.required` (default `true`); `required: false` makes the `working-directory:current` runtime context optional so `includeRuntimeContext: false` suppresses the routine `Current working directory` line in Chat. A Host-scoped `required: false` still validates the directory; a scoped one leaves validation to the Host | not read or configured by this bundle; no adapter needed. The rc.3 host acceptance does not disable or override these host rows |
| `@deepseek-ai/dsh-ptc-runtime-node`, `@deepseek-ai/dsh-tool-registry-ptc`, `@deepseek-ai/dsh-tools` | published packages differ from rc.2 only in `package.json`; no runtime/executor/tool source change. Default remains `executionMode: persistent-in-memory` with `replScoped: true` (`scoped-repl`); the official README documents that each call is a separate strict VM Script in one retained context, may redeclare earlier top-level names, and rejects top-level `return` | default runtime behaviour is unchanged and re-proved on rc.3: the rc.3 host acceptance probe uses the built-in `ptc` preset with no `ptc-runtime` config; records `programFormat: "scoped-repl"`, retained state 1 -> 2 -> 3 across calls and a nested failure, two wrapper calls returning `{ logs, sandbox? }` logs-only projections parsed by `ptcWrappedEnvelope`, top-level `return` rejected `CODE_RUN_FAILED` / `Return statement is not allowed here`, nested invalid `evolution_propose` failing `CODE_RUN_FAILED` with no wrapped success, a later wrapper call succeeding in the same retained Agent, and the shared `probePtcProgram()` path succeeding. A real ACP stdio run with the official `tool-registry-ptc` root and the default runtime (isolated home, loopback deterministic model) additionally proved `run_code` is the only model-facing tool, same-session repeated counter + wrapper calls on `read` and the shipped `evolution_history` tool, a missing-file nested failure, recovery, top-level-return rejection, a fresh new session, and `session/resume` in a second process; this local validation is not a committed public evidence file and real T3 ACP/Desktop client acceptance remains with the Lead/parallel acceptance task. Old-host compatibility is pinned by `test/ptc-transport.test.mjs` (legacy `result` envelopes, both refusal wordings, scoped-REPL harness repeated calls/failure/retained state) and the older host acceptance runs |
| `@deepseek-ai/cordis` | `4.2.0` -> `4.2.1`: every shipped file except `package.json` is byte-identical | covered by the existing `^4.0.1` range; no source change or adapter |
| `@deepseek-ai/cordis-plugin-include` | `1.2.0` -> `1.2.1`: every shipped file except `package.json` is byte-identical; its official parse/serialize exports are unchanged | peer range adds exact `1.2.1` because DSH rc.3 declares `~1.2.1` and resolves it. The installed bundle's promotion phases run on the real `1.2.1` package; `test/release-integrity-version-range.test.mjs` pins the exact range verdicts and `test/promotion-official-include.test.mjs` keeps the Include 1.1/1.2 codec compatibility fixtures |
| `@deepseek-ai/cordis-plugin-loader`, `dsh-hmr`, `dsh-plugin-manager`, `dsh-storage-domain`, `dsh-storage-json`, `dsh-tools`, `dsh-cua` dependencies | published `cordis-plugin-loader`, `dsh-hmr`, `dsh-plugin-manager`, `dsh-storage-domain`, `dsh-storage-json` differ only in `package.json`. `dsh-tools` differs only in README + `package.json`. `@deepseek-ai/dsh-cua` changes its own config default | loader/hmr/plugin-manager/storage behaviours this bundle reads are unchanged. `lib/` is not edited for rc.3; only `peerDependencies`, version, docs, tests and the acceptance probe change. CUA's `enabled` default flips to `true` on macOS/Windows (it exposes its own `cua`/`cua_run_code` tools where loaded); this bundle neither disables CUA nor changes unrelated user settings, and the isolated acceptance leaves the host default untouched |
| `@deepseek-ai/dsh-cordis-host-runner` | `src/api-catalog.ts` adds a Host API catalog entry for `appCastOverlays` and typed question-timeout methods; `lib/index.js` regeneration follows | none; this bundle does not call those new APIs, and its recorded surfaces/`runtime.internal-api` still probe the same live Host runners on rc.3 |
| `@deepseek-ai/dsh-base`, `dsh-web-app`, `dsh-sdk-preset`, `dsh-official-bundles` (rest) | package pins move; only the chat presets above change behavior. Self-hosted CUA default change is documented by the official [CUA default guide](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/docs/upgrade-guide/v0.3.0-rc.2/cua-default-enabled/guide.md) | none beyond Chat tool exposure; our profiles/overlays do not patch CUA or other user settings |

No new runtime adapter was required: the actual product-facing fix for rc.3 is
the exact peer declaration (`@deepseek-ai/dsh`, `@deepseek-ai/dsh-tools`,
`@deepseek-ai/dsh-cordis-host-runner`, and Include `1.2.1`), plus regression
coverage proving this bundle follows the host's scoped-root policy instead of
bypassing it. The doctor derives `SUPPORTED_DSH_VERSIONS` from the manifest, so
rc.3 is verified instead of `blocked`, and the host-module check accepts the
shipped Include `1.2.1`.

#### `0.3.0-rc.3` -> `0.3.0-rc.4`: Bash optional description and client terminal-card display

Verified against the official immutable release
[`dsh-v0.3.0-rc.4`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4)
(published 2026-12-17), the upstream tag compare between
[`dsh-v0.3.0-rc.3` and `dsh-v0.3.0-rc.4`](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.3.0-rc.3...dsh-v0.3.0-rc.4)
(four commits: the Bash description backport and the rc.4 release commit, merged
as PR #10729 and #10727), and the published npm package contents of both
releases. `@deepseek-ai/dsh@0.3.0-rc.4` still declares
`@deepseek-ai/cordis ~4.2.1`, `@deepseek-ai/cordis-plugin-include ~1.2.1`,
`@deepseek-ai/cordis-plugin-loader ~1.2.1` and `js-yaml ^4.3.2`, with
`engines.node: ^24.22.3 || >=26.13.1`. The published packages of
`@deepseek-ai/dsh-cordis-host-runner`, `@deepseek-ai/dsh-tools`,
`@deepseek-ai/dsh-ptc-runtime`, `@deepseek-ai/dsh-tool-registry-ptc` and
`@deepseek-ai/dsh-workflow-ptc` differ from their rc.3 counterparts only in
`package.json` (every shipped `lib/` byte is identical); the remaining upstream
diff is per-package version pins plus the two areas below.

| Package or area | `0.3.0-rc.3` -> `0.3.0-rc.4` | Effect on this bundle and its regression evidence |
| --- | --- | --- |
| `@deepseek-ai/dsh-tool-bash` | `lib/index.js` and `src/index.ts`: the model-facing schema still lists `description` under `required: ["description", "command"]` and the prompt asks the model to emit it before `command`, but execution accepts either field order and accepts an omitted `description`; a supplied description must still be a nonblank string. `presentBashCall` omits the description field when it is absent, and the README documents the runtime compatibility behavior | this bundle never calls, wraps or overrides the built-in `bash` tool; host behavior passes through unchanged. The rc.4 isolated host acceptance adds `bash-description-optional` as its 28th record: in a real Standard session it invokes `bash` through the official `ctx.tools.execute({ calls })` pipeline once with only `{ command }` and once with `{ command, description }`, requiring `isError !== true`, `exitCode === 0` and the fixed fixture marker in the output; only fixture names, exit codes and booleans are recorded, never paths or user content |
| `@deepseek-ai/dsh-client-ui-tool` | `lib/client.js` and `terminal-card-model.ts`: a Bash call that omits `description` and carries a recorded absolute `cwd` is classified as a one-shot shell call; without that recorded `cwd` it stays a generic card so the UI does not infer an exit status for a persistent shell; README text follows | client-only presentation. This bundle registers no client renderer and depends on no UI API; it changes nothing for the Desktop/Web terminal card and does not claim real Desktop UI acceptance from the isolated host probe |
| Version pins and remaining packages | per-package `package.json` versions move to `0.3.0-rc.4`; no other runtime source change was found in the compared published packages | no adapter or runtime source edit is needed. `peerDependencies` only appends `0.3.0-rc.4` to the exact `@deepseek-ai/dsh`, `@deepseek-ai/dsh-cordis-host-runner` and `@deepseek-ai/dsh-tools` alternatives; Include `1.2.1`, Cordis `4.2.1`, `js-yaml ^4.2.0` and `engines` ranges stay unchanged and cover the resolved generation. `lib/diagnostics.js` derives `SUPPORTED_DSH_VERSIONS` from the manifest, so rc.4 is reported as verified instead of `blocked` |

No new runtime adapter was required for rc.4 either: the module generation is
the same as rc.3, the only behavioral delta is the host-owned Bash tool and the
client terminal-card display, and this bundle leaves both to the host.

#### `0.3.0-rc.4` -> `0.4.0-rc.1`: Cordis 4.3, Include 1.3, removed workflow tools and tool-registry-ptc

Verified against the official immutable release
[`dsh-v0.4.0-rc.1`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1),
its published npm package contents and a real isolated install (`@deepseek-ai/dsh@0.4.0-rc.1`,
Cordis `4.3.0`, Include `1.3.0`, loader `1.3.0`, `js-yaml` `4.3.3`, Node 26.15.1).
`0.4.0-rc.1` declares `engines.node: ^24.22.3 || >=26.13.1` and requires
`@deepseek-ai/cordis ~4.3.0`, Include `~1.3.0`, loader `~1.3.0`. The bundle
keeps `engines` (`^22.19.0 || >=24.0.0`); it does not relax the host's own floor.

| Package or area | `0.4.0-rc.1` change | Effect on this bundle and its regression evidence |
| --- | --- | --- |
| `@deepseek-ai/cordis` | `4.3.0` adds `ctx.on/once(..., options?: EventOptions)` object options (`prepend` / `global`), fiber `committed` (replacing `store`), `inertia`, `signal` and `task()`, and `normalizeServiceName()` mapping legacy `.`-separated associated names to `:` spelling | `lib/cordis-compat.js` records the EventOptions surface in `SURFACES`, reads `committed`/`store` fallback plus `inertia`/`state` through `fiberIsActive()`, and keeps plain unassociated service names (`tools`, `evolution`, ...) so dot-to-colon normalization changes no declared key. The real `1.3.0` fixture probe asserts EventOptions ordering, `committed`/`inertia`/`signal`/`task` and normalization; `test/cordis-compat.test.mjs` covers the same surface. `~4.3.0` is named explicitly in `peerDependencies` (keeping `^4.0.1` for old hosts) |
| `@deepseek-ai/cordis-plugin-include` | `1.3.0` keeps the `1.2.0` entry-YAML exports (`parseEntryYaml()` / `stringifyEntryYaml()`, no `entryListSchema`), adds `refresh()` on the official tree and `applyPatches`/`EntryTree` updates | `lib/promotion-include.js` still namespace-imports Include, resolves the codec by runtime exports (`1.2` binding for 1.2.0 and 1.3.0), records the `refresh()` capability at mount and fails closed if the mounted tree lacks `refresh()`. `lib/promoted-sharing.js` requires `refresh` in the consumer capability proof. `lib/cordis-compat.js` REPORTS the Include state surface with the observed capabilities including `refresh`. A new isolated fixture prefix `test/fixtures/include-compat/1.3.0/` drives the same real codec/mount/refresh probe as 1.1/1.2 (the prefixes cannot share a tree because Cordis/loader peer ranges conflict); CI installs all three |
| `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-cordis-host-runner` | `0.4.0-rc.1` keeps `ToolsService.getAll(scope?)` and `execute({ agent, signal, calls })`; the batch executor and official Include consumer remain present | `lib/cordis-compat.js#readToolCatalogue` selects `getAll()` on `0.3.0-rc.1` through `0.4.0-rc.1`, unchanged from rc.3/rc.4. `EXPERIENCE_EVOLUTION_HOSTS`, `--cross-entry` and `RC3_CONTRACT_HOSTS` add `0.4.0-rc.1`; CI matrix adds it with Node `24.x` and `--no-hmr --experience-evolution` |
| Removed workflow packages | `dsh-tool-executor-ptc`, `dsh-workflow-ptc`, `dsh-tool-workflow` are removed from `0.4.0-rc.1`; the model-facing `workflow` tool and `workflowEngine` service are gone | the shipped custom preset fixture `scripts/acceptance/fixtures/self-evolution-preset.cordis.patch.yml` replaces the old executor with official `@deepseek-ai/dsh-tool-registry-ptc` and no longer names removed workflow packages. The `0.4.0-rc.1` acceptance probe asserts `workflow` is not visible or resolvable and `workflowEngine` is absent from the live context. `lib/` runtime needs no removed-package import |
| PTC root / Chat preset | `@deepseek-ai/dsh-tool-registry-ptc` is the official PTC root (`run_code` directly, nested calls via generated SDK); `persistent-in-memory` / `replScoped` are removed and scoped-REPL is the only mode; built-in Chat still mounts its own native root with `allow: [web_search, web_fetch]` | `lib/ptc-transport.js` statement-only wrapper and captured-log transport continue to work on the default scoped-REPL; the session-boundary probe proves Standard sees 12 Evolution tools, Chat still hides Evolution/`run_code` with `UNKNOWN_TOOL`, PTC preset exposes only `run_code`, retained state/repeated calls/top-level-return rejection/nested-failure recovery all pass |
| Custom preset and tool registration | presets are still declared through official `@deepseek-ai/dsh-agent-preset` rows and tools through `ctx.tools.register()`; `0.4.0-rc.1` keeps the preset registry and registration surface | the new `scripts/acceptance/probes/o4-preset-probe.mjs` boots with the shipped `self-evolution` preset fixture, confirms built-in `standard`/`chat`/`ptc` plus custom `self-evolution` (order 5, no broken activation), registers `probe_o4_custom_tool` through `ctx.tools.register()`, verifies it runs in Standard via `ctx.tools.execute`, and in the custom preset proves `run_code` is the only direct tool, a direct bound-tool call is rejected with `UNKNOWN_TOOL` via `ptcDirectCallRefusal`, and both the probe tool and `evolution_runtime_inspect` run through the SDK wrapper. Evidence: `docs/evidence/dsh-0.4.0-rc.1.json` (`o4-custom-preset-tool-registration`, 42 total steps including `--cross-entry`) |

Other `0.4.0-rc.1` package pins stay within the declared ranges: `js-yaml ^4.2.0`
covers `4.3.3`; Include `1.3.0` is an exact alternative because `~1.3.0`
would admit future patches not accepted by this pin; Cordis `~4.3.0` is listed
beside the pre-existing `^4.0.1` so the verified new generation is explicit
without narrowing old hosts. No persistence schema, tool name/parameter,
authorization source or promotion gate changes.

#### `0.4.0-rc.1` -> `0.4.0-rc.2`: same generation, 0644 new-text-file mode

`@deepseek-ai/dsh@0.4.0-rc.2` declares the same dependency set as `0.4.0-rc.1`
(Cordis `~4.3.0`, Include `~1.3.0`, loader `~1.3.0`, `js-yaml ^4.3.2`) and the
same `engines.node: ^24.22.3 || >=26.13.1`; the resolved generation stays Cordis
`4.3.0`, Include `1.3.0`, loader `1.3.0` and `dsh-tools` /
`dsh-cordis-host-runner` `0.4.0-rc.2`. The only observed behavioral difference is
that newly created text files carry POSIX mode `0644`; package pins move to
`0.4.0-rc.2`. No adapter or runtime source edit is needed: `lib/cordis-compat.js`
only updates the `ToolsService.getAll(scope?)` contract note to name
`0.3.0-rc.1` through `0.4.0-rc.2`. `peerDependencies` and the lockfile append
`|| 0.4.0-rc.2` to the same three exact host declarations; `EXPERIENCE_EVOLUTION_HOSTS`,
`RC3_CONTRACT_HOSTS` and the `o4-preset-probe.mjs` / `rc3-contract-probe.mjs`
coverage include `0.4.0-rc.2`, and the CI matrix has fourteen host rows with
`0.4.0-rc.2` on `--no-hmr --experience-evolution` and Node `24.x`. Persistence
schema, tool surface, authorization source, promotion gates and trust-root
judgments are unchanged; evidence: `docs/evidence/dsh-0.4.0-rc.2.json`.

On the host itself, `docs/evidence/host-probe-0.3.0-rc.1-tool-surface.json` is a
bounded extract of a read-only probe that ran inside a real `0.3.0-rc.1` boot:
`getAll` present, `schemas` absent, `execute` present, the catalogue read
through `getAll` (12 `evolution_*` tools among the 16 registered, `parameters`
detached with no private fields leaked), three real
`ctx.tools.execute({ agent, signal, calls })` calls settled (one of them an
unknown tool, reported as `isError: true`), and the live doctor reporting
`runtime.capabilities` ok with `toolCatalogue: "getAll"` and
`runtime.internal-api` ok. The probe records host surfaces, not this bundle's
version, so it is not restated as a per-version claim.

Known boundary of the Desktop evidence: the only Desktop application installed
on the machine used for the `0.3.0` release is `0.2.2-rc.5`, so
`docs/evidence/desktop-builtin-cli-0.2.2-rc.5-dsh-evolution-0.3.0.json` proves
that the `0.3.0` release installs on that runtime with no exemption — it does
**not** prove anything about a `0.3.0-rc.1` / `0.3.0-rc.2` Desktop build, and
`0.3.1`, `0.3.2` and `0.3.3` do not add a new Desktop run. The Desktop CLI resolves host modules
from its own asar-packed runtime, so on that path `host.modules` stays
`not-evaluated` (`host-package-root-unavailable`) and `host.composition` stays
`not-evaluated` (profile not fully initialized); the fourteen
`docs/evidence/dsh-<host>.json` runs remain the module-level evidence. For
`0.4.0`, `0.4.1`, `0.4.2`, `0.5.0`, `0.5.1`, `0.6.0` and `0.7.0`, real Desktop Standard positive / Chat
restriction and real T3 ACP default-persistent acceptance are performed by the
Lead's isolated on-site acceptance (with the private six-plugin evidence kept
outside this public repository); this repository's `0.3.0-rc.3`, `0.3.0-rc.4`,
`0.4.0-rc.1` and `0.4.0-rc.2` host probes are additional isolated module-level checks, not
substitutes for those real client runs.

<a id="the-upstream-hmr-transaction-gap-on-022-rc1"></a>
### The upstream HMR transaction gap on `0.2.2-rc.1` through `0.2.2-rc.5`

On these hosts a profile change started **inside the host's own startup window**
can end as `changed: true` / `application: failed` with
`HMR profile reconciliation must run inside runExclusive`. It is reproducible
with the official base bundle only: no Evolution entry, no Evolution dependency,
no guard change, no patched host. In
`@deepseek-ai/dsh-plugin-manager@0.2.2-rc.1/lib/index.js` and its `0.2.2-rc.2`
through `0.2.2-rc.5` counterparts the same sequence is present:

1. `configure()` (`:3093`) reads HMR once and runs the operation directly when
   the service is not available yet, without entering `runExclusive`;
2. the operation saves the profile asynchronously (`selectBundle()`, `:3048`),
   during which HMR's own asynchronous init can complete and publish the
   service;
3. `reload()` (`:3129`) reads HMR **again**, now sees it, and calls
   `reconcileProfile()` (`@deepseek-ai/dsh-hmr/lib/index.js:1325`), which
   correctly refuses because this instance's `executing.getStore()` is not
   `true`. The selection is already saved, so the caller sees a saved change
   that was not applied.

`docs/evidence/hmr-022/official-control.json` holds the controlled
reproduction: the only instrumentation pauses after the real `selectBundle()`
returns until real HMR init is visible (scheduling only, no service, guard or
source replacement). It fails 3/3 with that diagnostic and succeeds 3/3 when the
same enable is issued after HMR is visible. That is a controlled schedule, not a
measured natural frequency: eight ordinary plugin toggles and ten official
bundle enables did not hit it. `docs/evidence/hmr-022/README.md` records the
source digests and the scope of both groups.

**What this release does instead of waiting for an upstream fix.** The official
documentation for `@deepseek-ai/dsh-hmr` states that "disabling or omitting HMR
applies changes on restart"; the same file documents the row override used here.
With the `hmr` row disabled, `PluginManager.configure()` runs the operation
directly, `reload()` recomposes the saved profile and does not call
`reconcileProfile()` at all, and `change()` reports
`application: "restart-required"` / `restartReason: "no-hmr"` before any
operation runs. Nothing is skipped, delayed or retried, and the guard stays
exactly as the host ships it.

`docs/evidence/hmr-022/hmr-route.json` records three paired boots of the same
enable action under that configuration: every run reports
`restart-required`/`no-hmr` with `changed: true`, observes no HMR capability at
`configure` or `reload`, and the immediately following boot of the same
`$DSH_HOME` mounts the rows the first boot withheld. Reproduce both groups with:

```sh
node --max-old-space-size=4096 scripts/acceptance/reproduce-hmr-startup.mjs \
  <installed-0.2.2-rc.1-runtime> docs/evidence/hmr-022/hmr-route.json
```

Evolution's own operations do not use that path: a promotion writes its own
`promoted.cordis.yml` and applies it through its own official Include
(`lib/promotion-include.js`), independently of the host HMR queue. That is why
the accepted trial, measurement, revert, promotion and restart-recovery results
were all recorded with HMR disabled. The HMR-enabled group on rc.4/rc.5 is the
official-only control used to show the upstream sequence is unchanged; this tree
does not claim Evolution lifecycle coverage in that mode. The difference is only
in the host's own profile changes, which is why the accepted deployment for
these hosts disables HMR and reports every such change as `restart-required`.

Notable findings from the audit, all fixed in this release:

- `ctx.registry.values()`, `ctx.reflect.props`, `Fiber.getEffects()` and the
  `Fiber` lifecycle fields were documented public members but were listed as
  non-public, which overstated upgrade risk and pointed an upgrade review at the
  wrong targets.
- `ctx.reflect._getImpl()` was the only underscore-private Cordis *method* on the
  live read path and had a documented equivalent; it no longer is.
- `FiberState.ACTIVE === 2` was an unverifiable literal on the promotion gate,
  because `const enum` values are erased from the published runtime.
- The doctor's import graph must not contain a host package: an earlier draft of
  the service-inventory change imported `@deepseek-ai/cordis` there and broke the
  doctor CLI in a real install while the plugin itself still booted.

The loader publishes no independent stability contract, so the layer this
bundle reads (`EntryTree.resolve/await/root`, `Entry.fiber/options/disabled`) is
a transitive constraint of the include peer, re-verified per host and probed by
`runtime.internal-api`.

An unlisted DSH release — including `0.1.5-rc.1` — is reported `blocked` by
`host.version` with `verified: false` and exit code 2, and it never appears in
`SUPPORTED_DSH_VERSIONS`. The bundle itself applies no runtime version gate: a
mounted bundle cannot veto its own host mid-session, so the verdict is a
contract plus a doctor block rather than a hidden downgrade. A version is added
to the list only by passing the same acceptance run.

There is no build step: the package ships runnable ESM under `lib/`.

## Runtime dependencies provided by the DSH host

Declared in `peerDependencies`; the host profile provides them. The bundle
imports only:

- `@deepseek-ai/cordis` (service base class)
- `@deepseek-ai/cordis-plugin-include` (promoted composition lifecycle)
- `js-yaml` (composition and patch file parsing)
- `zod` (declared under `dependencies`, installed with the bundle)

`js-yaml` is declared in `peerDependencies` *and* in `dependencies`. The host
normally provides it, but the doctor CLI (`scripts/doctor.mjs`) runs in a
plugin-only profile where the host's modules are not on the plain Node
resolution path; shipping our own copy keeps that entry working, and the
doctor degrades to an explicit `not-evaluated` YAML check if the parser is
ever missing instead of failing to start.

`lib/cordis-compat.js` follows the same rule in the opposite direction: it
imports **no** host package, because the doctor's import graph includes it. The
isolate-map symbol it needs is the registered `Symbol.for('cordis.isolate')`
that cordis itself builds, and the running bundle hands over the authoritative
`Context.isolate` at boot (`registerIsolateKey`). `test/cordis-compat.test.mjs`
asserts that symbol equals the real `Context.isolate` and copies the bundle
without any `node_modules` to prove the doctor still starts.

`@deepseek-ai/dsh`, `@deepseek-ai/dsh-tools`, and
`@deepseek-ai/dsh-cordis-host-runner` are declared because the bundle consumes
the host services they define (`ctx.tools`, `ctx.dynamicCordisRunner`,
`ctx.storageDomain`, `ctx.agents`, `ctx.permissionPresets`); they are not
imported directly.

## Cordis / official-Include surfaces this bundle reads

Every surface is classified from the shipped packages and recorded once in
`lib/cordis-compat.js`. The same table drives the runtime readers and the
doctor's `runtime.internal-api` check, so the report can never claim a different
dependency set than the code uses. `public` = an exported member with a
documented contract; `undocumented` = a public runtime property with no
documented contract; `private` = underscore-prefixed and skipped by cordis' own
context-member resolution.

| Surface | Class | What is read | Replacement used |
| --- | --- | --- | --- |
| `ctx.registry.values()` | public - `RegistryService.values()`, "Iterate the registered plugin runtimes" | plugin runtimes and their fibers | none needed |
| `ctx.reflect.props` | public - "Declared context properties (services and accessors), by name" | declared service names | none needed |
| `ctx.reflect.store` + `Context.isolate` | public - `ReflectService.store`, the exported `Impl` type, the documented isolation-map key | bound implementation and its owning fiber | **replaces `ctx.reflect._getImpl()`** |
| `ctx.reflect._getImpl()` | private (underscore) | unused while the row above resolves | fallback only; `runtime.internal-api` records which path was taken |
| `ctx.events._hooks` | private (underscore) | listener inventory | **none exists** - see below |
| `Fiber.getEffects()`, `Fiber.state/uid/inject/store/inertia` | public - documented members of the exported `Fiber` class | lifecycle state, dependencies, effect labels | `FiberState.ACTIVE` is not importable (`const enum`, erased at runtime), so `fiberIsActive()` uses these documented fields instead of the numeric literal |
| official Include instance state: `EntryTree.resolve/await/root`, `Entry.fiber/options/disabled` | undocumented - public members with no published stability contract | the mounted promoted row and its fiber health | `EntryTree.resolve(rowId)` instead of `EntryTree.store[rowId]`; the live root entry list has no public accessor, so the stale-tree check reads `root.data` and fails closed when it cannot |
| `ctx.tools.getAll()/ctx.tools.schemas()` (visible tool catalogue), `ctx.tools.get`, `dynamicCordisRunner.snapshot/define/run/stop/undefine`, `ctx.get('cordisInspect').list` | public - host service surfaces | tool surface, dynamic packages, inspect providers, and the `stop` / `undefine` receipt reasons (`DynamicCordisStopResponse`, `DynamicCordisUndefineReceipt`) that the cleanup proof reads | none needed; the catalogue row names both methods because `0.3.0-rc.1` publishes only `getAll()` (`lib/cordis-compat.js` `TOOL_CATALOGUE_API` picks by presence and `runtime.capabilities` records the method that answered), and the entry-YAML row below names both Include codecs for the same reason |
| official Include entry-YAML codec: `parseEntryYaml()` / `stringifyEntryYaml()` from `1.2.0`, `entryListSchema` + js-yaml up to `1.1.0` | public - both are documented exports of their own release; the older one was removed in `1.2.0`, so the two names cannot be imported statically together | the YAML dialect used to read and write the promoted composition, and which binding the mount actually resolved | `required: false`; `lib/promotion-include.js` resolves the pair or the schema once per mount, records which one in the adapter capabilities, and fails loudly with the missing export named when neither is available |
| `ctx.get('pluginPackages').packageOf() (resolved host packages)` | public - `PluginPackages.packageOf(specifier, parentURL)`, "Locate the package named by a specifier without requiring a package export"; owner `@deepseek-ai/dsh-app-boot`; `required: false` | the exact `@deepseek-ai/dsh` / `@deepseek-ai/cordis` / `@deepseek-ai/cordis-plugin-include` versions the booted host resolved, so a publication records the host it was verified on instead of guessing from a version string or a PATH lookup | none needed; advisory, and without it host facts stay unknown so no publication or revalidation is possible (an existing promotion is never changed) |
| `ctx.get('loader').entries() (live loader entries)` | undocumented - `EntryTree.entries()`, "Iterate entries in this tree and any nested subtrees"; a public member of the shipped loader class without a published stability contract; owner `@deepseek-ai/cordis-plugin-loader`; `required: false` | the module URLs already mounted by this profile, so the cross-entry consumer cannot mount a second instance of a row the kernel already owns (duplicate-mount precaution only) | none exists; per-record verification on the consumer-owned Include tree stays the activation authority, so losing the surface only loses the short-circuit |

The two disposer receipts are a closed union and are not idempotent, which is why
the cleanup proof reads the *reason* and not only `ok`: `stop` answers
`not-running` once the run was stopped and `plugin-missing` once the plugin is
gone, and `undefine` answers `plugin-missing` for a plugin that is already
removed. A retry of an unproven cleanup (see AGENTS.md invariant 3) therefore
always sees one of these instead of `ok`, and all three describe the state the
cleanup exists to prove. Any other reason - and every thrown receipt - stays
unproven. Verified against the shipped `0.2.0-rc.2` runner (`lib/index.js`
`stop`/`undefine`, `lib/types/types.d.ts`) and in the real host: the first
`stop` answers `{ ok: true }`, the second `{ ok: false, reason: 'not-running' }`,
the first `undefine` `{ ok: true, wasRunning: false }`, the second
`{ ok: false, reason: 'plugin-missing' }`.

**Cross-entry sharing adds exactly two host surfaces.** The two rows above
(`ctx.get('pluginPackages').packageOf() (resolved host packages)` and
`ctx.get('loader').entries() (live loader entries)`) are the only host surfaces
this change adds; both are recorded in `lib/cordis-compat.js` `SURFACES` so
`runtime.internal-api` probes them like every other surface. Both are
`required: false`: their absence appears in `advisoryUnavailable` instead of
turning the check `degraded`, and each degrades only its own convenience (host
facts stay unknown, or the duplicate-mount short-circuit is unavailable) while
the per-record digest, approval, host, service and capability checks keep
gating every mount. The Include members (`EntryTree.resolve/await/root`,
`Entry.fiber/options/disabled`), `Fiber.await()`, the documented `Fiber`
lifecycle fields and `ctx.tools.schemas()` were already classified above.
`lib/cordis-compat.js` remains the single classification source for the
publisher, the consumer and the doctor.

**The working tree that follows rc.14 adds no new host interface dependency.** The promotion rollback path changed *how* these surfaces are used, not which ones: the new waiting in `lib/promotion-include.js`'s `refresh()` uses the same members classified above — `tree.root.data` (the live row list), `EntryTree.resolve(rowId)`, `Entry.fiber`, and `fiberIsActive()` from `cordis-compat.js` (the documented `Fiber` lifecycle fields). The one surface worth spelling out is `Fiber.await()`: it is a documented method of the exported `Fiber` class ("Wait for current lifecycle work and rethrow startup errors", `lib/types/fiber.d.ts`) and `verify()` already used it, so it is not a new dependency — and `SURFACES` in `lib/cordis-compat.js` now probes it too (`typeof ctx.fiber.await === 'function`), classified `required: false`: a host that dropped `Fiber.await()` is listed in `runtime.internal-api`'s `advisoryUnavailable` evidence instead of being absent from the report, and because it is optional it never turns that check `degraded`. That path now fails closed instead: `refresh()` throws when a started entry exposes no awaitable fiber and when a disposal rejects, so a rollback never declares itself finished while a disposal outcome is unknown.

### What is still private, and why

- **`ctx.events._hooks`.** Cordis 4.x publishes no listener enumeration:
  `ctx.on`/`ctx.once` only register, and `emit`/`parallel`/`serial`/`bail`/
  `waterfall` only deliver. The alternative would be a second bookkeeping table
  owned by this plugin, i.e. a less accurate second source of truth for a fact
  cordis already owns. It is kept, probed individually, and a host that drops it
  is reported `degraded` with the exact missing probe rather than an empty
  listener set.
- **`ctx.reflect._getImpl()`.** Retained only as the fallback for a host where
  `ctx.reflect.store` is unreachable under the isolate key. Wherever the public
  path works, the live-context diagnostics resolve service implementations
  through `ctx.reflect.store` + `Context.isolate`, so the private method is not
  on the live read path then; it stays in `lib/cordis-compat.js` as the fallback
  probe and is only used when the public read fails.
- **`Fiber.state` numeric values.** `FiberState` is a `const enum`, erased from
  the published runtime. `fiberIsActive()` decides ACTIVE from
  `uid`/`store`/`inertia`, and `test/cordis-compat.test.mjs` restates the erased
  ACTIVE value as `2` and asserts equality with `state === 2` for every lifecycle
  transition it records from the real package, so a renumbering fails the suite
  instead of being accepted.
- **`Fiber state` naming.** `safeState()` still maps the numeric state to a name
  and always reports the raw number alongside it, so a renumbering shows up as a
  changed state, never as a silently renamed one.

`lib/diagnostics.js` probes every required surface individually and returns
`degraded` with the exact missing probe when one is gone, so an upgrade cannot
silently turn introspection into partial facts. Private surfaces without a
replacement are listed in the check evidence with the recorded reason, so an
upgrade review can see what actually needs re-verification.

The doctor also reads the cross-process `domain-archive.lock`, but never with a
second interpretation of it: the classification (device + inode + bytes, the 1s
settle window, the refusal to interpret a non-regular entry) comes from the same
module that acquires the lock. An ownerless lock (empty file or dead pid) is
reclaimed by the runtime and reported with a `--repair` action that acquires and
releases through that same fenced protocol instead of unlinking the path, while a
lock held by a live process is never taken and an entry the protocol cannot
interpret is reported and left in place.

Target claims under `ownership/` are reported and never touched by the doctor.
The runtime's only automatic reclaim is its pre-existing rule: a claim on this
host whose integer pid it can prove gone (`ESRCH`), retried once per
acquisition; an owner also removes its own claim when it releases the target. A
claim carries no identity its creator re-proves before use, so an entry whose
bytes never arrived cannot be told apart from an acquisition suspended between
its exclusive open and its write; removing it would let a second experiment take
the same target while the first still believes it owns it. The doctor names each
claim, classifies it, and states what an operator must establish before removing
one by hand.

Evidence and the exact official references used during migration are kept in
the private migration workspace; they are not part of this package. See the
plugin `README.md` for the supported-version contract.

## Cross-entry shared plugin state

The cross-entry feature adds one durable tree, all under the existing data root
`$DSH_HOME/storages/evolution/shared-plugins/`. Plugin source is **not**
copied: records reference the bytes still in
`$DSH_HOME/storages/evolution/promoted/dsh-evolution-promoted-<12 hex>/`, and
the source digest is re-hashed before every activation.

| File | Contents and guarantees |
| --- | --- |
| `published.json` | The publication index (`schemaVersion: 1`, `kind: "dsh-evolution-shared-plugins"`). Written atomically (temp file + fsync + rename); absent is a normal Desktop-only install; unreadable or malformed authorizes nothing; a single malformed record is reported but does not discard the valid ones. Each record must be a stable fact (committed time, benefit decision, satisfied canary window), carry a non-empty `approvedProfiles` subset of `acp`/`web`, the source and manifest digests, required services/capabilities and the exact verified host identity. |
| `.publish.lock.sqlite` | The index's cross-process publication lock, a private SQLite database (0600) acquired with `BEGIN IMMEDIATE`; the open write transaction is the ownership, so there is no stale lease to reclaim and no reclaim race, and a crashed holder's transaction is rolled back by the next opener. Acquiring proves the database is writable (a read-only fallback would take no write lock) and fails as `E_SHARED_PUBLISH_LOCK_UNWRITABLE`; acquisition waits at most 2.5 s in total (including the in-process queue) and fails as `E_SHARED_PUBLISH_BUSY` (retryable). Requires a local filesystem with working POSIX file locks; a leftover `.publish.lock` lease file from the previous protocol is ignored and preserved, and old/new versions do not exclude each other. |
| `disabled.json` | Per-profile operator revocations (`kind: "dsh-evolution-shared-plugin-disable"`), one entry per plugin id + consumer profile. It only removes that profile's activation eligibility; the Desktop stable promotion is untouched. |
| `consumers/<profile>.json` | A consumer-owned activation report (`kind: "dsh-evolution-promoted-consumer"`): the host it ran on, `observedIndexUpdatedAt`, the per-record status rows and the disposal proof. It can never become a Desktop promotion fact. |
| `consumers/<profile>.cordis.yml` | The consumer-owned Include composition; derived state, rewritten at every start (first empty, then only eligible rows). The Desktop composition is never reused or modified. |

Refused by design: publishing a non-stable fact; publishing without a non-empty
explicit approval; replacing an existing record with different source bytes (the
publication is a same-id/different-digest conflict, verified bytes are never
silently replaced); paths that are symlinks, escape `promoted/`, disagree with
the record id/plugin name/module URL; records that are not `hostOnly`; consumer
writes to the publication index, promotion journal, canary state, Desktop
composition or domain storage; and any cross-machine use (the contract is one
machine, one OS user, one local filesystem and one `DSH_HOME`).

The doctor reports this tree through the read-only `promotion.sharing` check
(category `promotion`): `ok` with `evidence.status: "absent"` when nothing is
published, `blocked` when the index is unreadable/malformed or a record
disagrees with its on-disk source, and `degraded` for compatibility problems,
failed consumer activations or a publication that needs a restart. It never
activates, revokes, repairs or deletes anything. Operator actions go through
`dsh-evolution-shared` (`scripts/shared-plugins.mjs`): `list`, `disable`,
`enable`, `reset` and `revalidate`; a host upgrade leaves affected records
`pending-revalidation` until real isolated-host evidence is adopted, and no path
auto-deletes the index, consumer state or plugin source. The consumer entry is
host-only and lightweight: it imports the sharing contract and the official
Include helper, and never `lib/orchestrator.js` or `lib/diagnostics.js`; it runs
no Evolution kernel, tools, model call, timer, poller or background work.

## Legacy compatibility adapters (isolated, off by default)

1. **Startup drift** — `lib/compat/legacy-startup-drift.js`.
   The previous installation imported `scripts/shared/drift-engine.js` from a
   local DSH working tree. That module is external and can never be part of this
   package. The bundle entry passes `startupDrift: false` (`lib/index.js`), so the
   adapter is off in the plugin path; a standalone caller that omits that flag
   enables it, and it then reads its default state file
   (`~/.local/share/dsh-local/dsh-profiles-state.json`, or a configured
   `driftStatePath`) and imports the external engine only when that state names
   an existing engine.
   *Removal condition:* delete once no supported DSH layout publishes a
   `repoRoot` + drift engine state file.

2. **Preset composition guard** — `lib/guard.js` recognises
   `*/.agent-presets/<id>/agent.cordis.yml` as a managed composition path.
   This protects legacy preset installs; the current bundle writes
   `promoted.cordis.yml` under its own data root instead.

3. **Legacy default paths** — `lib/orchestrator.js` `defaultPaths()` keeps
   `~/.dockyard-dsh/evolution-events.jsonl` and
   `~/.local/share/dsh-local/...` as last-resort defaults. When used as a DSH
   bundle these are always overridden by `lib/index.js` `storageConfig()`
   (`$DSH_HOME/storages/evolution`). They exist only so a standalone caller
   without configuration still fails safely rather than writing to an
   unexpected place.

4. **Data migration** — `scripts/import-evolution-data.mjs` reads the legacy
   preset layout (`knowledge/evolution-memory.json`, `EVOLUTION.md`,
   `knowledge/archive/**`) and an approved Dockyard snapshot. It performs
   staged, SHA256-verified, atomic, idempotent imports and refuses missing or
   changed source data. It never discovers paths on its own.

5. **Test-side migration baselines** — differential tests preserve compatibility
   with pre-archive and pre-migration formats:
   `test/fixtures/memory-pre-archive-row-window.js` (4,608 lines) is a pre-archive
   snapshot of `lib/dockyard-domain/memory.js`; `test/fixtures/diagnostics.mjs`
   (1,846 lines) preserves the pre-migration diagnostic contract; and
   `test/domain-storage/domain-storage-baseline.js`,
   `test/dockyard-domain/archive-index-baseline.js` and
   `test/domain-storage/staged-window-deferred-baseline.js` (3,660 lines combined)
   preserve the domain-storage, archive-index and staged-window contracts.
   Excluding those three `*-baseline.js` files, 79 files under `test/` contain a
   case-insensitive `baseline` reference.
   *Removal condition:* delete once no supported layout still needs to read a
   pre-archive or pre-migration format; delete them together with the equivalence
   assertions that depend on them.

## Known functional blockers (not repository blockers)

The following capabilities are **not** fully independent of the host and are
recorded rather than worked around:

- **Promotion evaluator is advisory.** `promotionGates` remains the production
  authority. The extracted domain evaluator records its decision and hard-vetoes
  on a detected regression, but host-provided independent production
  baseline/test metrics are not yet wired in.
  *Would be resolved by:* a DSH host surface that supplies independent
  baseline/test metrics for an experiment.
- **`lib/dockyard-domain/continuous/` and `lib/dockyard-domain/governance/`** are
  extracted, side-effect-free domain modules covered by unit tests, but they are
  **not** wired into the orchestrator's live loop. The plugin never starts a
  second engine or scheduler.
- **Host-only promotion.** Client halves are rejected; promoted host code is
  evaluated through a cooperative `Function(hostCode)()` gate, which is not a
  security sandbox. The gate accepts only `harness.defineTool` /
  `harness.registerTool` from the runner sandbox and backs them with the
  installation's own runner sandbox helpers (resolved and imported at promotion
  time, so parameter-DSL normalization and guarded registration match the
  Trial; the module URL is recorded in the generated source). Other runner-only
  helpers (including `harness.handle`) and bare `harness` references are still
  refused.

None of these keeps code in the old DSH repository: the bundle here is complete
and installable, and each blocker is a documented boundary with a stated
resolution path.

## Reliability boundaries added by the diagnostics work

- **Startup is never bricked by a partial lock write.** `openDomainStorage`
  reclaims a lock whose readable content names a dead pid. A lock it cannot read
  or parse is treated as abandoned once the file has not been modified for 1s;
  until then it retries within a 5s budget and then throws
  `E_DOMAIN_ARCHIVE_LOCK`. A lock whose readable content names a live pid is
  refused, never taken. The previous behaviour threw `E_DOMAIN_ARCHIVE_LOCK`
  forever on an empty lock file left by a killed process.
- **Safe repairs are idempotent.** Promotion-journal rollback, event-bridge tail
  trimming, orphan staging removal, migration staging cleanup and stale-lock
  removal are each offered only from an on-disk check in the same run, and the
  event-bridge tail trim re-reads the file and re-establishes its plan
  condition before acting, then re-reads once more before the rename and skips
  without writing anything when the bytes changed while the replacement was
  prepared (an expired plan is `skipped` and writes nothing, and the repair is
  not offered at all when the file holds no complete line to keep). Orphan
  staging removal takes the same archive lock the port takes, through that
  module, and re-reads and re-validates the aggregate inside it, so a writer that
  staged a transaction after the plan was read cannot have its stage deleted. A
  staging directory is removed only while the aggregate passes every check the
  diagnostic reports, including the runtime global schema, so an aggregate that
  parses as JSON but does not validate — or one whose validator cannot be loaded
  — offers no repair and removes nothing. The lock handling is that protocol,
  not a second one: a live owner is `skipped`, and so is a lock path this
  protocol cannot interpret as its own lock file (a directory, a symlink or
  another object type), which is reported and left in place; an ownerless
  *regular file* that has not changed for the protocol's 1s settle window is
  reclaimed exactly as startup reclaims it, which is the same condition the
  report also offers `domain-stale-lock` for. `scripts/import-evolution-data.mjs`
  takes its migration lock before it stages anything and re-reads the completion
  state after taking it, so a competing importer either fails with no second copy
  of the import beside the destination or, when it won the race and the winner
  already finished, returns `already-imported` without staging; a later run never
  replaces or removes an existing migration lock, and a run releases only the
  entry it created — a lock replaced while it ran is left where its owner put it
  and reported. All of these are cooperative protocols, not a security sandbox:
  a process that replaces a lock path without honouring them is out of scope.
  They are also not concurrency safety: the bridge file's writers hold no lock, so
  an append that lands between the last re-read and the rename can still be
  dropped — run the repair while the host is stopped. All of them are proven no-ops on a second
  run (`test/diagnostics.test.mjs`). Committed-journal
  cleanup is asserted on its first run only: the test checks that it removes the
  promotion state directory while the composition row and the promoted module
  stay in place, and no second-run no-op is asserted for it.
- **Unknown states fail safe.** `rollback-failed`, unparsable or out-of-boundary
  journals (including unsupported record shapes such as `symlink`), unverifiable
  event MACs, event envelopes that name a writer other than the trusted one,
  conflicting event ids, missing pending
  archives, a domain aggregate that does not validate, and altered immutable
  migration evidence are reported `blocked`, and
  the doctor offers no repair for any of them and never mutates them; a
  `recoverable` flag in the same report can then only come from a safe repair
  for a different problem.
  Journal diagnostics and recovery share one boundary rule: only `file`/`path`
  records targeting `pluginRoot`, `presetDir` or `archiveDir` are allowed, never
  the promotion state directory; `dataRoot` does not widen these roots. Only
  boundary-valid interrupted/committed journals offer `promotion-journal-recover`
  / `promotion-journal-cleanup`, respectively. The event-bridge verdict and the
  runtime replay call the same `eventBridgeWriterTrusted()` predicate, so a
  record rejected for its MAC or for its writer identity is never reported `ok`
  when both sides use the same expected writer.
- **The trusted event-bridge writer is resolved per entry point.** The runtime
  binds the bridge to `config.eventBridgeWriter` from the plugin's resolved
  config (undocumented; default `dsh-evolution-orchestrator`, exported as
  `EVENT_BRIDGE_DEFAULT_WRITER`). The doctor resolves the expected writer in
  this order: an explicit in-session `config.eventBridgeWriter` — the same
  resolved config the runtime holds — wins; otherwise the writer the composed
  profile configures on the `evolution-orchestrator` entry
  (`config.eventBridgeWriter` in the `--dump-config` output, read after merging
  the sections a profile patch can split the bundle into); otherwise the bundle
  default. The report records both the value and its source
  (`evidence.trustedWriter` / `evidence.writerSource`: `config` |
  `composition` | `bundle-default`), and a healthy event-bridge check says which
  writer it verified against.
  *Three states, not a guess:* the composition reader states a writer only when
  the dump determines it exactly — one `evolution-orchestrator` entry, a block
  `config:`, the key as a direct child exactly once, and a scalar it can recover
  verbatim (a plain or quoted string; `eventBridgeWriter:` and `""` are YAML
  null / falsy and mean the default). Only direct child keys participate: a
  nested key such as `other.eventBridgeWriter` is a different key and is
  ignored entirely (the direct key is read if there is one; only an entry with
  no direct key at all is *undeclared*, which is what falls back to the bundle
  default). A key spelled equivalently but non-canonically —
  `"eventBridgeWriter"`, `'eventBridgeWriter'`, `eventBridgeWriter :` —
  resolves to the same YAML key at runtime, so it is *unreadable* rather than
  undeclared. An inline `config:` mapping, a YAML tag, anchor, alias, block
  scalar or flow collection, a `${...}` / `{{...}}` template, a
  comment-ambiguous value, a non-string scalar, a repeated key or a repeated
  entry is *unreadable* and is never defaulted: the event-bridge check reports
  `degraded` with `writerSource: 'unknown'`, `trustedWriter: null`,
  `writerExpectationReason` and the `writersSeen` actually in the log, unless a
  MAC-level problem (malformed / unverifiable / conflicts) makes it `blocked`.
  An in-session `config.eventBridgeWriter` is used verbatim, exactly as the
  runtime reads it (`config.eventBridgeWriter || EVENT_BRIDGE_DEFAULT_WRITER`:
  no trimming, no fallback to the composition). When the composition probe is
  skipped (`--no-composition`) or no DSH CLI is resolved, the doctor has no
  profile config and evaluates the log against the bundle default
  (`writerSource: 'bundle-default'`, identifiable in the summary and evidence),
  so an installation that overrides `eventBridgeWriter` in its profile can
  still have its own log reported as untrusted in that call; the same
  installation read through the composition probe, or in session, agrees with
  the runtime.
- **The doctor CLI is symlink-safe** and resolves the plugin package through
  `realpath`, so a `$DSH_HOME` or install path that contains symlinks still runs
  the diagnostic entry.
- **The doctor's import graph contains no host package.** `lib/cordis-compat.js`
  imports nothing from the host, and the doctor entry reaches only this
  package's own modules: `lib/diagnostics.js`, `lib/orchestrator.js`,
  `lib/cordis-compat.js`, `lib/experience-recall.js` and
  `lib/compat/legacy-startup-drift.js`, plus `lib/domain-storage.js` (which
  brings in `zod`, `lib/archive-stage.js`, `lib/event-log-checkpoint.js` and
  the domain modules) and `js-yaml`, both loaded lazily and guarded.
  `test/cordis-compat.test.mjs` copies the bundle without any `node_modules` and
  runs the doctor from it, so a reintroduced host import fails the suite.
- **A promoted row that cannot be observed is never reported as healthy.**
  `mountPromotedInclude` records the loader members it actually found at mount
  time; `runtime.internal-api` reports that evidence, and a missing surface is
  `degraded` with the exact probe rather than an empty row list.

## Data and privacy

- The shipped package contains no user data, credentials, tokens, logs,
  sessions, or machine-specific paths; `pack:check` rejects shipped text that
  carries a home path or credential material. `docs/evidence/` and
  `docs/performance/` are outside the package.
- Tests use synthetic fixtures created in `os.tmpdir()`; no real Evolution
  memory or migration source is read.
- Installed state is created at runtime under the user's own
  `$DSH_HOME/storages/evolution`; a fresh install starts from empty state.
