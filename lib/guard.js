/**
 * 恢复说明（2026-09-10 审计）：本文件在 28e1f82「backup: finalize consistent
 * runtime recovery point」里被削成「仅诊断、不再 deny」，但那次提交没有任何
 * 退役记录，且与在线机制清单直接冲突：
 *   - EVOLUTION.md 第 8 行仍把 dsh-composition-guard 列为「机制在线」：
 *     「仅 Cordis trust root 与不可逆风险守卫，普通 composition/promoted
 *     plugin/guard/orchestrator 可演进」；
 *   - 2026-08-26 的 P0 条目记录了对本守卫误杀的治理与复验（「LIVE 冒烟
 *     deny/allow 各一」「阴性对照仍被拦」），证明它是被维护的 deny 闸门；
 *   - 全仓库没有「composition-guard 退役」条目，也没有替代实现覆盖
 *     Cordis trust root / 不可逆风险的执行前拦截。
 * 因此按 28e1f82 之前的实现恢复，并保留其既有的事项：
 *   - 已经适配 0.1.2-rc.1 的单调守卫 API（ctx.tools.guard；无 allow 结果，
 *     后续 waterfall 监听无法把 deny 改回允许），旧宿主回退 tools/pre-execute；
 *   - 保留 2026-08-26 的误杀治理：注释剥离 stripJsComments、嵌套调用
 *     findToolCalls、静态字面量提取 extractLabeledValue、重定向精化；
 *   - 普通 composition / promoted plugin / guard / orchestrator 的演进不受影响，
 *     只有 Cordis trust root 与明确的不可逆风险操作被拒。
 */
/**
 * dsh-composition-guard — Cordis trust-root and irreversible-risk guard.
 *
 * DSH code, composition, guards, orchestrators, promoted plugins, and
 * control-plane configuration are evolvable by default.  This guard denies
 * only direct Cordis trust-root mutation or an explicitly irreversible
 * operation that bypasses Cordis lifecycle/transaction evidence.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { redactCredentialShapes, safeErrorDto } from './error-boundary.js';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const ANCHORS = ['自我进化协议', 'EVOLUTION VERIFICATION', 'SESSION CLOSE'];
const CORDIS_PACKAGE_RE = /(?:^|[\\/])@deepseek-ai[\\/]cordis(?:[\\/]|$)/i;
const CORDIS_PLUGIN_RE = /(?:^|[\\/])@deepseek-ai[\\/]cordis-plugin-(?:loader|include)(?:[\\/]|$)/i;
const CORDIS_TARGET_RE = /^(?:@deepseek-ai[\\/]?)?cordis(?:$|[.:/_-](?:core|effect|coeffect|component(?:[-_]?lifecycle)?|lifecycle|loader|recovery|trust[-_]?root))(?:[.:/_-]|$)/i;
const CORDIS_AREA_RE = /(?:^|[.:/_-])cordis(?:[.:/_-](?:core|effect|coeffect|component(?:[-_]?lifecycle)?|lifecycle|loader|recovery|trust[-_]?root))(?:[.:/_-]|$)/i;
const CORDIS_CODE_TARGET_RE = /(?:^|[^a-z0-9_])(?:@deepseek-ai[\\/]cordis(?:[\\/][^\\s"\x27\x60]+)?|@deepseek-ai[\\/]cordis-plugin-(?:loader|include)(?:[\\/][^\\s"\x27\x60]+)?|cordis(?:[.:/_-](?:core|effect|coeffect|component(?:[-_]?lifecycle)?|lifecycle|loader|recovery|trust[-_]?root)|(?=["\x27])))(?:$|[^a-z0-9_])/i;
// An irreversible *operation* is a command shape: force push, hard reset,
// publish, lifecycle bypass. Credential/secret/user-data nouns are *targets*.
// Matching them against the whole command text treated
// `--user-data-dir=/tmp/profile`, `echo "secret scan"` and
// `UPDATE credential` on a temporary database copy as irreversible operations;
// the noun list therefore lives in IRREVERSIBLE_PATH_RE and is applied to the
// resolved write target instead (see targetMutationVerdict).
const IRREVERSIBLE_OPERATION_RE = /(?:bypass[-_ ]?cordis[-_ ]?lifecycle|cordis[-_ ]?lifecycle[-_ ]?bypass|production[-_ ]?(?:replace|promote)|git\s+(?:reset\s+--hard|clean\s+-[a-z]*f|filter-(?:repo|branch)|push\s+--force)|force[-_ ]?push|\b(?:publish|deploy|upload-sensitive)\b)/i;
const IRREVERSIBLE_PATH_RE = /(?:^|[\\/])(?:\.credentials?(?:\.ya?ml)?|credentials?|keychain|api[-_.]?keys?|secrets?|user[-_ ]?data)(?:[\\/]|$)|(?:^|[\\/])\.env(?:[.][^\\/]+)?(?:[\\/]|$)/i;

// Evolution bookkeeping is normally writable by the DSH lifecycle.  A
// verified managed transaction is needed only when a bookkeeping operation
// also carries an explicit irreversible-risk marker.
const MANAGED_TRANSACTION = "evolution-managed";
const MANAGED_TARGET_RE = /(?:^|\/)(?:\.task-ledger(?:\/|$)|evolution-memory\.json$|\.evolve-backups\/(?:metadata|manifest|index|journal)(?:[-_.][^/]*)?$|\.evolution-(?:promotion|ownership)(?:\/|$))/i;

function operationContextOf(exec) {
  // The proof must come from the host, never from the tool arguments. A caller
  // that can put `operationContext` into `exec.arguments` can also claim
  // `verified: true` for its own transaction, so accepting it there made the
  // managed exemption self-asserted and let a forged proof satisfy the
  // credential/irreversible-target rule.
  const context = exec?.operationContext || exec?.context;
  if (!context || typeof context !== "object") return null;
  return context;
}

/** Resolve a filesystem path to its real target. An existing path uses
 * `realpath`; a path that may be created later is resolved component by
 * component the way the filesystem would, following a symlink *before* the `..`
 * that follows it. A lexical `path.resolve` collapses `alias/..` first, which is
 * exactly the alias escape (writing inside the link target through `alias/..`)
 * this has to catch. Returns the input when it cannot be resolved. */
function resolvedPath(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return value;
  if (/[\r\n\0]/.test(value)) return value;
  try { return fs.realpathSync(value); } catch { /* the target may not exist yet */ }
  const absolute = path.isAbsolute(value) ? value : `${process.cwd()}${path.sep}${value}`;
  const root = path.parse(absolute).root;
  const queue = absolute.slice(root.length).split(path.sep).filter((part) => part !== "");
  const resolved = [];
  let hops = 0;
  while (queue.length > 0) {
    const part = queue.shift();
    if (part === ".") continue;
    if (part === "..") { if (resolved.length > 0) resolved.pop(); continue; }
    const candidate = path.join(root, ...resolved, part);
    let info = null;
    try { info = fs.lstatSync(candidate); } catch { info = null; }
    if (info?.isSymbolicLink() && hops < 40) {
      hops += 1;
      const target = fs.readlinkSync(candidate);
      // A relative target is interpreted from the link's directory, which is
      // already the physical prefix in `resolved`; joining it here would collapse
      // a `hop/..` inside the target lexically, before `hop` is followed.
      if (path.isAbsolute(target)) resolved.length = 0;
      queue.unshift(...target.split(path.sep).filter((entry) => entry !== ""));
      continue;
    }
    resolved.push(part);
  }
  return path.join(root, ...resolved);
}

function protectedTargetPath(value) {
  return touchesProtectedSurface(value) || touchesProtectedSurface(resolvedPath(value));
}

function normalizedTarget(exec, context) {
  // The path being mutated is always an inspected input from the tool
  // `arguments`; the host's `context.target` is authorization metadata, not
  // evidence about that input (AGENTS.md §2). Letting the context win here let
  // a benign context.target hide a real `.env`/credential write from both the
  // irreversible-target rule and `boundaryRequiresProof`. Keep it only as a
  // fallback for tools that carry no explicit path argument (e.g. bash).
  const target = exec?.arguments?.file_path ?? exec?.arguments?.path ?? context?.target;
  return typeof target === "string" ? target.replaceAll("\\", "/") : "";
}

function isCordisTrustRoot(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  const candidate = value.trim().replaceAll('\\', '/');
  return CORDIS_PACKAGE_RE.test(candidate) || CORDIS_PLUGIN_RE.test(candidate)
    || CORDIS_TARGET_RE.test(candidate) || CORDIS_AREA_RE.test(candidate);
}

function isCordisTrustRootText(value) {
  return typeof value === 'string' && (isCordisTrustRoot(value) || CORDIS_CODE_TARGET_RE.test(value));
}

function boundaryRequiresProof(exec, context = operationContextOf(exec)) {
  const target = normalizedTarget(exec, context);
  const body = exec?.arguments?.command ?? exec?.arguments?.code ?? '';
  return protectedTargetPath(target)
    || IRREVERSIBLE_PATH_RE.test(target)
    || IRREVERSIBLE_PATH_RE.test(resolvedPath(target))
    || isCordisTrustRootText(body)
    || context?.irreversible === true
    || context?.bypassCordisLifecycle === true
    || (typeof body === 'string' && IRREVERSIBLE_OPERATION_RE.test(body))
    || (typeof context?.operation === 'string' && IRREVERSIBLE_OPERATION_RE.test(context.operation));
}

function operationMentionsTarget(exec, target) {
  const explicit = exec?.arguments?.file_path ?? exec?.arguments?.path;
  if (typeof explicit === "string") return explicit.replaceAll("\\", "/") === target;
  const body = exec?.arguments?.command ?? exec?.arguments?.code;
  if (typeof body !== "string") return false;
  // Do not accept a basename-only match: an unrelated file with the same
  // name must not inherit the managed transaction's authorization.
  return body.includes(target);
}

export function isVerifiedManagedTransaction(exec) {
  const context = operationContextOf(exec);
  if (!context) return false;
  // The proof must name the path it covers. Without that binding there is no
  // way to tell which write the host approved, and falling back to the tool's
  // own argument would let any proof authorize any managed-target write.
  if (typeof context.target !== "string" || context.target.trim() === "") return false;
  const actor = typeof context.actor === "string" ? context.actor.trim() : "";
  const operation = typeof context.operation === "string" ? context.operation.trim().toLowerCase() : "";
  const transactionType = typeof context.transactionType === "string" ? context.transactionType.trim().toLowerCase() : "";
  // The risk classification uses the argument path, but the proof binds the
  // host-provided target. Checking the binding against the argument path too
  // would compare the argument with itself and let a proof for one bookkeeping
  // path exempt a write to a different one.
  const target = normalizedTarget(exec, context);
  const proofTarget = context.target.replaceAll("\\", "/");
  const ownership = context.ownership;
  const owned = ownership === "evolution"
    || ownership === "evolution-managed"
    || ownership?.kind === "evolution"
    || ownership?.kind === "evolution-managed"
    || ownership?.owner === actor;
  const actorIsEvolution = /^(?:dsh[-:]?)?evolution(?:[-:]orchestrator)?$/i.test(actor);
  const mutation = new Set(["write", "update", "persist", "backup", "remove", "delete"]).has(operation);
  return context.verified === true
    && transactionType === MANAGED_TRANSACTION
    && actorIsEvolution
    && mutation
    && owned
    && operationMentionsTarget(exec, proofTarget)
    && MANAGED_TARGET_RE.test(target)
    // 目标可以经符号链接别名到达（`.task-ledger/entry` → `.env`）。豁免只覆盖
    // bookkeeping 路径，所以解析后的实际目标也必须仍在该范围内；否则一个合法的
    // managed 上下文会把写授权扩展到它从未覆盖过的凭证文件。
    && MANAGED_TARGET_RE.test(resolvedPath(target));
}

function invalidManagedContext(exec) {
  const context = operationContextOf(exec);
  if (!context) return false;
  const operation = typeof context.operation === "string" ? context.operation.trim().toLowerCase() : "";
  const mutationTool = new Set(["edit", "write", "bash", "pwsh", "run_code"]).has(exec?.name);
  const mutation = new Set(["write", "update", "persist", "backup", "remove", "delete"]).has(operation) || mutationTool;
  return mutation && boundaryRequiresProof(exec, context) && !isVerifiedManagedTransaction(exec);
}

// Cordis exposes the tool registry through explicit plugin injection.  The
// guard uses the registry's monotonic guard API when available.
export const inject = ['tools'];

function touchesProtectedSurface(value) {
  return isCordisTrustRootText(value);
}

function isPresetComposition(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return false;
  // The same syntactic identity the write itself will follow: a symlinked
  // preset path must not skip row verification just because its alias does not
  // contain `/agent-presets/`.
  for (const candidate of [filePath, resolvedPath(filePath)]) {
    const abs = path.resolve(candidate);
    const norm = abs.split(path.sep).join('/');
    if ((norm.includes('/.agent-presets/') || norm.includes('/agent-presets/')) && norm.endsWith('/agent.cordis.yml')) return true;
  }
  return false;
}

function presetDirOf(filePath) {
  // agent.cordis.yml 的父目录即预设目录(.agent-presets/<id>/)
  return path.dirname(filePath);
}

function parseRows(content) {
  const ids = new Set();
  for (const line of content.split('\n')) {
    const m = /^- id: ([a-z0-9-]+)\s*$/.exec(line);
    if (m) ids.add(m[1]);
  }
  return ids;
}

function simulateResult(exec) {
  const args = exec.arguments ?? {};
  const filePath = String(args.file_path ?? '');
  if (!isPresetComposition(filePath)) return null;
  if (!fs.existsSync(filePath)) {
    return { filePath, content: String(args.content ?? '') };
  }
  const current = fs.readFileSync(filePath, 'utf8');
  if (exec.name === 'write') {
    return { filePath, content: String(args.content ?? '') };
  }
  if (exec.name === 'edit') {
    const oldStr = String(args.old_string ?? '');
    const newStr = String(args.new_string ?? '');
    if (oldStr === '') return { filePath, content: current };
    if (!current.includes(oldStr)) return { filePath, content: current, noop: true };
    return { filePath, content: current.replace(oldStr, newStr) };
  }
  return null;
}

// 2026-08-26 P0 refinement: strip comments before mutation matching so that
// read-only exploration mentioning protected paths (even with trigger words in
// comments) is no longer denied; nested tools.bash/write/edit calls are judged
// by their own arguments instead of mere presence. Any tokenizer anomaly falls
// back to the original text (fail-closed: behaves like the old blunt rule).
function stripJsComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  let str = null; // null | "'" | '"' | '`'
  const tplStack = []; // brace depths of open ${ inside templates
  let braceDepth = 0;
  let prevSig = ""; // previous significant char for regex-literal heuristic
  while (i < n) {
    const c = src[i];
    const c2 = src.substr(i, 2);
    if (str === null) {
      if (c2 === '//') {
        let j = src.indexOf('\n', i);
        if (j < 0) j = n;
        out += ' ';
        i = j;
        continue;
      }
      if (c2 === '/*') {
        let j = src.indexOf('*/', i + 2);
        if (j < 0) return null; // unterminated block comment: anomaly
        out += ' ';
        i = j + 2;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') { str = c; out += c; i++; prevSig = c; continue; }
      if (c === "/" && regexAllowed(prevSig)) {
        // regex literal: copy until unescaped / (not inside character class)
        let j = i + 1, inClass = false, ok = false;
        while (j < n) {
          const r = src[j];
          if (r === '\\') { j += 2; continue; }
          if (r === '[') inClass = true;
          else if (r === ']') inClass = false;
          else if (r === '/' && !inClass) { ok = true; break; }
          else if (r === "\n") break;
          j++;
        }
        if (!ok) return null; // ambiguous: treat as anomaly
        out += src.slice(i, j + 1);
        i = j + 1;
        prevSig = "/";
        continue;
      }
      if (c === '{') { braceDepth++; out += c; i++; prevSig = c; continue; }
      if (c === "}") {
        if (tplStack.length && tplStack[tplStack.length - 1] === braceDepth) {
          tplStack.pop();
          str = "`"; // resume template scanning
          braceDepth--;
          out += c; i++; prevSig = c; continue;
        }
        braceDepth--; out += c; i++; prevSig = c; continue;
      }
      if (!/\s/.test(c)) prevSig = c;
      out += c; i++;
      continue;
    }
    // inside a string/template
    if (c === "\\") { out += src.substr(i, 2); i += 2; continue; }
    if (str === "`" && c2 === "${") {
      braceDepth++; // count the expression's own opening brace
      tplStack.push(braceDepth);
      str = null;
      out += c2; i += 2; prevSig = "{"; continue;
    }
    if ((str === "'" && c === "'") || (str === '"' && c === '"') || (str === "`" && c === "`")) {
      out += c; str = null; i++; prevSig = c; continue;
    }
    if (str !== "`" && c === "\n") { return null; // newline inside quote: anomaly
    }
    out += c; i++;
  }
  if (str !== null || tplStack.length !== 0) return null; // unbalanced: anomaly
  return out;
}
function regexAllowed(prev) {
  if (prev === '') return true;
  if (/[\w$)\]"']/.test(prev)) return false; // after ident/number/)/]/quote: division
  return true; // after operators/(/,/=/:/etc: regex allowed
}


// Verb-level mutation signals for shell commands (surface check done by caller).
// Each ordered program/sink branch stops before another eligible program.
// A later program can match the same sink, so boolean decisions are preserved
// without repeatedly scanning overlapping line tails. (?=\S) prevents the
// separator and the tail from consuming the same whitespace. The redirect
// starts at > instead of retrying optional digits/whitespace at every offset.
// Standalone shell verbs must be whole command words, not fragments of a path
// or file name: `archive-install.test.mjs` is a file, not the `install` verb,
// just as `archive-publish.test.mjs` is not the `publish` operation. The
// lookarounds still accept absolute command paths such as `/bin/rm` while
// rejecting a verb glued to a name (`x-install`) or to an extension/suffix
// (`install.test.mjs`, `install/`). The optional `.exe` keeps the historical
// decision for executable-suffixed verbs (`rm.exe`, `cp.exe`); it cannot
// re-admit a file name because `.exe` must be the whole suffix. Without this,
// a read-only `grep` over test files whose names contain "install" matched the
// mutation-verb branch, and together with the matching irreversible word
// "publish" in the same argv it was rejected as a direct trust-root mutation.
const MUTATION_VERBS_RE = /(?:(?<![->=])>{1,2}\s*(?!\/dev\/null\b)(?!&\d)[^\s;&|]|(?<![\w.-])(?:tee|cp|mv|rm|install|truncate|ln|shred|sponge)(?:\.exe)?(?![\w./-])|\b(?:sed|perl|yq)\s+(?=\S)(?:(?!\b(?:sed|perl|yq)\s+)[^\n])*-i\b|\bfind\s+(?=\S)(?:(?!\bfind\s+)[^\n])*-delete\b|\bgit\s+(?:apply|checkout|restore|mv|clean)\b|\b(?:python|python3|node|deno|ruby|perl)\b(?:(?!\b(?:python|python3|node|deno|ruby|perl)\b)[^\n])*(?:write|open\(|rmSync|renameSync|unlink|rename))/i;

// Historical blunt matcher kept verbatim as the fail-closed fallback.
const BLUNT_CODE_MUTATION_RE = /(?:tools\s*(?:\.\s*(?:write|edit|bash)|\[\s*['"](?:write|edit|bash)['"]\s*\])|(?:fs(?:\.promises)?|fsp|fileHandle)\s*(?:\.|\[\s*['"])(?:writeFile|writeFileSync|rm|rmSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|createWriteStream|symlink|symlinkSync|link|linkSync)(?:['"]\s*\])?|(?:writeFileSync|writeFile|rmSync|renameSync|unlinkSync|copyFileSync|createWriteStream|symlinkSync|linkSync|writeTextFileSync|writeTextFile)\s*\(|(?:Bun\.write|Deno\.write(?:Text)?File(?:Sync)?)\s*\()/i;

// Locator for direct host/fs write APIs. It only *finds* the call site; the
// destination is then resolved from the call's first argument. A bare
// textual mention of a protected path is never a mutation signal (2026-09-11).
// Deno 的写入家族还有 Sync 变体（Deno.writeTextFileSync / Deno.writeFileSync）：
// 名字比 writeTextFile 长，必须排在前面，否则前缀匹配后拿不到 `(` 而漏判。
const FS_WRITE_LOCATOR_RE = /(?:\b(?:fs|fsp|fileHandle)(?:\.promises)?\s*(?:\.|\[\s*['"])(?:writeFileSync|writeFile|rmSync|rm|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile|createWriteStream|symlinkSync|symlink|linkSync|link)(?:['"]\s*\])?|\b(?:writeFileSync|writeFile|rmSync|renameSync|unlinkSync|copyFileSync|createWriteStream|symlinkSync|linkSync|writeTextFileSync|writeTextFile)|(?:Bun\.write|Deno\.write(?:Text)?File(?:Sync)?))/gi;

// 目标表达式是否可能指向 Cordis trust root——只用于无法静态解析的目标，
// 绝不对正文内容做判定（2026-09-11 治理）。
const TARGET_SUSPECT_RE = /cordis/i;


// Locate tools.bash / tools.write / tools.edit calls (dot and bracket forms)
// in comment-stripped source; returns their argument-span texts.
function findToolCalls(src) {
  const out = [];
  const re = /tools\s*(?:\.\s*(write|edit|bash)\b|\[\s*['"](write|edit|bash)['"]\s*\])/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const kind = m[1] || m[2];
    let i = m.index + m[0].length;
    while (i < src.length && /\s/.test(src[i])) i++;
    if (src[i] !== "(") continue;
    let depth = 0, str = null;
    const tplStack = [];
    let braceDepth = 0;
    const start = i;
    for (; i < src.length; i++) {
      const c = src[i];
      if (str !== null) {
        if (c === "\\") { i++; continue; }
        if (str === "`" && c === "$" && src[i + 1] === "{") { braceDepth++; tplStack.push(braceDepth); str = null; i++; continue; }
        if ((str === "'" && c === "'") || (str === '"' && c === '"') || (str === "`" && c === "`")) { str = null; continue; }
        continue;
      }
      if (c === "'" || c === '"' || c === "`") { str = c; continue; }
      if (c === "{") { braceDepth++; continue; }
      if (c === "}") {
        if (tplStack.length && tplStack[tplStack.length - 1] === braceDepth) { tplStack.pop(); braceDepth--; str = "`"; continue; }
        braceDepth--; continue;
      }
      if (c === "(") { depth++; continue; }
      if (c === ")") {
        depth--;
        if (depth === 0) { out.push({ kind, text: src.slice(start, i + 1) }); break; }
      }
    }
  }
  return out;
}

// Extract a fully-static labeled value (string literal chain joined by +).
// Returns null when anything dynamic is involved (fail-closed upstream).
function decodeEsc(text, j) {
  const c = text[j + 1];
  if (c === 'n') return '\n';
  if (c === 't') return '\t';
  return c;
}
function extractLabeledValue(text, label) {
  const m = new RegExp(label + "\\s*:\\s*").exec(text);
  if (!m) return null;
  let i = m.index + m[0].length;
  let val = "";
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    const q = text[i];
    if (q === "'" || q === '"') {
      let j = i + 1, s = "";
      while (j < text.length && text[j] !== q) {
        if (text[j] === "\\") { s += decodeEsc(text, j); j += 2; }
        else { s += text[j]; j++; }
      }
      if (text[j] !== q) return null;
      val += s; i = j + 1;
    } else if (q === "`") {
      let j = i + 1, s = "";
      while (j < text.length && text[j] !== "`") {
        if (text[j] === "\\") { s += decodeEsc(text, j); j += 2; }
        else if (text[j] === "$" && text[j + 1] === "{") { return null; }
        else { s += text[j]; j++; }
      }
      if (text[j] !== "`") return null;
      val += s; i = j + 1;
    } else { return null; } // 链中混入动态 token：整体不可静态判定
    let k = i;
    while (k < text.length && /\s/.test(text[k])) k++;
    if (text[k] === "+") {
      // `+` 之后仍必须是字符串字面量，否则该值整体是动态的。
      let p = k + 1;
      while (p < text.length && /\s/.test(text[p])) p++;
      if (text[p] !== "'" && text[p] !== '"' && text[p] !== "`") return null;
      i = p;
      continue;
    }
    break;
  }
  return val === "" ? null : val;
}

// ── 写入目标解析：判定「实际写到哪里」，而不是「参数里提到了哪里」 ──────────
//
// 2026-09-11 治理（本周同类误杀第三种；前两次见 08-26 只读误杀、08-31 箭头误判）：
// 旧实现先对**原始文本**跑 touchesProtectedSurface 做粗闸门，再对一条 fs 写入 API 的文本匹配
//「命中即拒」——于是「正文里提到受保护面」被当成「正在写受保护面」。合法任务只要
// 写入内容里出现一个 Cordis 路径字符串，整条调用就会被拒绝。
//
// 现行语义：先从结构化字段 / 调用实参解析出**真正会被写入的目标**，只对目标做判定。
// 字符串字面量只是数据；只有出现在目标位置的路径才参与判定。目标无法可靠解析时，
// 仅当**目标表达式本身**可疑（或指向同源常量里绑定的受保护路径）才 fail-closed。

/** 单个、或由 + 连接的多个字符串字面量的静态值；含任何动态部分时返回 null。 */
function staticStringValue(text) {
  const s = String(text ?? "").trim();
  if (s === "") return null;
  let i = 0;
  let val = "";
  for (;;) {
    while (i < s.length && /\s/.test(s[i])) i++;
    const q = s[i];
    if (q !== "'" && q !== '"') return null;
    let j = i + 1;
    let closed = false;
    while (j < s.length) {
      if (s[j] === "\\") {
        const e = s[j + 1];
        val += e === "n" ? "\n" : e === "t" ? "\t" : (e ?? "");
        j += 2;
        continue;
      }
      if (s[j] === q) { closed = true; break; }
      val += s[j];
      j++;
    }
    if (!closed) return null;
    i = j + 1;
    while (i < s.length && /\s/.test(s[i])) i++;
    if (s[i] === "+") { i++; continue; }
    return i >= s.length ? val : null;
  }
}

/** 取 `label:` 之后、到顶层分隔符（`,` / 调用右括号）之前的原始表达式文本。 */
function extractLabeledSpan(text, label) {
  const m = new RegExp(label + "\\s*:\\s*").exec(text);
  if (!m) return null;
  const start = m.index + m[0].length;
  let i = start;
  let depth = 0;
  let str = null;
  for (; i < text.length; i++) {
    const c = text[i];
    if (str !== null) {
      if (c === "\\") { i++; continue; }
      if (c === str) str = null;
      continue;
    }
    if (c === "'" || c === '"' || c === "`") { str = c; continue; }
    if (c === "(" || c === "[" || c === "{") { depth++; continue; }
    if (c === ")" || c === "]") { if (depth === 0) break; depth--; continue; }
    if (c === "}") { if (depth === 0) break; depth--; continue; }
    if (c === "," && depth === 0) break;
  }
  const span = text.slice(start, i).trim();
  return span === "" ? null : span;
}

/** 同一份源码里常量字符串绑定（`const x = 字面量`），用于解开动态目标。 */
function staticBindings(clean) {
  const map = new Map();
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)")/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    map.set(m[1], (m[2] ?? m[3] ?? "").replace(/\\(.)/g, "$1"));
  }
  return map;
}

/** 动态目标表达式是否可能指向受保护面（只在目标位置判定，绝不看正文）。 */
function dynamicTargetIsSuspicious(expr, bindings) {
  if (typeof expr !== "string" || expr === "") return false;
  // A benign name that merely contains "cordis" (this repository's own
  // `cordis.patch.yml`) is not a trust root. The real trust-root identity is
  // the only reason an unresolvable target is denied; a plain /cordis/i match
  // blocked ordinary test and patch writes.
  if (touchesProtectedSurface(expr)) return true;
  for (const name of expr.match(/[A-Za-z_$][\w$]*/g) ?? []) {
    const bound = bindings.get(name);
    if (bound !== undefined && touchesProtectedSurface(bound)) return true;
  }
  return false;
}

/** 定位文本里的方法名：`fs.x`、`fs["x"]`、`fs['x']` 与裸 `x` 都归一到 `x`。 */
function fsWriteApiName(locator) {
  const text = String(locator);
  const cut = Math.max(text.lastIndexOf("."), text.lastIndexOf("["));
  let name = cut >= 0 ? text.slice(cut + 1) : text;
  name = name.replace(/\]\s*$/, "").trim();
  if ((name.startsWith('"') && name.endsWith('"')) || (name.startsWith("'") && name.endsWith("'"))) {
    name = name.slice(1, -1);
  }
  return name;
}

/**
 * 定位直接 host/fs 写入调用，返回全部实参跨度。
 *
 * 第一个实参是写入目标只对 `writeFile`/`rm`/`unlink`/`createWriteStream` 成立。
 * `copyFile(src, dest)`、`rename(oldPath, newPath)`、`link(existing, newPath)` 与
 * `symlink(target, path)` 的实际写入目标是第二个实参，只检查第一个实参等于放行
 * 「把内容复制/重命名/链接到 Cordis trust root」这一整类写入。`api` 是归一后的
 * 方法名，方括号形式（`fs["copyFileSync"]`）与点号形式因此走同一条判定。
 */
function findFsWriteCalls(src) {
  const out = [];
  const re = new RegExp(FS_WRITE_LOCATOR_RE.source, "gi");
  let m;
  while ((m = re.exec(src)) !== null) {
    let i = m.index + m[0].length;
    while (i < src.length && /\s/.test(src[i])) i++;
    if (src[i] !== "(") continue;
    i++;
    const args = [];
    const scanEnd = Math.min(src.length, i + FS_ARGUMENT_SCAN_BOUND);
    let start = i;
    let depth = 0;
    let str = null;
    for (; i < scanEnd; i++) {
      const c = src[i];
      if (str !== null) {
        if (c === "\\") { i++; continue; }
        if (c === str) str = null;
        continue;
      }
      if (c === "'" || c === '"' || c === "`") { str = c; continue; }
      if (c === "(" || c === "[" || c === "{") { depth++; continue; }
      if (c === ")" || c === "]" || c === "}") { if (depth === 0) { args.push(src.slice(start, i).trim()); break; } depth--; continue; }
      if (c === "," && depth === 0) { args.push(src.slice(start, i).trim()); start = i + 1; continue; }
    }
    out.push({ api: fsWriteApiName(m[0]), locator: m[0], arg: args[0] ?? "", args });
  }
  return out;
}

/** 该写入 API 的目标是否在第二个实参（内容源在前）。 */
const FS_SECOND_ARGUMENT_DESTINATION_RE = /(?:copyFile|copyFileSync|rename|renameSync|link|linkSync|symlink|symlinkSync)$/i;

/** 把 shell 命令切成词；重定向操作符单独成词（箭头/比较符不算重定向）。
    detailed=true 时返回 { text, start, end }：start/end 是该词在原始命令里的偏移。
    只读参数掩码按偏移替换，保留引号、空白与换行，使未被掩码的文本判定语义不变。 */
function shellWords(command, detailed = false) {
  const words = [];
  let cur = "";
  let started = false;
  let quoted = null;
  let tokenStart = -1;
  let tokenEnd = -1;
  const begin = (i) => { if (!started) { started = true; tokenStart = i; } };
  const flush = () => {
    if (!started) return;
    words.push(detailed ? { text: cur, start: tokenStart, end: tokenEnd } : cur);
    cur = ""; started = false; tokenStart = -1; tokenEnd = -1;
  };
  const pushSeparator = (text, start, end, normalized = false) => words.push(detailed
    ? (normalized ? { text, start, end, normalized: true } : { text, start, end })
    : text);
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quoted !== null) {
      if (c === "\\" && quoted === '"') { cur += command[i + 1] ?? ""; tokenEnd = Math.min(command.length, i + 2); i++; continue; }
      if (c === quoted) { quoted = null; tokenEnd = i + 1; continue; }
      cur += c; started = true; tokenEnd = i + 1; continue;
    }
    if (c === "\\") { begin(i); cur += command[i + 1] ?? ""; tokenEnd = Math.min(command.length, i + 2); i++; continue; }
    if (c === "'" || c === '"') { begin(i); quoted = c; tokenEnd = i + 1; continue; }
    if (c === " " || c === "\t") { flush(); continue; }
    // 换行与 CR 在 shell 里和 `;` 一样结束一条命令；CRLF 只产生一个分隔符。
    if (c === "\n" || c === "\r") {
      flush();
      const end = c === "\r" && command[i + 1] === "\n" ? i + 2 : i + 1;
      pushSeparator(";", i, end);
      i = end - 1;
      continue;
    }
    if (c === ";") { flush(); pushSeparator(";", i, i + 1); continue; }
    if (c === "|") { flush(); const width = command[i + 1] === "|" ? 2 : 1; pushSeparator("|", i, i + width); if (width === 2) i++; continue; }
    if (c === "&") { flush(); const width = command[i + 1] === "&" ? 2 : 1; pushSeparator("&", i, i + width); if (width === 2) i++; continue; }
    if (c === ">" || c === "<") {
      const prev = command[i - 1];
      if (c === ">" && (prev === "-" || prev === "=")) { begin(i); cur += c; tokenEnd = i + 1; continue; }
      let op = c;
      let j = i + 1;
      let normalized = false;
      if (command[j] === c) { op += c; j++; if (c === "<" && command[j] === "<") { op += c; j++; } }
      // `>|` 是强制截断式重定向，不是后接管道；吞掉 `|` 只留下一个 `>`。
      if (op === ">" && command[j] === "|") { j++; normalized = true; }
      /* fd 复制（2>&1 / 1>&2 / >&2 / >&-）：`>` 紧跟 `&` + 数字或 `-`。它复制的是
         已打开的描述符，不打开任何文件，因此不产生写入目标。若按普通 `>` 切词，会留下
         悬空操作符 → shellWriteTargets 判 inconclusive → 叠加 TARGET_SUSPECT_RE(/cordis/i)
         后把只读命令误杀（2026-09-11 实证：`cat …/cordis.patch.yml 2>&1` 被拒，而同一命令
         不加 `2>&1` 时放行）。这里把整个 fd 复制连同前置 io-number 一起消费，不产出任何词，
         与 bash 语义一致。只认单个 `>`：`>>&1` 不是 fd 复制，保持既有保守行为。 */
      if (op === ">" && command[j] === "&" && (/[0-9]/.test(command[j + 1] ?? "") || command[j + 1] === "-")) {
        let k = j + 1;
        if (command[k] === "-") k++;
        else while (/[0-9]/.test(command[k] ?? "")) k++;
        if (/^\d+$/.test(cur)) { cur = ""; started = false; }
        flush();
        i = k - 1;
        continue;
      }
      if (/^\d+$/.test(cur)) { cur = ""; started = false; }
      flush();
      pushSeparator(op, i, j, normalized);
      i = j - 1;
      continue;
    }
    begin(i); cur += c; tokenEnd = i + 1;
  }
  flush();
  return words;
}

const SHELL_WRITE_DEST_LAST = new Set(["cp", "mv", "install", "ln", "rsync", "scp"]);
const SHELL_WRITE_ALL_OPERANDS = new Set(["rm", "unlink", "shred", "truncate", "tee", "sponge"]);
const SHELL_INPLACE_EDITORS = new Set(["sed", "perl", "yq", "ruby", "gawk", "awk"]);

// ── 直接写入的额外载体（P3-1 守卫加固）────────────────────────────────────
//
// 定位不变：守卫只是启发式误操作提示，不是 shell/JavaScript 沙箱（RELEASE.md §6 第 3 条）。
// 这里只多识别几种**目标无歧义**的直接写入载体，判定依据仍然是「真正会被写到哪」：
//   - cp/mv/install/ln 的 -t/--target-directory 目标目录（rsync/scp 的 -t 不是这个含义，不参与）
//   - dd 的 of= 目标
//   - sh|bash -c 与 xargs 之后的**内层命令**（递归解析，最多 MAX_SHELL_NESTING 层）
//   - node/deno/bun 的 -e/--eval/eval/-p 内联代码（交给 codeMutatesComposition 判写入目标）
//   - git 全局选项（-C/--git-dir/--work-tree）里指向信任根的工作树与子命令操作数
//   - 子 shell 分组括号 ( … ) / { … }：括号不是命令词，也不是操作数
// 明确不覆盖（需要真正的 shell 语义求值，本守卫不做）：sudo 包装前缀、eval、
// 作为**目标**出现的变量与命令替换（$V、$(…)）、别名与函数、base64|sh 之类重新拼接，
// 以及伪终端里的人工输入。command/env/nohup 等已覆盖的包装前缀会被剥离后再判定。
const SHELL_TARGET_DIRECTORY_VERBS = new Set(["cp", "mv", "install", "ln"]);
// 只由分组字符组成的词（`(`、`((`、`)`、`{}`）是语法结构，既不是命令词也不是操作数。
const SHELL_GROUP_TOKEN_RE = /^[(){}\[\]]+$/;
const SHELL_VERBS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash"]);
const SHELL_EVAL_VERBS = new Set(["node", "nodejs", "deno", "bun"]);
// 这些解释器的 -c/-e/-r 携带内联代码；代码里的写入目标交给 interpreterCodeVerdict。
const SHELL_SCRIPT_VERBS = new Set(["python", "python3", "pypy3", "ruby", "perl", "php", "lua"]);
// 只改变「谁在发号施令」的包装前缀；`sudo` 有独立的提权语义，仍不覆盖。
const SHELL_WRAPPER_VERBS = new Set(["command", "env", "nohup", "nice", "time", "timeout", "setsid", "builtin", "exec", "stdbuf", "chrt", "ionice", "taskset"]);
// 包装器自己的取值选项（`nice -n N`、`timeout <dur>`、env 的 -u/-S、stdbuf/chrt/
// ionice/taskset 的选项值），不能把它们后面真正的命令词当成选项跳过。
const WRAPPER_VALUE_OPTIONS = new Set(["-n", "-u", "-S", "-k", "-s", "-o", "-i", "-e", "-O", "-I", "-E", "-p", "-P", "-f", "-r", "-c", "-t", "-a", "-C", "-T", "-A", "--unset", "--split-string", "--adjustment", "--kill-after", "--signal", "--output", "--input", "--error", "--pid", "--policy", "--class", "--classdata", "--cpu-list", "--allowed", "--target", "--iosched", "--priority", "--timeout"]);
// xargs 中需要单独取值的选项；其余 -x 形式按无值选项跳过。
const XARGS_VALUE_OPTIONS = new Set(["-a", "--arg-file", "-d", "--delimiter", "-E", "--eof", "-I", "--replace", "-L", "--max-lines", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars", "--process-slot-var"]);
/** 内层命令最多逐层解析的层数：到上限后改为保守的正文判定，避免深度嵌套造成二次回溯或栈溢出。 */
const MAX_SHELL_NESTING = 4;
// 守卫是启发式提示，不是沙箱（RELEASE.md §6 第 3 条）：对嵌套命令与单个实参跨度的
// 分析必须有可证明的上界，否则一个 20 万字符的 `node -e 'writeFileSync(writeFileSync(…'`
// 会让目标扫描变成二次复杂度。超过上界的部分沿用保守文本规则，不再解析。
const NESTED_TEXT_BOUND = 32 * 1024;
const FS_ARGUMENT_SCAN_BOUND = 4096;
const NESTED_FALLBACK_WRITE_RE = new RegExp(MUTATION_VERBS_RE.source + "|\\b(?:dd|xargs)\\b", "i");

// ── 只读参数掩码（2026-11-12）────────────────────────────────────────────
//
// 误报根因：blunt 回退对整条命令文本做 IRREVERSIBLE ∧ MUTATION 判定，于是只读
// 命令的**参数/引号内数据**也被当成写动词与不可逆操作（`grep -n install
// test/archive-publish.test.mjs`）。修复只掩掉「参数是纯数据」的简单过滤型
// segment 的选项与操作数；命令词、重定向操作符及其目标、分隔符、换行、命令替换
// 与其它 segment 一律原样保留。
//
// 这个集合刻意保持最小：sed/awk/perl/node/python/ruby 等都能执行代码或写文件，
// git 的若干只读子命令也有 `--output` 一类写选项，因此它们一律不掩（fail-closed）。
// 该守卫本来就只是启发式提示，不是 shell 沙箱（RELEASE.md §6 第 3 条）。
const SHELL_SUPPRESSED_ARGUMENT = "__data__";
// 参数只作数据、不承载写入语义的简单 verb（其重定向仍由 targets 判定）。
// 刻意排除：rg/ag（--pre 可执行命令）、sort/uniq/diff/less/more（-o/第二操作数/
// 分页器可写文件或执行预处理器）。这些命令的参数不是可证明的数据。
const READ_ONLY_ARGUMENT_VERBS = new Set([
  "grep", "egrep", "fgrep",
  "cat", "tac", "head", "tail", "wc",
  "cut", "tr", "comm", "file", "stat", "ls", "dir",
  "echo", "printf",
]);
// jq/yq 不执行外部程序；仅在**没有**就地编辑选项时参数才是数据。
const READ_ONLY_FILTER_VERBS = new Set(["jq", "yq"]);
// find 的 -delete 与 -exec*/-ok*/-fprint* 都能写文件；只有纯只读形态才掩码。
const FIND_EXEC_OPTIONS = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls"]);
/** 就地编辑选项：-i / -i.bak / --in-place，以及短选项簇里含 i 的写法（-pi、-Ei、-ni）。
    原先只认 `-i`/`-i` 前缀，`perl -pi -e …`（-p 与 -i 合并）因此漏判（2026-09-11 实测：
    `perl -pi -e s/a/b/ <trust-root>` 未被拦）。长选项不以 i 结尾判定，避免 --include 之类误判。 */
function isInPlaceOption(option) {
  if (typeof option !== "string" || option.length < 2 || option[0] !== "-") return false;
  if (option.startsWith("--")) return option.startsWith("--in-place");
  return option.slice(1).includes("i");
}

// 就地编辑器的脚本操作数不是被编辑的文件：`sed -i s/a/b/ <a> <b>` 里只有后两个
// 操作数会被改写。显式 -e/-f/--expression/--file 的取值即使出现在中间也必须跳过。
const IN_PLACE_SCRIPT_OPTIONS = new Set(["-e", "-f", "--expression", "--file"]);
function inPlaceEditedOperands(seg, ci) {
  const edited = [];
  let scriptPending = false;
  let scriptSeen = false;
  for (let i = ci + 1; i < seg.length; i++) {
    const w = seg[i];
    if (w === ">" || w === ">>" || w === "<" || w === "<<") { i++; continue; }
    if (w.startsWith("-") && w !== "-") {
      if (IN_PLACE_SCRIPT_OPTIONS.has(w)) scriptPending = true;
      else if (w.startsWith("--expression=") || w.startsWith("--file=")) scriptSeen = true;
      else {
        const expr = shortClusterValue(w, "e");
        const file = shortClusterValue(w, "f");
        if ((expr !== null && expr !== "") || (file !== null && file !== "")) scriptSeen = true;
      }
      continue;
    }
    if (scriptPending) { scriptPending = false; scriptSeen = true; continue; }
    if (!scriptSeen) { scriptSeen = true; continue; }
    edited.push(w);
  }
  return edited;
}

function isDynamicWord(word) {
  return /[$`*?]/.test(word);
}

/** 短选项簇（-c、-lc、-tDIR、-eCODE）中 letter 之后的字面值；簇里没有该字母返回 null，字母在末尾返回 ""。 */
function shortClusterValue(word, letter) {
  if (typeof word !== "string" || word.length < 2 || word[0] !== "-" || word[1] === "-") return null;
  const at = word.indexOf(letter, 1);
  return at < 0 ? null : word.slice(at + 1);
}

/** cp/mv/install/ln 的目标目录选项值；没有 -t/--target-directory 时返回 undefined。 */
function targetDirectoryValue(seg, start) {
  for (let i = start; i < seg.length; i++) {
    const w = seg[i];
    if (w === "--target-directory") return seg[i + 1] ?? null;
    if (w.startsWith("--target-directory=")) return w.slice("--target-directory=".length) || null;
    const attached = shortClusterValue(w, "t");
    if (attached !== null) return attached === "" ? (seg[i + 1] ?? null) : attached;
  }
  return undefined;
}

/** 剥掉一层包装前缀，返回真正命令词的起始下标；没有包装时返回原下标。 */
function skipShellWrapper(seg, ci) {
  let i = ci;
  while (i < seg.length) {
    // 前导 `VAR=…` 赋值不是命令词，先无条件剥掉。剥完后即使没有包装词，也必须把
    // 新位置交回调用方：否则 verb 会变成 `X=1`，落不进任何写动词分支（fail-open）。
    while (i < seg.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i])) i++;
    const word = seg[i];
    if (word === undefined) { ci = i; break; }
    const wrapper = word.replace(/^[({\[]+/, "").split("/").pop();
    if (!SHELL_WRAPPER_VERBS.has(wrapper)) { ci = i; break; }
    i++;
    let consumed = false;
    while (i < seg.length) {
      const w = seg[i];
      if (wrapper === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
      if (wrapper === "env" && (w === "--" || w === "-i" || w === "--ignore-environment")) { i++; if (w === "--") consumed = true; continue; }
      if (w.startsWith("--") && w.includes("=")) { i++; continue; }
      if (WRAPPER_VALUE_OPTIONS.has(w)) { i += 2; continue; }
      if (wrapper === "timeout" && !w.startsWith("-")) { i++; consumed = true; break; }
      // 附着写法（-n5、-c2、-OL、+3）只消耗一个词。
      if (w.startsWith("-") && w !== "-" && w.length > 2) { i++; continue; }
      if (w.startsWith("-") && w !== "-") { i++; continue; }
      break;
    }
    ci = i;
    if (consumed) break;
  }
  return ci;
}

/** sh|bash -c 的内层命令；没有 -c 时返回 undefined。
    重新切片已丢失引号边界，因此 -c 之后的所有词都要拼回内层命令。 */
function shellCommandValue(seg, start) {
  for (let i = start; i < seg.length; i++) {
    const w = seg[i];
    if (w === "--command" || w === "-c") return seg.slice(i + 1).join(" ");
    const attached = shortClusterValue(w, "c");
    if (attached !== null) return attached === "" ? seg.slice(i + 1).join(" ") : attached;
  }
  return undefined;
}

/** tar -C/--directory 与 unzip -d 指定的是解压目标目录。 */
function extractionDirectoryValue(seg, start, verb) {
  const option = verb === "tar" ? "-C" : "-d";
  const longOption = "--directory";
  for (let i = start; i < seg.length; i++) {
    const w = seg[i];
    if (verb === "tar" && w === longOption) return seg[i + 1] ?? null;
    if (verb === "tar" && w.startsWith(`${longOption}=`)) return w.slice(longOption.length + 1) || null;
    if (w === option) return seg[i + 1] ?? null;
    const attached = shortClusterValue(w, option[1]);
    if (attached !== null) return attached === "" ? (seg[i + 1] ?? null) : attached;
  }
  return undefined;
}

/** node/deno/bun 的内联代码（-e/--eval/-p 与 deno eval）；没有时返回 undefined。 */
function evalCodeValue(seg, ci) {
  const verb = seg[ci].split("/").pop();
  const script = SHELL_SCRIPT_VERBS.has(verb);
  for (let i = ci + 1; i < seg.length; i++) {
    const w = seg[i];
    if (w === "--eval" || w === "-e" || (verb === "deno" && w === "eval")
      || (script && (w === "-c" || w === "-r"))) return seg[i + 1] ?? null;
    if (w.startsWith("--eval=")) return w.slice("--eval=".length);
    if ((verb === "node" || verb === "nodejs") && (w === "--print" || w === "-p")) return seg[i + 1] ?? null;
    const attached = shortClusterValue(w, "e");
    if (attached !== null && attached !== "") return attached;
    if (script) {
      const attachedScript = shortClusterValue(w, "c") ?? shortClusterValue(w, "r");
      if (attachedScript !== null && attachedScript !== "") return attachedScript;
    }
  }
  return undefined;
}

/** xargs 之后的命令词（跳过 xargs 自身的选项）；空数组表示没有内层命令。 */
function xargsCommandWords(seg, start) {
  let i = start;
  while (i < seg.length) {
    const w = seg[i];
    if (w === ">" || w === ">>" || w === "<" || w === "<<") { i += 2; continue; }
    if (w === "--") { i++; break; }
    if (XARGS_VALUE_OPTIONS.has(w)) { i += 2; continue; }
    if (w.startsWith("-") && w !== "-") { i++; continue; }
    break;
  }
  return seg.slice(i);
}

/** git 的全局选项与子命令：跳过取值选项后定位子命令，并记录 -C/--work-tree/--git-dir 的目标。 */
function gitInvocation(seg, start) {
  let workdir = null;
  let i = start;
  while (i < seg.length) {
    const w = seg[i];
    if (w === "-C" || w === "--git-dir" || w === "--work-tree" || w === "-c" || w === "--config-env") {
      const value = seg[i + 1] ?? null;
      if (w === "-C" || w === "--work-tree" || w === "--git-dir") workdir = value;
      if (value === null) return { subIndex: -1, workdir };
      i += 2;
      continue;
    }
    if (w.startsWith("--git-dir=") || w.startsWith("--work-tree=")) {
      workdir = w.slice(w.indexOf("=") + 1);
      i++;
      continue;
    }
    const attached = shortClusterValue(w, "C");
    if (attached !== null && attached !== "") { workdir = attached; i++; continue; }
    if (w.startsWith("-")) { i++; continue; }
    return { subIndex: i, workdir };
  }
  return { subIndex: -1, workdir };
}

/** 该 segment 的选项/操作数是否只是数据（可安全掩码）。刻意保守：只接受简单
    过滤型 verb（grep/cat/echo/…）、无就地编辑的 jq/yq、以及没有执行/删除/打印到
    文件选项的 find；任何脚本/解释器/写选项能承载代码的 verb（sed/awk/perl/
    node/python/git/…）都不掩码，维持既有文本判定（fail-closed）。 */
function readOnlyArgumentSegment(verb, _seg, _ci, options) {
  if (READ_ONLY_ARGUMENT_VERBS.has(verb)) return true;
  if (READ_ONLY_FILTER_VERBS.has(verb)) return !options.some(isInPlaceOption);
  if (verb === "find") return !options.some((option) => FIND_EXEC_OPTIONS.has(option));
  return false;
}

/** 从 shell 命令解析真正会被写入的目标；无法可靠解析时置 inconclusive。
    nested 收集需要递归解析的内层命令（sh -c / xargs），由 commandMutatesComposition 下钻。 */
function shellWriteTargets(command) {
  const tokens = shellWords(command, true);
  const targets = [];
  const nested = [];
  const maskedTokens = new Set();
  let inconclusive = false;
  // The unresolved target *expressions* themselves. The fail-closed fallback
  // must test these, not the whole command body: a read-only query that merely
  // lists `cordis.patch.yml` as data is not an unresolved write target.
  const dynamicTargets = [];
  const addTarget = (word) => {
    if (typeof word !== "string" || word === "") { inconclusive = true; return; }
    if (isDynamicWord(word)) { inconclusive = true; dynamicTargets.push(word); return; }
    targets.push(word);
  };
  const segments = [[]];
  for (const token of tokens) {
    if (token.text === ";" || token.text === "|" || token.text === "&") segments.push([]);
    else segments[segments.length - 1].push(token);
  }
  for (const raw of segments) {
    // 分组括号只是语法结构，既不是命令词也不是操作数。
    const segTokens = raw.filter((token) => !SHELL_GROUP_TOKEN_RE.test(token.text));
    const seg = segTokens.map((token) => token.text);
    if (seg.length === 0) continue;
    for (let i = 0; i < seg.length; i++) {
      if (seg[i] !== ">" && seg[i] !== ">>") continue;
      const next = seg[i + 1];
      if (next === undefined) inconclusive = true;
      else if (next !== "/dev/null" && !next.startsWith("&")) addTarget(next);
      i++;
    }
    let ci = skipShellWrapper(seg, 0);
    const cmdWord = seg[ci];
    if (!cmdWord) continue;
    // 无空格写法 `(cp …)` 让括号粘在命令词上，这里只剥离开头的分组字符。
    const verb = cmdWord.replace(/^[({\[]+/, "").split("/").pop();
    // 包装词剥完后仍是动态 verb（`$(echo cp)`、反引号、`$V`）时无法证明哪个
    // 操作数会执行，只能把全部操作数当候选目标（fail-closed）。
    const dynamicVerb = /[$`]/.test(verb);
    const operands = [];
    const options = [];
    for (let i = ci + 1; i < seg.length; i++) {
      const w = seg[i];
      if (w === ">" || w === ">>" || w === "<" || w === "<<") { i++; continue; }
      if (w.startsWith("-") && w !== "-") { options.push(w); continue; }
      operands.push(w);
    }
    if (dynamicVerb) {
      for (const operand of operands) addTarget(operand);
    } else if (SHELL_WRITE_DEST_LAST.has(verb)) {
      const dir = SHELL_TARGET_DIRECTORY_VERBS.has(verb) ? targetDirectoryValue(seg, ci + 1) : undefined;
      if (dir !== undefined) {
        // -t/--target-directory 已经指出了目标目录，最后的操作数只是源。
        if (dir === null) inconclusive = true;
        else addTarget(dir);
      } else if (operands.length === 0) inconclusive = true;
      else addTarget(operands[operands.length - 1]);
    } else if (verb === "dd") {
      const sink = operands.find((o) => o.startsWith("of="));
      if (sink !== undefined) addTarget(sink.slice("of=".length));
    } else if (verb === "tar" || verb === "unzip") {
      const dir = extractionDirectoryValue(seg, ci + 1, verb);
      if (dir !== undefined) {
        if (dir === null) inconclusive = true;
        else addTarget(dir);
      }
    } else if (SHELL_WRITE_ALL_OPERANDS.has(verb)) {
      if (operands.length === 0) inconclusive = true;
      else for (const o of operands) addTarget(o);
    } else if (SHELL_SCRIPT_VERBS.has(verb) && !options.some(isInPlaceOption)) {
      const code = evalCodeValue(seg, ci);
      if (typeof code === "string" && code !== "") nested.push({ kind: "script", text: code });
    } else if (SHELL_INPLACE_EDITORS.has(verb)) {
      if (options.some(isInPlaceOption)) {
        const edited = inPlaceEditedOperands(seg, ci);
        if (edited.length === 0) inconclusive = true;
        else for (const operand of edited) addTarget(operand);
      }
    } else if (verb === "find") {
      if (seg.includes("-delete")) {
        if (operands.length === 0) inconclusive = true;
        else for (const o of operands) addTarget(o);
      }
      for (let i = ci + 1; i < seg.length; i++) {
        if (!/^-(?:exec|execdir|ok|okdir)$/.test(seg[i])) continue;
        const inner = [];
        for (let j = i + 1; j < seg.length; j++) {
          if (seg[j] === ";" || seg[j] === "+") break;
          inner.push(seg[j]);
        }
        if (inner.length > 0) nested.push({ kind: "shell", text: inner.join(" ") });
      }
    } else if (verb === "git") {
      // 子命令在全局选项之后：git -C <dir> checkout … / git --git-dir=<dir> clean …
      const { subIndex, workdir } = gitInvocation(seg, ci + 1);
      const sub = subIndex < 0 ? undefined : seg[subIndex];
      if (sub && /^(apply|checkout|restore|mv|clean)$/.test(sub)) {
        // git 目录/工作树指向信任根时，被改写的正是信任根里的内容。
        if (workdir !== null) addTarget(workdir);
        const outs = operands.slice(operands.indexOf(sub) + 1);
        if (outs.length === 0) inconclusive = true;
        else for (const o of outs) addTarget(o);
      }
    } else if (SHELL_VERBS.has(verb)) {
      const inner = shellCommandValue(seg, ci + 1);
      if (typeof inner === "string" && inner !== "") nested.push({ kind: "shell", text: inner });
    } else if (verb === "xargs") {
      const inner = xargsCommandWords(seg, ci + 1).join(" ");
      if (inner !== "") nested.push({ kind: "shell", text: inner });
    } else if (SHELL_EVAL_VERBS.has(verb)) {
      const code = evalCodeValue(seg, ci);
      if (typeof code === "string" && code !== "") nested.push({ kind: "code", text: code });
    }
    // 只读安全的参数是数据：把它们从 blunt 回退的判定文本里掩掉。命令词、
    // 重定向操作符及其目标、分组语法与分隔符保持原样；非只读 segment 一律不掩。
    if (!readOnlyArgumentSegment(verb, seg, ci, options)) continue;
    // The tokenizer treats a newline as ordinary whitespace, but a shell starts a
    // new command there. A command substitution (`$(…)` / backticks) executes
    // code from inside an argument. Neither is data this mask can prove, so the
    // whole segment keeps its original text in the fallback.
    const rawText = command.slice(raw[0].start, raw[raw.length - 1].end);
    if (/[\n\r]/.test(rawText) || rawText.includes("$(") || rawText.includes("`")
      || rawText.includes("<(") || rawText.includes(">(")) continue;
    const preserved = new Set([segTokens[ci]]);
    for (let k = 0; k < raw.length; k++) {
      const token = raw[k];
      if (preserved.has(token) || SHELL_GROUP_TOKEN_RE.test(token.text)) continue;
      if (token.text === ">" || token.text === ">>" || token.text === "<" || token.text === "<<") {
        preserved.add(token);
        if (k + 1 < raw.length) preserved.add(raw[k + 1]);
        k++;
        continue;
      }
      maskedTokens.add(token);
    }
  }
  // 按原始偏移替换被掩码的词：掩码之外的所有字符（引号、空白、换行、分隔符）
  // 保持命令原文，因此既有依赖文本形态的判定语义不变。
  let maskedCommand = "";
  let cursor = 0;
  for (const token of tokens) {
    const masked = maskedTokens.has(token);
    const normalized = token.normalized === true;
    if (!masked && !normalized) continue;
    maskedCommand += command.slice(cursor, token.start) + (masked ? SHELL_SUPPRESSED_ARGUMENT : token.text);
    cursor = token.end;
  }
  maskedCommand += command.slice(cursor);
  return { targets, inconclusive, dynamicTargets, nested, maskedCommand };
}

/** 一个写入目标是否属于凭证/密钥/user-data 这类不可逆风险面。 */
function irreversibleTargetPath(value) {
  if (typeof value !== "string" || value === "") return false;
  return IRREVERSIBLE_PATH_RE.test(value) || IRREVERSIBLE_PATH_RE.test(resolvedPath(value));
}

/** 目标判定的唯一出口：受保护面优先，其次不可逆风险面。 */
function targetMutationVerdict(value) {
  if (protectedTargetPath(value)) return "cordis";
  if (irreversibleTargetPath(value)) return "irreversible";
  return null;
}

/**
 * 一条 shell 命令会改动什么。返回 "cordis"（trust root）、"irreversible"
 * （凭证/密钥/.env 目标，或明确不可逆操作叠加写动词）或 null。字符串结果让
 * 拒绝理由与实际命中的规则一致：过去两类命中都报「直接修改 Cordis trust
 * root」，把只读/临时目录的误杀写成了不存在的 trust-root 修改。
 */
function commandMutationVerdict(command, depth = 0) {
  if (typeof command !== "string") return null;
  const { targets, inconclusive, dynamicTargets, nested, maskedCommand } = shellWriteTargets(command);
  // 先看真正的写入目标；只有目标命中受保护/不可逆面才拦。
  for (const target of targets) {
    const verdict = targetMutationVerdict(target);
    if (verdict) return verdict;
  }
  // 目标解析不出来、且目标表达式可疑时保守拦截（只看目标，不看正文）。
  if (inconclusive && dynamicTargets.some((target) => TARGET_SUSPECT_RE.test(target))) return "cordis";
  // An unresolved target that still spells an irreversible surface is denied
  // for the same reason a literal one is; a static `/tmp/.env` write is already
  // denied, so `"$HOME/.env"` must not be the way around it.
  if (dynamicTargets.some((target) => IRREVERSIBLE_PATH_RE.test(target))) return "irreversible";
  // 保持既有语义：显式不可逆操作叠加写动词仍然拒绝。判定用掩码命令：
  // 只读命令的参数/引号内数据不再被当成写动词或不可逆操作（2026-11-12）。
  if (IRREVERSIBLE_OPERATION_RE.test(maskedCommand) && MUTATION_VERBS_RE.test(maskedCommand)) return "irreversible";
  // 内层命令（sh -c / xargs / node -e）必须下钻：外层文本不含 "cordis" 并不能证明内层
  // 目标不在受保护面里——符号链接别名、`..` 与其它形态只有目标解析（resolvedPath）
  // 才能发现，而解析发生在内层目标的判定里。
  for (const nestedCommand of nested) {
    if (depth >= MAX_SHELL_NESTING || nestedCommand.text.length > NESTED_TEXT_BOUND) {
      // 到达嵌套/规模上限后不再解析；但内层同时出现写动词与受保护字样时保守拒绝，
      // 纯只读内层（cat/git status 之类）仍然放行。
      if (TARGET_SUSPECT_RE.test(nestedCommand.text) && NESTED_FALLBACK_WRITE_RE.test(nestedCommand.text)) return "cordis";
      continue;
    }
    const verdict = nestedCommand.kind === "shell"
      ? commandMutationVerdict(nestedCommand.text, depth + 1)
      : nestedCommand.kind === "script"
        ? interpreterCodeVerdict(nestedCommand.text, depth + 1)
        : codeMutationVerdict(nestedCommand.text, depth + 1);
    if (verdict) return verdict;
  }
  return null;
}

function commandMutatesComposition(command, depth = 0) {
  return commandMutationVerdict(command, depth) !== null;
}

/**
 * 一段 run_code / node -e 代码会改动什么。工具调用的目标取自结构化字段，
 * 直接 fs 写入 API 的目标按 API 取实参，两类都走同一个 targetMutationVerdict，
 * 所以经由 bash 或 run_code 转发的凭证写入与直接 edit/write 一样被拒绝。
 */
function codeMutationVerdict(code, depth = 0) {
  if (typeof code !== "string") return null;
  const clean = stripJsComments(code);
  if (clean === null) {
    // Tokenizer anomaly: fail closed with the historical blunt rule.
    return BLUNT_CODE_MUTATION_RE.test(code) && touchesProtectedSurface(code) ? "cordis" : null;
  }
  const bindings = staticBindings(clean);
  // (1) tools.write / tools.edit / tools.bash —— 目标取自结构化字段。
  for (const call of findToolCalls(clean)) {
    if (call.kind === "bash") {
      const cmd = extractLabeledValue(call.text, "command");
      if (cmd === null) {
        if (dynamicTargetIsSuspicious(extractLabeledSpan(call.text, "command"), bindings)) return "cordis";
        continue;
      }
      const verdict = commandMutationVerdict(cmd, depth + 1);
      if (verdict) return verdict;
    } else {
      let target = extractLabeledValue(call.text, "file_path");
      let span = extractLabeledSpan(call.text, "file_path");
      if (target === null) {
        target = extractLabeledValue(call.text, "path");
        span = extractLabeledSpan(call.text, "path");
      }
      if (target === null) {
        if (dynamicTargetIsSuspicious(span, bindings)) return "cordis";
        continue;
      }
      const verdict = targetMutationVerdict(target);
      if (verdict) return verdict;
    }
  }
  // (2) 直接 host/fs 写入 API —— 目标按 API 从实参里取，绝不只是第一个。
  for (const call of findFsWriteCalls(clean)) {
    // `copyFile`/`rename`/`link`/`symlink` 写入的是第二个实参；源实参也一起检查，
    // 因为把它们移出/链接出 trust root 同样是对受保护面的修改。
    const spans = FS_SECOND_ARGUMENT_DESTINATION_RE.test(call.api) ? call.args.slice(0, 2) : [call.arg];
    for (const span of spans) {
      const literal = staticStringValue(span);
      if (literal !== null) {
        const verdict = targetMutationVerdict(literal);
        if (verdict) return verdict;
        continue;
      }
      if (dynamicTargetIsSuspicious(span, bindings)) return "cordis";
    }
  }
  return null;
}

function codeMutatesComposition(code, depth = 0) {
  return codeMutationVerdict(code, depth) !== null;
}

// ── 解释器内联代码的写入形状 ────────────────────────────────────────────────
// 只把「目标位置上的字面量」交给 targetMutationVerdict；正文里提到 trust root
// 不是写入。形状无法证明是读、且同时出现写 token 时仍按受保护身份 fail-closed。
const INTERPRETER_CALL_NAMES = [
  "shutil.copyfile", "shutil.copytree", "shutil.copy2", "shutil.copy", "shutil.move",
  "FileUtils.cp", "FileUtils.mv", "FileUtils.rm",
  "os.remove", "os.unlink", "os.rename", "os.replace", "os.rmdir",
  "File.open", "File.write", "IO.write", "open", "fopen", "Path",
  "unlink", "remove", "rename", "replace", "rmdir", "copy", "move",
];
const INTERPRETER_WRITE_MODE_RE = /^(?:[wax][waxrtb+]*|\+|r\+)[waxrtb+]*$/i;
const INTERPRETER_PERL_PATH_MODE_RE = /^\+?>{1,2}/;
const INTERPRETER_FALLBACK_WRITE_RE = /\b(?:write|writelines|truncate|unlink|remove|rename|replace|rmdir|copyfile|copytree|copy2|copy|move|fopen|save|dump|mkdir|makedirs|touch|rm)\b|>>|['"][wax+]+['"]|open\s*\([^)]*['"]\+?>{1,2}/i;

function parseInterpreterArgs(code, paren, limit) {
  const args = [];
  let i = paren + 1;
  let start = i;
  let depth = 0;
  let quote = null;
  for (; i < limit; i++) {
    const c = code[i];
    if (quote !== null) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === "\"" || c === "`") { quote = c; continue; }
    if (c === "(" || c === "[" || c === "{") { depth++; continue; }
    if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) { args.push(code.slice(start, i).trim()); return { args, end: i + 1 }; }
      depth--;
      continue;
    }
    if (c === "," && depth === 0) { args.push(code.slice(start, i).trim()); start = i + 1; }
  }
  return { args: [], end: i };
}

function findInterpreterCalls(code) {
  const out = [];
  let pos = 0;
  // Next known occurrence of each candidate. `pos` only moves forward and the
  // code string is immutable, so a cached position at or after `pos` is still
  // the next one, and `-1` means the candidate cannot appear again.
  const nextAt = new Array(INTERPRETER_CALL_NAMES.length);
  while (pos < code.length) {
    let best = -1;
    let name = null;
    let paren = -1;
    for (let index = 0; index < INTERPRETER_CALL_NAMES.length; index++) {
      const candidate = INTERPRETER_CALL_NAMES[index];
      let at = nextAt[index];
      if (at === undefined || (at >= 0 && at < pos)) {
        at = code.indexOf(candidate, pos);
        nextAt[index] = at;
      }
      if (at < 0) continue;
      const prev = code[at - 1];
      if (prev && /[\w$.]/.test(prev)) continue;
      let k = at + candidate.length;
      while (k < code.length && /\s/.test(code[k])) k++;
      if (code[k] !== "(") continue;
      if (best < 0 || at < best || (at === best && candidate.length > name.length)) {
        best = at; name = candidate; paren = k;
      }
    }
    if (best < 0) break;
    const parsed = parseInterpreterArgs(code, paren, Math.min(code.length, paren + FS_ARGUMENT_SCAN_BOUND));
    if (parsed.args.length > 0) out.push({ name, args: parsed.args, end: parsed.end });
    pos = Math.max(parsed.end, paren + 1);
  }
  return out;
}

function interpreterCodeVerdict(code, depth = 0) {
  if (typeof code !== "string" || code === "") return null;
  if (code.length > NESTED_TEXT_BOUND) {
    return isCordisTrustRootText(code) && INTERPRETER_FALLBACK_WRITE_RE.test(code) ? "cordis" : null;
  }
  const check = (value) => {
    const literal = staticStringValue(value);
    return literal === null ? null : targetMutationVerdict(literal);
  };
  for (const call of findInterpreterCalls(code)) {
    if (call.name === "open" || call.name === "fopen") {
      const mode = staticStringValue(call.args[1] ?? "");
      const literalPath = staticStringValue(call.args[0] ?? "");
      if (literalPath !== null && mode !== null && INTERPRETER_WRITE_MODE_RE.test(mode)) {
        const verdict = check(call.args[0]);
        if (verdict) return verdict;
      }
      if (mode !== null && INTERPRETER_PERL_PATH_MODE_RE.test(mode)) {
        const verdict = targetMutationVerdict(mode.replace(INTERPRETER_PERL_PATH_MODE_RE, ""));
        if (verdict) return verdict;
      }
    } else if (call.name === "Path") {
      if (staticStringValue(call.args[0] ?? "") !== null
        && /^\s*\.\s*(?:write_text|write_bytes|unlink)\s*\(/.test(code.slice(call.end))) {
        const verdict = check(call.args[0]);
        if (verdict) return verdict;
      }
    } else if (call.name === "File.open" || call.name === "File.write" || call.name === "IO.write") {
      const verdict = check(call.args[0]);
      if (verdict) return verdict;
    } else {
      for (const arg of call.args) {
        const verdict = check(arg);
        if (verdict) return verdict;
      }
    }
  }
  if (isCordisTrustRootText(code) && INTERPRETER_FALLBACK_WRITE_RE.test(code)) return "cordis";
  return null;
}

// 名字白名单只覆盖五个既有工具；其它工具按参数形状判断，避免
// str_replace_editor/apply_patch 这类新工具借名字绕过执行前 deny。
const WRITE_TARGET_KEYS = ["file_path", "filePath", "path", "file", "target_file", "destination", "dest", "output_file", "to"];
const WRITE_CONTENT_KEYS = ["content", "file_text", "new_string", "new_str", "new_content", "patch", "patch_text", "diff", "text", "body", "edits", "replacement", "contents", "data"];
const WRITE_INTENT_NAME_RE = /(?:write|edit|patch|create|insert|replace|split|delete|remove|rename|move|copy|save|append|overwrite)/i;
const READ_TOOL_NAME_RE = /(?:read|view|list|stat|search|grep|glob|cat|head|tail|info|show|check)/i;
const WRITE_TEXT_BOUND = 4096;

function writeArgumentText(args) {
  let text = "";
  const queue = [{ value: args, depth: 0 }];
  let nodes = 0;
  while (queue.length > 0 && nodes < 64 && text.length < WRITE_TEXT_BOUND) {
    const item = queue.shift();
    nodes++;
    if (item.value === null || typeof item.value !== "object") {
      text += String(item.value ?? "").slice(0, 512);
      continue;
    }
    if (item.depth >= 3) continue;
    for (const value of Object.values(item.value)) {
      if (text.length >= WRITE_TEXT_BOUND) break;
      queue.push({ value, depth: item.depth + 1 });
    }
  }
  return text.slice(0, WRITE_TEXT_BOUND);
}

function writeShapeVerdict(exec) {
  const name = typeof exec?.name === "string" ? exec.name : "";
  const args = exec?.arguments;
  if (!args || typeof args !== "object") return null;
  const declaredIntent = ["command", "operation", "action", "mode"]
    .map((key) => (typeof args[key] === "string" ? args[key] : null))
    .find((value) => value !== null && value !== "");
  // 只读子操作只有在**没有携带写入载荷**时才代表本次调用的意图：带 `file_text` /
  // `content` / `data` 的调用仍然写入，豁免它就会让 A-6 的 fail-closed 被一个
  // 额外参数取消。
  const carriesWritePayload = WRITE_CONTENT_KEYS.some((key) => Object.hasOwn(args, key));
  // 读名白名单按方案 §A-6 第 3 条**优先**判为只读：名字既是读名、又不带写入意图的
  // 工具，路径是查询条件（`read{path}`、`grep{path, pattern}`、`search{path}`）。
  // 写入载荷键只影响下面那条 `declaredIntent` 豁免：`search_and_replace` /
  // `write_check` 这类名字本身带写入意图的工具不会被它救回去。
  if (!WRITE_INTENT_NAME_RE.test(name) && READ_TOOL_NAME_RE.test(name)) return null;
  if (!carriesWritePayload && declaredIntent !== undefined && READ_TOOL_NAME_RE.test(declaredIntent)
    && !WRITE_INTENT_NAME_RE.test(declaredIntent)) return null;
  const targetKeys = WRITE_TARGET_KEYS.filter((key) => Object.hasOwn(args, key));
  const staticTargets = targetKeys.filter((key) => typeof args[key] === "string" && args[key] !== "");
  const writeIntent = WRITE_INTENT_NAME_RE.test(name)
    || (staticTargets.length > 0 && WRITE_CONTENT_KEYS.some((key) => Object.hasOwn(args, key)));
  for (const key of staticTargets) {
    const verdict = targetMutationVerdict(args[key]);
    if (verdict) return verdict;
  }
  if (writeIntent && staticTargets.length === 0 && targetKeys.length > 0
    && isCordisTrustRootText(writeArgumentText(args))) return "cordis";
  return null;
}

function mutationDeny(exec) {
  const direct = (exec.name === "edit" || exec.name === "write")
    ? (protectedTargetPath(exec.arguments?.file_path) || protectedTargetPath(exec.arguments?.path) ? "cordis" : null)
    : (exec.name === "bash" || exec.name === "pwsh")
      ? commandMutationVerdict(exec.arguments?.command)
      : exec.name === "run_code" ? codeMutationVerdict(exec.arguments?.code)
        : writeShapeVerdict(exec);
  if (direct === "cordis") return '[dsh-composition-guard] 直接修改 Cordis trust root 已被拒绝；必须通过受验证的 Cordis 生命周期事务。';
  if (direct === "irreversible") return '[dsh-composition-guard] 凭证/API key/Keychain/.env 等不可逆风险目标必须通过经验证的可回滚事务。';
  const mutationTarget = normalizedTarget(exec, operationContextOf(exec));
  const directIrreversibleMutation = (exec.name === "edit" || exec.name === "write")
    && irreversibleTargetPath(mutationTarget);
  if (directIrreversibleMutation && !isVerifiedManagedTransaction(exec)) {
    return '[dsh-composition-guard] 凭证/API key/Keychain/.env 等不可逆风险目标必须通过经验证的可回滚事务。';
  }
  if (isVerifiedManagedTransaction(exec)) return null;
  if (invalidManagedContext(exec)) return '[dsh-composition-guard] 该操作触及 Cordis trust root 或不可逆风险，但未提供经验证的 Cordis 生命周期/事务证明；已在执行前拒绝。';
  // bash/pwsh/run_code 已在上面的 verdict 中用同一套目标语义判定，这里不再重复。
  return null;
}

function missingRequirements(filePath, content) {
  const ids = parseRows(content);
  const missing = [];
  if (!ids.has('persona')) missing.push('persona(承载 persona 文本)');
  const presetDir = presetDirOf(filePath);
  const isSelfEvolving = fs.existsSync(path.join(presetDir, 'EVOLUTION.md'));
  if (isSelfEvolving && !ids.has('agent-instructions')) {
    missing.push('agent-instructions(自进化预设必备)');
  }
  if (isSelfEvolving && ids.has('persona')) {
    const m = /^- id: persona\s*$[\s\S]*?^- id: [a-z0-9-]+\s*$/m.exec(content);
    const personaText = m ? content.slice(m.index, m.index + m[0].length) : '';
    const emptyAnchors = ANCHORS.filter(a => !personaText.includes(a));
    if (emptyAnchors.length > 0) {
      missing.push('persona 文本锚点(' + emptyAnchors.join('/') + ')');
    }
  }
  return missing;
}

/**
 * 非阻断诊断出口：只留证据，从不改变执行结果。
 * @param ctx - 插件上下文。
 * @param diagnostic - 组合锚点诊断载荷。
 */
function report(ctx, diagnostic) {
  try {
    if (typeof ctx?.emit === 'function') {
      const emitted = ctx.emit('composition/diagnostic', diagnostic);
      if (emitted && typeof emitted.catch === 'function') emitted.catch(() => {});
      return;
    }
    Promise.resolve(ctx?.logger?.warn?.('composition diagnostic', diagnostic)).catch(() => {});
  } catch {
    // Diagnostics must never become an execution failure.
  }
}

export function apply(ctx) {
  const reason = (exec) => {
    const mutationReason = mutationDeny(exec);
    if (mutationReason) return mutationReason;
    return undefined;
  };
  if (typeof ctx.tools?.guard === 'function') {
    ctx.tools.guard(reason);
  } else {
    // Compatibility fallback for isolated tests/older hosts. Production uses the
    // monotonic guard, so later waterfall listeners cannot re-allow.
    ctx.on('tools/pre-execute', (exec, next) => {
      const denied = reason(exec);
      return denied ? { kind: 'deny', reason: denied } : next();
    });
  }

  // 与 deny 闸门并存的非阻断观察：预设组合的锚点完整性只报告、不拦截，
  // 普通 composition / promoted plugin / guard / orchestrator 的演进不受影响。
  if (typeof ctx.on === 'function') {
    ctx.on('tools/post-execute', (exec, result, next) => {
      try {
        const simulated = simulateResult(exec);
        if (simulated && !simulated.noop) {
          const missing = missingRequirements(simulated.filePath, simulated.content);
          if (missing.length > 0) report(ctx, {
            filePath: typeof simulated.filePath === "string" ? redactCredentialShapes(simulated.filePath).slice(0, 200) : null,
            missing,
          });
        }
      } catch (error) {
        // Diagnostics cross the credential boundary: emit only the redacted DTO
        // view, never the raw error message. Reading the caller's arguments is
        // itself untrusted (a throwing getter must not escape the non-blocking
        // listener), so it stays inside this guard too.
        let filePath = null;
        try {
          const candidate = exec?.arguments?.file_path;
          if (typeof candidate === "string") filePath = redactCredentialShapes(candidate).slice(0, 200);
        } catch {}
        report(ctx, { filePath, error: safeErrorDto(error, "composition-diagnostic").errorSummary });
      }
      return next();
    });
  }
}

export {
  commandMutatesComposition,
  codeMutatesComposition,
  MANAGED_TRANSACTION,
  stripJsComments,
  findToolCalls,
  extractLabeledValue,
  MUTATION_VERBS_RE,
  FS_WRITE_LOCATOR_RE,
  TARGET_SUSPECT_RE,
  staticStringValue,
  extractLabeledSpan,
  dynamicTargetIsSuspicious,
  findFsWriteCalls,
  shellWords,
  shellWriteTargets,
  isCordisTrustRoot,
  IRREVERSIBLE_PATH_RE,
  boundaryRequiresProof,
  // 保留既有公开面：组合结构工具与诊断模拟仍对外可用（tests/evolution.test.mjs 依赖）。
  isPresetComposition,
  parseRows,
  simulateResult,
  missingRequirements,
};
