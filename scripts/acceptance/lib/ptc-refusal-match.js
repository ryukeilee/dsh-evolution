/**
 * Match the official PTC executor's direct-call refusal for one requested tool
 * name in a rendered error text, for acceptance probes that inspect the
 * settled pipeline result instead of the structured result object.
 *
 * Both host wordings are accepted, and each must be the whole message (after
 * the optional rendered `Error: ` prefix) naming the exact tool that was
 * requested:
 *   - older hosts: `unknown tool "<name>": only `run_code` is callable directly`
 *     with the optional ` — call `<name>` from inside a `run_code` program instead`
 *     clause
 *   - DSH 0.3.0-rc.2: `unknown tool "<name>"; tools you can call directly: run_code`
 *
 * An unrelated policy or tool error that quotes the refusal sentence — even
 * with the matching tool name inside a longer message — keeps its original
 * path; the probe must never fall back to a direct registry call for those.
 */
export function isPtcDirectCallRefusalText(toolName, text) {
  if (typeof toolName !== 'string' || toolName === '' || typeof text !== 'string') return false;
  const quoted = toolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const legacy = new RegExp(
    '^(?:Error: )?unknown tool "' + quoted + '": only `?run_code`? is callable directly'
      + '(?: — call `?' + quoted + '`? from inside a `?run_code`? program instead)?$',
  );
  const rc2 = new RegExp(
    '^(?:Error: )?unknown tool "' + quoted + '"; tools you can call directly: `?run_code`?$',
  );
  return legacy.test(text) || rc2.test(text);
}
