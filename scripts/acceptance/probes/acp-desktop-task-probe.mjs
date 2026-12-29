/** Isolated acceptance only: executes an ACP-supplied task on the Desktop's
 * official tool registry. It never registers another Evolution implementation.
 * Promotion waits for an external, experiment-bound owner approval receipt.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
export const inject = ['evolution', 'agents', 'tools'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const CONTROL_TOOL = 'acp_desktop_probe_control';

export function apply(ctx) {
  const requestPath = process.env.EVOLUTION_ACP_TASK;
  if (!requestPath) return;
  const timer = setTimeout(() => {
    void run(ctx, requestPath).catch(async error => {
      await fs.writeFile(`${requestPath}.result.json`, JSON.stringify({ ok: false, error: String(error?.code || error?.message).slice(0, 500) }));
    });
  }, 1500);
  ctx.effect(() => () => clearTimeout(timer));
}

async function run(ctx, requestPath) {
  // Desktop may compose the patch more than once; exactly one driver is allowed.
  let lock;
  try { lock = await fs.open(`${requestPath}.driver`, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  await lock.close();
  if (!process.versions.electron) throw new Error('This probe requires the real Desktop Electron host');
  const request = JSON.parse(await fs.readFile(requestPath, 'utf8'));
  const handle = await ctx.agents.create({ sessionId: `acp-desktop-${request.id}`, meta: { cwd: request.cwd } });
  const agent = handle.agent;
  const steps = [];
  const call = async (name, args) => {
    const tool = ctx.tools.get(name, agent);
    if (!tool) throw new Error(`Desktop tool unavailable: ${name}`);
    const result = await tool.execute(args, { agent, signal: AbortSignal.timeout(30000) });
    if (result?.ok === false && result.phase !== 'awaiting-owner-confirmation') throw new Error(`Desktop tool refused: ${name}`);
    steps.push({ name, phase: result?.phase ?? null, stable: result?.stable ?? null });
    return result;
  };
  const summarizeSamples = (samples) => {
    const summary = { total: 0, errors: 0, target: { total: 0, errors: 0 }, control: { total: 0, errors: 0 } };
    for (const sample of Array.isArray(samples) ? samples : []) {
      const bucket = sample?.role === 'control' ? summary.control : summary.target;
      bucket.total += 1;
      if (sample?.isError === true) { bucket.errors += 1; summary.errors += 1; }
      summary.total += 1;
    }
    return summary;
  };
  // A concurrency-safe control fixture for the official paired probe; it never
  // changes the candidate tool surface or claims real-session evidence.
  if (!ctx.tools.get(CONTROL_TOOL, agent)) {
    ctx.tools.register({
      name: CONTROL_TOOL,
      description: 'Acceptance fixture control capability for the Desktop paired probe.',
      parameters: { type: 'object', properties: {} },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => true,
      async execute() {
        const payload = { hits: 0 };
        await ctx.parallel('acp-desktop/control', payload);
        if (payload.hits !== 0) throw new Error('a mounted candidate interfered with the control capability');
        return { ok: true, marker: 'acp-desktop-control-v1' };
      },
    });
  }
  // Capture the trial baseline only after the actual Desktop composition settles.
  let prior, stable = 0;
  for (let n = 0; n < 80 && stable < 4; n++) {
    const runtime = await call('evolution_runtime_inspect', {});
    const fingerprint = JSON.stringify({ components: runtime.components, services: runtime.services, events: runtime.events });
    stable = fingerprint === prior ? stable + 1 : 0;
    prior = fingerprint;
    await sleep(250);
  }
  if (stable < 4) throw new Error('Desktop runtime did not settle');
  const absentBefore = !ctx.tools.get(request.toolName, agent);
  if (!absentBefore) throw new Error('Candidate tool already exists before trial');
  const proposed = await call('evolution_propose', {
    why: 'ACP-requested isolated acceptance: add a deterministic read-only text statistics tool',
    target: `plugin:${request.id}`, impactScope: ['isolated-acceptance-only'],
    successMetrics: ['two actual text-statistics calls produce the expected characters and line counts'],
  });
  const experimentId = proposed.experimentId;
  const scenario = {
    id: `acp-desktop-task-${request.id}-v1`,
    description: 'acceptance fixture: a missing read-only capability and an independent control capability',
    repetitions: 3,
    steps: [
      { name: request.toolName, arguments: { text: 'abc' }, role: 'target', absentInBaseline: true },
      { name: CONTROL_TOOL, arguments: {}, role: 'control' },
    ],
  };
  const baselineRaw = await call('evolution_probe', { experimentId, phase: 'baseline', scenario });
  if (baselineRaw?.safety?.policy !== 'official-concurrency-safe') {
    throw new Error(`the baseline probe did not run the official concurrency-safe preflight: ${JSON.stringify(baselineRaw?.safety)}`);
  }
  const baselineSummary = summarizeSamples(baselineRaw?.samples);
  if (baselineSummary.target.total < 1 || baselineSummary.target.errors !== baselineSummary.target.total) {
    throw new Error(`the baseline target did not fail on every sample: ${JSON.stringify(baselineSummary)}`);
  }
  if (baselineSummary.control.errors !== 0) throw new Error(`the baseline control did not succeed: ${JSON.stringify(baselineSummary)}`);
  await call('evolution_trial', { experimentId, composition: {
    name: request.id, purpose: 'Read-only text statistics; no filesystem, network or process access', code: { host: request.hostCode },
  } });
  const samples = [];
  for (const text of ['abc', 'a\nb']) {
    const result = await call(request.toolName, { text });
    const expected = { characters: text.length, lines: text.split('\n').length };
    if (JSON.stringify(result) !== JSON.stringify(expected)) throw new Error('Trial output mismatch');
    const rendered = ctx.tools.get(request.toolName, agent).output.render({ text }, result);
    const renderedValue = JSON.parse(rendered.filter(block => block.type === 'text').map(block => block.text).join(''));
    if (JSON.stringify(renderedValue) !== JSON.stringify(expected)) throw new Error('Trial rendered output mismatch');
    samples.push({ input: text, result, renderedValue });
  }
  const candidateRaw = await call('evolution_probe', { experimentId, phase: 'candidate', scenario });
  if (candidateRaw?.safety?.policy !== 'official-concurrency-safe') {
    throw new Error(`the candidate probe did not run the official concurrency-safe preflight: ${JSON.stringify(candidateRaw?.safety)}`);
  }
  const candidateSummary = summarizeSamples(candidateRaw?.samples);
  if (candidateSummary.target.total < 1 || candidateSummary.target.errors !== 0) {
    throw new Error(`the candidate target did not succeed: ${JSON.stringify(candidateSummary)}`);
  }
  if (candidateSummary.control.errors !== 0) throw new Error(`the candidate broke the control capability: ${JSON.stringify(candidateSummary)}`);
  const measured = await call('evolution_measure', { experimentId, observation: {
    solvesProblem: true, orphanResources: ['none'],
    repeatable: true, regressionPassed: true, reversible: true,
    cleanupEvidence: 'promotion must dispose the real Trial and prove the captured runtime baseline',
  } });
  if (measured?.gates?.measuredEvidence !== true || measured?.gates?.realBenefit !== true
    || measured?.observation?.probeDerived !== true) {
    throw new Error(`the kernel probe pair did not satisfy the measured gates: ${JSON.stringify(measured?.gates)}`);
  }
  const gated = await call('evolution_promote', { experimentId });
  if (gated.phase !== 'awaiting-owner-confirmation') throw new Error('Owner confirmation gate did not hold');
  const sourceSha256 = crypto.createHash('sha256').update(request.hostCode).digest('hex');
  const prepared = { ok: true, phase: 'awaiting-owner-confirmation', experimentId, sourceSha256,
    toolName: request.toolName, targetProfiles: ['acp'], samples, measured: { phase: measured.phase, gates: measured.gates, decision: { kind: measured.decision?.kind, eligible: measured.decision?.eligible, reasons: measured.decision?.reasons } }, steps,
    runtime: { electron: process.versions.electron, node: process.versions.node }, desktopPid: process.pid };
  await fs.writeFile(`${requestPath}.prepared.json`, JSON.stringify(prepared, null, 2));
  let approval;
  for (let n = 0; n < 1800; n++) {
    try { approval = JSON.parse(await fs.readFile(`${requestPath}.approval.json`, 'utf8')); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await sleep(1000);
  }
  if (approval?.experimentId !== experimentId || approval?.sourceSha256 !== sourceSha256
    || approval?.confirmation !== true || JSON.stringify(approval.targetProfiles) !== '["acp"]') {
    await call('evolution_revert', { experimentId });
    throw new Error('No matching explicit owner approval; Trial reverted');
  }
  const promoted = await call('evolution_promote', { experimentId, confirmation: true, targetProfiles: ['acp'] });
  if (promoted.phase !== 'canary-observing') throw new Error('Promotion did not reach canary');
  for (let n = 1; n <= 2; n++) {
    const actual = await call(request.toolName, { text: 'a\nb' });
    if (actual.characters !== 3 || actual.lines !== 2) throw new Error('Promoted tool failed at canary barrier');
    const observed = await call('evolution_canary_observe', { experimentId, startupVerified: true,
      componentHealth: 'active', dependenciesPresent: true, metricRegression: false,
      barrier: { id: `${request.id}-${n}`, reached: true }, evidence: { actualToolOutput: actual } });
    if (observed.stable !== (n === 2)) throw new Error('Unexpected canary stable barrier');
  }
  const index = JSON.parse(await fs.readFile(path.join(ctx.evolution.dataRoot, 'shared-plugins', 'published.json'), 'utf8'));
  const record = index.plugins.find(row => row.experimentId === experimentId);
  if (!record || record.publisherProfile !== 'desktop' || !record.stable?.committedAt) throw new Error('Desktop stable publication missing');
  await fs.writeFile(`${requestPath}.result.json`, JSON.stringify({ ok: true, ...prepared, phase: 'stable', record, steps }, null, 2));
}
