# 性能 / 体积 / 速度优化研究与修复（SPEC）

- 文档状态：设计契约。本文件只定义实施边界与验收方式，不表示任何代码、测试或基准已经实现或执行。
- 仓库基线：`HEAD` = `7c03bac3299539c0cd706d2909372ed99367b0cd`（版本 `0.6.0`，分支 `t3/performance-size-speed-optimization`）。
- 目标读者：后续 test / builder / review / Lead。
- 证据边界：本 SPEC 编写时只做源码与既有文档的静态复核（`file:line` 指向上述基线），未运行测试、基准或宿主验收，未读取正式 `DSH_HOME`、`event-bridge.key` 或用户数据。上一轮 research 的 1000/5000 任务重扫和 30KB 解释器代码耗时仅是定位线索，必须由本任务的 A/B 基准重新实测，不得抄作结论。

## 1. 目标

消除 4 处可证明等价的增长或热点路径成本，同时保持全部可观察行为不变：

1. Desktop 任务通道 1500ms 兜底重扫 `pendingRequests()` 不再逐任务解析整份历史 state；只判定 state 是否存在，且损坏/未知 state 保留语义不变。
2. 诊断 `diagnoseSharing()` 同一遍内的剩余 O(N²) 行/失配查找改为 O(N) 的一次性 Map，认证、证据与报告字段逐项不变。
3. consumer 正常启动不再为 `failed.size === 0` 的路径构建 O(N²) 回退索引；仅失败时用 record 对象身份的一次性 Map 计算，挂载/回退/状态不变。
4. `guard.js` 的 `findInterpreterCalls()` 对长内联解释器代码由 O(n²) 扫描改为按候选缓存下一次出现位置的线性扫描，放行/拒绝结果与导出 API 不变。

“体积”在本任务中不是删减功能或压缩源码：不新增依赖、不改变 `package.json#files` 与随包文档结构；由 `pack:check` 验证分发内容与锁文件一致，不主张未经测量的体积或内存收益。

## 2. 范围：四项修复

| ID | 位置 | 现状与根因 | 目标 |
| --- | --- | --- | --- |
| F1 | `lib/desktop-task-host.js`:1252-1288（`pendingRequests`，辅助 `readStateEntry`:531、`statePath`:520） | 每个 inbox 任务调用 `readStateEntry(taskId)` 只为取 `.present`，而 `readStateEntry()` 会 `readFile + JSON.parse` 整份历史 state（含 evidence）；已完成任务不从 inbox 删除，故每 1500ms 重扫成本随 inbox 历史线性增大（上一轮预研约 1000 任务 31-33ms/次、5000 任务约 184ms/次） | 每次调用一次 `fsp.readdir(channel.state)` 得到目录项名集合，按 `${taskId}.json` 精确匹配；集合外再按需 `fsp.lstat(statePath(taskId))`。重扫频率、watcher、claim、损坏/未知 state 保留语义完全不变 |
| F2 | `lib/diagnostics.js`:4899、:5088（`diagnoseSharing`） | 约 4899 行 `rowsByProfile[profile].find(entry => entry.id === record.id)` 与约 5088 行 `hostMismatches.find(entry => entry.profile === profile && entry.recordId === row.id)` 形成剩余 O(N²) | 同一遍内构建 first-wins 的 `Map<profile, Map<id,row>>` 与 `(profile, recordId)` Map 并替换查找；不跨调用缓存，不减少任何 `readPromotedPlugin`、摘要、校验或证据字段 |
| F3 | `lib/promoted-consumer.js`:898-901（`originalById` 构建） | 每次正常启动（即使 `failed.size === 0`）都执行 `new Map(evaluated.map(({ record }) => [record.id, decisions.find(row => row.record === record)?.decision]))`，O(N²) 对象身份查找 | 仅在 `failed.size > 0` 时构建；先用 record 对象身份的一次性 first-wins Map 替代逐条 `find`，再生成原有 `originalById`。不改变挂载顺序、状态行、回退逻辑或持久化 |
| F4 | `lib/guard.js`:1256-1282（`findInterpreterCalls`，辅助 `parseInterpreterArgs`:1231） | 循环内对 26 个 `INTERPRETER_CALL_NAMES` 每次从新 `pos` 执行 `code.indexOf(candidate, pos)`，长内联解释器代码（如 30KB `python3 -c`）呈 O(n²)（上一轮预研约 109ms/次，线性化后约 1ms/次） | 为每个候选缓存“下一次出现位置”，仅当缓存未初始化或 `0 <= at < pos` 时重新 `indexOf`；保留单候选只探测一个位置、前导 `[\w$.]` 拒绝、空白后必须 `(`、同位置取更长名字、`parseInterpreterArgs` 与 `pos = Math.max(parsed.end, paren + 1)` 全部语义；不改导出 API |

## 3. 不做

- 不改变持久化 schema、存储格式、事件/任务协议、12 个工具面、授权边界、八项晋升门禁、Cordis 信任根、canary/回滚/journal/lock/claim 协议或 host-only 晋升。
- 不新增跨调用缓存、全局 memo、定时器、轮询、后台扫描、watcher 或后台模型调用；不建第二套运行时/registry/resolver/planner。
- 不改变 Desktop 的 `scanIntervalMs`（默认 1500ms）、跌倒重扫触发方式、watcher、claim/reclaim/release、任务排序、`TASK_ID_PATTERN` 过滤、malformed request 处理或清理逻辑；不改 `readStateEntry()` 本身供其它调用方的行为。
- 不减少 `diagnoseSharing()` 的任何 `readPromotedPlugin()` 调用、源码/清单摘要校验、问题记录、证据字段或消费者状态读取；不把一次调用的快照缓存到下一次调用。
- 不改变 consumer 的挂载顺序、eligible/supersession 计算、回退链、状态行、`writeConsumerState` 持久化格式、sticky/非 sticky 失败语义或工具面释放证明。
- 不改变 guard 的任何允许/拒绝结果、工具名列表、`parseInterpreterArgs`、`FS_ARGUMENT_SCAN_BOUND`（4096）、`NESTED_TEXT_BOUND`（32KiB）、正则或导出列表；不增加新的解释器解析阶段。
- 不删除或削弱现有测试；新增回归必须放进既有对应测试文件（只有跨模块或独立 fixture 有明确理由时才新建测试文件）。
- 不改变随包文档目录结构，不手工编辑 `release/`、`manifest.json`、`SHA256SUMS`，不改 `package.json#files`；不执行 push、tag、GitHub Release、`npm run release:publish`、npm 发布、`--repair`、正式 profile 写操作或任何未授权外部写入。
- 不访问正式 `DSH_HOME`、正式经验库、`event-bridge.key`、密钥或用户数据；所有夹具仅使用临时目录与合成数据。

## 4. 方案

### 4.1 F1：Desktop 重扫 state 存在性判定

- 在 `pendingRequests()` 一次调用内获取一次 `fsp.readdir(channel.state)`（字符串目录项名），构造名称集合；不跨调用缓存。可惰性到首个合法 `taskId` 再读，但一次调用至多一次。
- 对合法 `taskId`（通过 `TASK_ID_PATTERN`）：若集合包含精确名称 `${taskId}.json`，视为 `present` 并跳过。该名称可能对应有效 state、空文件、损坏/未知版本 JSON、目录、符号链接或坏链接；旧实现对这些形状均返回 `present: true`，不得改写或重跑。
- 若集合不包含该名称：按需执行一次 `fsp.lstat(statePath(taskId))`；`lstat` 成功或错误码非 `ENOENT` 即 `present`（与 `readStateEntry()` 的 `lstat` 回退分支等价，覆盖大小写不敏感文件系统与扫描期间竞态创建），`ENOENT` 才是无 state。
- `readdir` 返回 `ENOENT`（state 目录尚不存在）视为空集合，继续对未命中任务走上述 `lstat`；`readdir` 其它错误（`EACCES`/`ENOTDIR` 等）回退到每个任务原有的 `(await readStateEntry(taskId)).present` 路径，不改变警告或错误处理。
- 保持现有顺序与安全边界：`disposed` 检查、`TASK_ID_PATTERN` 过滤、先判定 state 再读取 request、请求读取/告警、按 `createdAt`/`taskId` 排序、仅在 state 不存在时入队。`runTask` 仍在 claim 下再次 `readStateEntry(taskId)` 复核（:2559-2580），所以扫描快照与竞态不会导致覆盖已完成任务或重跑已有 state。
- 测试（`test/desktop-task-host.test.mjs`）：保留现有重扫/任务执行回归，并覆盖有效 state、损坏/未知版本/空 state、同名目录/符号链接均不 pending 且不被改写；无 state 正常 pending；可构造的 `readdir` 非 `ENOENT` 错误回退等价；claim 下二次复核仍生效。不新增生产测试钩子。

### 4.2 F2：`diagnoseSharing()` 的一次性索引 Map

- 在现有 `rowsByProfile` 物化的同一初始化段中构建 `rowByProfile: Map<profile, Map<id, row>>`：逐 profile 遍历 `rowsByProfile[profile]`，仅在 `!map.has(row.id)` 时写入，保持原 `.find` 的 first-wins 语义；键使用原始 `row.id` 值（不 `String()` 化），避免与既有非字符串/特殊值语义分叉。
- 在 record 循环中检测到 `mismatch` 并向 `hostMismatches.push(detail)` 时，同步写入 `(profile, recordId)` 的一次性 Map；嵌套 Map 优于字符串拼接键，仅首次写入（first-wins，等价于 `hostMismatches.find`）。
- 替换点：:4899 `const row = rowByProfile.get(profile)?.get(record.id) ?? null;`；:5088 `const mismatch = mismatchByRecordByProfile.get(profile)?.get(row.id);`。仅替换查找，不改变任何分支、`problems`、`hostMismatches`、`hostCompatibleByProfile`、`inactiveConsumers` 或报告顺序。
- 每次 `diagnoseSharing()` 调用都从当次读取的快照重新构建 Map，不跨调用缓存，不减少/合并任何读取或校验。
- 测试（`test/promoted-sharing-diagnostics.test.mjs`，必要时补 `test/diagnostics.test.mjs`）：现有共享诊断/审查回归全保留；补充重复 consumer 行时 first-wins 与失配详情仍附着到对应 inactive 行的断言；用既有 `scripts/benchmarks/r12-sharing-diff.mjs` 对基线/候选的 `promotion.sharing` 与统一审查输出做逐字节对拍。

### 4.3 F3：consumer 回退索引按需、按对象身份构建

- 保留 `eligible`、`failed` 与 `restored` 的现有计算/生命周期；仅在 `failed.size > 0` 时构建 `originalById`，`failed.size === 0` 的正常启动不分配、不执行任何回退索引构造。
- 失败路径中先对 `decisions` 做一次遍历，按 `row.record` 对象身份建立 first-wins Map（`if (!map.has(row.record)) map.set(row.record, row)`，等价于原 `decisions.find(row => row.record === record)`），再从 `evaluated` 生成原有 `originalById`（同一 record id 后写覆盖的 Map 语义保持原样）。查不到时仍得到 `undefined`，与 `.find(...)?.decision` 一致。
- 不改失败回退循环的 pass 顺序、候选筛选、`mountedModuleUrls` 调整、重建/释放顺序、任何 `rowById` 写入或 `writeConsumerState`；不引入跨启动缓存。
- 测试（`test/promoted-consumer.test.mjs`、`test/promoted-consumer-real-tree-boundary.test.mjs`）：现有正常挂载、失败上报、单级/多级回退恢复与释放证明用例全部保留；补充正常启动无失败时的行/状态等价断言与失败链回退断言（无需新建测试文件）。

### 4.4 F4：`findInterpreterCalls()` 的候选位置缓存

- 在 `findInterpreterCalls(code)` 调用内维护与 `INTERPRETER_CALL_NAMES` 等长的缓存数组（初值未初始化，`-1` 表示该候选在 `[pos, end)` 已耗尽）。每轮 `while` 中：
  - 仅当缓存未初始化或 `at >= 0 && at < pos` 时执行 `code.indexOf(candidate, pos)` 并写回；缓存为 `-1` 时后续轮次不再重复全串扫描（`code` 不可变且 `pos` 单调不减）。
  - 保留原检查顺序：`prev && /[\w$.]/.test(prev)` 拒绝、候选后跳过 `\s`、下一字符必须 `(`；同一候选在一轮内仍只检查其 `indexOf` 到的那一个位置，不向前找替代出现。
  - 保留 `best < 0 || at < best || (at === best && candidate.length > name.length)` 的同位置更长名字优先规则。
  - 成功后仍调用 `parseInterpreterArgs(code, paren, Math.min(code.length, paren + FS_ARGUMENT_SCAN_BOUND))`，仅在 `args.length > 0` 时 `push({ name, args, end })`，并保持 `pos = Math.max(parsed.end, paren + 1)`。
- 不改 `INTERPRETER_CALL_NAMES`、`parseInterpreterArgs`、`interpreterCodeVerdict`、相关正则/常量或模块导出；`findInterpreterCalls` 仍为模块私有。
- 测试（`test/guard-coverage-trust-root-direct-writes.test.mjs`、`test/review-fix-guard-readonly-arguments.test.mjs` 等既有 guard 测试）：现有 allow/deny 与只读/写入形状全保留；补充前导字符拒绝、缺 `(`、空白后 `(`、同位置长名字、`pos` 跨越解析结果的等价用例；在既有的子进程线性回归中增加长内联解释器代码（含大量可解析调用与候选名重复）用例，确认在既有 5s 子进程硬期限内完成且结果与旧语义一致。

### 4.5 可复现 A/B 基准与实测记录

- 新增 `scripts/benchmarks/perf-size-speed-20261230.mjs`（不属于 `package.json#files`，不随包分发）。要求：
  - `build --fixture <不存在或空目录>` 在临时/合成数据根生成夹具：Desktop inbox（使用真实 `taskChannelPaths()`/`createTaskState()` 形状）、共享发布记录与 consumer 行（至少覆盖活跃行、单级/多级 supersession 与 host 失配/inactive 行）、consumer 启动所需合成记录/源码；绝不复用或删除调用方传入的非空目录。
  - `run --baseline <tree> --candidate <tree> --rounds 3 --samples N --warmup M --out <json>`：每个（轮 × 侧）起独立子进程（`--max-old-space-size=4096 --expose-gc`），A/B 顺序逐轮交替（如 A,B / B,A / A,B），测量 `process.cpuUsage()`（user+system）为主、墙钟/堆/RSS 为辅；每个工作负载返回确定性可指纹结果，任一侧/任一轮指纹不同立即非零失败并先写原始 JSON。
  - 至少覆盖 4 个工作负载，且调用真实入口而非仿写：`desktopRescan`（`createDesktopTaskHost().internals.pendingRequests()`，生产 `pendingRequests`）、`sharingDiagnostics`（`collectDiagnostics()` 中的 `promotion.sharing`，夹具触发两个 Map 查找点）、`consumerStartup`（`createConsumerSession().mount()`，使用测试同款 `mountInclude` 接缝/假适配器，不执行真实插件，比较行/composition 指纹）、`guardInterpreter`（导出 `commandMutatesComposition()` 对长内联解释器代码的判定），允许按实际实现调整参数名但必须在文档写明真实命令。
  - 不读取正式数据根、不写正式 profile、不依赖新 npm 依赖；基线/候选树由 `git archive <commit>` 解出并复用同一份 `node_modules`。
- 新增 `docs/performance/perf-size-speed-20261230.md`（可选同时保存脚本输出的 `docs/performance/perf-size-speed-20261230.json`），必须写明：基线 commit 全 SHA、候选 commit 全 SHA、Node/平台/机器环境、夹具规模、每工作负载 3 轮交替原始/中位数/配对差、A/A 噪声或噪声边界、所有轮指纹一致性、边界与不主张项（合成夹具/热页缓存/单机；consumer 基准走假 Include 接缝；doctor 仍含必要的逐记录 `readPromotedPlugin` 成本；不主张内存或分发体积下降；预研数字与实测数字分开）。文档与原始数据不含正式路径、凭据或用户数据。

## 5. 假设

- 4 处源码位置是当前范围内可等价消除的增长点；不需要 schema、协议、公共 API 或依赖变更。
- Desktop state 目录布局为扁平 `<channel.state>/<taskId>.json`（`statePath`），`fsp.readdir` 名称集合对存在性判定与逐任务读取等价（大小写不敏感/竞态由集合外 `lstat` 与 claim 下复核兜底）；`runTask` 的二次检查保持有效。
- `diagnoseSharing()` 在一次调用内基于同一份 records/consumer 快照工作，数组不被中途改写；Map first-wins 与数组 `.find` 对重复键等价，键保持原始值语义。
- 正常启动时 `failed.size === 0` 不会进入回退循环；失败路径中 `decisions` 与 `evaluated` 的对象身份关系在一次 mount 内稳定，一次性 Map 与逐条 `find` 等价。
- `findInterpreterCalls(code)` 的 `code` 为不可变字符串，`pos` 单调不减，候选名列表固定；缓存 `-1` 在剩余后缀中没有出现，后续无需重扫。
- 基准脚本能在同一隔离主机/Node 版本下取得稳定可比较的交替结果；如果某项收益低于噪声，文档如实写明边界而不是夸大。

## 6. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| `readdir` 与旧 `readStateEntry` 在损坏/未知/空文件、同名目录、符号链接、大小写不敏感文件系统或竞态创建下分叉 | 名称精确匹配 + 集合外 `lstat`（成功或非 `ENOENT` 即 present）+ 非 `ENOENT` readdir 回退原 `readStateEntry`；claim 下再次 `readStateEntry`；补充上述形状回归测试 |
| 无意中改变 `readStateEntry()` / 重扫频率 / watcher / claim / 任务排序 | 只改 `pendingRequests` 内的存在性判定；不触碰公开行为、默认 `scanIntervalMs: 1500` 与扫描触发；review 逐行核对 |
| Map 最后一写覆盖或键转换改变重复行/特殊值语义 | 显式 `if (!map.has(...)) map.set(...)` first-wins；嵌套 Map 保留 `(profile, recordId)` 精确相等；键不 `String()`；用重复行与失配夹具和 r12 字节差分验证 |
| 仅在 `failed.size > 0` 构建导致变量作用域/状态回归 | `restored` 维持原作用域；`originalById` 在失败分支内构建且保留原 record id 覆盖语义；保留所有正常/失败/多级回退测试 |
| 缓存位置在无效出现/`-1`/同位置平局/解析边界上偏离旧扫描 | 缓存仅在未初始化或 `0 <= at < pos` 重查；`-1` 终止；保留无效位置不跳候选、平局长名字、`parseInterpreterArgs` 上限与 `pos` 更新；增加线性子进程回归与差分对拍 |
| 性能数字受噪声、热缓存、夹具偏差影响 | 独立子进程 + 堆上限 + 3 轮交替 + 原始 JSON + A/A 噪声/边界记录；不达标或不可分离时如实报告；不把预研数字当实测 |
| 改 `lib/` 后 `pack:check` 在未提交工作树失败，或误改发布固定点 | 按 AGENTS §5 顺序：先聚焦测试 → 本地提交 → 全量测试/`pack:check`；不手工编辑 `release/`，不执行发布外部写入 |

## 7. 工作清单

- **Test**：在既有测试文件补充 F1-F4 等价/边界回归（不得删除或削弱现有断言）；重点覆盖损坏/未知 state 保留、`readdir` 回退、重复 consumer 行 first-wins、host 失配证据、consumer 正常/失败回退、guard 长内联代码与线性时限。先确认新增用例可复现/锁定目标，不新建独立测试文件。
- **Builder**：实现 F1-F4 的最小改动；新增 `scripts/benchmarks/perf-size-speed-20261230.mjs`；按 AGENTS 顺序执行：聚焦测试 → 本地提交候选修复（记录候选 commit 全 SHA）→ 用 `git archive` 基线/候选跑 3 轮 A/B 并保存原始 JSON → 写 `docs/performance/perf-size-speed-20261230.md` 引用真实实测与两个 commit SHA → 提交非分发文档/脚本 → 在提交后的工作树上跑全量测试与 `npm run pack:check`。如基准结果导致改动，重新提交并同步更新候选 SHA 与文档，不得复用旧数字。
- **Review**：独立审查 4 项改动的等价性论证与 diff；确认无新增跨调用缓存/定时器/后台任务、无 schema/协议/工具面/授权/门禁/信任根变化、无测试削弱、无无关重构；核对基准脚本调用真实入口、指纹一致、原始数据与文档边界；运行/复核聚焦测试与 `pack:check` 结论。
- **Lead**：核对最终提交仅包含预期文件与 `git status` 干净；执行或复核验收命令；检查实测记录中的 commit/环境/3 轮中位数/边界与预研区分；确认未执行任何未授权外部写入与发布操作。

预期改动文件集合：`lib/desktop-task-host.js`、`lib/diagnostics.js`、`lib/promoted-consumer.js`、`lib/guard.js`；既有对应测试文件（`test/desktop-task-host.test.mjs`、`test/promoted-sharing-diagnostics.test.mjs`、`test/diagnostics.test.mjs`/`test/diagnostics-performance.test.mjs`、`test/promoted-consumer*.test.mjs`、`test/guard*.test.mjs`、`test/review-fix-guard-*.test.mjs` 等）；新增 `scripts/benchmarks/perf-size-speed-20261230.mjs` 与 `docs/performance/perf-size-speed-20261230.md`（及可选同名 `.json`），外加本 SPEC。不得改动 `package.json#files` 或 `release/`。

## 8. 依赖

- 需先具备仓库依赖与 Include 兼容夹具（若环境未安装）：
  `npm ci --ignore-scripts`；`npm ci --prefix test/fixtures/include-compat/1.1.0 --ignore-scripts`；`1.2.0`、`1.3.0` 同理。
- 基准需要可读取基线 `7c03bac3299539c0cd706d2909372ed99367b0cd` 的提交对象（用 `git archive` 解出到临时目录），候选树与基线共用同一份 `node_modules` 和同一台机器环境；全部夹具位于临时目录。
- 4 项修复彼此代码独立，可在同一候选提交内完成；基准文档依赖候选代码提交 SHA，因此候选提交应先于最终实测记录定稿；最终全量测试与 `pack:check` 依赖本地提交且分发文件无未提交改动。
- 无新增 npm 依赖、无宿主版本范围变更；不依赖正式 DSH 安装、宿主验收或发布制品。

## 9. 验收（具体命令）

以下命令默认在仓库根执行；基准/测试夹具路径使用临时目录变量，禁止指向正式 `DSH_HOME`。

### 9.1 聚焦测试（提交前先跑）

```sh
node --max-old-space-size=4096 --test \
  test/desktop-task-host.test.mjs \
  test/diagnostics.test.mjs \
  test/diagnostics-performance.test.mjs \
  test/promoted-sharing.test.mjs \
  test/promoted-sharing-diagnostics.test.mjs \
  test/promoted-consumer.test.mjs \
  test/promoted-consumer-gc.test.mjs \
  test/promoted-consumer-packaging.test.mjs \
  test/promoted-consumer-paths.test.mjs \
  test/promoted-consumer-process-state.test.mjs \
  test/promoted-consumer-real-tree-boundary.test.mjs \
  test/guard-coverage-trust-root-direct-writes.test.mjs \
  test/guard-target-precision.test.mjs \
  test/review-fix-guard-diagnostic-redaction.test.mjs \
  test/review-fix-guard-proof-and-symlink.test.mjs \
  test/review-fix-guard-readonly-arguments.test.mjs \
  test/security-regression.test.mjs \
  test/quality-consolidation-boundaries.test.mjs
```

提交后按 AGENTS 再执行全量测试与打包检查（`test/release-pin.test.mjs` 在未提交分发文件上会按预期失败）：

```sh
NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test
npm run pack:check
```

### 9.2 A/B 基准与实测记录

先本地提交候选修复并取得 `<candidate-sha>`；将基线/候选用 `git archive` 物化到临时目录、复用同一 `node_modules`，再构建夹具并运行 3 轮交替基准：

```sh
BASE=$(mktemp -d)
git archive 7c03bac3299539c0cd706d2909372ed99367b0cd | tar -x -C "$BASE"
ln -s "$PWD/node_modules" "$BASE/node_modules"

CAND=$(mktemp -d)
git archive <candidate-sha> | tar -x -C "$CAND"
ln -s "$PWD/node_modules" "$CAND/node_modules"

FIXTURE=$(mktemp -d)
node scripts/benchmarks/perf-size-speed-20261230.mjs build --fixture "$FIXTURE"

NODE_OPTIONS=--max-old-space-size=4096 node --expose-gc scripts/benchmarks/perf-size-speed-20261230.mjs run \
  --baseline "$BASE" --candidate "$CAND" --fixture "$FIXTURE" \
  --rounds 3 --samples 5 --warmup 2 \
  --workloads desktopRescan,sharingDiagnostics,consumerStartup,guardInterpreter \
  --out docs/performance/perf-size-speed-20261230.json
```

判定要求：脚本退出码 0；全部轮次/工作负载 A/B 指纹相等；`docs/performance/perf-size-speed-20261230.md` 已按 §4.5 写入基线 commit、候选 commit、3 轮交替/中位数/边界与复现命令；若脚本参数名有调整，以脚本实际命令为准并在文档中原样记录。额外对拍（可选但推荐）：

```sh
node scripts/benchmarks/r12-sharing-diff.mjs --baseline "$BASE" --candidate "$CAND" --fixture "$FIXTURE" --out /tmp/perf-size-speed-sharing-diff.json
```

要求 `promotion.sharing` 与 `self-evolution-review` 均 `byteEqual: true`。

### 9.3 提交与最终检查

```sh
git status --short                 # 应为干净或仅含已说明的非分发提交；不得残留未提交分发文件
git rev-parse HEAD                 # 与 docs/performance 记录的候选 commit/后续文档提交关系一致
npm run pack:check                 # 必须在本地提交后运行；不得修改 release/ 固定点
```

审核/Lead 还须确认：4 项修复均有对应回归测试且未删弱旧测试；无新增跨调用缓存/定时器/后台任务；无 schema/协议/工具面/授权/门禁/信任根变化；实测记录不含正式数据路径或凭据；未执行 push/tag/Release/发布/repair 等外部写入。
