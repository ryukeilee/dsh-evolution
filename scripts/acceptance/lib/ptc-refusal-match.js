/**
 * Match the official PTC executor's direct-call refusal for one requested tool
 * name in a rendered error text, for acceptance probes that inspect the
 * settled pipeline result instead of the structured result object.
 *
 * Both host wordings are accepted, and each must name the exact tool that was
 * requested:
 *   - older hosts: `unknown tool "<name>": only `run_code` is callable directly`
 *   - DSH 0.3.0-rc.2: `unknown tool "<name>"; tools you can call directly: run_code`
 *
 * An unrelated policy or tool error that merely mentions the sentence keeps
 * its original path; the probe must never fall back to a direct registry call
 * for those.
 */
export function isPtcDirectCallRefusalText(toolName, text) {
  if (typeof toolName !== 'string' || toolName === '' || typeof text !== 'string') return false;
  const quoted = toolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const legacy = new RegExp('unknown tool "' + quoted + '": only `?run_code`? is callable directly');
  const rc2 = new RegExp('unknown tool "' + quoted + '"; tools you can call directly: `?run_code`?');
  return legacy.test(text) || rc2.test(text);
}
