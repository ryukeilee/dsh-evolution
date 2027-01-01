/**
 * Shared acceptance probe for the DSH 0.4.0-rc.1 / 0.4.0-rc.2 custom preset / tool
 * registration contract.
 *
 * Loaded by `scripts/acceptance/run-host-acceptance.mjs` with the shipped
 * `scripts/acceptance/fixtures/self-evolution-preset.cordis.patch.yml` applied
 * to the isolated profile. That fixture is the operator-facing custom preset:
 * every child package it names is a 0.4.0 official package (the removed
 * executor/workflow packages are gone), it declares `preset-self-evolution`
 * through `@deepseek-ai/dsh-agent-preset`, and its PTC root is
 * `@deepseek-ai/dsh-tool-registry-ptc`.
 *
 * This probe proves, through the live host only:
 *   - the official preset registry loads the custom declaration alongside the
 *     built-in standard/chat/ptc presets without a broken activation;
 *   - a custom tool registered through the official `ctx.tools.register()`
 *     surface is visible in a Standard session and executes through the
 *     official batch pipeline;
 *   - the custom preset's `tool-registry-ptc` root exposes only `run_code`
 *     directly, rejects a direct call to a bound tool with the shared PTC
 *     refusal predicate, and runs both the probe tool and an Evolution tool
 *     through the generated SDK wrapper + captured-output record;
 *   - the removed workflow tool stays absent from the 0.4.0 runtime.
 *
 * Only fixture-owned names, booleans, codes and bounded values are returned;
 * no session content, paths or credentials are read.
 */
import { randomUUID } from 'node:crypto';
import {
  PTC_WRAPPED_VALUE,
  ptcDirectCallRefusal,
  ptcKernelCallProgram,
  ptcWrappedEnvelope,
} from '../../../lib/ptc-transport.js';
import { readToolCatalogue } from '../../../lib/cordis-compat.js';

const EVOLUTION_TOOL_COUNT = 12;
const CUSTOM_TOOL = 'probe_o4_custom_tool';
const CUSTOM_MARKER = 'o4-custom-tool-v1';
const EVOLUTION_CUSTOM_PRESET = 'self-evolution';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function errorCode(result) {
  const info = result?.error?.info;
  return typeof info?.code === 'string' ? info.code : typeof result?.error?.code === 'string' ? result.error.code : null;
}

async function run(ctx, cwd) {
  const outcome = {
    ok: false,
    toolRegistration: {},
    presets: {},
    standard: {},
    customPreset: {},
    removedWorkflow: {},
  };

  const registeredTool = {
    name: CUSTOM_TOOL,
    description: 'Acceptance fixture registered through ctx.tools.register() on DSH 0.4.0.',
    parameters: {
      type: 'object',
      properties: { value: { type: 'string' } },
    },
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: () => true,
    async execute(args) {
      return {
        ok: true,
        marker: CUSTOM_MARKER,
        value: typeof args?.value === 'string' ? args.value : null,
      };
    },
  };
  const disposeTool = ctx.tools.register(registeredTool);

  const createAgent = async (preset, suffix) => ctx.agents.create({
    sessionId: `evolution-o4-${suffix}-${Date.now()}-${randomUUID()}`,
    meta: { cwd },
    setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, preset); },
  });

  const call = async (agent, name, args, idPrefix = 'call') => {
    const id = `${idPrefix}-${randomUUID()}`;
    const batch = await ctx.tools.execute({
      agent,
      signal: new AbortController().signal,
      calls: [{ type: 'tool_call', id, name, arguments: JSON.stringify(args ?? {}) }],
    });
    const row = Array.isArray(batch?.results) ? batch.results.find((entry) => entry?.callId === id) : undefined;
    if (!row || !row.result || typeof row.result !== 'object') {
      throw new Error(`the official tool pipeline returned no settled result for ${name}`);
    }
    return row.result;
  };

  const runCode = async (agent, code, description) => call(agent, 'run_code', { code, description }, 'run-code');
  const valueOf = (result) => (typeof result?.value === 'object' && result.value !== null ? result.value : null);

  let standard = null;
  let custom = null;
  try {
    await waitFor(() => typeof ctx.agentPresets?.list === 'function' && ctx.tools.getAll().some((tool) => tool.name === CUSTOM_TOOL), 'the agent preset registry and registered probe tool');
    await waitFor(() => readToolCatalogue(ctx).tools.filter((tool) => tool.name.startsWith('evolution_')).length === EVOLUTION_TOOL_COUNT, 'all 12 Evolution tools');

    const presets = await ctx.agentPresets.list();
    const picked = Object.fromEntries(presets.map((preset) => [preset.id, preset]));
    const builtins = ['standard', 'chat', 'ptc'].map((id) => ({
      id,
      present: Boolean(picked[id]),
      broken: typeof picked[id]?.broken === 'string' ? picked[id].broken : null,
    }));
    const declared = picked[EVOLUTION_CUSTOM_PRESET];
    outcome.presets = {
      builtins,
      custom: {
        present: Boolean(declared),
        id: declared?.id ?? null,
        name: typeof declared?.name === 'string' ? declared.name : null,
        order: typeof declared?.order === 'number' ? declared.order : null,
        broken: typeof declared?.broken === 'string' ? declared.broken : null,
      },
    };

    standard = await createAgent('standard', 'standard');
    custom = await createAgent(EVOLUTION_CUSTOM_PRESET, 'custom');

    await waitFor(() => ctx.tools.getAll(standard.agent).some((tool) => tool.name === CUSTOM_TOOL), 'custom tool visible in Standard session');
    const rootNames = (agent) => ctx.tools.getAll(agent).map((tool) => tool.name).sort();
    const standardNames = rootNames(standard.agent);
    const standardEvolution = standardNames.filter((name) => name.startsWith('evolution_'));
    const standardRemovedWorkflow = ctx.tools.get('workflow', standard.agent) === undefined && !standardNames.includes('workflow');

    const directProbe = await call(standard.agent, CUSTOM_TOOL, { value: 'standard-direct' }, 'standard-custom-tool');
    const directProbeValue = valueOf(directProbe);
    outcome.toolRegistration = {
      registeredDisposer: typeof disposeTool === 'function',
      visibleInStandard: standardNames.includes(CUSTOM_TOOL),
      evolutionToolCount: standardEvolution.length,
      directCall: {
        isError: directProbe.isError === true,
        markerMatched: directProbeValue?.marker === CUSTOM_MARKER && directProbeValue?.value === 'standard-direct',
      },
    };

    const customNames = rootNames(custom.agent);
    const directRefusal = await call(custom.agent, 'evolution_plan', { limit: 1 }, 'custom-direct-evolution');
    const refusalMatched = ptcDirectCallRefusal(directRefusal, 'evolution_plan') !== null;
    const toolRun = await runCode(custom.agent, ptcKernelCallProgram(CUSTOM_TOOL, { value: 'custom-sdk' }), 'o4 custom preset probe tool');
    const toolEnvelope = toolRun.isError === true ? null : ptcWrappedEnvelope(toolRun.value);
    const toolValue = toolEnvelope?.[PTC_WRAPPED_VALUE];
    const evolutionRun = await runCode(custom.agent, ptcKernelCallProgram('evolution_runtime_inspect', {}), 'o4 custom preset evolution tool');
    const evolutionEnvelope = evolutionRun.isError === true ? null : ptcWrappedEnvelope(evolutionRun.value);
    const evolutionValue = evolutionEnvelope?.[PTC_WRAPPED_VALUE];
    const customWorkflowAbsent = ctx.tools.get('workflow', custom.agent) === undefined;

    outcome.standard = {
      visibleCount: standardNames.length,
      evolutionTools: standardEvolution,
      customToolVisible: standardNames.includes(CUSTOM_TOOL),
      removedWorkflowAbsent: standardRemovedWorkflow,
    };
    outcome.customPreset = {
      id: EVOLUTION_CUSTOM_PRESET,
      visibleTools: customNames,
      rootOnlyRunCode: customNames.length === 1 && customNames[0] === 'run_code',
      directBoundRefusal: {
        isError: directRefusal.isError === true,
        code: errorCode(directRefusal),
        matchedBySharedPredicate: refusalMatched,
      },
      sdkProbeTool: {
        isError: toolRun.isError === true,
        envelopeMatched: toolValue?.marker === CUSTOM_MARKER && toolValue?.value === 'custom-sdk',
      },
      sdkEvolutionTool: {
        isError: evolutionRun.isError === true,
        envelopeMatched: Boolean(evolutionValue && typeof evolutionValue === 'object'
          && Array.isArray(evolutionValue.services) && Array.isArray(evolutionValue.components)),
      },
      removedWorkflowAbsent: customWorkflowAbsent,
    };
    outcome.removedWorkflow = {
      standardLookupUndefined: standardRemovedWorkflow,
      customLookupUndefined: customWorkflowAbsent,
      engineAbsent: ctx.get?.('workflowEngine') === undefined,
    };

    outcome.ok = outcome.presets.builtins.every((row) => row.present && row.broken === null)
      && outcome.presets.custom.present && outcome.presets.custom.broken === null && outcome.presets.custom.order === 5
      && outcome.toolRegistration.registeredDisposer && outcome.toolRegistration.visibleInStandard
      && outcome.toolRegistration.evolutionToolCount === EVOLUTION_TOOL_COUNT
      && outcome.toolRegistration.directCall.isError === false && outcome.toolRegistration.directCall.markerMatched
      && outcome.standard.removedWorkflowAbsent
      && outcome.customPreset.rootOnlyRunCode
      && outcome.customPreset.directBoundRefusal.isError === true
      && outcome.customPreset.directBoundRefusal.code === 'UNKNOWN_TOOL'
      && outcome.customPreset.directBoundRefusal.matchedBySharedPredicate
      && outcome.customPreset.sdkProbeTool.isError === false && outcome.customPreset.sdkProbeTool.envelopeMatched
      && outcome.customPreset.sdkEvolutionTool.isError === false && outcome.customPreset.sdkEvolutionTool.envelopeMatched
      && outcome.customPreset.removedWorkflowAbsent
      && outcome.removedWorkflow.engineAbsent;
  } finally {
    try { disposeTool?.(); } catch { /* best effort in probe teardown */ }
    if (custom) await custom.dispose().catch(() => {});
    if (standard) await standard.dispose().catch(() => {});
  }
  return outcome;
}

export const inject = ['evolution', 'tools', 'agents', 'agentPresets', 'ptcRuntime'];

export function apply(ctx) {
  const receive = (message) => {
    if (message !== 'run') return;
    const cwd = process.env.EVOLUTION_ACCEPTANCE_CWD || process.env.DSH_HOME || process.cwd();
    void run(ctx, cwd).then(
      (result) => process.send?.({ result }),
      (error) => process.send?.({ error: `${String(error?.stack || error)}`.slice(0, 4000) }),
    );
  };
  ctx.effect(() => {
    process.on('message', receive);
    return () => process.off('message', receive);
  });
  process.send?.({ ready: true });
}
