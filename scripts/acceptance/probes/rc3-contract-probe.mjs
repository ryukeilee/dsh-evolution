/**
 * Shared checks for the DSH 0.3.0-rc.3 / 0.3.0-rc.4 / 0.4.0 session-boundary contract.
 *
 * Loaded only by `scripts/acceptance/run-host-acceptance.mjs` through its
 * `bootProbe` helper for the isolated Web-profile host acceptance of
 * DSH 0.3.0-rc.3, 0.3.0-rc.4, 0.4.0-rc.1 and 0.4.0-rc.2. Those hosts verify the shipped session
 * contract:
 *
 *   - a Standard session sees and executes the installed Evolution tools
 *     through the official batch pipeline;
 *   - the built-in Chat preset, whose native root allows only
 *     web_search/web_fetch, neither lists nor executes Evolution tools, and
 *     run_code itself is UNKNOWN_TOOL there, so PTC cannot route around it;
 *   - the built-in ptc preset uses the default persistent-in-memory
 *     scoped-REPL runtime: the shared wrapper makes repeated calls, transfers
 *     results through captured logs, keeps retained state across calls and a
 *     nested failure, and a top-level return is rejected;
 *   - on 0.3.0-rc.4 only, the built-in Bash tool executes through the official
 *     pipeline both with an omitted description and with a supplied
 *     description, returning exit code 0 and the fixed fixture marker;
 *   - on 0.4.0-rc.1 and 0.4.0-rc.2, the removed workflow tool and service are
 *     absent from the live runtime.
 *
 * Only fixture-owned names, codes, booleans and bounded diagnostics are
 * returned; no session content, paths or model credentials are read.
 *
 * Real Desktop application and ACP client acceptance are outside this public
 * probe's scope, and it does not substitute for either client.
 */
import { randomUUID } from 'node:crypto';
import {
  PTC_WRAPPED_VALUE,
  ptcDirectCallRefusal,
  ptcKernelCallProgram,
  ptcWrappedEnvelope,
} from '../../../lib/ptc-transport.js';
import { probePtcProgram } from '../../../lib/orchestrator.js';
import { readToolCatalogue } from '../../../lib/cordis-compat.js';

const RC3_EVOLUTION_TOOL_COUNT = 12;
const RC4_HOST = '0.3.0-rc.4';
const O4_HOSTS = Object.freeze(['0.4.0-rc.1', '0.4.0-rc.2']);
const BASH_DESCRIPTION_FIXTURE = 'evolution-rc4-bash-description-fixture';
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

function errorName(result) {
  const info = result?.error?.info;
  return typeof info?.name === 'string' ? info.name : null;
}

function messageOf(result) {
  const error = result?.error;
  if (typeof error?.message === 'string') return error.message;
  if (typeof error?.info?.message === 'string') return error.info.message;
  return '';
}

function toolResultText(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

async function runRc3Contract(ctx, { cwd = process.cwd(), host = '' } = {}) {
  const createAgent = async (preset, suffix) => ctx.agents.create({
    sessionId: `evolution-rc3-${suffix}-${Date.now()}-${randomUUID()}`,
    meta: { cwd },
    setup: async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, preset); },
  });

  async function call(agent, name, args, idPrefix = 'call') {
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
  }

  async function runCode(agent, code, description) {
    return call(agent, 'run_code', { code, description }, 'run-code');
  }

  const visibleTools = (agent) => ctx.tools.getAll(agent).map((tool) => tool.name).sort();

  async function sessionBoundary() {
    const standard = await createAgent('standard', 'standard');
    const chat = await createAgent('chat', 'chat');
    try {
      await waitFor(() => ctx.tools.getAll(standard.agent).some((tool) => tool.name === 'evolution_runtime_inspect'), 'Standard session tools');
      const standardVisible = visibleTools(standard.agent);
      const standardEvolution = standardVisible.filter((name) => name.startsWith('evolution_'));
      const standardPlan = await call(standard.agent, 'evolution_plan', { limit: 1 }, 'standard-plan');

      const chatVisible = visibleTools(chat.agent);
      const chatEvolution = chatVisible.filter((name) => name.startsWith('evolution_'));
      const chatAllowed = chatVisible.every((name) => name === 'web_search' || name === 'web_fetch');
      const chatDirectEvolution = await call(chat.agent, 'evolution_runtime_inspect', {}, 'chat-direct-evolution');
      const chatDirectRunCode = await call(chat.agent, 'run_code', {
        code: 'await tools.evolution_runtime_inspect({});',
        description: 'Chat session rejection probe',
      }, 'chat-direct-run-code');
      const chatLookupEvolution = ctx.tools.get('evolution_runtime_inspect', chat.agent) === undefined;
      const chatLookupRunCode = ctx.tools.get('run_code', chat.agent) === undefined;
      // 0.4.0 removed the workflow engine and its `workflow` tool. Prove the
      // removal did not regress the plugin boundary: no removed tool is visible
      // or resolvable, and no workflow service leaked into the live context.
      const removedWorkflow = {
        visible: !standardVisible.includes('workflow') && !chatVisible.includes('workflow'),
        lookupUndefined: ctx.tools.get('workflow', standard.agent) === undefined && ctx.tools.get('workflow', chat.agent) === undefined,
        engineAbsent: ctx.get?.('workflowEngine') === undefined,
      };
      const o4Host = O4_HOSTS.includes(host);
      const removedWorkflowOk = !O4_HOSTS.includes(host)
        || (removedWorkflow.visible && removedWorkflow.lookupUndefined && removedWorkflow.engineAbsent);

      return {
        ok: standardEvolution.length === RC3_EVOLUTION_TOOL_COUNT
          && standardPlan.isError !== true
          && typeof standardPlan.value === 'object' && standardPlan.value !== null
          && standardPlan.value.ok !== false
          && standardPlan.value.selfEvolution?.readOnly === true
          && typeof standardPlan.value.selfEvolution?.kind === 'string'
          && chatEvolution.length === 0
          && chatAllowed
          && chatLookupEvolution === true
          && chatLookupRunCode === true
          && chatDirectEvolution.isError === true
          && errorCode(chatDirectEvolution) === 'UNKNOWN_TOOL'
          && chatDirectRunCode.isError === true
          && errorCode(chatDirectRunCode) === 'UNKNOWN_TOOL'
          && ptcDirectCallRefusal(chatDirectEvolution, 'evolution_runtime_inspect') === null
          && removedWorkflowOk,
        ...(o4Host ? { removedWorkflow } : {}),
        standard: {
          visibleCount: standardVisible.length,
          evolutionTools: standardEvolution,
          evolutionToolCount: standardEvolution.length,
          plan: {
            isError: standardPlan.isError === true,
            kind: typeof standardPlan.value === 'object' && standardPlan.value !== null
              ? (standardPlan.value.selfEvolution?.kind ?? null) : null,
            readOnly: typeof standardPlan.value === 'object' && standardPlan.value !== null
              ? standardPlan.value.selfEvolution?.readOnly === true : null,
            ok: typeof standardPlan.value === 'object' && standardPlan.value !== null
              ? standardPlan.value.ok !== false : null,
          },
        },
        chat: {
          visibleTools: chatVisible,
          evolutionTools: chatEvolution,
          onlyAllowedWebToolsVisible: chatAllowed,
          lookupEvolutionUndefined: chatLookupEvolution,
          lookupRunCodeUndefined: chatLookupRunCode,
          directEvolution: {
            isError: chatDirectEvolution.isError === true,
            code: errorCode(chatDirectEvolution),
            name: errorName(chatDirectEvolution),
          },
          directRunCode: {
            isError: chatDirectRunCode.isError === true,
            code: errorCode(chatDirectRunCode),
            name: errorName(chatDirectRunCode),
          },
        },
      };
    } finally {
      await chat.dispose().catch(() => {});
      await standard.dispose().catch(() => {});
    }
  }

  async function persistentPtc() {
    // Built-in preset 'ptc' mounts the official tool-registry-ptc root over
    // the default ptc-runtime-node provider. No ptc-runtime configuration is
    // set, so this is the shipped persistent-in-memory / scoped-REPL mode.
    const ptc = await createAgent('ptc', 'ptc');
    const runtime = ctx.get('ptcRuntime');
    let programFormat = null;
    let retainsState = null;
    try { programFormat = typeof runtime?.programFormat === 'string' ? runtime.programFormat : null; } catch { programFormat = null; }
    try { retainsState = typeof runtime?.retainsState === 'boolean' ? runtime.retainsState : null; } catch { retainsState = null; }
    try {
      const ptcVisible = visibleTools(ptc.agent);
      const directRefusal = await call(ptc.agent, 'evolution_runtime_inspect', {}, 'ptc-direct-refusal');
      const refusalMatched = ptcDirectCallRefusal(directRefusal, 'evolution_runtime_inspect') !== null;

      const first = await runCode(ptc.agent, ptcKernelCallProgram('evolution_runtime_inspect', {}), 'rc3 contract wrapper call 1');
      const firstEnvelope = first.isError === true ? null : ptcWrappedEnvelope(first.value);
      const firstValue = firstEnvelope?.[PTC_WRAPPED_VALUE];
      const firstOk = first.isError !== true && firstValue && typeof firstValue === 'object'
        && Array.isArray(firstValue.services) && Array.isArray(firstValue.components);
      const firstProjection = {
        isError: first.isError === true,
        valueKind: first.value && typeof first.value === 'object'
          ? (Object.hasOwn(first.value, 'result') ? 'legacy-result' : (Array.isArray(first.value.logs) ? 'logs-only' : 'other'))
          : 'missing',
        logs: Array.isArray(first.value?.logs) ? first.value.logs.length : null,
      };

      const countProgram = 'globalThis.__dshRc3ProbeCount = (globalThis.__dshRc3ProbeCount || 0) + 1; inspect(globalThis.__dshRc3ProbeCount);';
      const countFirst = await runCode(ptc.agent, countProgram, 'rc3 retained state 1');
      const countSecond = await runCode(ptc.agent, countProgram, 'rc3 retained state 2');
      const countFirstText = (countFirst.value?.logs ?? []).join('').trim();
      const countSecondText = (countSecond.value?.logs ?? []).join('').trim();

      const second = await runCode(ptc.agent, ptcKernelCallProgram('evolution_plan', { limit: 1 }), 'rc3 contract wrapper call 2');
      const secondEnvelope = second.isError === true ? null : ptcWrappedEnvelope(second.value);
      const secondValue = secondEnvelope?.[PTC_WRAPPED_VALUE];
      const secondOk = second.isError !== true && secondValue && typeof secondValue === 'object'
        && secondValue.ok !== false && secondValue.selfEvolution?.readOnly === true
        && typeof secondValue.selfEvolution?.kind === 'string';

      // Scoped REPL semantics: each call has its own lexical scope and may
      // declare the same name again; the wrapper itself owns no top-level
      // lexical declaration, so it works under both scoped and plain REPL.
      const lexicalProgram = 'const __dshRc3LexicalProbe = 41; inspect(__dshRc3LexicalProbe + 1);';
      const lexicalFirst = await runCode(ptc.agent, lexicalProgram, 'rc3 lexical declaration 1');
      const lexicalSecond = await runCode(ptc.agent, lexicalProgram, 'rc3 lexical declaration 2');
      const lexicalFirstOk = lexicalFirst.isError !== true && (lexicalFirst.value?.logs ?? []).join('').trim() === '42';
      const lexicalSecondOk = lexicalSecond.isError !== true && (lexicalSecond.value?.logs ?? []).join('').trim() === '42';

      const returnResult = await runCode(ptc.agent, 'return { ok: true };', 'rc3 top-level return');
      const returnMessage = messageOf(returnResult);
      const returnWording = /Illegal return statement/i.test(returnMessage) ? 'illegal-return-statement'
        : /Return statement is not allowed here/i.test(returnMessage) ? 'return-statement-not-allowed-here'
          : /return/i.test(returnMessage) ? 'other-return-diagnostic' : 'no-return-diagnostic';
      const returnRejected = returnResult.isError === true && /return/i.test(returnMessage);

      const failing = await runCode(ptc.agent, ptcKernelCallProgram('evolution_propose', {}), 'rc3 wrapper failure');
      const failingEnvelope = ptcWrappedEnvelope(failing.value);
      const failureCode = errorCode(failing);
      const failureOk = failing.isError === true && failingEnvelope === null;

      const recovery = await runCode(ptc.agent, ptcKernelCallProgram('evolution_history', { limit: 1 }), 'rc3 wrapper recovery');
      const recoveryEnvelope = recovery.isError === true ? null : ptcWrappedEnvelope(recovery.value);
      const recoveryValue = recoveryEnvelope?.[PTC_WRAPPED_VALUE];
      const recoveryOk = recovery.isError !== true && recoveryValue && typeof recoveryValue === 'object' && !Array.isArray(recoveryValue);
      const countThird = await runCode(ptc.agent, countProgram, 'rc3 retained state after failure');
      const countThirdText = (countThird.value?.logs ?? []).join('').trim();

      const probeProgram = probePtcProgram({
        name: 'evolution_history',
        arguments: JSON.stringify({ limit: 1 }),
      });
      const probeRun = await runCode(ptc.agent, probeProgram, 'rc3 probe program');
      const probeEnvelope = probeRun.isError === true ? null : ptcWrappedEnvelope(probeRun.value);
      const probeOk = probeRun.isError !== true && probeEnvelope?.ok === true
        && probeEnvelope?.[PTC_WRAPPED_VALUE] === true
        && probeEnvelope.value && typeof probeEnvelope.value === 'object';

      return {
        ok: programFormat === 'scoped-repl' && retainsState === true
          && directRefusal.isError === true && refusalMatched
          && firstOk && secondOk
          && firstProjection.valueKind === 'logs-only'
          && countFirstText === '1' && countSecondText === '2' && countThirdText === '3'
          && lexicalFirstOk && lexicalSecondOk
          && returnRejected
          && failureOk
          && recoveryOk
          && probeOk,
        runtime: { preset: 'ptc', programFormat, retainsState },
        directRefusal: { isError: directRefusal.isError === true, code: errorCode(directRefusal), matchedBySharedPredicate: refusalMatched },
        visibleTools: ptcVisible,
        wrapper: {
          firstOk: Boolean(firstOk), secondOk: Boolean(secondOk), recoveryOk: Boolean(recoveryOk),
          firstProjection,
          recoveryProjectionKind: recoveryOk
            ? (Object.hasOwn(recovery.value ?? {}, 'result') ? 'legacy-result' : (Array.isArray(recovery.value?.logs) ? 'logs-only' : 'other'))
            : null,
        },
        retainedState: { first: countFirstText, second: countSecondText, afterFailure: countThirdText },
        lexicalRedeclaration: { firstOk: lexicalFirstOk, secondOk: lexicalSecondOk, allowed: lexicalFirstOk && lexicalSecondOk },
        topLevelReturn: {
          rejected: returnRejected,
          code: errorCode(returnResult),
          wording: returnWording,
        },
        nestedFailure: {
          failedAsExpected: failureOk,
          code: failureCode,
          wrappedEnvelopeParsed: failingEnvelope !== null,
        },
        probeProgram: { ok: Boolean(probeOk) },
      };
    } finally {
      await ptc.dispose().catch(() => {});
    }
  }

  async function bashDescription() {
    // DSH 0.3.0-rc.4 accepts the built-in Bash tool with either field order and
    // with an omitted `description`; a supplied description must be a nonblank
    // string. Exercise both shapes through the official batch executor in one
    // Standard session and report only fixture booleans and exit codes.
    const standard = await createAgent('standard', 'bash-description');
    const callBash = (args, label) => call(standard.agent, 'bash', args, label);
    try {
      await waitFor(() => ctx.tools.getAll(standard.agent).some((tool) => tool.name === 'bash'), 'Standard session Bash tool');
      const command = `printf ${BASH_DESCRIPTION_FIXTURE}`;
      const omitted = await callBash({ command }, 'rc4-bash-omitted');
      const provided = await callBash({
        command,
        description: 'Print the fixed rc4 fixture marker',
      }, 'rc4-bash-provided');
      const summarize = (result) => ({
        isError: result?.isError === true,
        exitCode: typeof result?.value?.exitCode === 'number' ? result.value.exitCode : null,
        outputHasFixture: toolResultText(result).includes(BASH_DESCRIPTION_FIXTURE),
      });
      const omittedSummary = summarize(omitted);
      const providedSummary = summarize(provided);
      const succeeded = (row) => row.isError === false && row.exitCode === 0 && row.outputHasFixture === true;
      return {
        ok: succeeded(omittedSummary) && succeeded(providedSummary),
        fixture: BASH_DESCRIPTION_FIXTURE,
        omittedDescription: omittedSummary,
        providedDescription: providedSummary,
      };
    } finally {
      await standard.dispose().catch(() => {});
    }
  }

  await waitFor(() => Boolean(ctx.get('evolution')) && readToolCatalogue(ctx).tools.filter((tool) => tool.name.startsWith('evolution_')).length === RC3_EVOLUTION_TOOL_COUNT, 'the Evolution service and all 12 tools');
  const session = await sessionBoundary();
  const ptc = await persistentPtc();
  const bash = host === RC4_HOST ? await bashDescription() : null;
  return {
    ok: session.ok === true && ptc.ok === true && (bash === null || bash.ok === true),
    sessionBoundary: session,
    persistentPtc: ptc,
    ...(bash === null ? {} : { bashDescription: bash }),
  };
}


export const inject = ['evolution', 'tools', 'agents', 'agentPresets', 'ptcRuntime'];

export function apply(ctx) {
  const receive = (message) => {
    if (message !== 'run') return;
    const cwd = process.env.EVOLUTION_ACCEPTANCE_CWD || process.env.DSH_HOME || process.cwd();
    const host = process.env.EVOLUTION_ACCEPTANCE_HOST || '';
    void runRc3Contract(ctx, { cwd, host }).then(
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
