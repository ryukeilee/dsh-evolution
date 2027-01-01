/**
 * Static and CLI-shape contract for the cross-entry acceptance tooling.
 *
 * These checks protect the pieces CI shape depends on without installing a
 * host: the new flag is documented and guarded, the existing acceptance call
 * sites keep their original three-argument `bootProbe` form, the publish and
 * consumer probes share one marker vocabulary, and the local runner refuses an
 * obviously unusable invocation without writing evidence into the repository.
 *
 * The real end-to-end proof lives in the evidence JSON written by the runners
 * (docs/evidence/cross-entry-*.json); this file never claims to replace it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const acceptance = path.join(repoRoot, 'scripts', 'acceptance');
const runHost = path.join(acceptance, 'run-host-acceptance.mjs');
const runCrossEntry = path.join(acceptance, 'run-cross-entry.mjs');
const promotionProbe = path.join(acceptance, 'probes', 'cross-entry-promotion-probe.mjs');
const consumerProbe = path.join(acceptance, 'probes', 'cross-entry-consumer-probe.mjs');

function runNode(args, env = {}) {
  return spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 30000,
  });
}

const O4_HOSTS = ['0.4.0-rc.1', '0.4.0-rc.2'];

function declaredFrozenArray(source, name) {
  const match = new RegExp(`const ${name} = Object\\.freeze\\(\\[([^\\]]*)\\]\\)`).exec(source);
  assert.ok(match, `${name} must be declared as a frozen array`);
  return [...match[1].matchAll(/'([^']+)'/g)].map((entry) => entry[1]);
}

function hostsResolvedFromExpression(source, expression) {
  const hosts = new Set();
  const addText = (text) => {
    for (const match of text.matchAll(/'([^']+)'/g)) {
      if (O4_HOSTS.includes(match[1])) hosts.add(match[1]);
    }
  };
  addText(expression);
  for (const ident of new Set([...expression.matchAll(/\b[A-Za-z_$][\w$]*\b/g)].map((match) => match[0]))) {
    const declaration = new RegExp(`const ${ident} = (?:Object\\.freeze\\(\\[[^\\]]*\\]\\)|'[^']*'|[^\\n;]+)`).exec(source);
    if (declaration) addText(declaration[0]);
    const fn = new RegExp(`(?:function ${ident}\\([^)]*\\) \\{|const ${ident} = \\([^)]*\\) =>)([\\s\\S]*?)(?:\\n\\}|;)`).exec(source);
    if (fn) addText(fn[1]);
  }
  return hosts;
}

function conditionBefore(source, marker) {
  const markerIndex = source.indexOf(marker);
  assert.ok(markerIndex >= 0, `missing ${marker}`);
  const before = source.slice(0, markerIndex);
  const ifIndex = before.lastIndexOf('if (');
  assert.ok(ifIndex >= 0, `no host condition before ${marker}`);
  let depth = 1;
  let index = ifIndex + 4;
  for (; index < before.length && depth > 0; index += 1) {
    if (before[index] === '(') depth += 1;
    else if (before[index] === ')') depth -= 1;
  }
  assert.equal(depth, 0, `unbalanced host condition before ${marker}`);
  return before.slice(ifIndex + 4, index - 1);
}

test('run-host-acceptance documents --cross-entry and refuses it on older hosts', () => {
  const help = runNode([runHost, '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--cross-entry/);
  assert.match(help.stdout, /0\.2\.2-rc\.1/);

  // The guard runs before any host install or evidence write.
  const refused = runNode([runHost, '--host', '0.2.1-rc.2', '--cross-entry', '--tarball', path.join(repoRoot, 'dist', 'does-not-exist.tgz')]);
  assert.equal(refused.status, 2, `${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /refusing to run: --cross-entry/);
});

test('run-host-acceptance admits the rc.3, rc.4, 0.4.0-rc.1 and 0.4.0-rc.2 hosts to the experience-evolution and cross-entry capability gates', () => {
  // The gate is a capability allow-list, not a version rank: 0.3.0-rc.3,
  // 0.3.0-rc.4, 0.4.0-rc.1 and 0.4.0-rc.2 have the official batch executor
  // and Include consumer and run the session-boundary contract probe (rc.4 adds
  // the Bash description step, 0.4.0-rc.1 and 0.4.0-rc.2 add the removed-workflow
  // and custom-preset checks). They must pass both guards and fail only later
  // because this invocation names no tarball.
  const missing = path.join(os.tmpdir(), `dsh-rc3-gate-missing-${process.pid}.tgz`);
  for (const host of ['0.3.0-rc.3', '0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2']) {
    for (const flag of ['--experience-evolution', '--cross-entry']) {
      const admitted = runNode([runHost, '--host', host, flag, '--tarball', missing]);
      assert.equal(admitted.status, 2, `${host} ${flag}: ${admitted.stdout}${admitted.stderr}`);
      assert.match(admitted.stderr, /missing tarball/);
      assert.doesNotMatch(admitted.stderr, /refusing to run/);
    }
  }
});

test('run-host-acceptance runs the rc.3 contract probe on rc.3, rc.4, 0.4.0-rc.1 and 0.4.0-rc.2, with host-specific extras only', () => {
  const source = fs.readFileSync(runHost, 'utf8');
  const rc3Hosts = declaredFrozenArray(source, 'RC3_CONTRACT_HOSTS');
  for (const host of ['0.3.0-rc.3', '0.3.0-rc.4', '0.4.0-rc.1', '0.4.0-rc.2']) {
    assert.equal(rc3Hosts.includes(host), true, `RC3_CONTRACT_HOSTS must include ${host}`);
  }
  assert.match(source, /if \(RC3_CONTRACT_HOSTS\.includes\(options\.host\)\)/);
  assert.match(source, /path\.join\(PROBES, 'rc3-contract-probe\.mjs'\)/);
  assert.match(source, /EVOLUTION_ACCEPTANCE_HOST: options\.host/);
  assert.match(source, /record\('tool-visibility-standard-chat'/);
  assert.match(source, /record\('ptc-default-persistent-scoped-repl'/);
  assert.match(source, /if \(options\.host === '0\.3\.0-rc\.4'\) \{\s*record\('bash-description-optional'/);
  const probePath = path.join(acceptance, 'probes', 'rc3-contract-probe.mjs');
  assert.equal(fs.existsSync(probePath), true);
  const probe = fs.readFileSync(probePath, 'utf8');
  assert.match(probe, /const BASH_DESCRIPTION_FIXTURE = 'evolution-rc4-bash-description-fixture'/);
  const removedWorkflowGate = /const removedWorkflowOk = ([\s\S]*?);/.exec(probe);
  assert.ok(removedWorkflowGate, 'the probe must compute removedWorkflowOk');
  const removedWorkflowHosts = hostsResolvedFromExpression(probe, removedWorkflowGate[1]);
  for (const host of O4_HOSTS) {
    assert.equal(removedWorkflowHosts.has(host), true, `removed-workflow assertions must run on ${host}`);
  }
  assert.match(probe, /host === RC4_HOST \? await bashDescription\(\) : null/);
  assert.match(probe, /providedDescription/);
  assert.match(probe, /exitCode/);
  assert.match(probe, /removedWorkflow/);
  assert.match(probe, /engineAbsent/);

  // The 0.4.0 custom preset/tool registration fixture and probe: shipped
  // fixture uses the official registry package and no removed package names.
  const o4Gate = conditionBefore(source, "record('o4-custom-preset-tool-registration'");
  const o4Hosts = hostsResolvedFromExpression(source, o4Gate);
  for (const host of O4_HOSTS) {
    assert.equal(o4Hosts.has(host), true, `o4-custom-preset-tool-registration must run on ${host}`);
  }
  assert.match(source, /self-evolution-preset\.cordis\.patch\.yml/);
  assert.equal(fs.existsSync(path.join(acceptance, 'probes', 'o4-preset-probe.mjs')), true);
  const fixture = fs.readFileSync(path.join(acceptance, 'fixtures', 'self-evolution-preset.cordis.patch.yml'), 'utf8');
  assert.match(fixture, /name: '@deepseek-ai\/dsh-tool-registry-ptc'/);
  for (const removed of ['dsh-tool-executor-ptc', 'dsh-workflow-ptc', 'dsh-tool-workflow']) {
    assert.equal(fixture.includes(removed), false, `the 0.4.0 preset fixture still names removed package ${removed}`);
  }
  const o4Probe = fs.readFileSync(path.join(acceptance, 'probes', 'o4-preset-probe.mjs'), 'utf8');
  assert.match(o4Probe, /ctx\.tools\.register\(registeredTool\)/);
  assert.match(o4Probe, /ctx\.agentPresets\.mount\(agentCtx, preset\)/);
  assert.match(o4Probe, /ptcKernelCallProgram/);
  assert.match(o4Probe, /CUSTOM_TOOL/);
});

test('the Desktop acceptance runs live, duplicate and restarted app on the same isolated Electron profile', () => {
  const source = fs.readFileSync(path.join(acceptance, 'run-acp-desktop-control.mjs'), 'utf8');
  // A duplicate launched with a different --user-data-dir never exercises
  // Electron's single-instance lock; it only boots a second application whose
  // host.json refusal looks like the same proof. All live/duplicate/restarted
  // launches must share electron-live while the one-time profile initialization
  // keeps electron-init.
  assert.match(source, /async function startDesktop\(label, userDataDir\)/);
  assert.match(source, /startDesktop\('desktop-init', electronInit\)/);
  assert.match(source, /startDesktop\('desktop-live', electronLive\)/);
  assert.match(source, /startDesktop\('desktop-duplicate', electronLive\)/);
  assert.doesNotMatch(source, /startDesktop\('desktop-live'\)/);
});

test('ACP -> Desktop acceptance runners canonicalize work and home before writing', () => {
  const control = fs.readFileSync(path.join(acceptance, 'run-acp-desktop-control.mjs'), 'utf8');
  const loop = fs.readFileSync(path.join(acceptance, 'run-acp-desktop-loop.mjs'), 'utf8');
  const desktopTask = fs.readFileSync(path.join(acceptance, 'run-desktop-task.mjs'), 'utf8');
  // A temporary-looking lexical path can still be a symlink into the formal
  // ~/.dsh; every runner must resolve it with the shared isolation guard before
  // creating a home or a profile patch.
  assert.match(control, /const home = assertIsolatedHome\(path\.join\(work, 'home'\)\);/);
  assert.match(loop, /const home = assertIsolatedHome\(path\.join\(work, 'home'\)\);/);
  assert.match(desktopTask, /const home = assertIsolatedHome\(path\.resolve\(homeArg\)\);/);
});

test('existing acceptance call sites keep the original bootProbe form', () => {
  const source = fs.readFileSync(runHost, 'utf8');
  // The flag must be opt-in: the pre-existing steps call bootProbe with exactly
  // the three original arguments (name, probe file, environment).
  assert.match(source, /bootProbe\('core-1', coreFile, \{ EVOLUTION_ACCEPTANCE_CWD: work \}\)/);
  assert.match(source, /bootProbe\(`promotion-\$\{command\}`, promotionFile, \{/);
  assert.match(source, /bootProbe\(`experience-evolution-\$\{phase\}`, probeFile, \{/);
  // Extra overlay rows and alternate profiles are an additive option object.
  assert.match(source, /function bootProbe\(name, probeFile, extraEnv = \{\}, \{ profile = 'web', rows = \[\], awaitExit = false, patchText = '' \} = \{\}\)/);
});

test('the publish and consumer probes share the marker vocabulary and the approval scope', () => {
  const publish = fs.readFileSync(promotionProbe, 'utf8');
  const consume = fs.readFileSync(consumerProbe, 'utf8');
  for (const marker of ['cross-entry/probe/stable', 'cross-entry/probe/incompatible']) {
    assert.ok(publish.includes(marker), `the publish probe does not register ${marker}`);
  }
  // The consumer probe takes the exact marker names from the runner through one
  // env contract instead of duplicating the literals, so the vocabulary cannot
  // drift between the two processes.
  assert.match(consume, /EVOLUTION_CROSS_ENTRY_MARKERS/);
  assert.match(consume, /await ctx\.parallel\(marker, payload\)/);
  assert.match(publish, /const TARGET_PROFILES = \['acp', 'web'\]/);
  assert.match(publish, /targetProfiles: TARGET_PROFILES/);
  assert.match(publish, /confirmation: true/);
  assert.match(consume, /EVOLUTION_CROSS_ENTRY_EXPECT_KERNEL/);
});

test('run-cross-entry documents its commands and refuses an unusable invocation without writing repository evidence', () => {
  const help = runNode([runCrossEntry, '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--tarball/);
  assert.match(help.stdout, /release:pack/);

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cross-entry-test-'));
  try {
    const out = path.join(scratch, 'evidence.json');
    const refused = runNode([
      runCrossEntry,
      '--tarball', path.join(scratch, 'missing.tgz'),
      '--work', path.join(scratch, 'work'),
      '--out', out,
    ]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /missing tarball/);
    // The failure is recorded outside the repository; no evidence file lands in
    // docs/evidence/ for a run that never started.
    const evidence = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(evidence.ok, false);
    assert.equal(evidence.kind, 'dsh-evolution-cross-entry-evidence');
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test('the runner uses a per-run marker namespace and proves the exact listener counts', () => {
  const runner = fs.readFileSync(runCrossEntry, 'utf8');
  // The fixed marker names are the defaults of the publish probe; the runner
  // must override them per run so a persisted home cannot make a previously
  // promoted plugin share an event name with this run's candidates.
  assert.match(runner, /const RUN_ID = crypto\.randomBytes\(\d+\)\.toString\('hex'\)/);
  assert.match(runner, /EVOLUTION_CROSS_ENTRY_MARKERS: JSON\.stringify\(MARKERS\)/);
  assert.match(runner, /EVOLUTION_CROSS_ENTRY_EXTENDED: '1'/);
  // Root-cause regression: the runner records version identity for the real
  // Desktop Electron runtime and never reports a run that changed the Desktop
  // promotion state.
  assert.match(runner, /electron: publish\.hostRuntime\.electron/);
  assert.match(runner, /applicationVersion: desktopAppVersion\(desktopBinary\)/);
  assert.match(runner, /treeDigest\(dataRoot/);
  // Startup reconciliation progress is kernel bookkeeping: the Desktop review
  // boots write these two files after the promotion snapshot, while consumers
  // never load the kernel. Only the known files stay excluded from the
  // promotion-state proof; anything else under the directory still fails it.
  assert.match(runner, /const RECONCILE_PROGRESS = \[\s*'\.evolution-reconcile\/stable-conclusions\.json',\s*'\.evolution-reconcile\/rollback-conclusions\.json',?\s*\]/);
  assert.match(runner, /const STATE_WRITES = \[[^\]]*\.\.\.RECONCILE_PROGRESS\]/);
  assert.match(runner, /const revalidateHome = path\.join\(work, 'revalidate-home'\)/);

  const publish = fs.readFileSync(promotionProbe, 'utf8');
  assert.match(publish, /export function resolveMarkers/);
  assert.match(publish, /listenerCount\(name\)/);
  assert.match(publish, /listenersBeforeTrial !== 0/);
  assert.match(publish, /listenersAfterTrial !== 1/);
  // A reused home must fail loudly instead of recording ambiguous evidence.
  assert.match(publish, /isolated DSH_HOME is not clean for this run/);
  // The approval gate must be proven from the live index, not only asserted.
  assert.match(publish, /publishedAtConfirmationGate/);
  assert.match(publish, /publishedBeforeCanaryCommit/);
  assert.match(runner, /publishedBeforeCanaryCommit: stable\.gates\.publishedBeforeCanaryCommit/);
});

test('the consumer probe separates the shared-experience tool from the kernel surface and runs one driver per process', () => {
  const consume = fs.readFileSync(consumerProbe, 'utf8');
  // `evolution_history` is enabled in every profile by setup-experience; the
  // kernel-only tools are the orchestrator ones and must be absent without the
  // kernel service. Counting every evolution_* tool as the kernel would reject
  // the product's real consumer profile.
  assert.match(consume, /const SHARED_EXPERIENCE_TOOL = 'evolution_history'/);
  assert.match(consume, /KERNEL_ONLY_TOOLS/);
  assert.match(consume, /kernelOnlyTools/);
  assert.match(consume, /unexpectedEvolutionTools/);
  // A second live probe instance must not dispatch its own marker execution.
  assert.match(consume, /const PROBE_INSTANCE_KEY = Symbol\.for\('dsh-evolution\.cross-entry-consumer-probe'\)/);
  assert.match(consume, /probeInstances\.driver/);
  assert.match(consume, /markerListeners/);
});

test('a second consumer probe application is counted and refused, not silently dropped', () => {
  // The single-driver guard must not hide a host that applies the probe in two
  // live contexts: only the first application registers the run effect, and the
  // application counter is what the probe reports (and refuses) in that case.
  const script = `
    import { apply } from ${JSON.stringify(pathToFileURL(consumerProbe).href)};
    const key = Symbol.for('dsh-evolution.cross-entry-consumer-probe');
    let effects = 0;
    const ctx = { effect(fn) { effects += 1; return fn(); }, get() { return undefined; }, tools: { schemas: () => [] }, events: {} };
    apply(ctx);
    apply(ctx);
    console.log(JSON.stringify({ applied: globalThis[key].count, effects }));
  `;
  const result = runNode(['--input-type=module', '-e', script], { EVOLUTION_ENTRY_PROBE_OUT: '' });
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout.trim().split('\n').pop());
  assert.equal(parsed.applied, 2, 'the probe must count applications, not module evaluations');
  assert.equal(parsed.effects, 1, 'only the first application may register the probe effect');
});
