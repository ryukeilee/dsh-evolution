# 性能热点优化（2026-12-31，SPEC）

- 文档状态：设计契约。本文件只定义实施边界、等价性与验收方式，不表示任何代码、测试、基准或验收已经实现或执行。
- 仓库基线：`HEAD` = `91f044973d09965ffdec5f1af9711c928f13428a`（`origin/main`，版本 `0.6.0`，分支 `t3/perf-hotspot-optimization`）。
- 目标读者：后续 test / builder / review / Lead。
- 证据边界：本 SPEC 编写时只做源码、测试与既有文档的只读静态复核（`file:line` 指向上述基线）；未运行任何测试、基准或宿主验收，未访问正式 `DSH_HOME`、`event-bridge.key`、密钥或用户数据。Lead research 中记录的 196/503 ms、48→83 ms、1000 归档约 18 ms 等数字只是定位线索，必须由本任务的 A/B 基准重新实测，不得抄作结论或验收证据。
- 已有覆盖（本轮不重复）：`docs/spec/perf-size-speed-20261230.md` 已处理 desktopRescan（`pendingRequests` state 读取）、`diagnoseSharing` 两处 Map、consumerStartup 回退索引、guardInterpreter 候选位置缓存；`docs/performance/diagnostics-archive-streaming-20261109.md` 已处理 `diagnoseArchives()` 对 dockyard JSONL 的 1 MiB 分块扫描；其余 `docs/performance/` 中归档、事件桥、领域存储等既有优化与基准也不在本轮重复范围内。

## 1. 背景与用户原话（最高依据）

用户原话：

> 「给 DSHELOOP 做个性能优化。提高 100 倍吧，我顺便看看现在的工作流好不好用。看看有没有什么小问题。」

已明确的约束：DSHELOOP = dsh evolution；基于 `ryukeilee/dsh-evolution` 最新 `origin/main` 完成一轮新的、以实测证据为准的性能优化；先核对 `docs/performance`、既有基准与本仓库已合并性能改动，避免重复；定位当前真实性能热点并落地可验证优化，推进测试、独立审核、PR 与合并。100 倍是用户期望量级；必须给出可复现基线与候选对比、测试负载、机器/Node 版本、样本数和真实倍数；若单轮无法达到 100×，交付已实测的最大收益并诚实报告差距、根因与下一步，不得夸大或硬编码。不得把未运行项目写成通过。验收要求：可复现前后基准与热点归因；相关回归测试及仓库全量测试/`pack:check` 通过；独立审核绑定最终 HEAD 且阻断清零（轮次遵守技能上限）；PR/合并交付或如实 blocked；`result_envelope` 写明基线/候选、命令、真实倍数、差距与流程问题。

Lead 已完成的 research（本 SPEC 已核对对应源码与测试位置，见 §2；所有耗时仍需重测）：

- 已装依赖：`node_modules` 与 `test/fixtures/include-compat/{1.1.0,1.2.0,1.3.0}` 已 `npm ci --ignore-scripts` 安装；本机 Node `v26.13.1` Linux x86_64（实际验收以运行记录为准）。
- 本轮聚焦 4 处尚未被既有优化覆盖的真实热点：`pendingRestartDetails()` 的 `restoredEligibility` 嵌套扫描、`diagnoseArchives()` 的整份归档 `.md` 读取、`capability-usage.js` 对同一发布源码的两次读取、`archive()` 终端归档保留清理块的每次全量 `access + stat`。
- 本次交接要求：只写/提交本 SPEC，不实现代码、不改测试/基准、不 push；实现与验证由后续角色按本文档执行。

## 2. 范围：四处热点（位置已按基线核对）

| ID | 位置（基线 `91f0449`） | 现状与根因 | 目标 |
| --- | --- | --- | --- |
| F1 | `lib/promoted-sharing.js:1893-1925`（`pendingRestartDetails`），调用方 `lib/diagnostics.js:5168`、`scripts/shared-plugins.mjs:204/526`（`withRestartGuidance`）、`pendingRestartProfiles`（:1927） | `restoredEligibility` 对每个 record 执行 `rows.some(...)` 并在内层再执行 `activationRows.some(row => row.id === record.id && row.status === 'disabled' && row.reason === 'operator-disabled')`，2 个 profile 下最坏 O(R×A)；稳态无 `operator-disabled` 行时每个 record 都扫完整 `activationRows`。Lead 预研 4000/8000 record 夹具约 196/503 ms | 每次调用内按 profile 从 `activationRows` 构建 `operator-disabled` id 的 `Set`，将 `restoredEligibility` 降为 O(R+A)；不跨调用缓存，输出 details 顺序、早停语义与全部边界不变 |
| F2 | `lib/diagnostics.js:3433-3462`（`diagnoseArchives`），关键行 `3450` 的 `fs.readFileSync(file, 'utf8')` 与 `3451` 的 `/^# Evolution experiment /m.test(text)` | 对归档目录中每个 `.md` 文件（实际过滤条件是 `name.endsWith('.md')` 并 `.sort()`，不只 `exp-*.md`）整份解码读入，再测试头部标记；归档累积后 doctor 每次读取全部归档正文，成本随总归档字节数增长 | 对普通文件改为有界分块读取，一旦确认存在 `^# Evolution experiment ` 行首匹配就停止，把成本降为 O(找到头部所需字节)；无头部的 malformed 文件仍读完；与旧实现逐字节/逐字段等价 |
| F3 | `lib/capability-usage.js:915-990`（`readSourceBounded`、`publishedToolMap`，第二次读取在 `:971`）；`lib/promoted-sharing.js:892-1002`（`digestFileInChunks`、`readPromotedPlugin`，`:940`） | `publishedToolMap()` 对每条记录先调用 `readPromotedPlugin()`（分块读取并 SHA-256 校验、返回 `sourceSha256` 但不返回源码），随后又 `readSourceBounded(plugin.modulePath, maxSourceBytes)` 第二次打开并读取同一源码；最多 `CAPABILITY_USAGE_LIMITS.maxRecords = 200` 条，每条最大 `maxSourceBytes = 1 MiB`。Lead 预研 200×70 KiB 夹具约 48→83 ms（重复读约 +35 ms/+72%） | `readPromotedPlugin()` 增加可选 opt-in 参数，在**同一次打开/读取/哈希**中返回源码字节；默认不保留/不返回源码字节，保持 review/canary 等调用方内存语义；`capability-usage` 用同一份字节产出 `sourceSha256` 与 `toolNames` |
| F4 | `lib/orchestrator.js:11360-11430`（`archive()` 末尾终端归档保留清理块），关键行 `11396-11430` | 每次调用 `archive()` 写完文件后都 readdir 全部 `exp-*.md`，对每个文件串行 `fsp.access(sidecar)`，再对全部文件 `Promise.all(stat)`，即使归档数未超过上限（`excess = 0`）也执行；到上限后每次写新文件 `count = maxEntries + 1` 仍全扫。Lead 预研 1000 归档单次保留扫描约 18 ms | 归档数 `<= maxEntries` 时直接跳过清理（无删除副作用）；`excess > 0` 时只对未被静态保护的文件并行 `stat` 并按 mtime 排序，按 mtime 顺序惰性检查静态保护与 `access(sidecar)`，只对真正要删的候选检查 sidecar；保留 sidecar 成对保护、retryable/journal/current file 保护与错误吞掉边界；不引入跨调用缓存/索引 |

补充事实（按基线源码核对，写入假设以免误用）：

- `EvolutionMemory.maxEntries` 的默认值是 `200`（`lib/orchestrator.js:1033`），`EvolutionOrchestrator` 通过 `config.memoryMaxEntries` 传入（`:7239`）；Lead 提到的 1000 归档规模可由配置/夹具显式设置，但 SPEC 不假设默认值为 1000，基准须在结果文档写清实际 `maxEntries` 配置。
- `diagnoseArchives()` 还会在同一函数内调用 `inspectArchiveIntegrity(...)` 检查 dockyard 归档索引/段完整性；本轮**不纳入**该整文件读取优化（风险较高，见 §4.2 取舍与 §5 后续方向）。

## 3. 不做

- 不改变持久化 schema、存储格式、事件/任务协议、12 个工具面、授权边界、八项晋升门禁、Cordis 信任根、canary/回滚/journal/lock/claim 协议、host-only 晋升或发布/分发内容。
- 不修改 `release/`、`release/manifest.json`、`release/SHA256SUMS`、`package.json#files`；不新增 npm 依赖；不手工伪造发布固定点。
- 不做无关重构；不改与本轮 4 处热点无关的模块、默认配置、重试/超时/冷却参数或工具注册。
- 本轮不实现 `canonicalProblemKey` 单次调用缓存、不实现 `inspectArchiveIntegrity` 流式化、不新增归档清理跨调用缓存/索引、不新增定时器/轮询/watcher/后台扫描/后台模型调用、不建第二套运行时/registry/planner。
- 不削弱或删除任何现有测试断言；新增回归优先放入既有对应测试文件，只有跨模块/独立 fixture 等明确理由才新增独立测试文件。性能基准脚本与实测文档不属于分发文件（不加入 `package.json#files`）。
- 不修改生产代码以加入测试专用钩子；基准夹具仅使用 `mkdtemp` 临时目录和合成数据，绝不读取/写入正式 `DSH_HOME`、正式经验库、`event-bridge.key`、用户数据或旧迁移目录。
- 不执行 `git push`、tag、GitHub Release、`npm run release:publish`、任何 npm 发布、`--repair`、正式 profile 写入；PR/合并与外部写入由 Lead 在获得授权后收口。
- 不把未运行的测试/基准/验收写成通过；不把 Lead 预研数字或上一轮性能文档数字当作本轮结果；不夸大 100×。

## 4. 方案与取舍

### 4.1 F1：`pendingRestartDetails()` 的 `restoredEligibility`

现状（基线 `lib/promoted-sharing.js:1893-1925`）：

- 先由 `disableEntries` 构建 `disabledByProfile: Map<profile, Set<pluginId>>`（跳过非对象条目，保留原始键值）；`isDisabled(id, profile)` 为 `disabledByProfile.get(profile)?.has(id) ?? false`。
- `revocationReadable = disableStatus === undefined || disableStatus === 'ok' || disableStatus === 'absent'`。
- 按 `SHARED_CONSUMER_PROFILES` 顺序遍历每个 profile；从 `consumerActivationRows(state)` 得到合法行（对象且 `id` 为非空字符串，过滤畸形行但保留重复行与顺序）；`activeRows` 为 `status === 'active'` 的子集。
- `eligible`、`mounted`、`mountedRevoked`、`restoredEligibility` 都是 `rows.some(...)` / `activeRows.some(...)`；`restoredEligibility` 的嵌套 `.some` 是当前 O(R×A) 来源。
- 输出顺序固定：每个 profile 依次可能 push `revoked-active-mount`、`eligibility-restored`、`index-stale`（两者可同时成立）；`pendingRestartProfiles()` 复用 `pendingRestartDetails()` 并保持去重顺序。

方案（单次调用内索引）：

- 在每个 profile 的 `revocationReadable` 为真时，从当次的 `activationRows` 构建 `operatorDisabled = new Set(activationRows.filter(row => row.status === 'disabled' && row.reason === 'operator-disabled').map(row => row.id))`（或等价单循环 add；不跨调用缓存）。
- `restoredEligibility = revocationReadable && rows.some(record => Array.isArray(record?.approvedProfiles) && record.approvedProfiles.includes(profile) && !isDisabled(record.id, profile) && operatorDisabled.has(record.id))`。
- 其余判定（`eligible`、`mounted`、`mountedRevoked`、`consumerNeedsRestart`、`byId` last-wins Map、push 顺序）保持原样，不改变 `disableEntries` 解析、`disableStatus` 判定或 `SHARED_CONSUMER_PROFILES` 顺序。
- 替代方案与取舍：
  - 仅对 `rows.some` 外层早停、把 `activationRows` 预索引为 `Map<id, rows>`：能减少重复扫描，但每个调用仍需额外映射/对象分配且保留 O(R×A) 最坏；选择 `Set` 更简单、无对象分配。
  - 缓存跨调用的 record/激活行索引：可能改变数据更新后的可见性并引入生命周期/失效问题，明确不做；每次调用从入参重新构建。
  - 不改 `eligible`（已是 O(R)）或 `mounted` 判定，避免无关行为变化。

等价性边界（必须测试）：

- 重复激活行：同一 id 同时有 active 行与 disabled/operator-disabled 行，只要存在一条满足条件的 disabled 行，旧 `.some` 返回 true，`Set.has` 也必须 true；重复行不得改变结果。
- 畸形行被 `consumerActivationRows` 过滤（`null`、非对象、缺失/非字符串/空字符串 `id`）不得进入 Set；原始 `row.status` / `row.reason` 的非字符串值按严格相等比较，不转换。
- `record.id` 非字符串/重复 id：`Set.has` 与 `row.id === record.id` 的严格相等语义一致；`approvedProfiles` 非数组仍被外层 `Array.isArray` 排除；`record` 为 `null`/非对象由 `record?.` 保护。
- `revocationReadable` 为 false 时不得产生 `eligibility-restored`（即使存在 operator-disabled 行）；`disableStatus` 缺省/`ok`/`absent` 与其它状态保持原判。
- `consumerStates` 缺失/非对象 profile 跳过；空 records / 空激活行；`index-stale` 与两个更强理由同时成立时的 details 顺序与数量完全一致。
- 调用方 `lib/diagnostics.js`、`scripts/shared-plugins.mjs`（`withRestartGuidance`）与 `pendingRestartProfiles` 输出不变；不改变任何 CLI/doctor 报告字段。

测试位置（既有文件）：`test/chain-gap-01-pending-restart-visibility.test.mjs`（主要回归）、`test/promoted-sharing.test.mjs`（`consumerActivationRows` 与相关边界）、`test/shared-plugins-cli.test.mjs`（CLI 投影与不可读状态）；如需要可补 `test/promoted-sharing-diagnostics.test.mjs`。不新建测试文件。

### 4.2 F2：`diagnoseArchives()` 归档 `.md` 头部有界分块读取

现状（基线 `lib/diagnostics.js:3433-3462`）：

- 当 `paths.archiveDir` 存在时，`listDirectory(paths.archiveDir)` 列目录；列目录失败时 `evidence.archives = null`、`evidence.listingError = listed.error`，并 push 对应 problem；否则 `files = listed.names.filter(name => name.endsWith('.md')).sort()`，`evidence.archives = files.length`。
- 对每个 `name`：`try { const text = fs.readFileSync(file, 'utf8'); if (!/^# Evolution experiment /m.test(text)) evidence.malformed.push(name); } catch (error) { evidence.unreadable.push({ name, error: String(error.message || error) }); }`。
- 之后根据 `unreadable`/`malformed` 数量 push problem；同一 check 还包含 dockyard 文件、`state.json`、JSONL 摘要与 `inspectArchiveIntegrity`，这些内容本轮除归档 `.md` 读取方式外均不动。

方案：

- 增加一个模块内的同步有界读取辅助函数（例如 `archiveHasExperimentHeader(file)` / `readArchiveHeaderMatch(file)`），保持 `diagnoseArchives()` 同步控制流与 try/catch 位置；不改变 `files` 过滤/排序、`evidence` 字段、problem 文案、`recoverable` 或报告顺序。
- 对 `paths.archiveDir` 下的每个 `.md`：
  - 先用 `fs.lstatSync`/`fs.statSync` 判定常规文件与大小上限（复用既有诊断 streaming 的 `MAX_WHOLE_FILE_TEXT_BYTES = buffer.constants.MAX_STRING_LENGTH` 语义）：非普通文件（目录、符号链接指向的目标形状、FIFO、设备等）或 `stat.size > MAX_WHOLE_FILE_TEXT_BYTES` 时，回退到原有 `fs.readFileSync(file, 'utf8')` + 原正则，确保目录/超大文件/奇怪文件形状的错误文本与旧实现逐字节一致；lstat/stat 自身失败同样走旧读取路径或抛出相同读取错误，由外层 catch 记录 `String(error.message || error)`。
  - 常规且大小不超过上限的文件：用 `fs.openSync`/`fs.readSync` 分块读取（块大小固定、有界，例如 64 KiB 或 1 MiB，复用仓库既有常量风格；不把整份文件一次读入内存），必要时配合流式 `TextDecoder('utf-8', { fatal: false, ignoreBOM: true })`（`{ stream: true }` 处理跨块多字节序列，最后 flush）解码；一旦确认文本中存在 `/^# Evolution experiment /m` 匹配即停止读取并在 `finally` 关闭 fd。
  - **正则语义等价**：JS `/m` 的 `^` 除字符串开头外，还匹配任一 LineTerminator（`\n` U+000A、`\r` U+000D、U+2028、U+2029）之后的位置；`\r\n` 中 `\r` 之后也是行首。由于模式是字面量 `# Evolution experiment `（无 `$`），匹配就是“在文本开头或四个行终止符之一后出现该 ASCII 字面量”。实现必须保留跨块匹配（保留至少“头部长度 + 1 个字符”的尾部重叠并区分真实文件开头，不得在块边界漏掉或伪造行首），且不得因为错误的 UTF-8 跨块解码改变结果。`TextDecoder` 必须 `ignoreBOM: true`（与 `fs.readFileSync(..., 'utf8')` 保留 BOM 为 U+FEFF 的行为一致；带 BOM 且无行终止符前缀的文件旧实现判 malformed，不能因默认剥 BOM 而误判为匹配）。
  - **完整读取情形**：无头部文件、头部在后续行、跨块头部、无效 UTF-8、空文件都必须得到与旧实现相同结果；malformed 文件仍读取到 EOF（保证读错误能被发现，不能被误判为成功匹配）。
  - **错误等价**：普通文件打开/读取失败（`ENOENT`、`EACCES`、`EISDIR` 等）必须由外层 catch 记录 `{ name, error: String(error.message || error) }`，错误 `code`/文本与旧 `fs.readFileSync(file, 'utf8')` 相同；目录等非普通文件走回退路径直接复用旧 `readFileSync`。不得把无法读取当作 malformed，也不得把 malformed 当作 unreadable。
  - 资源与规模边界：不引入跨调用缓存、mtime 记忆或后台任务；单文件读取块内存有界；早停后立即关闭 fd；正常文件读取的字节量只到确认头部为止（头部在首行的常见归档只读首块）。
- 替代方案与取舍：
  - 直接按字节用正则/字符串搜索 `# Evolution experiment ` 并检查前驱字节：需要自行处理 U+2028/U+2029 多字节、无效 UTF-8 替换、BOM 与 `/m` 在 `\r\n` 上的行首规则，容易与 `readFileSync` 解码语义分叉；不采用。
  - 保留 `readFileSync` 再用 `indexOf` 早停：仍会先整份读取/解码，成本不降；不采用。
  - 引入 `fs.createReadStream` 异步流：会改变 `diagnoseArchives()` 的控制流/错序与错误时序，收益无必要；采用同步分块保持最小 diff。
  - 同步改造 `inspectArchiveIntegrity`：涉及归档索引/段文件更复杂的完整性语义，风险高且不在本轮 4 个热点内；明确不做，写入后续方向。
- 测试位置（既有文件）：扩展 `test/diagnostics-archive-streaming.test.mjs`（其中已有 `state.archives` 检查对象的冻结 whole-file oracle 与逐字段 `deepEqual` 模式；为 experiment `.md` 增加冻结的旧读取器/旧正则对照，覆盖空文件、CRLF、CR、U+2028/U+2029、跨块头部、头部在后续行、无效 UTF-8、BOM、缺失/存在头部、目录/不可读文件错误文本、无头大文件与多文件排序）以及 `test/diagnostics.test.mjs`（现有 `damaged cold archives` 等回归）和 `test/diagnostics-performance.test.mjs`（若存在相关性能回归断言，保留且不削弱）。不得削弱既有 `inspectJsonLinesSummary`/JSONL 差分断言。

### 4.3 F3：单次读取发布源码（`readPromotedPlugin` opt-in 返回源码）

现状：

- `readPromotedPlugin(paths, { pluginName, moduleUrl, entry = SHARED_ENTRY, maxSourceBytes = Infinity })`（`lib/promoted-sharing.js:940-1002`）依次做：插件名形状检查、目录 lstat（拒绝符号链接/非目录）、entry 分段逐级 lstat（拒绝符号链接/缺失/类型错误）、`moduleStat.size > maxSourceBytes` 拒绝、manifest lstat、moduleUrl 精确匹配、路径 containment、`digestFileInChunks(modulePath, maxSourceBytes)` 流式 SHA-256、`readFileAtMost(manifestPath, PROMOTED_MANIFEST_MAX_BYTES)` + JSON.parse + manifest.name 校验；返回 `{ pluginDir, modulePath, manifestPath, sourceSha256, manifestSha256, moduleUrl }`，并明确不保留源码字节。
- `publishedToolMap(dataRoot, failures)`（`lib/capability-usage.js:940-995`）循环最多 200 条记录：先 `readPromotedPlugin(...)`，设置 `sourcePath`、`sourceSha256`（仅当 record 的 `sourceSha256` 合法且等于 `plugin.sourceSha256` 时保留，否则 `null`），然后 `readSourceBounded(plugin.modulePath, maxSourceBytes)` 第二次打开/读取同一源码并按 UTF-8 解码；失败都进入 catch，push `{ id, toolNames: [], sourcePath: null, sourceSha256: null }` 与 `failures.unreadableSources.push({ id, reason: error?.code ?? 'source-unreadable' })`。
- `readSourceBounded` 是 `lib/capability-usage.js` 内未导出的本地函数，当前只被 `publishedToolMap` 调用（基线核对 `grep` 仅此两处）。

方案（opt-in，不改变默认语义）：

- 给 `readPromotedPlugin` 增加可选参数（建议名 `includeSource = false`；实现者可取等价命名，但必须在文档与测试中一致）。默认 `false`/未传时：行为、返回值字段与内存语义完全不变，不产生源码 Buffer 字段（现有测试断言 `plugin.moduleBytes === undefined`、`plugin.manifestBytes === undefined`，默认返回对象也不要新增 `source` 字段）。
- `includeSource: true` 时：把 `digestFileInChunks` 扩展为可选的“边读边收集”模式，在**同一次 `fsp.open` + 分块读取**中同时更新 SHA-256 与累积源码字节；每块若需保留必须复制当前有效片段（不能保留会被下次 `read` 覆盖的可复用共享 buffer 的 subarray）；超过 `maxSourceBytes` 时仍抛出与现有哈希路径一致的 `'Shared plugin source exceeds its size bound'`（不返回部分源码）。返回对象新增 `source`（Buffer，精确等于本次读取的字节，长度等于实际读入字节数；默认不返回该字段）。
- 保持 `readPromotedPlugin` 的校验顺序、错误类型/错误消息、路径 containment、符号链接拒绝、manifest 有界读取与解析校验全部原样；`includeSource` 只影响源码收集，不得跳过或提前/延后任何校验，且 manifest 读取仍不保留 `manifestBytes`。
- `publishedToolMap` 改为调用 `readPromotedPlugin(..., { ..., includeSource: true })`，用返回的同一份 `plugin.source` 解码为 UTF-8 字符串（`plugin.source.toString('utf8')`，与旧 `readSourceBounded` 的 `buffer.subarray(0, total).toString('utf8')` 等价）后传给 `toolNamesFromSource()`；不再二次打开/读取同一文件。随后按原顺序生成 descriptors、`failures.uncountableRecords`、`toolToRecords`、`failures.ambiguousToolNames`。`sourceSha256` 绑定条件保持原样：record 中合法且等于 `plugin.sourceSha256` 才设为该字符串，否则 `null`（即使 digest 不匹配仍使用 `source` 提取 toolNames，descriptors 的 `sourceSha256` 为 `null`，与旧行为一致）。
- `readSourceBounded` 在迁移后删除（内部未导出，避免死代码）；如 review 认为保留更稳妥，只需确保无调用方且不进入导出/分发差异，但默认删除不影响 API。
- 替代方案与取舍：
  - 在 `capability-usage.js` 内自己读一次并重算 SHA-256/复制路径校验：会复制安全边界与 manifest 校验逻辑，产生两份协议，风险高；不采用。
  - 把 `readPromotedPlugin` 改成总是返回源码：会让 review/doctor/canary 等所有调用方保留大 Buffer，违反现有内存设计并破坏既有测试语义；不采用，故必须 opt-in。
  - 使用单独新导出函数 `readPromotedPluginWithSource`：新增公共 API/导出面且仍可能复制逻辑；opt-in 参数最小化变更。
- 等价性边界与测试（既有文件）：
  - `test/promoted-sharing.test.mjs` 现有“hashed in bounded chunks and never retained as one buffer”（`:202`）必须继续通过：默认调用不触发整文件 `fs.readFile` 读取源码/manifest，不返回整份源码字段；新增用例断言 `includeSource: true` 返回的 `source` 与磁盘字节完全相等（跨 1 MiB 块边界、含多字节/无效 UTF-8 字节）、摘要与默认一致、超过 `maxSourceBytes` 时与旧同错误、符号链接/路径穿越/manifest 过大等错误优先级与默认一致。
  - `test/capability-usage-scan.test.mjs`：现有不可读源码、无工具记录、重名歧义、sourceSha256 不匹配、repair/评估保持等用例全保留；补充记录（含 digest 不匹配、不可读/超限、200 条记录）的 production `summarizeCapabilityUsage` 输出与基线/候选差分或固定期望一致，验证每条记录只打开/读取一次源码（可对 `fs.promises.open`/`fsp.open` 做测试内计数包装，但不得加生产钩子）、失败原因仍为 `error?.code ?? 'source-unreadable'`、descriptors 顺序与字段一致。
  - 文件变化竞态说明：旧实现两次打开之间文件变化可能出现“哈希来自旧字节、工具名来自新字节”；新实现将两者绑定到同一份字节（对稳定文件完全等价，对竞态更一致）。这是可接受的收紧，在结果文档边界中注明；不得因此改变 `sourceSha256` 与 record 的匹配规则。

### 4.4 F4：`archive()` 终端归档保留清理按需探测

现状（基线 `lib/orchestrator.js:11360-11430`）：

- `archive()` 写完后 readdir `archiveDir`（`withFileTypes: true`），过滤 `entry.isFile() && /^exp-.*\.md$/.test(entry.name)`，得到 `archives` 路径数组。
- 构建 `protectedFiles: Set<绝对路径>`：遍历 `this.experiments`（`archivePath`、`failureEvidencePath`，以及 `ARCHIVE_RETAIN_STATES` 中的 record 用 `protectExperiment(record.id)`，不安全的 id 抛错）、读取 `promotionStateDir` 的 `journal.json` / `rollback-intent.json`（ENOENT 跳过，其它错误抛；JSON 解析失败抛；有 `experimentId` 则 protect）、加入本次刚写的 `file`。
- 对**所有** `archives` 串行 `fsp.access(sidecar)`（`sidecarFor(archive)` 为 `.md` 换 `.failure.json`）；非 `ENOENT` 错误抛出；`sidecars` 记录存在的 sidecar；若 archive 有 sidecar 或 sidecar 路径在 `protectedFiles`，则 archive 加入 `protectedFiles`；若 archive 被保护，则其 sidecar 也加入 `protectedFiles`。
- 对**所有** `archives` 并行 `fsp.stat` 取 `mtimeMs`，计算 `excess = Math.max(0, ranked.length - this.memory.maxEntries)`，按 mtime 升序排序，循环到 `removed >= excess` 或耗尽：跳过受保护 archive，否则 `fsp.rm(archive, { force: true })`，`removed++`，若 `sidecars` 有该 archive 且其 sidecar 未被保护则 rm sidecar（防御分支）。
- 整个块包在 `try { ... } catch {}` 中：任何错误被吞掉，保留未删文件；`archive()` 仍返回 `file`。注意 `sidecar` 与 archive 成对保留，即使超出上限也不能把受保护 archive 删掉后又留下其 sidecar。

方案（不引入缓存/索引，不改变布局与阈值）：

- 保留外层 `try/catch`、readdir 过滤与 protectedFiles 构建逻辑（a/b/c/d）原样。
- **早返回**：在构建完 `archives` 后（或紧邻 readdir 之后），若 `archives.length <= this.memory.maxEntries`，直接跳过整个清理块返回 `file`（此时旧实现的 `excess` 必为 0、删除循环不会执行；清理块的任何 throw 本来就被吞掉，无外部副作用）。为避免遗漏旧语义，仍保留外侧 catch 包裹。
- **超过上限时**：
  - 构建完静态 `protectedFiles`（记录路径、retryable record 的 archive+sidecar、live journal/rollback-intent 的 archive+sidecar、本次写入文件）。不再预先为所有 archives 执行 `access(sidecar)`，也不再预先为所有 archives `stat`。
  - 先计算 `excess = Math.max(0, archives.length - this.memory.maxEntries)`（与旧 `ranked.length` 在成功 stat 下相同；若值为 0 早返回）。
  - 计算候选集：`archives` 中路径 `path.resolve(archive)` 不在静态 `protectedFiles` 中的文件；只对这些候选并行 `fsp.stat(archive)` 取 `mtimeMs`（保持 `Promise.all` 并行；若任一候选 stat 抛错，外层 catch 吞掉并中止本轮全部删除，与旧实现“stat 失败不删除任何文件”一致）。按 `mtimeMs` 升序排序（保持旧比较 `left.mtime - right.mtime`）。
  - 按排序后的候选顺序惰性处理，直到 `removed >= excess` 或候选耗尽：
    1. 若 `path.resolve(archive)` 已在保护集（可能被前面的 sidecar 发现加入），跳过。
    2. 惰性检查 sidecar：`try { await fsp.access(sidecar); } catch (error) { if (error?.code === 'ENOENT') { /* 无 sidecar */ } else throw error; }`。非 `ENOENT` 错误仍抛出由外层 catch 吞掉并中止（与旧实现一致）。
    3. 若 sidecar 存在，或 `protectedFiles.has(path.resolve(sidecar))`：将 `path.resolve(archive)` 与 `path.resolve(sidecar)` 都加入 `protectedFiles`，跳过该 archive（不增加 removed，继续找下一个候选，保留旧语义：受保护条目不能把树永久钉在上限之上，必须继续删到 `excess` 或耗尽）。
    4. 否则删除 `await fsp.rm(archive, { force: true })`，`removed += 1`。因为存在 sidecar 的 archive 会在步骤 3 被保护，能走到删除的 archive 在本次检查时没有 sidecar；保留旧防御性“若 sidecar 在 sidecars 映射且未受保护则删 sidecar”的分支不再需要（若担心并发创建 sidecar，旧实现同样不会在 `access` 之后重新发现它，行为边界一致）。
  - 不跨调用保留 `protectedFiles`、`sidecars` 或 stat 结果；不改变 `maxEntries` 计算、sidecar 命名、目录布局或 `pruneTerminalExperiments()`。
- 错误语义边界（须明确写入结果文档与审查）：
  - 外层 catch 仍吞掉所有异常并保证 `archive()` 返回 `file`；任何候选 stat/access/rm 失败都会中止后续删除（已删除的先前条目保持已删除，与旧循环中途失败一致）。
  - 由于不再探测静态受保护文件、也不再探测“已删够 excess 之后”的后续候选，旧实现中这些未探测路径上的 `access`/`stat` 非 `ENOENT` 错误可能中止整轮删除，而新实现不会观察到它们；这是“只检查真正候选”的必然边界，减少了无谓 I/O，仍不回滚已完成的删除。测试须覆盖常规与受保护/错误路径（至少覆盖 readdir 失败、journal 不可读/损坏、非法 experimentId 导致整轮不删、候选删除顺序与 sidecar 成对保护），并在 SPEC/结果文档中声明该窄化边界，review 确认可接受。
- 替代方案与取舍：
  - 只在内存中缓存目录/保护集合跨 `archive()` 调用：会与外部写入、其他进程和并发归档产生失效问题，明确不做。
  - 保留先扫描所有 sidecar 再删除：仍然 O(A) 次串行 access，是主要成本，不采用。
  - 先按 mtime 排序再对未受保护候选逐一 stat 后懒删（不预先并行 stat）：可进一步跳过不需检查的候选，但会改变 mtime 排序所需的完整候选视图且串行 stat 更慢；选择“候选并行 stat + 惰性 sidecar/保护检查”符合 Lead 方向并保留排序正确性。
- 测试位置（既有文件）：`test/orchestrator-durability-promotion-transaction.test.mjs`（S6 及周围保留语义回归必须保持通过并补充早返回/超过上限/侧车保护/两次调用无残留缓存断言）；`test/retention-archive-deletion.test.mjs`、`test/quality-consolidation-boundaries.test.mjs`、`test/failure-memory-integrity.test.mjs` 中涉及 `archive()`/`maxEntries`/保留的用例全部保留，不削弱；可补 S6 风格新用例到上述既有文件。

### 4.5 可复现 A/B 基准

新增 `scripts/benchmarks/perf-hotspot-optimization-20261231.mjs`（不加入 `package.json#files`，非分发文件），复用 `scripts/benchmarks/perf-size-speed-20261230.mjs` 的**框架与运行纪律**（可按本任务调整 workload/参数，不复制既有 workload）：

- 命令形态：`build --fixture <不存在或空目录>` 构建全部合成夹具并写 `fixture-manifest.json`；`run --baseline <tree> --candidate <tree> --fixture <dir> --rounds N --samples M --warmup W --workloads a,b,c --out <json>`。
- 运行纪律（必须做到）：
  - 每个（round × side）启动**独立子进程**，参数包含 `--max-old-space-size=4096`（可加 `--expose-gc`），通过 `NODE_OPTIONS` 继承同一限制；记录 `process.cpuUsage()`（user+system 为主）、墙钟、heap/RSS 辅助指标和每样本原始值。
  - 每轮交替顺序：round 0 为 baseline → candidate，round 1 为 candidate → baseline，round 2 为 baseline → candidate（依此类推）；同一树/夹具/Node/机器环境；候选与基线通过 `git archive <commit>` 解出到独立临时目录，并 `ln -s "$PWD/node_modules" "$TREE/node_modules"` 共享同一份已安装依赖（不要复制或重新 `npm ci`，不读取正式数据）。
  - 每个工作负载返回确定性结果并提供 SHA-256 指纹；任一侧/任一轮指纹不一致立即把原始输出写入 JSON 并以非零退出（fail-closed）；所有指纹一致才输出通过结论。
  - 不允许在工作负载内部硬编码耗时或跳过生产函数；调用生产导出/真实入口，不复制实现。
  - 原始 JSON 输出到 `docs/performance/perf-hotspot-optimization-20261231.json`（注意仓库 `.gitignore` 忽略 `docs/performance/*.json`，不要修改 `.gitignore`；可同时输出/提交 `docs/performance/perf-hotspot-optimization-20261231.samples.jsonl`——把每 workload/round/side/sample 原始记录逐行保存，供审计复现）。
  - A/A 噪声对照：用同一脚本、同一夹具与参数跑一次 `--baseline <BASE> --candidate <BASE> --out docs/performance/perf-hotspot-optimization-20261231-aa.json`（或等价的同树双跑），记录每负载配对差与噪声边界；若某负载收益落在此噪声内，结果文档必须如实标注“不可测/噪声内”，不得宣称加速。
- 建议工作负载（名称可按实现调整，但必须在结果文档写出实际命令与名字；至少覆盖以下 4 类真实入口）：
  1. `pendingRestart`：加载基线/候选 `lib/promoted-sharing.js` 的导出 `pendingRestartDetails`（及可选 `pendingRestartProfiles`），夹具含 2 个 profile（`acp`/`web`）、4000 条（或按需校准）`records` 与每个 profile 同等量级的 `consumerStates` 激活行，主体是 active/pending-restart 且无 operator-disabled 以触发旧实现 O(R×A) 最坏路径；同时包含少量 disabled/operator-disabled、畸形行、重复行、`disableEntries` 与 `disableStatus` 组合。指纹覆盖 details 数组与 profiles 顺序的确定性 JSON。预热/采样期间输入不可变，可直接重复调用。
  2. `archiveRetention`（以及可选 `archiveRetentionBelowCap`）：加载 `lib/orchestrator.js` 的 `EvolutionOrchestrator`（复用 S6 的最小 context/config：`startupDrift: false`、`memoryMaxEntries` 显式设为 1000（或文档写明值）、`eventBridge: { emit(){} }`），夹具在临时 archive 目录生成 1000 个（或文档写明规模）`exp-*.md` 及固定 mtimes、其中包含 retryable/journal/sidecar/live record 保护样本；工作负载在测量区域外为每个 sample 从夹具副本重置目录，然后计时调用一次 `archive(freshRecord, 'trial-failed')`，其中 freshRecord 使用 S6 同形状且每次 sample 唯一 id；指纹为调用后剩余 `exp-*.md`/`.failure.json` 名称排序列表与返回路径规范化值。`archiveRetentionBelowCap` 使用小于 `maxEntries` 的归档数（如 200 ≤ 1000）验证早返回分支。
  3. `diagnoseArchiveHeaders`：调用生产 `collectDiagnostics({ dshHome: fixtureHome, home: true, probe: { skipComposition: true } })`（与既有 `sharingDiagnostics` workload 类似），隔离 fixture 的 `archiveDir` 含大量（如 400×256 KiB，规模写进文档）首行带 `# Evolution experiment` 头部的 `.md` 文件与少量 malformed/无头部样本；编译/加载基线/候选 `lib/diagnostics.js`；指纹覆盖 `state.archives` 检查的确定性内容（`archives`/`malformed`/`unreadable`/summary 等；不依赖 host 发现的机器相关字段）。若固定开销占比过大，应加大归档总字节或同时报告 `state.archives` 相关差值，并在文档说明不可完全隔离其他诊断检查。
  4. `capabilityUsageSources`：调用生产 `summarizeCapabilityUsage({ dataRoot: fixtureDataRoot, sessionsRoot: fixtureSessionsRoot, assessments: {}, now: fixedTime, metadata: null })`，夹具含 200 条（`CAPABILITY_USAGE_LIMITS.maxRecords`）合法发布记录，每条源码约 70 KiB（含跨块内容、`ctx.tools.register` 定义与一个 digest 不匹配/不可读的边界样本，按需控制边界样本数以免扭曲主测量），sessions 目录为空或有确定性轻量 session；指纹覆盖输出投影/描述符/失败列表的确定性部分（路径规范化为相对路径，时间固定）。
- 夹具与安全：全部夹具在 `mkdtemp` 临时目录生成，清理时只删除自身创建的临时目录；不触碰正式 `DSH_HOME`、正式数据根、`event-bridge.key`、用户数据。不依赖新 npm 依赖。

### 4.6 实测结果文档

新增 `docs/performance/perf-hotspot-optimization-20261231.md`，必须包含且不得编造：

- 基线 commit 全 SHA（`91f044973d09965ffdec5f1af9711c928f13428a`）、候选代码 commit 全 SHA（若后续 docs commit 与候选不同，分别写明代码候选 SHA 与最终 HEAD/文档提交关系）。
- 运行环境：Node 版本、平台/架构、OS release、CPU 型号/核数、内存、实际机器（不得写未采集信息）；本机 Node `v26.13.1` Linux x86_64 仅在确实运行时记录。
- 复现命令：完整可复制命令（`git archive` 基线/候选、`ln -s node_modules`、`build --fixture`、`run` 参数、A/A 命令）与原始数据路径（JSON 与可选 `.samples.jsonl`）。
- 每个工作负载：夹具规模（记录数、文件数、字节数、profile 数、`maxEntries` 配置值等）、3 轮交替顺序、每轮每侧 5 次（或文档写明实际 samples/warmup）样本的原始值/中位数/配对差、全体中位数、真实倍数（给出计算公式，例如 `baseline CPU median / candidate CPU median` 与 wall 结果），以及全部轮次/侧/样本指纹一致性。
- A/A 噪声对照结果与噪声边界；说明哪些收益可测、哪些落在噪声内。
- 与 100× 目标的差距：对每个热点给出真实倍数与 100× 差距；明确说明 4 处热点是局部成本消除，整条工作流/doctor 仍有不可由本轮消除的固定成本（如逐记录 `readPromotedPlugin` 摘要校验、宿主诊断、归档 JSONL/`inspectArchiveIntegrity` 等），不得把单点倍数外推为整条工作流 100×；若单点实测达到/未达到 100× 均如实写明；下一轮可考虑方向（例如 `canonicalProblemKey` 单次调用缓存、`inspectArchiveIntegrity` 流式化、其他经证据确认的热点）只作为建议、不声称已实现。
- 边界与不主张项：合成夹具、单机/热页缓存/临时文件系统、Node/OS 特定结果；F2 仅对 `.md` 头部检查做流式，不改变 dockyard JSONL 既有流式语义与 `inspectArchiveIntegrity`；F3 只对 opt-in 调用方返回源码、默认内存语义不变，文件竞态语义收紧已在 §4.3 说明；F4 的错误探测面窄化边界；不主张分发体积或内存下降（除非单独测量并有数据）；Lead 预研数字与正式实测数字分开列出，不混用。
- 隐私：文档/原始数据仅含合成标识与临时目录相对路径，不含正式 `DSH_HOME`、用户路径、凭据或会话正文。

## 5. 假设、依赖与风险

### 假设

- 4 处位置在基线确实存在且是本轮可等价消除的热点；不需 schema/协议/工具面/公共 API 破坏性变更或新依赖。
- F1 的 `activationRows` 在一次调用内不被并发修改；Set 的严格相等与 `.some` 等价（重复、畸形、早停边界见 §4.1）。
- F2 的分块解码能按 §4.2 保持 `/m` 对四种 LineTerminator、跨块、BOM、无效 UTF-8、非普通文件回退与错误文本的等价；普通 `.md` 文件大小不超过 `MAX_STRING_LENGTH` 时新路径可完整复现旧 `readFileSync('utf8')` 解码结果。
- F3 的一次读取可将 SHA-256 与源码字节绑定在同一份字节上；稳定文件下与旧两次读取结果一致，源超过上限或损坏时的错误分类保持 `source-unreadable`；默认调用方不保留源码字节的既有测试语义保持。
- F4 中清理块的异常都已由外层 catch 吞掉且无外部副作用，因此 `archives.length <= maxEntries` 早返回与旧行为可观察结果一致；超过上限时按 mtime 顺序惰性保护/删除与旧的保护集合语义在正常文件与错误边界上等价（窄化边界已声明）。
- 基准环境可稳定重复运行；若某工作负载受噪声/缓存影响无法分离，结果文档如实标注，不强行宣称收益。

### 依赖

- 需已有依赖与 Include 兼容夹具（Lead 已安装；若环境缺失按 AGENTS 执行 `npm ci --ignore-scripts` 及三套 `test/fixtures/include-compat/{1.1.0,1.2.0,1.3.0}` 安装）。
- 基准需要基线 commit `91f0449...` 在本地 git 对象中，候选修复必须先本地提交并取得完整 SHA；两侧共享 `node_modules`。
- 4 项修复彼此代码独立，可在一个候选提交内完成；候选提交应先于最终实测与结果文档定稿；最终全量测试/`pack:check` 必须在分发改动已提交后运行（`test/release-pin.test.mjs` 在未提交工作树会按预期失败）。
- 无新增 npm 依赖、无宿主版本范围变更、不依赖真实宿主安装或 release 制品。

### 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| F1 Set 构建遗漏重复/畸形/非字符串 id 行，或改变 details 顺序 | 严格只从 `consumerActivationRows(state)` 结果建 Set，保持 `revocationReadable` 门禁与原 push 顺序；补重复/畸形/禁用组合回归与 CLI/doctor 差分 |
| F2 分块解码在 CRLF/CR/U+2028/U+2029、跨块、BOM、无效 UTF-8、空文件上与 `/m` 正则分叉；目录/不可读错误文本变化 | 使用流式解码并保留行首/重叠上下文、`ignoreBOM: true`；非普通/超大文件回退旧 `readFileSync`；冻结旧读取器 oracle 逐字段 `deepEqual` 并覆盖错误文本 |
| F3 默认调用方意外保留源码内存、或校验顺序/错误文本变化、或 sourceSha256 绑定变化 | opt-in 参数默认 false；默认返回值字段保持原样；哈希与收集在同一读取循环且复制块；保留全部校验顺序与错误；补默认“不整读源码”断言与 opt-in 字节/摘要/上限用例及 usage 扫描差分 |
| F4 早返回误删/漏保护、sidecar 与 archive 不成对、retryable/journal/current file 被删、超过上限被受保护项钉住 | 保留 readdir/保护集合构建与 S6 全部断言；早返回仅在 `archives.length <= maxEntries`；惰性检查同时检查 sidecar 存在与静态保护 sidecar；受保护候选跳过并继续直到 `removed >= excess` 或耗尽；两轮调用无持久缓存；错误路径测试与文档声明窄化边界 |
| 基准数字受噪声、热缓存、夹具偏差影响，或与旧数字混淆 | 独立子进程 + 堆上限 + 3 轮交替 + 原始 JSON/.samples.jsonl + 指纹 fail-closed + A/A 噪声对照；与 Lead 预研/旧文档数字分开；不可测收益如实写噪声内 |
| 基准工作负载使用共享可变 fixture 造成两侧状态漂移或指纹不一致 | 每个 worker/sample 在计时区域外从固定夹具重置状态或复制到独立临时目录；输出结果排序/规范化后计算指纹；任一侧指纹不同即非零失败 |
| 误改分发文件/发布固定点，或未提交树跑 `pack:check` 误判 | 按 AGENTS 顺序：聚焦测试 → 提交候选（记录 SHA）→ 基准/文档 → 提交后的全量测试与 `npm run pack:check`；不手工编辑 `release/`、不执行发布外部写入 |
| 独立审核发现等价性/证据缺口 | 审核绑定最终 HEAD；修复后重新提交并重跑受影响基准/测试/全量检查；轮次遵守技能上限；未通过项如实报告 blocked |

## 6. 工作清单与阶段（建议 M1 / M2，可合并为一个里程碑按顺序执行）

### M0 启动与基线确认（只读/准备）

- 确认工作树在基线 `91f044973d09965ffdec5f1af9711c928f13428a` 且干净；确认依赖与 Include fixtures 可用；核对 `docs/performance` 既有覆盖避免重复（见文首）。
- 记录基线 commit 全 SHA、Node/平台/机器信息；不读取正式用户数据。

### M1 实现 + 回归测试 + 基准脚本（本地候选提交）

- 先按既有测试文件补充/锁定回归与差分测试（§4.1-§4.4），只增加不削弱；为 F3 新增 opt-in 接口测试。测试可在基线先运行以确认语义/复现，再实现改动。
- 实现 4 处最小改动：`lib/promoted-sharing.js`（F1 + F3 的 opt-in reader）、`lib/diagnostics.js`（F2）、`lib/capability-usage.js`（F3 调用端，删除未用 `readSourceBounded`）、`lib/orchestrator.js`（F4）；同步更新相关注释，注释只写代码实际做的事。
- 新增 `scripts/benchmarks/perf-hotspot-optimization-20261231.mjs`（§4.5）。
- 运行聚焦测试（见 §7.1）；通过后**先本地提交**候选代码 + 测试 + 基准脚本，取得完整候选 SHA，工作树干净。候选提交不得包含 `release/`、`package.json#files` 改动。
- 若实现/测试与 SPEC 语义边界冲突，停下记录并如实上报，不擅自放宽约束。

### M2 基准、实测文档与最终验证/审核

- 按 §7.2 用 `git archive` 物化基线与候选树、复用 `node_modules`，构建临时夹具并运行 3 轮交替 A/B 基准与 A/A 噪声对照；校验退出码 0、全部指纹一致；保存原始 JSON 与 `.samples.jsonl`。
- 写 `docs/performance/perf-hotspot-optimization-20261231.md`（§4.6），从原始数据计算真实倍数与差距；若结果导致代码/测试调整，重新提交候选并重跑受影响基准，更新 SHA 与全部数字，不得复用旧数据。
- 提交非分发文档/基准数据（若与候选分开提交，记录候选代码 SHA 与 HEAD 关系）；在**已提交**工作树运行全量测试（§7.3）与 `npm run pack:check`；实际执行后才写通过结论。
- 独立审核绑定最终 HEAD，检查等价性、边界、无未授权变更/无测试削弱/无硬编码基准/证据真实性；阻断项修复后重跑必要检查。PR/合并、外部写入与最终 `result_envelope` 由 Lead 按授权收口；若流程被阻塞如实报告 blocked 与剩余风险。

预期改动文件集合：`lib/promoted-sharing.js`、`lib/diagnostics.js`、`lib/capability-usage.js`、`lib/orchestrator.js`；既有测试文件（`test/chain-gap-01-pending-restart-visibility.test.mjs`、`test/promoted-sharing.test.mjs`、`test/shared-plugins-cli.test.mjs`、`test/promoted-sharing-diagnostics.test.mjs`、`test/diagnostics-archive-streaming.test.mjs`、`test/diagnostics.test.mjs`、`test/diagnostics-performance.test.mjs`、`test/capability-usage-scan.test.mjs`、`test/orchestrator-durability-promotion-transaction.test.mjs`、`test/retention-archive-deletion.test.mjs`、`test/quality-consolidation-boundaries.test.mjs`、`test/failure-memory-integrity.test.mjs` 等，按实际需要最小选择）；新增 `scripts/benchmarks/perf-hotspot-optimization-20261231.mjs`、`docs/performance/perf-hotspot-optimization-20261231.md`（及原始 `.samples.jsonl`/JSON，JSON 被忽略时可只保留 `.samples.jsonl` 并在文档记录原始 JSON 命令）；外加本 SPEC。不得改 `package.json#files`、`release/` 或无关文件。

## 7. 验收与验证命令

以下命令默认在仓库根执行；夹具路径统一用 `mktemp -d` 临时目录，禁止指向正式 `DSH_HOME`、`~/.dsh` 或用户数据。所有“通过”结论必须来自本次实际执行。

### 7.1 聚焦测试（修改分发文件后、提交前先跑）

```sh
node --max-old-space-size=4096 --test \
  test/chain-gap-01-pending-restart-visibility.test.mjs \
  test/promoted-sharing.test.mjs \
  test/promoted-sharing-diagnostics.test.mjs \
  test/shared-plugins-cli.test.mjs \
  test/diagnostics-archive-streaming.test.mjs \
  test/diagnostics.test.mjs \
  test/diagnostics-performance.test.mjs \
  test/capability-usage-scan.test.mjs \
  test/orchestrator-durability-promotion-transaction.test.mjs \
  test/retention-archive-deletion.test.mjs \
  test/quality-consolidation-boundaries.test.mjs \
  test/failure-memory-integrity.test.mjs
```

（可按实际修改的测试文件增删，但上述相关回归必须覆盖；单文件也可用 `node --max-old-space-size=4096 --test <file>`。）

### 7.2 A/B 基准与 A/A 噪声（候选提交后）

```sh
BASE=$(mktemp -d)
git archive 91f044973d09965ffdec5f1af9711c928f13428a | tar -x -C "$BASE"
ln -s "$PWD/node_modules" "$BASE/node_modules"

CAND=$(mktemp -d)
git archive <candidate-sha> | tar -x -C "$CAND"
ln -s "$PWD/node_modules" "$CAND/node_modules"

FIXTURE=$(mktemp -d)/fixture
node scripts/benchmarks/perf-hotspot-optimization-20261231.mjs build --fixture "$FIXTURE"

NODE_OPTIONS=--max-old-space-size=4096 node --expose-gc \
  scripts/benchmarks/perf-hotspot-optimization-20261231.mjs run \
  --baseline "$BASE" --candidate "$CAND" --fixture "$FIXTURE" \
  --rounds 3 --samples 5 --warmup 2 \
  --workloads pendingRestart,archiveRetention,diagnoseArchiveHeaders,capabilityUsageSources \
  --out docs/performance/perf-hotspot-optimization-20261231.json

# A/A 噪声对照（同一侧同树双跑；与 A/B 同参数）
NODE_OPTIONS=--max-old-space-size=4096 node --expose-gc \
  scripts/benchmarks/perf-hotspot-optimization-20261231.mjs run \
  --baseline "$BASE" --candidate "$BASE" --fixture "$FIXTURE" \
  --rounds 3 --samples 5 --warmup 2 \
  --workloads pendingRestart,archiveRetention,diagnoseArchiveHeaders,capabilityUsageSources \
  --out docs/performance/perf-hotspot-optimization-20261231-aa.json
```

（如脚本增加可选 `archiveRetentionBelowCap` 工作负载或调整参数名，以脚本实际命令为准并在实测文档原样记录；不得删减必须覆盖的 4 类负载。若 `.json` 被 `.gitignore` 忽略，按 §4.5/§4.6 保存可审计的 `.samples.jsonl` 并把原始样本/命令写入实测文档。）

判定要求：脚本退出码 0；所有轮次/侧/样本指纹一致；结果文档写明基线/候选 commit 全 SHA、环境、夹具规模、每负载 3 轮交替样本/中位数/配对差、A/A 噪声、真实倍数、与 100× 差距及根因、边界与不主张项；所有数字来自本次运行。

### 7.3 提交后的全量测试与打包检查

```sh
NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test
npm run pack:check
```

在分发文件改动提交后的工作树执行；不得裸跑 `npm test`；`pack:check` 不得靠手工修改 `release/` 固定点转绿。若任务环境未安装 Include 兼容夹具，先按 AGENTS §5 安装三套隔离前缀。

### 7.4 验收条目（对应原话）

| 编号 | 验收内容 | 对回原话/任务原文 |
| --- | --- | --- |
| A1 | 交付可复现的基线/候选 A/B 基准：固定基线 commit、候选 commit、机器/Node/平台、夹具规模、样本数与真实倍数；热点归因指向实际生产入口与代码位置；原始 JSON/样本可审计，指纹一致，A/A 噪声有记录 | 「以实测证据为准的性能优化」「给出可复现基线与候选对比、测试负载、机器/Node 版本、样本数和真实倍数」「可复现前后基准与热点归因」 |
| A2 | F1–F4 四处优化落地且保持可观察语义等价：每处有既有测试文件中的回归/差分覆盖（不削弱现有断言），无 schema/协议/工具面/授权/门禁/信任根/布局变化，无无关重构，无新增跨调用缓存/定时器/后台任务 | 「定位当前真实性能热点并落地可验证优化」「相关回归测试…通过」 |
| A3 | 对 100× 目标如实报告：给出每个热点真实倍数与与 100× 的差距、根因与下一步；若单轮无法达到 100× 不得夸大、硬编码或把单点外推为整条工作流 100×；预研数字与实测数字严格区分 | 「提高 100 倍吧」「若单轮无法达到 100×，交付已实测的最大收益并诚实报告差距、根因与下一步，不得夸大或硬编码」 |
| A4 | 记录本轮观察到的开发/测试/基准/流程小问题（例如 `pack:check` 未提交限制、`*.json` 被忽略、测试耗时/夹具不便等）到 `result_envelope`，引用实际命令/行为；不因此擅自扩大实现范围或修改无关系统 | 「我顺便看看现在的工作流好不好用。看看有没有什么小问题。」 |
| A5 | 聚焦回归测试、仓库全量测试（`NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test`）与提交后 `npm run pack:check` 均有本次实际运行记录且通过；未运行项不得写成通过；`release/` 与 `package.json#files` 未被改动 | 「相关回归测试及仓库全量测试/pack:check 通过」「不得把未运行项目写成通过」 |
| A6 | 独立审核绑定最终 HEAD，按技能轮次上限完成且阻断清零；PR 与合并由 Lead 在获得授权后完成，或如实报告 blocked 及剩余风险 | 「推进测试、独立审核、PR 与合并」「独立审核绑定最终 HEAD 且阻断清零（轮次遵守技能上限）；PR/合并交付或如实 blocked」 |
| A7 | 证据/文档/基准不含正式 `DSH_HOME`、凭据、用户数据或正式路径；所有夹具在 `mkdtemp` 临时目录；未执行 push/tag/Release/发布/repair 等未授权外部写入；未重复已覆盖的既有性能优化 | 「不访问敏感信息」「验收证据不含用户数据」「先核对 docs/performance、既有基准与本仓库已合并性能改动，避免重复」 |
| A8 | 最终 `result_envelope` 写明基线 commit/候选 commit、复现命令、每负载真实倍数、与 100× 的差距与根因/下一步、流程问题、未核实/未运行项与剩余风险 | 「result_envelope 写明基线/候选、命令、真实倍数、差距与流程问题」 |

## 8. 未核实项与假设边界

- 本 SPEC 编写仅为静态复核，未执行任何测试、基准、全量测试或 `pack:check`；基线测试是否在当前工作树全绿、各修复实际加速倍数、夹具在当前机器的稳定性均需后续实测确认。
- Lead research 的预研数字（`pendingRestart` 196/503 ms、`capability-usage` 48→83 ms、1000 归档约 18 ms）未由本 SPEC 重新测量；其中 `EvolutionMemory.maxEntries` 源码默认值为 200（非 1000），必须以实际配置记录夹具与结果；预研数字仅作为热点线索，不构成验收阈值。
- F2 实际归档大小/头部位置分布会影响收益；基准需写明夹具参数；`inspectArchiveIntegrity` 的流式化本轮明确不做，作为后续方向而非已承诺收益。
- F3 opt-in 接口命名（`includeSource`）为建议，实施时若采用等价命名需同步测试/文档；默认调用方内存语义不得改变；`publishedToolMap` 单次读取对文件竞态的收紧已说明，实际影响面限于读取期间源码被替换的异常场景。
- F4 惰性策略对未探测路径错误的中止行为窄化已在 §4.4 声明；若 review 认为必须严格保持对所有路径错误的中止语义，则只能回退到全量探测（性能收益降低），不得两者兼得而宣称等价；其余正常与受保护路径语义必须逐项验证。
- 机器/Node/文件系统差异会影响绝对耗时；验收以同一机器同一 Node 下交替 A/B 与 A/A 噪声为准，不外推跨机绝对数字，不主张内存/体积收益（除非另行实测并写入文档）。
