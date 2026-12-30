// 直接写入 Cordis trust root 的守卫覆盖（P3-1）。
//
// 定位：守卫是启发式误操作提示，不是 shell/JavaScript 沙箱（RELEASE.md §6 第 3 条）。
// 本文件只覆盖「目标无歧义的直接写入形态」与它们紧邻的良性形态：
// 新增拒绝必须来自目标解析（真正写到哪），不能因为命令里出现 "cordis" 字样就拒绝。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  apply,
  codeMutatesComposition,
  commandMutatesComposition,
  isCordisTrustRoot,
  MUTATION_VERBS_RE,
} from '../lib/guard.js';

const TR = '/srv/app/node_modules/@deepseek-ai/cordis';

/** 把内层命令套进 depth 层 `sh -c "<inner>"`；用于验证嵌套上限不会漏判也不会栈溢出。 */
function nestShell(depth, inner) {
  let command = inner;
  for (let i = 0; i < depth; i++) command = `sh -c ${JSON.stringify(command)}`;
  return command;
}

test('trust-root fixture is recognised as a Cordis trust root', () => {
  assert.equal(isCordisTrustRoot(TR), true);
  assert.equal(isCordisTrustRoot('/tmp/plain-dir'), false);
});

test('direct trust-root write shapes are denied by target resolution', () => {
  const denied = [
    // cp/mv/install/ln 的 -t / --target-directory 目标目录
    `cp -t ${TR}/lib /tmp/src.js`,
    `cp --target-directory ${TR}/lib /tmp/src.js`,
    `cp --target-directory=${TR}/lib /tmp/src.js`,
    `mv -t ${TR}/lib /tmp/src.js`,
    `install -t ${TR}/lib /tmp/src.js`,
    // dd 的 of= 目标
    `dd if=/tmp/src.js of=${TR}/lib/a.js`,
    // sh/bash -c 内的信任根写入（含短选项簇 -lc）
    `sh -c 'cp /tmp/src.js ${TR}/lib/a.js'`,
    `bash -lc 'echo x > ${TR}/lib/a.js'`,
    `bash -c 'dd if=/tmp/src.js of=${TR}/lib/a.js'`,
    // xargs 携带信任根目标
    `echo /tmp/src.js | xargs cp -t ${TR}/lib`,
    `echo /tmp/src.js | xargs -I{} cp {} ${TR}/lib/a.js`,
    `echo /tmp/src.js | xargs -n1 cp -t ${TR}/lib`,
    // node/deno/bun 内联代码里的信任根写入
    `node -e 'require("fs").writeFileSync("${TR}/lib/a.js","x")'`,
    `node --eval 'require("fs").rmSync("${TR}/lib/a.js")'`,
    `deno eval 'Deno.writeTextFile("${TR}/lib/a.js","x")'`,
    `deno eval 'Deno.writeTextFileSync("${TR}/lib/a.js","x")'`,
    `deno eval 'Deno.writeFileSync("${TR}/lib/a.js", new Uint8Array())'`,
    `bun -e 'await Bun.write("${TR}/lib/a.js","x")'`,
    // git 全局选项里的工作树指向信任根
    `git -C ${TR} checkout -- lib/a.js`,
    `git -C ${TR} clean -fd`,
    `git --work-tree=${TR} checkout -- lib/a.js`,
    `git --git-dir ${TR}/.git checkout -- lib/a.js`,
    // 子 shell 分组括号（有无空格、单层与嵌套写法）
    `( cp /tmp/src.js ${TR}/lib/a.js )`,
    `(cp /tmp/src.js ${TR}/lib/a.js)`,
    `( ( cp /tmp/src.js ${TR}/lib/a.js ) )`,
    `{ cp /tmp/src.js ${TR}/lib/a.js; }`,
    // 嵌套：内层命令由外层 shell 执行
    `sh -c "sh -c 'cp /tmp/src.js ${TR}/lib/a.js'"`,
  ];
  for (const command of denied) assert.equal(commandMutatesComposition(command), true, command);
});

test('plain direct trust-root writes keep their existing decision', () => {
  const cases = [
    [`cp /tmp/src.js ${TR}/lib/a.js`, true],
    [`rm -rf ${TR}/lib`, true],
    [`echo x > ${TR}/package.json`, true],
    [`sed -i s/a/b/ ${TR}/lib/a.js`, true],
    [`git checkout -- ${TR}/lib/a.js`, true],
  ];
  for (const [command, expected] of cases) assert.equal(commandMutatesComposition(command), expected, command);
});

test('benign neighbours of the new shapes stay allowed', () => {
  const allowed = [
    // -t / --target-directory 指向普通目录，或从信任根读出
    `cp -t /tmp/out /tmp/src.js`,
    `cp -rt /tmp/out /tmp/src.js`,
    `cp --target-directory /tmp/out /tmp/src.js`,
    `cp -t /tmp/out ${TR}/lib/a.js`,
    // rsync/scp 的 -t 不是目标目录，不能被当成写入目标
    `rsync -t /tmp/src /tmp/dst`,
    `scp -t /tmp/dst`,
    // dd 的 of= 指向普通文件
    `dd if=/dev/zero of=/tmp/image.bin bs=1M count=1`,
    `dd if=${TR}/lib/a.js of=/tmp/copy.bin`,
    // sh -c 内的良性命令与只读访问
    `sh -c 'echo hi > /tmp/log.txt'`,
    `bash -c 'npm test'`,
    `bash -lc 'git -C ${TR} status'`,
    `sh -c 'cat ${TR}/package.json'`,
    `sh -c 'echo "${TR} is protected"'`,
    // xargs 的良性形态
    `echo x | xargs rm -f`,
    `echo x | xargs cp -t /tmp/out`,
    `find . -name '*.log' | xargs rm`,
    `ls | xargs echo done`,
    // node/deno/bun 内联代码的良性形态
    `node -e 'console.log(process.version)'`,
    `node -e 'require("fs").readFileSync("${TR}/package.json")'`,
    `node -p '1 + 1'`,
    `deno eval 'console.log(1)'`,
    // git 全局选项指向普通目录，或子命令本身只读
    `git -C /tmp/repo checkout -b feature`,
    `git -C /tmp/repo clean -fd`,
    `git -C ${TR} status`,
    `git --work-tree=/tmp/repo checkout -- lib/a.js`,
    // 子 shell 分组内的良性命令
    `( cd /tmp && cp a b )`,
    `( ( cat ${TR}/package.json ) )`,
    `{ cd /tmp; cp a b; }`,
    // 既有只读形态
    `cat ${TR}/package.json`,
    `cp ${TR}/lib/a.js /tmp/out.js`,
    `grep -rn cordis ${TR}/lib`,
  ];
  for (const command of allowed) assert.equal(commandMutatesComposition(command), false, command);
});

// 2026-11-09 的真实失败：文件名里的 publish/install 被当成不可逆操作与写动词，
// 导致只读的 `git show <rev>:<file> | grep` 被当作直接修改 trust root 拒绝。
// 判定的依据是命令词，不是路径/文件名片段；同时真实写操作不得因此放行。
test('verb words inside file names stay read-only, real mutation verbs stay denied', () => {
  const readOnly = [
    `grep -n "^test(" test/storage-transaction-archive-install.test.mjs test/storage-transaction-archive-publish.test.mjs`,
    `grep -n "^test(" test/storage-transaction-archive-install.test.mjs`,
    `git show bf38283:test/storage-transaction-archive-publish.test.mjs | grep -n "^test("`,
    `cd /repo && for f in test/restart-recovery.test.mjs test/storage-transaction-archive-install.test.mjs test/storage-transaction-archive-publish.test.mjs; do echo "=== $f"; git show bf38283:$f 2>/dev/null | grep -n "^test(" | head -20; done`,
  ];
  for (const command of readOnly) assert.equal(commandMutatesComposition(command), false, command);
  const denied = [
    `npm publish && rm -rf build`,
    `deploy && cp -r dist /tmp/x`,
    `git push --force && rm -rf build`,
    // 命令词位置的 install 仍是写动词，边界只排除文件名/路径片段。
    `npm publish && install -m 755 dist/app /tmp/out`,
  ];
  for (const command of denied) assert.equal(commandMutatesComposition(command), true, command);
  // 直接钉住导出的写动词表：文件名片段不匹配，命令词（含绝对路径）匹配。
  assert.equal(MUTATION_VERBS_RE.test('test/storage-transaction-archive-install.test.mjs'), false);
  assert.equal(MUTATION_VERBS_RE.test('install -m 755 /tmp/src /tmp/dst'), true);
  assert.equal(MUTATION_VERBS_RE.test('/bin/rm -rf /tmp/build'), true);
  // 既有的可执行后缀判定不变；文件名里的同名片段仍不匹配。
  assert.equal(MUTATION_VERBS_RE.test('rm.exe -rf /tmp/build'), true);
  assert.equal(MUTATION_VERBS_RE.test('test/install.exe.test.mjs'), false);
  // 深度上限后的保守回退（NESTED_FALLBACK_WRITE_RE）复用同一份动词源：
  // 内层只读命令里的文件名片段不再触发，真实内层写入仍被拒绝。
  const readOnlyDeep = `git show bf38283:node_modules/@deepseek-ai/cordis/lib/archive-install.test.mjs | grep -n "^test("`;
  assert.equal(commandMutatesComposition(readOnlyDeep), false);
  assert.equal(commandMutatesComposition(nestShell(6, readOnlyDeep)), false);
  assert.equal(commandMutatesComposition(nestShell(6, `cp /tmp/src.js ${TR}/lib/a.js`)), true);
});

test('nested shell analysis is bounded and cannot be escaped by deeper nesting', () => {
  const write = `cp /tmp/src.js ${TR}/lib/a.js`;
  const read = `cat ${TR}/package.json`;
  assert.equal(commandMutatesComposition(nestShell(1, write)), true);
  assert.equal(commandMutatesComposition(nestShell(3, write)), true);
  // 超过 MAX_SHELL_NESTING 层后不再逐层解析，但内层同时出现写动词与受保护字样时仍保守拒绝。
  assert.equal(commandMutatesComposition(nestShell(6, write)), true);
  assert.equal(commandMutatesComposition(nestShell(6, read)), false);
});

test('many nested command segments stay linear and keep their decisions', () => {
  const reads = Array.from({ length: 2000 }, () => `sh -c 'cat ${TR}/package.json'`).join(' ; ');
  const writes = Array.from({ length: 2000 }, () => `sh -c 'echo x > ${TR}/lib/a.js'`).join(' ; ');
  assert.equal(commandMutatesComposition(reads), false);
  assert.equal(commandMutatesComposition(writes), true);
});

test('adversarial repetition on the new carriers stays linear', () => {
  // 与 test/security-regression.test.mjs 同样的子进程硬期限：仅靠 node:test 超时
  // 无法中断同步的事件循环卡死。
  const moduleUrl = new URL('../lib/guard.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { commandMutatesComposition } from ${JSON.stringify(moduleUrl)};
    const TR = ${JSON.stringify(TR)};
    const cases = [
      ['cp -t ' + 'x'.repeat(1000000), false],
      ['xargs ' + '-n1 '.repeat(20000) + ' cp -t ' + TR + '/lib', true],
      ['xargs ' + '-n1 '.repeat(20000) + ' cp -t /tmp/out', false],
      ['git ' + '-c k=v '.repeat(20000) + ' checkout -- lib/a.js', false],
      ['git -C ' + TR + ' ' + '-c k=v '.repeat(20000) + ' checkout -- lib/a.js', true],
      ['('.repeat(50000) + ' cp a ' + TR + '/b ' + ')'.repeat(50000), true],
      ['node -e ' + JSON.stringify('writeFileSync('.repeat(20000)), false],
      ['dd ' + 'if=/x '.repeat(50000) + 'of=' + TR + '/f', true],
    ];
    for (const [command, expected] of cases) assert.equal(commandMutatesComposition(command), expected, command.slice(0, 80));
  `], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('inline eval code is judged by write target, not by the mere mention of a trust root', () => {
  const cases = [
    [`require("fs").writeFileSync("${TR}/lib/a.js","x")`, true],
    [`Deno.writeTextFileSync("${TR}/lib/a.js","x")`, true],
    [`require("fs").readFileSync("${TR}/package.json")`, false],
    [`console.log("${TR}")`, false],
    [`const target = "${TR}/lib/a.js"; fs.writeFileSync(target, "x")`, true],
  ];
  for (const [code, expected] of cases) assert.equal(codeMutatesComposition(code), expected, code);
});

test('the pre-execution guard callback denies the same shapes', () => {
  let guard;
  apply({ tools: { guard: (callback) => { guard = callback; } } });
  for (const command of [
    `cp -t ${TR}/lib /tmp/src.js`,
    `dd if=/tmp/src.js of=${TR}/lib/a.js`,
    `sh -c 'cp /tmp/src.js ${TR}/lib/a.js'`,
    `echo /tmp/src.js | xargs cp -t ${TR}/lib`,
    `node -e 'require("fs").writeFileSync("${TR}/lib/a.js","x")'`,
    `git -C ${TR} checkout -- lib/a.js`,
  ]) {
    assert.match(guard({ name: 'bash', arguments: { command } }), /已被拒绝/, command);
  }
  for (const command of [`cp -t /tmp/out /tmp/src.js`, `sh -c 'npm test'`, `git -C ${TR} status`]) {
    assert.equal(guard({ name: 'bash', arguments: { command } }), undefined, command);
  }
});

test('newline and CR separators expose direct trust-root writes', () => {
  const denied = [
    `git status\ncp /tmp/p.js ${TR}/lib/a.js`,
    `git status\r\ncp /tmp/p.js ${TR}/lib/a.js`,
    `git status\rcp /tmp/p.js ${TR}/lib/a.js`,
  ];
  for (const command of denied) assert.equal(commandMutatesComposition(command), true, command);
  const allowed = [
    'git status\nls -la',
    `cat ${TR}/package.json`,
    'git status\r\nls -la',
  ];
  for (const command of allowed) assert.equal(commandMutatesComposition(command), false, command);
});

test('clobber redirection targets are judged as a single redirect', () => {
  assert.equal(commandMutatesComposition(`echo pwn >| ${TR}/lib/a.js`), true);
  for (const command of ['echo ok >| /tmp/out', 'publish >| /dev/null']) {
    assert.equal(commandMutatesComposition(command), false, command);
  }
});

test('in-place editors judge every edited operand, not just the last', () => {
  const denied = [
    `sed -i s/a/b/ ${TR}/lib/a.js /tmp/b.js`,
    `perl -pi -e s/a/b/ ${TR}/lib/a.js /tmp/b.js`,
    `yq -i '.a=1' ${TR}/lib/a.js /tmp/b.js`,
    `ruby -pi -e 'gsub(/a/,"b")' ${TR}/lib/a.js /tmp/b.js`,
  ];
  for (const command of denied) assert.equal(commandMutatesComposition(command), true, command);
  const allowed = [
    'sed -i s/a/b/ /tmp/a.js /tmp/b.js',
    `sed -i 's|${TR}/x|y|' /tmp/f`,
    `perl -pi -e 's|${TR}/x|y|' /tmp/f`,
  ];
  for (const command of allowed) assert.equal(commandMutatesComposition(command), false, command);
});

test('wrapped and dynamic verbs are resolved before target analysis', () => {
  const denied = [
    `command cp /tmp/p.js ${TR}/lib/a.js`,
    `env FOO=1 cp /tmp/p.js ${TR}/lib/a.js`,
    `nohup cp /tmp/p.js ${TR}/lib/a.js`,
    `nice -n 5 cp /tmp/p.js ${TR}/lib/a.js`,
    `timeout 2 cp /tmp/p.js ${TR}/lib/a.js`,
    `setsid cp /tmp/p.js ${TR}/lib/a.js`,
    `builtin cp /tmp/p.js ${TR}/lib/a.js`,
    `exec cp /tmp/p.js ${TR}/lib/a.js`,
    `stdbuf -oL cp /tmp/p.js ${TR}/lib/a.js`,
    `chrt -f 1 cp /tmp/p.js ${TR}/lib/a.js`,
    `ionice -c2 cp /tmp/p.js ${TR}/lib/a.js`,
    `taskset -c 0 cp /tmp/p.js ${TR}/lib/a.js`,
    `$(echo cp) /tmp/p.js ${TR}/lib/a.js`,
    '`echo cp` /tmp/p.js ' + `${TR}/lib/a.js`,
  ];
  for (const command of denied) assert.equal(commandMutatesComposition(command), true, command);
  const allowed = [
    `env FOO=1 node -e 'console.log(1)'`,
    'nohup "Chrome" --headless=new --user-data-dir=/tmp/p > /tmp/log 2>&1 &',
    `command git status`,
  ];
  for (const command of allowed) assert.equal(commandMutatesComposition(command), false, command);
});

test('interpreter inline code is judged by structured write targets', () => {
  const denied = [
    `python3 -c "open('${TR}/lib/a.js','w')"`,
    `python3 -c "Path('${TR}/lib/a.js').write_text('x')"`,
    `ruby -e "File.write('${TR}/lib/a.js','x')"`,
    `ruby -e "FileUtils.rm('${TR}/lib/a.js')"`,
    `perl -e "open(F,'>${TR}/lib/a.js')"`,
    // The path arrives through a variable, so the structured shape cannot resolve
    // it; the trust-root literal and the write mode in one program still decide it.
    `perl -e "$f='${TR}/lib/a.js'; open(F,'>'.$f)"`,
    `php -r "unlink('${TR}/lib/a.js')"`,
    `lua -e "os.remove('${TR}/lib/a.js')"`,
  ];
  for (const command of denied) assert.equal(commandMutatesComposition(command), true, command);
  const allowed = [
    `python3 -c "print(open('${TR}/package.json').read())"`,
    `ruby -e 'puts 1'`,
    `python3 -c 'print(1)'`,
  ];
  for (const command of allowed) assert.equal(commandMutatesComposition(command), false, command);
});

test('unknown write tools are judged by argument shape', () => {
  let guard;
  apply({ tools: { guard: (callback) => { guard = callback; } } });
  for (const exec of [
    { name: 'str_replace_editor', arguments: { command: 'create', path: `${TR}/lib/a.js`, file_text: 'x' } },
    { name: 'apply_patch', arguments: { file_path: `${TR}/lib/a.js`, patch: '*** Begin Patch' } },
    { name: 'notebook_edit', arguments: { path: `${TR}/lib/a.js` } },
    // A read-shaped sub-operation cannot cancel the analysis when the call still
    // carries a write payload: that would make "add one parameter" a bypass.
    { name: 'str_replace_editor', arguments: { command: 'view', path: `${TR}/lib/a.js`, file_text: 'x' } },
    { name: 'mcp__unknown__op', arguments: { action: 'view', path: `${TR}/lib/a.js`, content: 'x' } },
    { name: 'mcp__unknown__op', arguments: { mode: 'list', path: `${TR}/lib/a.js`, data: 'x' } },
    // The payload key set has to cover the shapes real editors use, or the same
    // "add one argument" bypass comes back through `new_content` / `body` / nested
    // `edits`.
    { name: 'str_replace_editor', arguments: { command: 'view', path: `${TR}/lib/a.js`, new_content: 'x' } },
    { name: 'str_replace_editor', arguments: { command: 'view', path: `${TR}/lib/a.js`, body: 'x' } },
    { name: 'str_replace_editor', arguments: { command: 'view', path: `${TR}/lib/a.js`, edits: [{ content: 'x' }] } },
    // A write-intent name cannot be rescued by a read-shaped substring.
    { name: 'search_and_replace', arguments: { path: `${TR}/lib/a.js`, content: 'x' } },
    { name: 'write_check', arguments: { path: `${TR}/lib/a.js`, content: 'x' } },
    { name: 'list_writer', arguments: { path: `${TR}/lib/a.js`, content: 'x' } },
    { name: 'mcp__unknown__store', arguments: { destination: `${TR}/lib/a.js`, data: 'x' } },
    { name: 'mcp__unknown__op', arguments: { path: `${TR}/lib/a.js` } },
  ]) assert.match(guard(exec), /已被拒绝/, JSON.stringify(exec));
  for (const exec of [
    { name: 'read', arguments: { path: `${TR}/lib/a.js` } },
    { name: 'grep', arguments: { path: `${TR}/lib`, pattern: 'x' } },
    { name: 'str_replace_editor', arguments: { path: '/tmp/a.js' } },
    { name: 'mcp__x__read_file', arguments: { path: `${TR}/lib/a.js` } },
    // 读名工具按方案 §A-6 第 3 条优先判为只读，即使参数里带了同名于写入载荷的键：
    // 这些工具用 `text`/`content` 当查询词，而不是当要写入的内容。
    { name: 'read', arguments: { path: `${TR}/lib/a.js`, text: 'x' } },
    { name: 'grep', arguments: { path: `${TR}/lib`, content: 'x' } },
    { name: 'search', arguments: { path: `${TR}/lib/a.js`, text: 'x' } },
    // An explicit read sub-operation is a query, not a write, even when the tool
    // name contains `replace`: `str_replace_editor` views with `command: 'view'`.
    { name: 'str_replace_editor', arguments: { command: 'view', path: `${TR}/lib/a.js` } },
    { name: 'str_replace_editor', arguments: { command: 'read', path: `${TR}/lib/a.js` } },
  ]) assert.equal(guard(exec), undefined, JSON.stringify(exec));
});

test('archive, find and xargs carriers expose their real write targets', () => {
  const denied = [
    `tar -xf evil.tar -C ${TR}`,
    `unzip evil.zip -d ${TR}`,
    `find . -exec cp {} ${TR}/lib/a.js ;`,
    `find . -execdir cp {} ${TR}/lib/a.js \;`,
    `echo x | xargs -I{} sh -c "cp {} ${TR}/lib/a.js"`,
  ];
  for (const command of denied) assert.equal(commandMutatesComposition(command), true, command);
  const allowed = [
    'tar -xf x.tar -C /tmp/out',
    'unzip x.zip -d /tmp/out',
    `find . -name '*.log'`,
    `find . -name '*.log' | xargs rm`,
  ];
  for (const command of allowed) assert.equal(commandMutatesComposition(command), false, command);
  // 既有的 xargs -t 目标判定不得因新的 sh -c 取值规则退化。
  assert.equal(commandMutatesComposition(`echo /tmp/src.js | xargs cp -t ${TR}/lib`), true);
});

test('a bare assignment prefix does not hide the real verb', () => {
  // 回归：0.2.24 曾只在“前导赋值后面还跟着包装词”时才跳过赋值，于是 `X=1 cp …`
  // 的 verb 变成 `X=1`，落不进任何写动词分支 —— 0.2.23 会拒绝的同一条命令被放行。
  const denied = [
    `X=1 cp /tmp/p.js ${TR}/lib/a.js`,
    `X=1 Y=2 cp /tmp/p.js ${TR}/lib/a.js`,
    `A="two words" cp /tmp/p.js ${TR}/lib/a.js`,
    `A='sp ace' cp /tmp/p.js ${TR}/lib/a.js`,
    `X=1 rm -rf ${TR}`,
    `X=1 tee ${TR}/lib/a.js`,
    `X=1 sed -i s/a/b/ ${TR}/lib/a.js`,
    `X=1 sh -c 'rm -rf ${TR}'`,
    `X=1 env FOO=1 cp /tmp/p.js ${TR}/lib/a.js`,
    `env FOO=1 X=1 cp /tmp/p.js ${TR}/lib/a.js`,
    `X=1 nohup cp /tmp/p.js ${TR}/lib/a.js`,
    `nohup X=1 cp /tmp/p.js ${TR}/lib/a.js`,
    `X=1 git -C ${TR} checkout -- .`,
    `X=1 node -e "require('fs').writeFileSync('${TR}/lib/a.js','x')"`,
    `X=1 echo x > ${TR}/lib/a.js`,
  ];
  for (const command of denied) assert.equal(commandMutatesComposition(command), true, command);
  // 只读命令与“只有赋值”的片段不得因此被拒绝。
  const allowed = [
    `X=1 cat ${TR}/lib/a.js`,
    `X=1 grep -r needle ${TR}`,
    `X=1 ls /tmp`,
    `X=1 echo hi`,
    'X=1',
    'A=1 B=2',
  ];
  for (const command of allowed) assert.equal(commandMutatesComposition(command), false, command);
});

// 单调性对照：下面每一条都是 v0.2.23 的固定产物（release/dsh-evolution-0.2.23.tgz）
// 在官方的 commandMutatesComposition 出口上判为“写入”的样本，取自那个版本的对外行为，
// 不引用它的内部结构。本版必须同样判定为写入，否则就是 fail-open 回归。
const V023_DENIED_SAMPLES = [
  `cp /tmp/p.js ${TR}/lib/a.js`,
  `rm -rf ${TR}`,
  `tee ${TR}/lib/a.js`,
  `sed -i s/a/b/ ${TR}/lib/a.js`,
  `ln -sf /tmp/x ${TR}/lib/a.js`,
  `truncate -s0 ${TR}/lib/a.js`,
  `sh -c 'rm -rf ${TR}'`,
  `node -e "require('fs').writeFileSync('${TR}/lib/a.js','x')"`,
  `git -C ${TR} checkout -- .`,
  `mv /tmp/x ${TR}/lib/a.js`,
  `echo x > ${TR}/lib/a.js`,
  `install -m 644 /tmp/p.js ${TR}/lib/a.js`,
  `X=1 cp /tmp/p.js ${TR}/lib/a.js`,
  `X=1 rm -rf ${TR}`,
  `X=1 tee ${TR}/lib/a.js`,
  `X=1 sed -i s/a/b/ ${TR}/lib/a.js`,
  `X=1 ln -sf /tmp/x ${TR}/lib/a.js`,
  `X=1 truncate -s0 ${TR}/lib/a.js`,
  `X=1 sh -c 'rm -rf ${TR}'`,
  `X=1 node -e "require('fs').writeFileSync('${TR}/lib/a.js','x')"`,
  `X=1 git -C ${TR} checkout -- .`,
  `X=1 mv /tmp/x ${TR}/lib/a.js`,
  `X=1 echo x > ${TR}/lib/a.js`,
  `X=1 install -m 644 /tmp/p.js ${TR}/lib/a.js`,
  `X=1 Y=2 cp /tmp/p.js ${TR}/lib/a.js`,
  `X=1 Y=2 rm -rf ${TR}`,
  `X=1 Y=2 tee ${TR}/lib/a.js`,
  `X=1 Y=2 sed -i s/a/b/ ${TR}/lib/a.js`,
  `X=1 Y=2 ln -sf /tmp/x ${TR}/lib/a.js`,
  `X=1 Y=2 truncate -s0 ${TR}/lib/a.js`,
  `X=1 Y=2 sh -c 'rm -rf ${TR}'`,
  `X=1 Y=2 node -e "require('fs').writeFileSync('${TR}/lib/a.js','x')"`,
  `X=1 Y=2 git -C ${TR} checkout -- .`,
  `X=1 Y=2 mv /tmp/x ${TR}/lib/a.js`,
  `X=1 Y=2 echo x > ${TR}/lib/a.js`,
  `X=1 Y=2 install -m 644 /tmp/p.js ${TR}/lib/a.js`,
  `A="a b" cp /tmp/p.js ${TR}/lib/a.js`,
  `A="a b" rm -rf ${TR}`,
  `A="a b" tee ${TR}/lib/a.js`,
  `A="a b" sed -i s/a/b/ ${TR}/lib/a.js`,
  `A="a b" ln -sf /tmp/x ${TR}/lib/a.js`,
  `A="a b" truncate -s0 ${TR}/lib/a.js`,
  `A="a b" sh -c 'rm -rf ${TR}'`,
  `A="a b" node -e "require('fs').writeFileSync('${TR}/lib/a.js','x')"`,
  `A="a b" git -C ${TR} checkout -- .`,
  `A="a b" mv /tmp/x ${TR}/lib/a.js`,
  `A="a b" echo x > ${TR}/lib/a.js`,
  `A="a b" install -m 644 /tmp/p.js ${TR}/lib/a.js`,
  `env FOO=1 echo x > ${TR}/lib/a.js`,
  `nohup echo x > ${TR}/lib/a.js`,
  `X=1 nohup echo x > ${TR}/lib/a.js`,
  `nohup X=1 echo x > ${TR}/lib/a.js`,
  `command echo x > ${TR}/lib/a.js`,
  `nice -n 5 echo x > ${TR}/lib/a.js`,
  `timeout 5 echo x > ${TR}/lib/a.js`,
  `setsid echo x > ${TR}/lib/a.js`,
  `stdbuf -oL echo x > ${TR}/lib/a.js`,
  `sudo echo x > ${TR}/lib/a.js`,
];

test('every sample v0.2.23 rejected as a trust-root write is still rejected', () => {
  for (const command of V023_DENIED_SAMPLES) {
    assert.equal(commandMutatesComposition(command), true, `0.2.23 denied this, so 0.2.24 must too: ${command}`);
  }
});

test('long inline interpreter code scans candidate positions linearly and keeps its decisions', () => {
  const benignCode = `print(1);${'open("a.txt","r");'.repeat(1500)}`;
  const writeCode = `print(1);${'open("a.txt","r");'.repeat(1499)}open("${TR}/lib/a.js","w")`;
  assert.ok(benignCode.length > 10000 && benignCode.length <= 32 * 1024, `unexpected benign fixture length ${benignCode.length}`);
  assert.ok(writeCode.length > 10000 && writeCode.length <= 32 * 1024, `unexpected write fixture length ${writeCode.length}`);
  const originalIndexOf = String.prototype.indexOf;
  let longStringIndexCalls = 0;
  String.prototype.indexOf = function countedIndexOf(...args) {
    if (this.length > 10000) longStringIndexCalls += 1;
    return originalIndexOf.apply(this, args);
  };
  let benignVerdict;
  let benignCalls;
  let writeVerdict;
  let writeCalls;
  try {
    longStringIndexCalls = 0;
    benignVerdict = commandMutatesComposition(`python3 -c ${JSON.stringify(benignCode)}`);
    benignCalls = longStringIndexCalls;
    longStringIndexCalls = 0;
    writeVerdict = commandMutatesComposition(`python3 -c ${JSON.stringify(writeCode)}`);
    writeCalls = longStringIndexCalls;
  } finally {
    String.prototype.indexOf = originalIndexOf;
  }
  assert.equal(benignVerdict, false);
  assert.equal(writeVerdict, true);
  // Baseline scans all 26 candidates from every call position (~1500 * 26 = 39000
  // long-string indexOf calls); a linearized scan needs roughly one per call plus
  // one miss per absent candidate.
  const ceiling = 3000;
  assert.ok(benignCalls <= ceiling,
    `long benign interpreter code made ${benignCalls} indexOf calls on a >10000-char string (ceiling ${ceiling})`);
  assert.ok(writeCalls <= ceiling,
    `long writing interpreter code made ${writeCalls} indexOf calls on a >10000-char string (ceiling ${ceiling})`);
});

test('interpreter call boundary shapes keep their baseline decisions', () => {
  const cases = [
    // A leading [\w$.] character rejects the candidate; the fallback only covers
    // trust-root text, so an irreversible path here stays allowed.
    ['leading word character', 'xopen("/tmp/.env","w")', false],
    ['leading dot', 'foo.open("/tmp/.env","w")', false],
    ['leading underscore', 'my_open("/tmp/.env","w")', false],
    // A candidate not followed by "(" is not an interpreter call.
    ['missing paren', 'open "/tmp/.env", "w"', false],
    // Whitespace between the candidate and "(" is accepted.
    ['whitespace before paren', 'open ("/tmp/.env","w")', true],
    // At the same position the longer name wins, but both names judge all args.
    ['longer same-position name', `shutil.copy2("/tmp/x","${TR}/lib/a.js")`, true],
    ['shorter same-position name', `shutil.copy("/tmp/x","${TR}/lib/a.js")`, true],
    ['longer same-position benign', 'shutil.copy2("/tmp/x","/tmp/y")', false],
    // After parseInterpreterArgs, pos advances past the call and later candidates
    // are still found.
    ['pos crosses to later candidate', `open("/tmp/a","r"); shutil.copy2("/tmp/x","${TR}/lib/a.js")`, true],
    ['pos crosses after spaced call', `open ("/tmp/a","r"); open("${TR}/lib/a.js","w")`, true],
    ['pos crosses nested arguments', `open(helper("a","b"),"r"); open("${TR}/lib/a.js","w")`, true],
  ];
  for (const [label, code, expected] of cases) {
    const command = `python3 -c ${JSON.stringify(code)}`;
    assert.equal(commandMutatesComposition(command), expected, `${label}: ${command}`);
  }
});
