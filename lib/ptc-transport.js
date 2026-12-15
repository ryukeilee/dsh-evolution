/**
 * Shared bridge to the official Programmatic Tool Calling (PTC) executor.
 *
 * A PTC preset mounts `@deepseek-ai/dsh-tool-executor-ptc`, which announces
 * `run_code` as the only directly callable tool. A host component that needs a
 * tool outside a model step therefore receives a refusal from the executor
 * instead of a tool result. The refusal is produced before policy and before
 * the tool body runs, so the same call can be re-issued inside a `run_code`
 * program without duplicating an effect.
 *
 * Both kernel call sites (the Desktop task host and the probe's workload
 * steps) must recognize that refusal with the same rule and read the wrapper
 * envelope the same way. The programs themselves stay deliberately different:
 * the task host lets a nested failure fail the kernel call, while a probe must
 * record a failed measurement instead of losing it behind `CODE_RUN_FAILED`.
 */

/**
 * The single property a wrapper program uses to carry the inner tool value.
 * One sentinel property keeps a tool value that happens to contain `logs` or
 * `result` from being mistaken for the run_code envelope.
 */
export const PTC_WRAPPED_VALUE = '__dshEvolutionKernelValue';

/**
 * The marker that prefixes the machine-readable record emitted through the
 * program's capture channel (`inspect`, or `console.log` when the runtime has
 * no `inspect` binding).
 *
 * Older hosts return the program completion inside a `{ logs, result? }`
 * envelope. `0.3.0-rc.2` executes programs with `discardCompletion: true` and
 * exposes only `{ logs, outputTruncated?, sandbox? }`, so the completion is
 * never returned; the value must travel through the captured output instead.
 * The program still returns the completion object for older hosts, and emits
 * one tagged JSON line that both PTC transport call sites can read back.
 */
export const PTC_LOG_RECORD_PREFIX = '__DSH_EVOLUTION_PTC_RESULT__:';

/** One identifier-shaped name a refusal may carry in its structured info. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/**
 * Build the official refusal shapes bound to one exact tool name.
 *
 * Older hosts (through `0.3.0-rc.1` / `0.2.2-rc.x`) construct a
 * `ToolNotFoundError` whose message reads "unknown tool \"<name>\": only
 * `run_code` is callable directly — call `<name>` from inside a `run_code`
 * program instead" (the trailing call clause is optional on some hosts).
 * `0.3.0-rc.2` changed the executor message to "unknown tool \"<name>\";
 * tools you can call directly: run_code", sometimes projected with an
 * `Error: ` prefix. Both shapes stay bound to the exact tool name, so an
 * ordinary tool or policy error that merely quotes one of them is never
 * mistaken for the executor's refusal.
 */
function refusalPattern(toolName) {
  const quoted = toolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    '^(?:Error: )?unknown tool "' + quoted + '"(?:'
      + ': only `run_code` is callable directly'
      + '(?: — call `' + quoted + '` from inside a `run_code` program instead)?'
      + '|; tools you can call directly: run_code'
      + ')$',
  );
}

/**
 * Whether `message` is exactly one of the confirmed whole-message refusal
 * shapes for `toolName` (one optional rendered `Error: ` prefix, no other
 * preface or trailing text). Shared by the runtime predicate and the
 * acceptance probes so both apply one rule.
 */
export function isPtcDirectCallRefusalMessage(toolName, message) {
  if (typeof toolName !== 'string' || !IDENTIFIER.test(toolName)) return false;
  if (typeof message !== 'string') return false;
  return refusalPattern(toolName).test(message);
}

/**
 * Return the refusal message when one settled pipeline call is the PTC
 * executor refusing a model-direct call for `toolName`, or null otherwise.
 *
 * The recorded result is the official `{ isError, error: { message, info? } }`
 * projection. When the structured `{ name, code }` classification is present
 * it must be the executor's tool-not-found identity; the message must then
 * name the same tool and carry the refusal sentence. A plain tool error that
 * quotes the sentence without the matching tool name or classification keeps
 * its original path.
 */
export function ptcDirectCallRefusal(result, toolName) {
  if (!result || typeof result !== 'object' || result.isError !== true) return null;
  if (typeof toolName !== 'string' || !IDENTIFIER.test(toolName)) return null;
  const error = result.error;
  if (!error || typeof error !== 'object') return null;
  const info = error.info;
  if (info !== undefined) {
    if (!info || typeof info !== 'object') return null;
    if (info.name !== undefined && info.name !== 'ToolNotFoundError') return null;
    if (info.code !== undefined && info.code !== 'UNKNOWN_TOOL') return null;
  }
  const message = typeof error.message === 'string' ? error.message
    : info && typeof info.message === 'string' ? info.message
    : undefined;
  return isPtcDirectCallRefusalMessage(toolName, message) ? message : null;
}

/**
 * Unwrap the wrapper object a successful `run_code` call carried, or null when
 * the result is missing or malformed. Callers keep their own error code for a
 * malformed envelope.
 *
 * Two official host projections are accepted:
 * - Older hosts: `{ logs, result: <wrapper> }`, where the wrapper owns the
 *   sentinel property. This takes precedence when present.
 * - `0.3.0-rc.2`: `{ logs: string[], outputTruncated?, sandbox? }` with no
 *   completion; the wrapper is the tagged JSON record in the captured logs
 *   (`ptcLogRecordProgram()` writes it). A malformed or missing record is
 *   null, never guessed from arbitrary output.
 */
export function ptcWrappedEnvelope(envelope) {
  if (!envelope || typeof envelope !== 'object') return null;
  const wrapped = envelope.result;
  if (wrapped && typeof wrapped === 'object' && Object.hasOwn(wrapped, PTC_WRAPPED_VALUE)) return wrapped;
  if (!Array.isArray(envelope.logs)) return null;
  const text = envelope.logs.filter((entry) => typeof entry === 'string').join('');
  if (text === '') return null;
  const lines = text.split('\n');
  // Fail closed on the last tagged line: a malformed or incomplete record is
  // null rather than skipped in favour of an earlier line. The marker is
  // matched at the start of the line, never by searching inside the JSON (a
  // legitimate tool value may contain the marker text itself).
  let markerLine = null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const candidate = lines[index].trim();
    if (candidate.startsWith(PTC_LOG_RECORD_PREFIX)) { markerLine = candidate; break; }
  }
  if (markerLine === null) return null;
  let record;
  try { record = JSON.parse(markerLine.slice(PTC_LOG_RECORD_PREFIX.length).trim()); } catch { return null; }
  // Every control field must be the parsed record's own data property; an
  // inherited value from a polluted prototype is never accepted.
  if (!record || typeof record !== 'object'
    || !Object.hasOwn(record, PTC_WRAPPED_VALUE) || record[PTC_WRAPPED_VALUE] !== true
    || !Object.hasOwn(record, 'kind') || typeof record.kind !== 'string'
    || !Object.hasOwn(record, 'present') || typeof record.present !== 'boolean'
    || !Object.hasOwn(record, 'value')) return null;
  if (record.present === false && record.value !== null) return null;
  if (record.kind === 'kernel') {
    return { [PTC_WRAPPED_VALUE]: record.present === true ? record.value : undefined };
  }
  if (record.kind === 'probe' && Object.hasOwn(record, 'ok') && typeof record.ok === 'boolean') {
    if (record.ok !== true) return { [PTC_WRAPPED_VALUE]: true, ok: false };
    return { [PTC_WRAPPED_VALUE]: true, ok: true, value: record.present === true ? record.value : undefined };
  }
  return null;
}

/**
 * Program lines that emit one tagged JSON record through the runtime's captured
 * output. `inspect` is the official program-facing output binding on hosts
 * that provide it; `console.log` is the plain fallback on hosts without it.
 * The record expression is evaluated once into a local variable.
 */
export function ptcLogRecordProgram(payloadExpression) {
  return [
    `const __dshEvolutionPtcRecord = (${payloadExpression});`,
    `const __dshEvolutionPtcLine = ${JSON.stringify(PTC_LOG_RECORD_PREFIX)} + JSON.stringify(__dshEvolutionPtcRecord);`,
    'if (typeof inspect === "function") inspect(__dshEvolutionPtcLine); else console.log(__dshEvolutionPtcLine);',
  ].join('\n');
}

/**
 * The kernel-call wrapper program: call one tool with the given arguments and
 * carry its value back under the shared sentinel.
 *
 * The arguments travel as JSON text and are parsed *inside* the program. An
 * object literal would hand an own `__proto__` key to the prototype setter, so
 * the SDK binding would receive a different argument object than the direct
 * pipeline's `JSON.parse` produces. That is both a measurement mismatch
 * (baseline and candidate would not see the same arguments) and prototype
 * pollution in the kernel tool. The probe program uses the same preparation.
 */
export function ptcKernelCallProgram(toolName, args) {
  const argumentsJson = JSON.stringify(args ?? {});
  const record = ptcLogRecordProgram(
    `{ ${JSON.stringify(PTC_WRAPPED_VALUE)}: true, kind: "kernel", present: value !== undefined, value: value === undefined ? null : value }`,
  ).split('\n').map((line) => `  ${line}`).join('\n');
  // Both the function-body and the persistent scoped-REPL program formats
  // execute this: an async IIFE keeps declarations fresh on every run and a
  // statement-only body avoids a top-level `return` (rejected by scoped REPL);
  // the value travels through the tagged captured-output record for every host.
  return [
    'await (async () => {',
    `  const args = JSON.parse(${JSON.stringify(argumentsJson)});`,
    `  const value = await tools[${JSON.stringify(toolName)}](args);`,
    record,
    '})();',
  ].join('\n');
}
