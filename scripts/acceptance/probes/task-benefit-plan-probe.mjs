// Read-only discovery receipt for the task-benefit acceptance.
//
// The runner inserts this probe into the isolated Desktop profile before the
// host starts. It calls the production `evolution_plan` tool through the
// official tools pipeline and writes the result to a receipt file, so the
// acceptance can prove the target came from real recorded losses rather than
// from a fixture the harness chose in advance. It never proposes or promotes.
import fs from 'node:fs';
import { isPtcDirectCallRefusalText } from '../lib/ptc-refusal-match.js';
import { PTC_WRAPPED_VALUE, ptcLogRecordProgram, ptcWrappedEnvelope } from '../../../lib/ptc-transport.js';

export const inject = ['tools', 'agents', 'agentPresets'];

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Call the production planner through the official pipeline. A PTC preset
 * exposes only run_code directly, so the probe retries through the same
 * transport the Desktop task host uses; the receipt still comes from the real
 * evolution_plan result and records which transport was used.
 */
export async function callPlan(ctx, agent) {
  const direct = await ctx.tools.execute({
    agent,
    signal: AbortSignal.timeout(120_000),
    calls: [{ type: 'tool_call', id: 'plan', name: 'evolution_plan', arguments: JSON.stringify({ limit: 5 }) }],
  });
  const result = direct.results?.find((row) => row.callId === 'plan')?.result;
  const message = String(result?.error?.message ?? result?.error?.info?.message ?? '');
  if (result?.isError === true && isPtcDirectCallRefusalText('evolution_plan', message)) {
    const argumentsJson = JSON.stringify({ limit: 5 });
    const body = [
      `const args = JSON.parse(${JSON.stringify(argumentsJson)});`,
      'const __dshEvolutionPlan = await tools["evolution_plan"](args);',
      ptcLogRecordProgram(`{ ${JSON.stringify(PTC_WRAPPED_VALUE)}: true, kind: "kernel", present: __dshEvolutionPlan !== undefined, value: __dshEvolutionPlan === undefined ? null : __dshEvolutionPlan }`),
    ].join('\n');
    const program = [
      'await (async () => {',
      ...body.split('\n').map((line) => `  ${line}`),
      '})();',
    ].join('\n');
    const wrapped = await ctx.tools.execute({
      agent,
      signal: AbortSignal.timeout(120_000),
      calls: [{ type: 'tool_call', id: 'plan-wrapper', name: 'run_code', arguments: JSON.stringify({ code: program, description: 'acceptance plan probe' }) }],
    });
    const wrappedResult = wrapped.results?.find((row) => row.callId === 'plan-wrapper')?.result;
    if (!wrappedResult || wrappedResult.isError) {
      throw new Error(`evolution_plan failed through run_code: ${JSON.stringify(wrappedResult?.error ?? null).slice(0, 400)}`);
    }
    // Older hosts return the completion inside the result envelope; rc.2
    // discards it and returns only captured logs, so read both through the
    // shared transport wrapper.
    const envelope = ptcWrappedEnvelope(wrappedResult.value);
    if (envelope === null || !Object.hasOwn(envelope, PTC_WRAPPED_VALUE)) {
      throw new Error('evolution_plan failed through run_code: the transport returned no wrapped plan');
    }
    return { value: envelope[PTC_WRAPPED_VALUE], transport: 'run_code' };
  }
  if (!result || result.isError) throw new Error(`evolution_plan failed: ${JSON.stringify(result?.error ?? null).slice(0, 400)}`);
  return { value: result.value, transport: 'direct' };
}

export function apply(ctx) {
  const receipt = process.env.TASK_BENEFIT_PLAN_RECEIPT;
  if (!receipt) return;
  const timer = setTimeout(async () => {
    let handle;
    try {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (ctx.tools.get('evolution_plan') !== undefined) break;
        await sleep(500);
      }
      if (ctx.tools.get('evolution_plan') === undefined) throw new Error('evolution_plan is not registered');
      // The task host mounts the selected preset on its agent. The probe must
      // do the same, otherwise a PTC acceptance would silently exercise the
      // native path and the transport marker below would be meaningless.
      const presets = ctx.get('agentPresets');
      const preset = presets ? await presets.resolve() : null;
      handle = await ctx.agents.create({
        sessionId: `task-benefit-plan-${Date.now()}`,
        meta: { cwd: process.env.DSH_HOME, ...(preset ? { agentPreset: preset.id } : {}) },
        ...(preset ? { setup: async (agentCtx) => { await presets.mount(agentCtx, preset.id); } } : {}),
      });
      const agent = handle.agent ?? handle;
      const outcome = await callPlan(ctx, agent);
      fs.writeFileSync(receipt, JSON.stringify({ ok: true, plan: outcome.value, transport: outcome.transport }));
    } catch (error) {
      fs.writeFileSync(receipt, JSON.stringify({ ok: false, error: String(error?.message ?? error).slice(0, 600) }));
    } finally {
      try { await handle?.dispose?.(); } catch { /* the receipt is already written */ }
    }
  }, 2500);
  ctx.effect(() => () => clearTimeout(timer));
}
