# Lifecycle probe HMR readiness: root cause, fix, and verification

Scope: SPEC 1, isolated worktree from `origin/main` (`3e01cd4c1253cb34c66c4b65eb66fc24617cdc7d`) on branch
`t3/spec-1-lifecycle-hmr-readiness-fix`. Fix commit: `5d929b235c0bf71d2e053aebd3c40216354558a2`. No push, no PR,
no `release/` pin change, no version bump, no real `~/.dsh` access.

## Root cause

CI run `51058118950`, job `host acceptance (0.2.1-rc.2)`, failed at `lifecycle-enable` with:

```json
{"stage":"enable","target":"dsh-evolution","enabled":true,"changed":true,"application":"failed",
 "error":{"code":"operation-error","diagnostic":"HMR profile reconciliation must run inside runExclusive"}}
```

The failure is a startup-window race in the **probe**, not a profile-write or bundle failure. Official
`@deepseek-ai/dsh@0.2.1-rc.2` sources were read from an isolated install:

- `dsh-plugin-manager/lib/index.js` sha256 `1b8bf9eb266d7b3b7f899175e3f435c89ed8baa8aabc677212759f8c6cd23132`
- `dsh-hmr/lib/index.js` sha256 `143b445f1b303be83d56f9e7d3992e1a4885850c08f1082065d332ba7a70ae0a`
- `cordis/lib/index.js` sha256 `6a9394c0877ff45218818c6e815edd038f8057e1a1deb390a8d43ec81c57691e`

Call chain:

1. `run-host-acceptance.mjs` boots `lifecycle-probe.mjs` and calls `ctx.pluginManager.setBundleEnabled('dsh-evolution', true)`.
2. `PluginManager.setBundleEnabled` -> `change` -> `configure(async () => { selectBundle; publishAndReload/reload })`.
3. `configure()` reads `this.ownerContext.get("hmr")`. Cordis `ctx.get(name, strict=true)` returns `undefined` until the
   service fiber's state is active; HMR's `Service.init` is asynchronous. In the startup window this read is `undefined`,
   so `configure()` calls `apply()` directly instead of `hmr.runExclusive(apply)`.
4. While `apply()` is in flight, HMR finishes initializing. `reload()` re-reads `ownerContext.get("hmr")`, now sees the
   service, and calls `hmr.reconcileProfile(requiredIds)`.
5. `Hmr.reconcileProfile` requires `this.executing.getStore() === true` (set only by `runExclusive`), so it throws
   `HMR profile reconciliation must run inside runExclusive`. The host returns `application: "failed"` for step 3's call.

The previous acceptance evidence in `docs/evidence/dsh-0.2.1-rc.2.json` was produced by the same race: verify applied,
disable applied, then enable returned `restart-required` / `no-hmr` with `mountedBefore=false`, `mountedAfter=false`,
then verify applied again. That is consistent with the probe straddling the HMR activation window; the old probe deliberately
accepted that ambiguous capability transition. The old `docs/evidence/lifecycle-live-apply-race.md` assertion is marked
superseded at the top of that file.

## Fix

- `scripts/acceptance/probes/lifecycle-probe.mjs`
  - Accepts explicit `EVOLUTION_LIFECYCLE_HMR` = `enabled` (default) | `disabled`, and optional
    `EVOLUTION_LIFECYCLE_HMR_WAIT_MS` (default 30000 ms, bounded polling).
  - HMR-enabled mode waits for `ctx.get('hmr')` before `verify` / `disable` / `enable`; on timeout throws an explicit
    diagnostic naming the action, capability and wait bound, and never calls the host profile action.
  - HMR-enabled mode requires `application === 'applied'`, `restartReason === null`, live capability true before and after,
    and an atomic live tree matching the selected state (service + registered tool count). Capability disappearance,
    applied-without-live-tree, partial trees and contradictory reports are explicit failures.
  - `--no-hmr` (`disabled`) mode does not wait, rejects an unexpected HMR capability, requires
    `application === 'restart-required'` with `restartReason === 'no-hmr'`, and requires the live tree unchanged.
  - The action is still issued once; this is a readiness boundary, not a retry.
  - Result records `hmrMode`, `liveApplyBefore`, `liveApplyAfter`; the Evolution memory file
    (`storages/evolution/evolution-memory.json`) is asserted byte-identical before and after every action, and
    `event-bridge.key` is checked for existence after every action (its bytes are not hashed by the probe).
- `scripts/acceptance/run-host-acceptance.mjs` passes the HMR mode explicitly for lifecycle actions and the post-upgrade /
  post-rollback verify probes, and adds harness assertions for HMR-enabled `applied` + atomic live switch while keeping the
  `--no-hmr` assertions unchanged.
- `test/lifecycle-probe-live-vs-selected.test.mjs` fake host now has an asynchronous HMR capability: `ctx.get('hmr')`
  misses for a configured number of reads and the fake host throws the official diagnostic when the profile action is
  called before readiness. Twelve regressions cover HMR-enabled wait/atomic switch, `--no-hmr`, mid-window readiness,
  enable, bounded timeout diagnostic, unexpected HMR in no-hmr mode, capability disappearance, partial/unmatched live
  trees, contradictory reports, a byte-identical evolution memory file, and verify.
- `scripts/acceptance/reproduce-hmr-startup.mjs` accepts `0.2.1-rc.2` so the controlled reproduction can target the
  failing host.
- `RELEASE.md` §4 and `COMPATIBILITY.md` describe the HMR-enabled wait/`applied` contract and the unchanged `--no-hmr`
  contract.

## Controlled reproduction

Command (isolated runtime/install and work directory; official `@deepseek-ai/dsh@0.2.1-rc.2` at `/tmp/dsh-021-runtime`):

```sh
node --max-old-space-size=4096 scripts/acceptance/reproduce-hmr-startup.mjs \
  /tmp/dsh-021-runtime docs/evidence/lifecycle-probe-hmr-readiness/controlled-0.2.1-rc.2.json
```

Evidence: `docs/evidence/lifecycle-probe-hmr-readiness/controlled-0.2.1-rc.2.json`.

- `barrier` mode (release HMR init inside the profile call): 3/3 runs reproduce the exact official diagnostic
  `HMR profile reconciliation must run inside runExclusive`, `application: "failed"`. Event order each run:
  `before`/`configure` with `hmr=false`, then `barrier-released`/`reload`/`after` with `hmr=true` and `inTransaction=false`.
- `stable` mode (HMR ready before the call): 3/3 runs return `application: "applied"`; `reload` runs with
  `inTransaction=true`.
- `no-hmr` mode: 3/3 expected outcomes (no HMR wait, no-hmr semantics).

Pre-fix fake-host regression baseline (`docs/evidence/lifecycle-probe-hmr-readiness/before-fix-fake-host.txt`): 2 tests
failed with the same diagnostic at the old probe call site. Post-fix:

```sh
node --max-old-space-size=4096 --test test/lifecycle-probe-live-vs-selected.test.mjs
# tests 12, pass 12, fail 0
```

## Real-host acceptance (current-tree tarballs)

The initial fix acceptance below used the tarball built from fix commit `5d929b2`:

- `dist/dsh-evolution-0.4.1.tgz` sha256 `9a022ab3671507b0f0283af2035db76c9c4d4fd6b18152ddacf0fb1e6f0ad000`
- content sha256 `bbd2d94ddf6879f3e892fc42a51d0ea78b6bf44e428a1bcb9d2b3db6183e3c46` (75 entries)

The additional HMR-enabled matrix hosts at the end of this section were run against the tarball rebuilt after the
rollback-failed diagnostic follow-up (`6a9f04d8`):

- `dist/dsh-evolution-0.4.1.tgz` sha256 `577bc7eb0358f623393739a7c0fc8a0a3d158a0fbfdf77b5bc4005072639e105`
- content sha256 `76189c662ac15e79cd821ef3a7b9f8292f2b9110c0fe36334046a5c04e9e9f51` (75 entries)

All runs used isolated `--work` directories and official runtimes installed under `/tmp` or inside the isolated work
directory; the real `~/.dsh` was never touched.

### 0.2.1-rc.2, HMR enabled, 3 runs

```sh
for i in 1 2 3; do
  node --max-old-space-size=4096 scripts/acceptance/run-host-acceptance.mjs \
    --host 0.2.1-rc.2 --runtime /tmp/dsh-021-runtime \
    --work /tmp/dsh-accept-lifecycle-021-$i \
    --out docs/evidence/lifecycle-probe-hmr-readiness/acceptance-0.2.1-rc.2-run$i.json
done
```

All 3 runs passed all 21 steps (`ok: true`), including `lifecycle-verify`, `lifecycle-disable`, `lifecycle-enable`,
`lifecycle-verify`. Every lifecycle result reported `hmrMode: "enabled"`, `application: "applied"`,
`restartReason: null`, `liveApplyBefore: true`, `liveApplyAfter: true`, `memoryUnchanged: true`; disable switched
mounted `true -> false` and tool count `12 -> 0`, enable switched mounted `false -> true` and tool count `0 -> 12`.
The diagnostic string `HMR profile reconciliation must run inside runExclusive` appears 0 times in all three logs.
Evidence: `acceptance-0.2.1-rc.2-run{1,2,3}.json`.

### 0.2.2-rc.1, `--no-hmr --experience-evolution` (unchanged semantics)

```sh
node --max-old-space-size=4096 scripts/acceptance/run-host-acceptance.mjs \
  --host 0.2.2-rc.1 --runtime /tmp/dsh-022-rc1-runtime \
  --work /tmp/dsh-accept-lifecycle-022rc1-nohmr \
  --no-hmr --experience-evolution \
  --out docs/evidence/lifecycle-probe-hmr-readiness/acceptance-0.2.2-rc.1-no-hmr.json
```

All 25 steps passed (`ok: true`). Both lifecycle disable and enable returned `hmrMode: "disabled"`,
`application: "restart-required"`, `restartReason: "no-hmr"`, `liveApplyBefore: false`, `liveApplyAfter: false`; disable
kept the live tree at mounted=true/toolCount=12 while selected=false, enable kept mounted=false/toolCount=0 while
selected=true, and the following verify boot applied the saved selection. Evidence: `acceptance-0.2.2-rc.1-no-hmr.json`.

### Additional HMR-enabled matrix hosts (review follow-up)

The two remaining older HMR-enabled matrix hosts were run once each against the rebuilt tarball
(`577bc7eb...`, content `76189c66...`) with fresh isolated workspaces that installed the official host into the work
runtime:

```sh
node --max-old-space-size=4096 scripts/acceptance/run-host-acceptance.mjs \
  --host 0.2.0-rc.2 --work /tmp/dsh-accept-lifecycle-020rc2 \
  --out docs/evidence/lifecycle-probe-hmr-readiness/acceptance-0.2.0-rc.2.json
node --max-old-space-size=4096 scripts/acceptance/run-host-acceptance.mjs \
  --host 0.2.1-alpha.1 --work /tmp/dsh-accept-lifecycle-021alpha1 \
  --out docs/evidence/lifecycle-probe-hmr-readiness/acceptance-0.2.1-alpha.1.json
```

- `0.2.0-rc.2`: all 21 steps passed (`ok: true`); all lifecycle results reported `hmrMode: "enabled"`,
  `application: "applied"`, `restartReason: null`, `liveApplyBefore: true`, `liveApplyAfter: true`,
  `memoryUnchanged: true`; disable switched mounted `true -> false` / tool count `12 -> 0`, enable switched
  `false -> true` / `0 -> 12`; the official diagnostic appeared 0 times.
- `0.2.1-alpha.1`: all 21 steps passed (`ok: true`); all lifecycle results reported the same `enabled` / `applied` /
  `liveApplyBefore: true` / `liveApplyAfter: true` / `memoryUnchanged: true` state and atomic `12 -> 0 -> 12` switch;
  the official diagnostic appeared 0 times.

Evidence: `acceptance-0.2.0-rc.2.json`, `acceptance-0.2.1-alpha.1.json`.

## Full verification results

- `NODE_OPTIONS=--max-old-space-size=4096 npm test` (after fix commit `5d929b2`, V8 heap cap set):
  - `tests 3117`, `pass 3110`, `fail 0`, `cancelled 0`, `skipped 7`, `todo 0`, duration ~83 s.
- `npm run pack:check` (after fix commit `5d929b2`): all 17 package checks passed; reported this tree as a development
  successor of pinned release `d3ebf560...` with `release/` pins and committed evidence unchanged. `--release` was not
  expected to pass because this is an unpinned development tree.
- `npm run release:pack`: two packs byte-identical; tarball/content hashes above.
- Focused lifecycle test: 12/12 pass (command above).

## Audit of v0.4.1..HEAD PRs #173-#183

Reviewed the diff and merge commits `b111e1f5` (#173), `e232fafc` (#174), `9937332c` (#175), `54a400ea` (#176),
`48b1dd30` (#177), `f76ab1c2` (#178), `c4e66538` (#179), `3c43ccb4` (#180), `956e0d84` (#181), `c124ec56` (#182),
`3e01cd4c` (#183), focusing on:

- Promotion / rollback recovery: durable promotion refusal receipts and rollback-failed flag propagation; target claim
  retention after rollback failure; incomplete promotion state directory cleanup before journal write; journal
  `targets`/proposal projection and durable proposal hydration on resumed canary; `replaceSection` full pointer block
  replacement.
- Canary replay: stable / rolled-back / already-rolled-back kernel refusal classification only for errors crossing the
  `evolution_canary_observe` boundary; replayable canary states retained on unproven failures; binding mismatch now goes
  through a kernel regression observation; terminal state adoption only from proven stable evidence.
- Desktop task confirmation and state reporting: publication scope verification against the recorded approval and stable
  evidence digest; missing/invalid/unreadable index and state failures reported instead of defaulting to Desktop-only or
  empty; confirm requires live ready host + matching task claim + matching waiting state and re-reads state before
  writing; claim parsing shared between client and host.
- Shared experience: change-token guarded recovery lookups and strictly post-failure streaks; legacy tool recovery
  clearing stale guarded binding; NULL-safe irregular tool-scope index and recognized legacy index upgrade; focused
  discovery/planner token and scope-timestamp merge consistency; unlistable profiles reported instead of absent.
- Setup behavior: cached artifact partial-write cleanup; execution status vs version skew separated in output; task
  evidence whitespace normalization aligned across protocol/producer/host; same-metric efficiency attribution and
  rollback-failed / unproven task evidence classification.

Audit result: **0 blocker, 0 major, 1 valid minor** (fixed in the follow-up commit on this branch):

- Valid minor: `EvolutionOrchestrator.assertRuntimeAvailable()` reported the generic `revert or promote it` advice when
  the runtime occupant was a terminal promotion with `promotionRollbackFailed === true`. In that state
  `evolution_revert` refuses (state is not in `REVERTABLE_STATES`), `evolution_promote` refuses (state is not
  `measured`), and a restart refuses the preserved `rollback-failed` journal, so the advice pointed at actions that
  cannot succeed. The branch now keeps the target claim and scene untouched and returns a dedicated diagnostic naming
  the preserved journal path and the offline resolution step, without suggesting revert or promote. The rollback-failed
  claim regression now asserts this diagnostic and the absence of the misleading advice.

Other non-blocking observations (not changed in this scope):

- `desktop-only` publication status is not reachable through the normal validated flow (it is only reachable from a
  state whose approval scope is empty, while the validated approval path requires a non-empty valid scope).
- `evolution_plan` and the shared store's focused discovery scan slightly different field sets; the planner matches
  effective failure facts and active loss kinds while the store scans row body text, so a focus query can be narrower or
  broader at the boundary depending on where a token appears.
- `confirm` has a very narrow TOCTOU window between its final state re-read and writing the approval if the host
  disposes in that interval; the approval remains unconsumed and the terminal task is not re-run.
- `docs/performance/task-benefit-validation.md` references `70436f31`, which was verified to exist on branch
  `t3/task-benefit-fixture-runner`; it is not a missing commit and needs no change.

Previously noted residual assumptions remain unchanged (pid-based liveness is same-host, and the existing
shadowing/cleanup edge cases documented in `AGENTS.md` are out of scope).

## Follow-up verification after audit

The follow-up commit changes only the rollback-failed runtime-busy diagnostic, its regression assertion, and this
record. Focused test
`node --max-old-space-size=4096 --test test/review-fix-redaction-archive-cas-preservation.test.mjs` and full
`NODE_OPTIONS=--max-old-space-size=4096 npm test` were rerun, followed by `npm run pack:check` after commit. The initial
real-host acceptance evidence above belongs to the fix commit tarball (`9a022ab3...`, content `bbd2d94d...`) before that
diagnostic-only change; the additional `0.2.0-rc.2` and `0.2.1-alpha.1` runs used the rebuilt tarball (`577bc7eb...`,
content `76189c66...`). No acceptance-path behavior was changed by the diagnostic follow-up.

The final review follow-up changes only this evidence record and a comment in the non-shipped
`scripts/acceptance/run-host-acceptance.mjs`; no runtime code or test changed, and `npm run pack:check` was rerun after
commit.

## Changed files

Fix commit `5d929b2`:

- `COMPATIBILITY.md`
- `RELEASE.md`
- `docs/evidence/lifecycle-live-apply-race.md`
- `docs/evidence/lifecycle-probe-hmr-readiness/before-fix-fake-host.txt`
- `docs/evidence/lifecycle-probe-hmr-readiness/controlled-0.2.1-rc.2.json`
- `scripts/acceptance/probes/lifecycle-probe.mjs`
- `scripts/acceptance/reproduce-hmr-startup.mjs`
- `scripts/acceptance/run-host-acceptance.mjs`
- `test/lifecycle-probe-live-vs-selected.test.mjs`

Evidence added with this record (not in package `files`): this file and
`docs/evidence/lifecycle-probe-hmr-readiness/acceptance-0.2.1-rc.2-run{1,2,3}.json`,
`acceptance-0.2.2-rc.1-no-hmr.json`, `acceptance-0.2.0-rc.2.json`, `acceptance-0.2.1-alpha.1.json`.

Follow-up commit (audit minor):

- `lib/orchestrator.js`
- `test/review-fix-redaction-archive-cas-preservation.test.mjs`
- `docs/evidence/lifecycle-probe-hmr-readiness.md`

Review follow-up commit:

- `docs/evidence/lifecycle-probe-hmr-readiness.md`
- `scripts/acceptance/run-host-acceptance.mjs` (comment only, not shipped)
- `docs/evidence/lifecycle-probe-hmr-readiness/acceptance-0.2.0-rc.2.json`
- `docs/evidence/lifecycle-probe-hmr-readiness/acceptance-0.2.1-alpha.1.json`
