# dsh-evolution 项目指南

面向在本仓库工作的开发代理。只描述当前实现；改动前先以 `package.json`、`lib/`、`test/`、`scripts/` 和 `.github/workflows/` 的实际内容为准。

## 1. 项目定位

- 本仓库是 `dsh-evolution` 插件的**唯一开发、测试与发布来源**，不是 DSH 本体 fork。
- 插件通过官方 bundle / profile 机制接入：不得 patch 官方源码、不得向宿主 `node_modules` 复制实现、不得在 profile 上合成 loader entry。
- 当前实现是 ESM JavaScript，`lib/` 是**手写源码**，不是可删除后重建的编译产物。本仓库没有 TypeScript build/lint 脚本。
- 版本、`engines`、宿主兼容范围以 `package.json` 为准；安装与行为见 `README.md`，接口审计与阻塞依赖见 `COMPATIBILITY.md`，发布流程见 `RELEASE.md`。

## 2. 目录与模块职责

### 入口与生命周期

| 文件 | 职责 |
| --- | --- |
| `lib/index.js` | bundle 入口：解析路径、初始化 `event-bridge.key`、打开领域存储、在 Include 加载任何子项**之前**恢复中断的晋升事务、挂载官方 Include adapter、构造诊断函数 |
| `lib/registration.js` | 工具注册与系统提示词；`EVOLUTION_TOOLS` 列出工具面（12 个，含 `evolution_plan` / `evolution_probe` 与唯一的回收入口 `evolution_maintain`），`lib/diagnostics.js` 的 `EVOLUTION_TOOL_NAMES` 用它对照实时注册表，两份列表由测试断言一致 |
| `lib/error-boundary.js` | 唯一的凭据/错误投影边界：`redactCredentialShapes()` 规则表、`safeErrorDto()`、`toolFailurePatternDigest()`、`redactedToolError()`、`warnRedacted()`。纯函数，无 I/O、无宿主接口；`lib/orchestrator.js` 与 `lib/registration.js` 原样 re-export，轻量经验入口只依赖本模块而不加载 kernel |
| `lib/evolution-paths.js` | `resolveEvolutionPaths()` 的唯一实现（host-free，不创建任何东西，镜像 `storageConfig`）；`lib/index.js`、`lib/diagnostics.js`、`lib/experience-collector.js`、`lib/desktop-task-host.js` 共用，运行时与 doctor/CLI 不会对数据根分叉。diagnostics 继续 re-export 供既有调用方使用 |
| `lib/orchestrator.js` | 实验 / trial / measurement / promotion 生命周期、journal 原子提交、CAS、跨进程锁、target claim、canary、失败学习、`promotionGates`（八项无条件证据之外按声明追加 `workflowBenefit` / `taskBenefit`，任务耦合证据带 `qualityBenefit` 时再追加要求 workload 目标步转正且 control 稳定的条件门禁 `qualityControl`）；自主观察者的抑制、环境类推迟与待确认候选按 `strategyFingerprint` 判身份（`observeAutonomous` / `pendingAutonomousCandidate` / `cleanupAutonomousTrial` / `recoverAutonomousOccupancy` / `deferForSession` / `releaseInheritedAutonomousDecision`）；Propose–Probe–Compose 接缝：`plan()` 经验发现、`reviewSelfEvolution()` 只读统一审计（`evolution_plan` 的工具入口，组合 stable 插件分类与经验候选）、`probe()` 官方管线执行 baseline/candidate（只接受官方 `isConcurrencySafe(args) === true` 的工具步骤，拒绝 write/shell/未知/`run_code`/`evolution_*`）、`measure()` 从样本派生指标（任务耦合证据的重复性按计划声明的 `efficiency` / `repair` 维度派生：同时存在 probe 时由 probe 的重复性共同判定；只有任务证据时，repair 由 `qualityBenefit`（baseline 全错 + candidate 全对）与 ≥3 次运行蕴含，不要求轮次下降）、`classifyExperimentDecision()` 与 `publishConclusion()` 记录并写回结论（canary 判 regression 时不把 probe / task 正向 delta 投影进有界共享结论，事实仍留在 observation / 归档 / sidecar；probe 的期望与观测共用无损快照，无法安全计量的输出记为 `measurementInvalid`）；`canary-observing` 阶段的回归回滚在触碰目标前持久化 rollback intent，重启读取时校验并按原意图重放同一幂等回滚；回滚完成后先落有界 terminal receipt、再清理 journal，已有有效 receipt 时重启只清理 journal；启动恢复、live canary、doctor 与结论重建共用同一分类，损坏状态拒绝猜测；适用版本只从精确官方包清单读取（Desktop 的 `dsh-desktop-host` entry 同级 `@deepseek-ai/dsh`，Electron `process.resourcesPath` 兜底），无法证明时保持 unknown |
| `lib/canary-verification.js` | 纯 canary 功能检查描述符与绑定摘要的唯一实现：kernel 把它持久化进晋升 journal，Desktop 任务宿主在晋升前与重启重放时复用同一序列化，避免两份字节级定义；`CANARY_FUNCTIONAL_TOOLS` 限定 `read` / `glob` / `grep`，无损校验拒绝深度折叠与非有限值，防止两个不同深值共用同一绑定摘要 |
| `lib/promotion-include.js` | 官方 `@deepseek-ai/cordis-plugin-include` 适配：不合成 loader entry、不写 profile `node_modules`，提交/回滚走公开 `refresh()` / `EntryTree.resolve` / `Entry.fiber` |
| `cordis.patch.yml` | bundle patch：向 profile 的 loader 树 `insert` 七个条目——`evolution-experience` → `dsh-evolution/experience`、`evolution-experience-history` → `dsh-evolution/experience-history`（默认 `disabled: true`）、`evolution-orchestrator` → `dsh-evolution`、`evolution-trust-root-guard` → `dsh-evolution/guard`、`evolution-promoted-consumer` → `dsh-evolution/promoted-consumer`、`evolution-desktop-task-host` 与 `evolution-desktop-task-client`（后两者默认 `disabled: true`）。这是插件进入 composition 的唯一入口；`scripts/setup-experience.mjs` 按 profile 改写这些行的 `disabled` 状态（并关闭 `hmr` 行），不合成新的 loader entry |

`lib/index.js` 的 `inject` 是 `tools` / `dynamicCordisRunner` / `systemPrompt` / `loader` / `storageDomain` / `evolutionExperience`（doctor 的 `REQUIRED_RUNTIME_SERVICES` 与本列表一致；最后一个服务由 `evolution-experience` 条目提供，orchestrator 用它打开共享经验库）；`apply()` 的顺序固定为：解析路径与密钥 → 打开领域存储 → **恢复中断的晋升事务** → 挂载 Include adapter → 注册工具。

### 领域与存储

| 文件 | 职责 |
| --- | --- |
| `lib/domain-storage.js` | 领域存储 adapter：`AsyncLocalStorage` 作用域、事件桥重放、pending 协议、领域 schema 校验、显式 `domainSeed`，端口上的显式 `reclaim()`（容量回收；见不变量 16），以及打开时尚存的自主决策占位的只读快照（`autonomousDecisions()`，由 `observeAutonomous` 判断占位是否已被进程遗弃；见不变量 6）；提交后发布本次事务写出的 archive scan seed，供下一次加载复用已证明的扫描事实 |
| `lib/dockyard-domain/memory.js` | hot 聚合 + 冷档案：`*.COLLECTION-archive.jsonl`、`.segments/segment-N.jsonl`、`*.evolution-archive-index.json`、retention、`history()` / `historyView()`、执行事件去重；冷档案按 1–16 MiB 有界读取块扫描与哈希（跨块长行保留未完成行），进程内 scan memo（上限 32 个活跃归档，按 collection + 文件名 + 设备 + inode 索引，并复核字节数 + 纳秒 mtime）在已提交 append 后延续索引事实；retention/compact 规划按行读取历史，`dryRun` 不物化会被丢弃的输出（`#retentionPlan({ materialize })`） |
| `lib/dockyard-domain/knowledge.js` | canonical knowledge：`knowledgeKey` 身份、`compactValue()`、聚合与去重（键名脱敏的结构化判定也由它导出） |
| `lib/dockyard-domain/observation.js` | 观测存储：健康信息 dedup、error 样本、`forceRecord`、>5% perf 转变阈值；只接收 DTO，不采集进程 perf、不订阅运行时事件 |
| `lib/dockyard-domain/evaluator.js`、`metric-projection.js` | advisory evaluator（独立 goal / test / regression 门槛与反刷分指标）与指标投影 |
| `lib/dockyard-domain/manifest.js`、`manifest-contract.js`、`errors.js` | 组件 manifest 规范化与共享 `ValidationError`；只做历史 DTO 投影，**不授权**解析、加载或执行该类组件 |
| `lib/dockyard-domain/index.js` | 运行时唯一的领域门面导出（`EvolutionMemory`、knowledge、evaluator、`EvolutionObservationStore`、`projectEvolutionMetric`）；`continuous/` 与 `governance/` **不在此导出** |
| `lib/dockyard-domain/PORTS.md` | 端口合同（`stateStore` / `transaction` / `mutationAuthority`）与非安全承诺：导入与构造不写文件而显式 `load()` **会**写盘、`inlineSerialization: true` 的标记条件、`historyView()` 的结果不可写回 |
| `lib/dockyard-domain/continuous/` | 纯领域模块：`discovery-metrics`（指标归一）、`lineage`、`strategy`、`supervisor`、`trial-supervisor`、`reporting`、`ports`、`shared`，`facade` / `index` 保留历史导入路径。**未接入** orchestrator 实时循环，doctor 的 `continuous-and-governance-not-wired` 把它记为已知限制 |
| `lib/dockyard-domain/governance/` | 纯领域模块：`authority`（四级授权）、`capability-registry`（生命周期）、`fitness`（加权评分）、`generation-policy`、`retirement`（移除前置条件）、`canary`（流量与屏障）、`store`（分区校验）、`trust-root`（只把 Cordis 本身视为不可改写）、`mutation-authority`、`helpers`（钳制/克隆/时间戳）。同样**未接入**实时循环 |
| `lib/archive-stage.js` | 冷档案树与进行中事务的隔离：staging、按变更集复制、逐字节校验、原子安装；变更清单可表达 `removed` 条目，但只限 `<stateFile>.<collection>-archive.jsonl.segments/segment-N.jsonl`，且删除在新文件全部安装成功之后执行 |
| `lib/event-log-checkpoint.js` | 事件桥日志的持久重放检查点（已消费字节长度、记录数、keyed digest 与 MAC；schema 3 的 `appliedDigest` 同时绑定 `retention` floor）**以及回收 floor 的纯逻辑**：裁掉哪个已吸收前缀（`planLogPrune`，ambiguous 时在 `prior` 记录计划时的 dev/ino）、已提交截断的幂等补完（`completeEventLogTruncation`）、运行时与 doctor 共用的只读分类器（`inspectEventLogFloor`，按代际区分 `deferred` / `already-truncated` / `unknown`）、floor 尾部校验（`verifyLogFloorTail`）、被裁 marker 的 keyed 链与 floor 合并（`advanceRetention`）、保留字节的 checkpoint 覆盖（`planRetainedCoverage`） |
| `lib/experience-recall.js` | 只读、有界的按需经验检索；`EXPERIENCE_RECALL_LIMITS` 是全部上限的唯一来源；记录投影带 `decision`：`experiment-conclusion` 之外的记录取存储的 `lastStatus`，`experiment-conclusion` 行用 `effectiveConclusionDecision()` 还原被后写入的中性判定覆盖的已证明结论（`regression` / `no-benefit`），供发现与下一轮复用；`recall()` 报告外层 SQL 窗口截断 |
| `lib/experience-plan.js` | 纯逻辑的经验发现：按问题身份（canonical scope）分组、汇总证据、按频率/时效/广度/回归/证据确定性评分，给出候选与拒绝理由；非报错退化按损失频率、观测到的恢复调用成本与可恢复性单独评分并输出 `loss`，历史失败候选的评分逐字节不变；无 I/O、无模型、不读取系统时钟——`now` 是必填输入，`planEvolutionCandidates()` 在缺失、非数值或非有限时以 `E_EXPERIENCE_PLAN_NOW` 拒绝 |
| `lib/capability-usage.js` | 已发布 stable 插件的调用事实：会话扫描、`<dataRoot>/shared-plugins/usage.json` 投影（`0600`，≤512 KiB）与运行时读取共用一份实现；归因只在晋升生命周期调用尚未返回时把发布工具调用算作验证流量，生命周期调用从未返回记 `unattributedInvocations`，不注册工具的记录进入 `uncountableRecords` 且计数为 `null`；工具名只从定义处提取，同名冲突对两边记不可归因。absent / invalid / legacy-coverage / stale / incomplete 投影统一分类，缺失或不可用证据令相关计数为 `null` / unknown，覆盖不足时不能确认实测零值，但已记录的正数仍有效；扫描不完整只让受影响计数为 `null`，绝不把未覆盖当成实测 0。remediation 命令绑定被审计 home 与 data root 并逐 token 转义。运行时只在显式审计时读取，无后台扫描、定时器或模型调用 |
| `lib/self-evolution-review.js` | 只读统一检查：复用 `promoted-sharing.js` 读取发布索引/源码摘要/宿主身份/consumer 状态/撤销表，把每条 stable 记录分类为 active / inactive / pending-revalidation / incompatible / restart-required / host-unavailable / verify-host / source-unusable / blocked；复用 `experience-plan.js` 排序经验候选；`composeSelfEvolutionReview()` 给出 operator-action → revalidate → repair-stable → restart-consumer → experience-candidate → no-action 的有界有序动作。无写操作、无定时器、无第二套 planner |
| `lib/shared-experience.js` | 统一共享经验 SQLite（schema 1/2）：新库创建 schema 2（`events (id BLOB PRIMARY KEY, digest BLOB NOT NULL) STRICT, WITHOUT ROWID`，完整 SHA-256 id/digest 各存 32 字节 BLOB）并一并创建结论部分索引 `knowledge_conclusions_recent`（`ON knowledge(revision) WHERE instr(body, '<结论 marker 常量>') > 0`，定义常量 `CONCLUSION_INDEX_SQL` 与 `CONCLUSION_MARKER` 由查询、新库建表与离线安装共用），schema 1 库在普通启动下保持 TEXT 兼容读写且**不迁移**，已有库普通打开**永不**补建索引；除 `recordFailure` / `recordEvolution` / `recordDegradation` 外，`recordConclusion` 写入结构化实验结论（target 是归一化问题身份）、`findConclusions` 按同 target + 三项版本 + strategy 指纹做有界查询（固定结论 marker 写成 SQL 常量字面量以匹配部分索引，scope/fingerprint 仍参数绑定；无索引时仍是原 `knowledge_recent` 扫描、结果逐字段一致）、`discover` 提供有界发现窗口。`recordDegradation` 写入中性退化事实（不进入失败分母），并携带观测到的恢复工具与恢复调用数 |
| `lib/shared-experience-migration.js` | 显式离线 schema 1→2 迁移：先完整 checkpoint，再在 `BEGIN EXCLUSIVE` 内流式校验并复制事件、比对源/目标事件指纹与 knowledge 前后指纹、`DROP`/`RENAME` 后单事务提交；事务前写原子私有备份，提交后才 checkpoint + `VACUUM`；失败回滚，`inspectSharedExperience()` 提供只读报告。另有显式离线 `installConclusionIndex()`：在 schema 1 或 2 上幂等创建结论部分索引（`BEGIN IMMEDIATE` 单事务），不改 `user_version`/表结构、不转换 schema 1、不写备份、不删除数据（`DROP INDEX` 回退）；`dryRun` 只读，未知版本/形状或同名异定义索引拒绝并保留现场，锁竞争报 `E_EXPERIENCE_MIGRATION_BUSY` |

### 跨入口、共享经验与任务通道

| 文件 | 职责 |
| --- | --- |
| `lib/verification-call.js` | 验证流量与日常经验的隔离：`withVerificationCall()` 按 agent 与官方根调用 ID 登记嵌套验证调用，`isVerificationCall()` 据此判定结果归属，使 PTC dispatch 自己的 ID 不会把验证结果错算进日常失败 / 退化统计 |
| `lib/ptc-transport.js` | PTC（`run_code`）官方执行器的共享传输桥：Desktop 任务宿主与 probe workload 步骤共用同一拒绝判定与包装信封解包（单一 sentinel 属性携带内部工具值），在被执行器拒绝时以相同参数改走 `run_code` 程序；拒绝判定接受旧宿主（`0.3.0-rc.1` 及更早）与 `0.3.0-rc.2` 两种直接调用拒绝文案，保持精确工具名与 `ToolNotFoundError` / `UNKNOWN_TOOL` 结构分类绑定；task host 让嵌套失败使内核调用失败，probe 则记为 `unmeasured`，两条程序保持各自语义 |
| `lib/experience-collector.js`、`lib/experience-history.js` | 轻量入口（`dsh-evolution/experience` 与禁用默认的 `experience-history`）：订阅官方 `agent/error` / `tools/result`，只把有界失败与非报错退化元数据同步写入共享经验库（`COMMIT` 即回执边界；退化只按结构化结果分类，不复制参数、正文或聊天记录），提供 `evolutionExperience` 服务；history 入口按需注册 `evolution_history` 工具。两个入口只静态依赖 `shared-experience`、`experience-recall`、`experience-plan`、`dockyard-domain/knowledge`、`error-boundary` 与 `evolution-paths`，不加载 orchestrator / diagnostics / registration 等 kernel 模块（`test/experience-entry-lightweight.test.mjs` 钉住传递闭包） |
| `lib/promoted-sharing.js`、`lib/promoted-consumer.js` | 跨入口共享的唯一记录实现与 consumer 入口：`promoted-sharing` 无宿主依赖，只从 Desktop 已提交的 stable 事实生成发布索引并给出逐记录兼容判定（记录完整性、源码摘要、显式批准、撤销表、精确宿主身份、所需服务/能力）；兼容性按 consumer profile 归因，`recordedHostForProfile()` 取最新一个点名该 profile 的重验证世代，没有世代点名的 profile 回退到记录级 `host`，只有证据覆盖全部已批准 profile 才改写记录级身份（consumer 挂载判定、统一审查与 `promotion.sharing` 都只读这一个函数）；`promoted-consumer` 只读索引，经官方 Include 挂载合格记录，只写本 profile 自己的 consumer composition 与 `shared-plugins/consumers/<profile>.json`，不写 Desktop 的晋升 journal、canary、composition 或领域存储，也不在 Desktop profile 生效；它的释放证明把“无法观测”与“没有遗留”分开：目录读失败、或归因窗口里目录不可读但宿主确实发布方法，都令 `toolSurfaceUnobservable` 成立并报 `E_CONSUMER_TOOL_SURFACE_UNVERIFIABLE`，只有宿主根本没有目录方法才返回 `[]` |
| `lib/desktop-task-host.js`、`lib/desktop-task-client.js`、`lib/desktop-task-protocol.js` | ACP → Desktop 任务通道（对应 `cordis.patch.yml` 两条默认禁用行）：host 只在 `desktop` profile 内按真实 `evolution_*` 工具执行任务并独占 `state/` 与 `host.json`，client 只在 `acp` profile 注册 `evolution_desktop`（`audit` / `delegate` / `status` / `confirm`）并只写请求与绑定 `experimentId + sourceSha256` 的确认，protocol 是双方唯一的文件契约与阶段判定；context-policy 计划必须声明 `verification.functionalCheck`（只允许 `read` / `glob` / `grep`），宿主在 Trial 挂载后和每次 canary 观测时重放它，安装成功本身不算生效；ACP `confirm` 写盘前按计划声明的 profile 范围校验，状态投影回传请求范围；通道是同用户可写传输层，不是授权边界 |

### 兼容与安全

| 文件 | 职责 |
| --- | --- |
| `lib/cordis-compat.js` | 本 bundle 触及的每一个 Cordis / 官方 Include 接口的分类与读取器：`SURFACE_PUBLIC` / `SURFACE_UNDOCUMENTED` / `SURFACE_PRIVATE`、`SURFACES`、`probeSurfaces()`、`recordedSurfaces()`、`registerIsolateKey()`；运行时与 doctor 共用同一张表。两处跨版本重命名也在这里收成唯一协议：`TOOL_CATALOGUE_API` 按存在性选择 `getAll(scope?)`（`0.3.0-rc.1` 及以后）或 `schemas(scope?, toolSet?)`（更早宿主），scope 原样透传、带 scope 的读抛错不退成全局重读、`getAll` 拒绝 `toolSet` 而不是返回超集，目录只投影 `name`/`description`/`parameters` 与恰为 `true` 的 `deferLoading`，无方法或结果非法是显式失败而非空列表；**可读性与方法存在分开**：`toolCatalogueReadable()` 实跑同一个读取器，`toolsRegistry` / SURFACE `probe` / doctor 都取可读性，所以「有方法但读不出」不会被当成可用的工具面；entry-YAML 编解码器在挂载时按实际导出解析 `parseEntryYaml()`/`stringifyEntryYaml()`（Include 1.2.0）或 `entryListSchema` + js-yaml（≤1.1.0），两者都不可用时显式失败并点名缺失导出，解析结果记录进 adapter capabilities 与独立 `SURFACES` 条目 |
| `lib/compat/legacy-startup-drift.js` | legacy 适配器：默认读取 `~/.local/share/dsh-local/dsh-profiles-state.json`，只在找到该 state 与外部 engine 时才 import；默认禁用发生在 `lib/registration.js` 的调用层（传入 `startupDrift: false`），不是模块内部 |
| `lib/runtime-versions.js` | 进程 / 包清单侧的宿主身份解析：从进程入口与精确官方包清单读取 `dsh` / `cordis` / `include` / `node`（Desktop 取 `dsh-desktop-host` entry 同级包，Electron 用 `process.resourcesPath` 兜底），供适用版本三元组使用；跨入口发布与消费用官方 `pluginPackages.packageOf()` 的 `captureHostFacts()`（Node 取 `process.version`），统一审计按每条 consumer profile 的宿主 receipt 归因兼容性，在 live 包服务缺失时才回退到 `detectHostIdentity()`；无法证明时保持 `null` / `unknown`，不猜测 |
| `lib/guard.js` | `dsh-evolution/guard`：只拒绝直接修改 Cordis trust root 与绕过 Cordis 生命周期的明确不可逆操作。**授权字段只取自宿主注入的 `exec.operationContext` / `exec.context`**（`verified` / `transactionType` / `actor` / `ownership` / `operation`），绝不从 `exec.arguments` 读取；目标路径与命令体仍来自 `arguments`，但只作为**被检查的输入**，不能充当证明。路径按文件系统语义逐组件跟随符号链接（先跟随 `hop`，再处理其后的 `..`）；managed 豁免要求目标出现在命令体里，不接受 basename 匹配；非阻断诊断出口只发 `safeErrorDto` 的有界摘要与脱敏后的有界 `filePath` |

### 诊断与工具脚本

| 路径 | 职责 |
| --- | --- |
| `lib/diagnostics.js`、`scripts/doctor.mjs` | 运行时与 CLI 诊断；`resolveEvolutionPaths()`（实现位于 `lib/evolution-paths.js`，这里 re-export）是路径解析的唯一来源（doctor 与运行时共用），`runDiagnostics()` 产出全部 check（当前 31 种 check `id`：`plugin.home` 只在传入 home 时加入，找不到宿主 CLI 时 `host.version` / `host.modules` / `host.composition` 不加入，`state.dockyard-legacy` 与 `state.memory-quarantine` 只在对应现场存在时加入；另有 6 个 repair `id` 与 5 个 degradedCapability `id`，故 42 = 31 check + 6 repair + 5 degraded，三者不要混算）；`host.profile-version-consistency` 检查跨 profile 安装版本落差并给出逐 profile 重装命令（`degraded`、`recoverable: false`），`promotion.usage` 检查 usage 投影覆盖（无数据根为 `not-evaluated`，投影不可用时为 unknown 而非 0 调用）；宿主 CLI 归因有界，无法归因的分支在证据中写明 reason，兼容性按 consumer profile 归因；journal 检查区分 rollback intent 待恢复、terminal receipt 已完成待清理与损坏状态，后两者不推进 canary；`promotion.sharing` 把发布索引、源码摘要、逐 profile consumer 状态与撤销表合并成一个只读结论，逐条非法记录计入 blocking、索引缺失仍有 ACTIVE 挂载报 degraded，分类与统一审查（`self-evolution-review.js`）一致（包括按 consumer profile 归因的宿主身份，见 `recordedHostForProfile()`）；医生的事件桥残尾裁剪在待补完截断或会破坏 floor tail 证明时拒绝执行；事件桥与冷历史 JSONL 的行摘要扫描共用 1 MiB 分块字节扫描，不把整份文件解码成一个字符串，`state.archives` 的归档完整性校验仍读取归档与封存段的字节（成本随被校验字节增长），`--repair` 只处理 `recoverable=true` 且带 repair 的项。CLI 报告不得与运行时判断不一致 |
| `scripts/acceptance/` | `run-host-acceptance.mjs` 真实隔离宿主验收（自包含安装官方 DSH；`--no-hmr` / `--experience-evolution` / `--cross-entry` 追加对应覆盖；那两个扩展开关的共用白名单 `EXPERIENCE_EVOLUTION_HOSTS` 是**能力门禁**——官方批量工具执行器 `ctx.tools.execute({calls})` 与官方 Include 消费者，早于 `0.2.2-rc.1` 的声明宿主两者都没有；白名单只决定可否尝试，宿主仍须零豁免跑通）；`run-cross-entry.mjs`、`run-web-experience.mjs`、`run-acp-experience.mjs`、`run-desktop-experience.mjs`、`run-desktop-task.mjs`、`run-acp-desktop-control.mjs` / `run-acp-desktop-loop.mjs` 分别取证跨入口消费、轻量经验入口、ACP → Desktop 任务通道与控制链路；`task-benefit.mjs` 是 `taskBenefit` 的 producer（隔离 home 中真实模型配对会话，基线/候选各 ≥3 次，写绑定源码与宿主版本的 artifact；`model-bridge.mjs` 把宿主模型请求转发给本地 `opencode run`，工具执行仍由真实宿主完成），`run-task-benefit-loop.mjs` 用它跑完整闭环（发现探针 → Trial 功能复验 → 度量门禁 → 确认 → canary → stable → fresh consumer → 负证据 → 重启），`fixtures/complete-read-line.host` / `fixtures/complete-capped-read.host` 是两个真实 `read` 损失的候选 Host 源码（`--scenario line|capped`，默认 `line`），`probes/task-benefit-plan-probe.mjs` 只读调用生产 `evolution_plan` 取证；`run-revalidation.mjs` 在宿主升级后为**已发布**的 stable 记录克隆数据根、启动真实 ACP/Web 入口取证，再通过官方 `revalidate` 采纳已审阅证据（`--apply` 是既有一步路径，不用于该流程采纳；可重复的 `--profile acp|web` 只引导选中入口，对其余入口不写激活证明也不写宿主事实，默认仍验证两者并要求同一份宿主事实），`revalidation-plans.json` 是每条记录的一次确定性只读工具调用计划（见 `docs/revalidation.md`）；`probes/` 是这些 runner 驱动的宿主内探针（`core` / `lifecycle` / `body` / `promotion` / `retry` / `shared-experience` / `experience-evolution` / `cross-entry-promotion` / `cross-entry-consumer` / `acp-desktop-task` / `consumer-abort`；除 `acp-desktop-task` 按名用官方 `ctx.tools.get` 解析目标工具、不读目录外，其余逐个静态 import `cordis-compat.js` 的同一目录读取器读工具），`probes/live-apply-race-probe.mjs`、`probes/hmr-transaction-probe.mjs`、`reproduce-hmr-startup.mjs` 与 `reproduce-consumer-shutdown-state.mjs` 复现宿主“实时应用能力”启动竞态、`0.2.2-rc.1` 至 `0.2.2-rc.5` HMR 事务缺口与 consumer 关闭窗口（诊断用，不属于验收流程）；`desktop-version-probe.mjs` 只读验证 Desktop 版本身份 |
| `scripts/release/` | `pack.mjs`（本地打包）、`verify-package.mjs`（`pack:check`，开发/发布两种语义）、`verify-artifact.mjs`（字节校验与 `--content-only`）、`verify-provenance.mjs`（tag 与来源）、`publish-artifact.mjs`（**写** `release/` 固定点）、`release-lib.mjs` 与 `pin-relation.mjs`（摘要、条目、固定点关系的共享实现） |
| `scripts/benchmarks/` | 可复现性能基准：domain 写路径/回放/retention、冷档案、事件桥、诊断、经验检索、启动内存、经验入口模块图与结论查询增长等；对应数据与收益边界写在 `docs/performance/` |
| `scripts/setup-experience.mjs` | 多 profile 安装器（bin `dsh-evolution-setup`）：只维护托管标记块，按 profile 启用 experience / history / orchestrator / promoted-consumer / desktop-task 行并保持 HMR 关闭；包以内容摘要缓存后用官方 CLI 安装，失败即停止并报告已完成项（不是原子事务） |
| `scripts/shared-plugins.mjs` | 跨入口发布记录操作（bin `dsh-evolution-shared`）：只读 `list`、逐 profile `disable` / `enable`、清除 sticky 失败的 `reset`，以及宿主升级后采纳隔离验收证据的 `revalidate --evidence <json>`（只采纳已与撤销快照一起审阅的证据；`--apply` 不用于该流程） |
| `scripts/import-evolution-data.mjs` | 旧 preset / Dockyard 快照迁移 |
| `scripts/migrate-experience-store.mjs` | 共享经验库一次性离线迁移 CLI（bin `dsh-evolution-experience-migrate`）：`--dry-run` / `--json` / `--backup` / `--no-backup` / `--no-vacuum`，以及独立的 `--install-conclusion-index`（schema 1/2 上幂等安装结论部分索引，可与 `--dry-run`/`--json` 配合）；退出码 0 成功或无操作、1 拒绝、2 失败 |
| `.github/workflows/` | `ci.yml`（单测矩阵 22.19.0 / 24.x + package + 十宿主验收，`0.2.2-rc.1` 至 `0.2.2-rc.5` 与 `0.3.0-rc.1`、`0.3.0-rc.2` 带 `--no-hmr`）、`codeql.yml`（Code Scanning）、`release.yml`（校验 tag 并创建 **draft** Release，不重建产物） |

### 测试与发布数据

- `test/`：Node 原生测试（`.test.mjs` / `.test.js`，当前 269 个测试文件（另有 41 个 fixture／helper 文件，共 310 个 js／mjs））。根目录以 `review-fix-*` 命名保留各轮评审的回归，`test/domain-storage/`、`test/dockyard-domain/`（含 `continuous/`）按层分组，`test/fixtures/` 与各目录的 `*-baseline.js` 是差分等价性基线。`test/fixtures/include-compat/` 带 Include `1.1.0` / `1.2.0` 两套隔离安装前缀的 fixture（peer 冲突，不能共用一套）。
- 回归测试并入该模块既有的测试文件；新增独立测试文件需要一条理由（跨模块、需要独立 fixture、需要独立进程）。`test/` 根目录现有的 46 个 `review-fix-*` 文件、10,997 行，就是缺这条规则的产物。
- `test/workflows.test.mjs` 断言 CI 形状（作业集合、作业级堆上限、验收矩阵），`test/release-pin.test.mjs` 判定工作树与固定点的关系。
- `release/`：随仓库固定的发布产物（每个候选一个 tarball，历史候选保留）、`manifest.json`、`SHA256SUMS`。**不要手工编辑这些文件。**
- `docs/evidence/`：与固定产物对应的验收记录；`docs/performance/`：性能数据与收益边界；`docs/shared-plugins.md`：跨入口发布记录与 consumer 状态；`docs/revalidation.md`：宿主升级后已发布 stable 记录的取证与采纳；`docs/design/`：统一经验存储、经验驱动进化、ACP → Desktop 控制与统一只读检查的设计；`docs/core-reliability.md`：rc.5 时期的恢复边界探索记录，不是当前合同。
- `dist/`：本地产物输出，不入库。

## 3. 开发约定

- 只做必要修改，不做与目标无关的重构；保持既有持久化格式、API、默认行为与授权边界。
- 性能改动必须能复现：给出交替 A/B 数据、收益边界，并把复现脚本与原始数据写入 `docs/performance/`。被反例击穿的方案要显式撤回并固化为回归用例，而不是悄悄删除。
- 修改 `lib/dockyard-domain/` 下的 `stateStore` / transaction 合同时，先读 `lib/dockyard-domain/PORTS.md`：`inlineSerialization: true` 只有在 transaction 同步捕获全部 payload 字节时才可标记。
- 新增宿主接口依赖时，必须在 `lib/cordis-compat.js` 分类，并让 `runtime.internal-api` 能探测到它。
- 注释与文档只描述代码实际做的事；不写"已完成"而未经执行的验证结论。
- 文档也是被测对象：`scripts/release/verify-package.mjs` 断言 `README.md` 提到当前版本与每个受支持宿主版本，并保留安装 / 诊断 / 升级 / 回滚 / 卸载说明。改 `README.md` 或 `COMPATIBILITY.md` 后跑 `npm run pack:check`（它同时报告工作树与固定点的关系）。

## 4. 必须保留的不变量

1. **不建第二套运行时。** 不创建自己的 registry、resolver、生命周期管理器或 effect tracker；一切经由官方 Cordis API 与官方 runner。
2. **先恢复、后加载。** 中断的磁盘事务必须在 Include 加载任何子项之前恢复。未知或损坏的持久状态**不得猜测、静默合并或删除现场**。晋升 journal 的阶段判定只有一份：`classifyPromotionJournal` 把 `prepared` / `committing` / `canary-observing` / `stable-committed` / `committed` / `rollback-failed` 映射到各自的恢复状态，其余（含缺失阶段）是 `state-unknown`；doctor 对它报 `blocked` 且不提供 repair，`recoverInterruptedPromotion` 与 canary 读取（`readCanaryJournal`，被 `observeCanary` / `verifyStartupCanary` 使用）共用同一拒绝，未知阶段、边界违规与 `rollback-failed` 都不得回滚或删除现场。改动判定时必须同时移动 doctor、启动恢复与 canary 读取，不要只改一边。
3. **Trial 基线只捕获一次，且同一进程只有一个 Trial。** 恢复基线在 Trial 首次修改运行时之前同步捕获，后续步骤不重建；因此 Trial 期间的真实并发漂移必须使恢复校验失败，并在 `revert` / `promote` 路径上保留目标锁。因为基线描述整份运行时，两个并存的 Trial 无法同时恢复（任一方的基线都早于另一方的 plugin，双方都会被判成漂移、两个 claim 都保留），所以 `trial()` 在 `assertRuntimeAvailable()` 中以 `E_EVOLUTION_RUNTIME_BUSY` 拒绝第二个占用运行时的实验（`targetsAcquired === true` 或处于 `trial-starting` / `trial` / `trial-awaiting-approval` / `measured`）。Trial 的 `define` / `run` 失败路径只有在**证明过**清理时才释放目标锁并丢弃记录：`undefine` 返回 `ok:true`，或 `define` 根本没有返回 plugin id（没有可清理的对象）。`undefine` 返回 `ok:false` 或抛错时记录保留在 `trial-cleanup-failed` 并继续持有 claim，与 `revert` / `promote` 的同一规则一致。**不证实清理的两个状态必须保持可达。** `revert` 接受 `revert-failed` / `trial-cleanup-failed` 并重跑同一套官方 disposer 与同一条已捕获基线的比较，只有同一份证据通过才释放 claim（`REVERTABLE_STATES`）；把它们当作不可再入的终态会让记录永久占用运行时——之后每个 `trial()` 都以 `E_EVOLUTION_RUNTIME_BUSY` 拒绝，而拒绝信息建议的 “revert or promote” 两者都不可用，一次暂时性 disposer 失败就此停掉整个 session。重试的证据必须按官方 receipt 并集读：`stop` 的 `not-running` / `plugin-missing` 与 `undefine` 的 `plugin-missing` 描述的就是清理要证明的状态（`DISPOSER_PROVED_REASONS`），只认这三个 reason，其余 reason 与任何抛出的 receipt 一律不算证据。同一条可达性也适用于自主观察者的 `cleanupAutonomousTrial()`：它经 `revert` 重试，而不是把未证实的清理报告成终局。`observeAutonomous()` 因此在决定本次事件（包括抑制判定）之前先调用 `recoverAutonomousOccupancy()`，用同一个 `revert` 重试上一轮未证实的**自主**清理：只认带 `autonomous` 标记的记录（显式调用方的实验与等待所有者确认的 `measured` 记录不在其列），证据、基线、claim 与 ownership 规则完全不变，只有 `runtimeRecovered === true` 才释放。重试间隔由 `cleanupRecoveryCooldownMs`（默认 `AUTONOMOUS_CLEANUP_RECOVERY_COOLDOWN_MS` = 30 s）约束，它是观测到达时求值的条件而不是定时器；持续失败、漂移或所有权不匹配时只返回 `unproven` / `cooling-down` 并保留现场，重试本身不会重跑已失败或已抑制的策略（session 抑制与失败记忆仍是终局门禁；环境类失败只是按 `transientRetryCooldownMs` 过期的推迟，见不变量 6）。
4. **晋升门禁是生产权威。** `promotionGates` 的八项无条件证据缺一不可，另有由声明触发的条件证据（`workflowBenefit` / `taskBenefit`，以及任务耦合证据声明 repair 且 `qualityBenefit` 时的 `qualityControl`），它们同样计入 `eligible`；领域 evaluator 只是 advisory + regression veto，不得用它替代门禁。`requireRuntimeRecovery: false` 只用于"运行时尚未恢复"时给调用方看的只读证据视图（measure 响应、等待确认的响应、`domain-evaluator-rollback` 返回、dispose 之前的 `evidenceGates`，以及自主观察者在 revert 前判断候选是否成立）；晋升在 dispose 之后用默认判定（`requireRuntimeRecovery: true`），并同时要求 `disposed.recovered`，所以“运行时已恢复”被两道条件共同强制。
5. **生产晋升必须显式确认。** `confirmation: true` 之外的一切路径（包括 autonomous 观察者）都只能返回"等待所有者确认"。
6. **默认不会自己上生产。** `mode` 默认 `advisory`、`unattended` 默认 `false`，两者只记录在策略报告里；**它们不是自主观察者的前置开关**。观察者是否启动隔离 Trial 由 `autonomousStrategies`、`patternThreshold` 与风险等级决定（只有 `low` + `autonomousPolicy.low === "experiment"` 能走到实验，`medium` / `high` 是硬约束），且无论如何都停在 `candidate-awaiting-confirmation`。不要新增能让观察者自行批准生产的路径。抑制键是「模式 + 策略声明指纹」（`strategyFingerprint`）：同一声明跨 session 仍被已记录失败拦住，改动声明就是新假设；`measured` 且门禁通过的记录由 `pendingAutonomousCandidate` 命中，同一假设不会再启动第二个 Trial；本进程继承的占位（上一个进程在 Trial 之前或期间结束，它描述的那个 Trial 已随进程消失）由一次新的观测释放并重新占位，使该假设重新建立一次隔离 Trial——释放只针对本进程打开存储时就已存在的占位，且只要本进程内仍有记录回答该身份（`measured` 待确认、宿主未批准的 Trial、未证实的清理）就不释放，本进程自己取得的占位也不释放；它既不重建旧 Trial，也不把旧候选当作可晋升证据（`releaseInheritedAutonomousDecision`）；只有环境类失败（target claim 冲突、操作忙、权限/资源错误、被取消的运行、宿主仍在等待批准的 Trial，以及实验建立之前的失败）不写入失败记忆，**也不进入 session 终局抑制**：它们由 `deferForSession` 按 `transientRetryCooldownMs`（默认 `AUTONOMOUS_TRANSIENT_RETRY_COOLDOWN_MS` = 30 s，`0` 仅供测试）推迟同一假设，冷却期内的观测报 `experiment-deferred` / `reason: transient-retry-cooldown` 与 `retryAfterMs`，冷却后的一次观测重新尝试该假设；重试由观测触发、按冷却间隔上界，并与第一次尝试走完全相同的门禁（清理重试、`pendingAutonomousCandidate`、`assertRuntimeAvailable`、target claim），所以一次 `E_EVOLUTION_RUNTIME_BUSY` 在占用者被 revert 后不再让该假设停到重启。session 抑制（`suppressedPatterns`）与失败记忆仍只由真实策略失败写入，`suppressForSession` 会清掉同一身份上的推迟。Trial 自身失败时，环境类错误只留在归档证据里（`archive(..., { learn: false })`），不进持久学习。上面那次「未证实清理的重试」发生在抑制与推迟判定之前，所以一个已经用掉本次 session 尝试的假设仍能把运行时交还给后续假设；它只重试清理，不重跑策略（见不变量 3），环境类失败的推迟则按 `transientRetryCooldownMs` 过期后由后续观测重新尝试。session 抑制键、环境类推迟表、终态实验记录与按模式的观察窗口 / 候选表共用 `AUTONOMOUS_PATTERN_CAP`（200）上限，终态实验记录只在既不持有 target claim 也没有操作中时才被回收（`pruneTerminalExperiments()`）；持久失败记忆有自己的 `maxEntries` 上限。
7. **经验检索/发现只读，且只由显式动作触发。** 入口是 `evolution_plan`（有界发现候选，并明确报告 store 是否可用）、`evolution_propose` 与 `evolution_history`（带 `query`）；不得让定时器、轮询、measurement、canary 或后台模型回合触发它们。自主观察者经 `evolution_propose` 间接触发属于这条路径本身，不是例外。上限只能由调用方收紧，不能放宽。
8. **脱敏边界。** 原始错误文本在进入领域存储前必须经脱敏 DTO；不得把凭据、密钥或用户数据写入日志、证据或产物。同一条边界覆盖**工具错误**：宿主用 `error.message` 生成 tool result（进入会话记录，模型每轮重读），所以 `lib/registration.js` 的 wrapper 用 `redactedToolError()`（实现位于 `lib/error-boundary.js`，registration re-export）把每个拒绝投影成有界、脱敏的消息并保留 `code`/`name`/分类/摘要指纹，而不是原样抛出 runner 回执或 disposer 文本。观测输入（`observeAutonomous` 的 input）只包含 `type`/`code`/`message`/`target` 这层遥测字段，宿主执行上下文（`agent` 的 session / options）只作为第二个参数传递，绝不进入观测流、`inspect` 或持久失败记忆。`ctx.logger.warn` 一律经非抛出的诊断边界（`orchestrator.warn()` / `warnRedacted()`）：抛异常或返回 rejected promise 的 logger 不得改写已经发生的生命周期结果，也不得留下未处理的拒绝。
9. **晋升是 Host-only，且不是安全沙箱。** `evolution_promote` 只接受 Host half，带 `client` 的 Package 直接拒绝（`evolution_trial` 允许 client）。合作式 `Function(hostCode)()` gate **不是**安全沙箱，晋升执行需要可信审批。
10. **发布字节固定。** 发布附件永远是 `release/` 中固定的那个 tarball；发布 workflow 不重新构建，只验证并上传它。普通 CI 会重新打包，但那是为了验证内容一致性与跑验收，不会成为发布字节。
11. **崩溃残件的处理边界。** 运行时只自动回收两类残件：`domain-archive.lock`（按 `acquireArchiveLock` 的既有规则：命名且可证明已死的 owner，或过了 `LOCK_SETTLE_MS` 的无主条目，删除前必须有设备号 + inode + 字节围栏），以及 `ownership/<sha256>.json` 中**同主机、整数 pid、`process.kill` 返回 `ESRCH`** 的 claim（既有规则，每次获取只在首次尝试回收一次）。除此之外 claim 只有两条合法的删除路径：按 `experimentId` 采纳（**在分类之前**，所以同 experimentId 的 claim 无论 hostname/pid 如何都会被采纳而不会被探测或回收），以及所有者 `releaseTargets()` 释放 `experimentId` 与自己匹配的 claim。其余形状（不可读、外地 hostname、缺可用 hostname/pid）**只报告、不作为陈旧 claim 回收**：claim 没有“创建时捕获身份、使用前再证明”的协议，0 字节条目无法与“已取得独占句柄、尚未写入的进程”区分，回收会让两个实验同时持有同一 target。`event-bridge.key` 从不被 **doctor** 写入、读取后也不被任何运行时路径替换：仅在路径**不存在**时由 `storageConfig()` 以 `wx` 创建（并只删除自己本次未写成的条目），已存在的非法密钥永远拒绝启动而非替换。磁盘上无法证明“没有进程正拿旧密钥签名”，所以即使没有 MAC 也只能由操作者按 `data.key` 的指令处置。doctor 自身从不删除或改写 claim 与密钥；与残件相关的 repair 是 `domain-stale-lock`、`event-bridge-trim-partial-tail`、`domain-orphan-staging` 与 `migration-staging-cleanup`，各自只处理自己能证明的现场，其中 `domain-stale-lock` 只走运行时同一套 `withArchiveLock`，`migration-staging-cleanup` 只有在 manifest 记录的每个目标都存在且不可变证据仍匹配时才被提供，并在实际删除前重新验证一遍（staging 可能是缺失目标的唯一副本）。**同一路径只允许一套协议**：`ownership/` 的读取由运行时与 doctor 共用 `parseTargetClaim` + `classifyTargetClaim`（连步骤顺序都相同），archive 锁由 `inspectArchiveLock` 与 `withArchiveLock` 共用同一分类器；新增旁路解释就是第二条协议。（上面两条 reclaim 规则与整个跨进程协议一样，前提是同一个数据根、同一个 hostname 与 PID namespace；跨命名空间共享数据根不在支持范围内。）
12. **知识身份带 `__proto__` 的键不能折叠，且必须在整条链路上作为自有数据属性保留。** `knowledge.js` 的 `compactValue()`、`memory.js` 与 `observation.js` 各自那处 `redact()` 和聚合里的动态键写入都必须用 `Object.fromEntries()` / `Object.defineProperty()` 定义自有属性；赋值到 `{}` 会把 JSON 自有的 `__proto__` 交给原型 setter，静默丢键（对象值还会让输出把 payload 当成原型，后续字段读因此继承到 payload 从未自有的字段），使两个不同事实共享一个 `knowledgeKey`，或让内存身份与持久化重载身份漂移。`lib/domain-storage.js` 的聚合投影只对**去键副本**做结构校验（接受/拒绝与 issue 的 `code`/`path`/`message` 不变），返回并持久化的文档保留该键；删掉它就是删身份。摄取、聚合、保存、重载与冷档案必须给同一载荷同一个身份。不含自有 `__proto__` 的载荷必须逐字节保持旧身份（`test/dockyard-domain/knowledge-identity-equivalence.test.js` 的固定产物 pin 与 `knowledge-proto-key-identity.test.js` 的差分），已折叠的旧记录不迁移、不猜测。`constructor` / `toString` 等非访问器原型名是普通自有键，不能与 `__proto__` 混为一谈；事件 ledger / marker 对原型名 marker 的 fail-loud 拒绝是另一条刻意边界（`test/domain-storage/ledger-merge-differential.test.js`、`marker-table-special-keys.test.js`），不要顺手放宽。同一条要求适用于 `lib/orchestrator.js` 的三个对象投影/合并边界：`toLosslessJson()`、`safeErrorEvidence()`（`cleanupProof` / `recoveryProof` / `rollbackResult`）与 `mergeEvidenceSources()` 的 `mergeLatest` 也必须用 `Object.fromEntries()`（或 `Object.defineProperty()`）定义自有属性；赋值到 `{}` 会丢键、把 payload 换成输出对象的原型，让后续字段读继承到 payload 从未自有的值（证明里只写在自有 `__proto__` 下的 `status` 就能伪造 `runtimeRecovered`）。不含自有 `__proto__` 的输入必须逐字节保持旧输出（`test/review-fix-lossless-projection-and-evidence-special-keys.test.mjs` 的固定字节 pin 与 pre-fix 差分）。
13. **事件桥追加是跨进程互斥的，且不猜尾字节。** 锁是 `<log>.append.lock` 目录，内含 `{token,pid,hostname,acquiredAt}`：同主机且 pid 存活的所有者**永不**回收（一次慢 fsync 不能放进第二个写者）；`process.kill` 返回 `ESRCH` 的条目立刻回收；无主或外地主机条目才按 `EVENT_BRIDGE_LOCK_STALE_MS`（2000 ms）判定。回收必须先取得**同级** `<lock>.reclaim` 标记（`open(..., "wx")`），并在持有标记**之后**才读取 owner 与 age——标记不能放在锁目录内，否则创建标记会刷新用于判定陈旧的 mtime，且第二次回收者能用缓存的 age 删掉第一个回收者刚建好的新锁；崩溃留下的标记超过 `EVENT_BRIDGE_RECLAIM_STALE_MS`（10 s）可删。放弃获取时以带 `E_EVENT_BRIDGE_APPEND_LOCK_BUSY` 码的错误报告（调用方只把这个码当可重试）。释放只删 token 仍匹配的锁。锁自身的簿记使用模块加载时捕获的 `fs.writeSync`，宿主或测试替换它不会卡住锁。追加前必须确认尾字节：若文件不以 `\n` 结尾，最后一行必须能被验签为完整信封才补分隔符，否则**拒绝追加**（绝不把两条记录粘成一行）；pending 追加只在按 `dev`+`ino` 复核身份、并逐字节比对已落盘前缀之后才继续，尾部扫描上限 `EVENT_BRIDGE_TAIL_SCAN`（1 MiB）。
14. **晋升 journal 的变更计划必须自证是本次事务写的。** `checkJournalBoundary` 在包含性之外还要求：计划非空、无重复目标、每个 file 记录命中三份计划文件之一（composition、`EVOLUTION.md`、`archive/experiments/<experimentId>.md`）、path 记录**恰好**是 `<pluginRoot>/dsh-evolution-promoted-<sha256(experimentId) 前 12 位>`、`experimentId` 匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`。只有包含性时，`records: []` 会删掉唯一证据后报 `rolled-back`，命名 `presetDir` / `dockyard` / `knowledge` 的记录会让恢复删掉全部持久知识。计划、CAS 基线与备份必须来自**同一次捕获**（旧顺序先建计划再读字节，中间的编辑会被静默覆盖），备份走持久写入而不是未 fsync 的 `copyFile`。
15. **脱敏投影必须是有界的线性扫描。** `redactJsonParseMessage()` 用一次前向游标代替正则：取**最后**一个 `is not valid JSON` 后缀、取**第一个**引号，若引号在后缀之前则保留引号前的内容、丢掉引号到后缀之间的片段（包括 V8 在片段前放的分隔符：逗号与空白）再拼回后缀；超长输入因此不会回溯也不会携带原字节。任何新增的"从错误文本里抠片段"的逻辑都不得引入在被控数据上回溯的正则。`REDACTION_TEXT_BOUND`（64 KiB）仍是唯一的有界输入开关：超过它的文本以 `withheldTextMarker` 代替而不是被截断。
16. **容量回收只走显式 `reclaim()`，顺序即安全论证。** 端口只有 `reclaim({ confirmation: true })` 会删除已知可回收的字节（`dryRun` 只读、无确认直接拒绝）。归档侧复用 `compact()` 的语义与完整性门禁（`#rewriteArchives` 的 9 类 finding 拒绝），被替换的 sealed 段以 `pending.files` 的 `removed` 条目发布：只允许段文件形状，条目携带提交时读到的 `bytes`+`sha256`，安装时先验证全部替换与全部删除再发布，删除排在新文件安装之后，重复重放是 no-op。日志侧顺序不可交换：先把被丢弃记录携带的 promotion/measurement 事实写进 evidence sidecar（写失败即中止），然后提交裁剪后的 `applied` 与 `retention` floor（`prior` = 计划时整份日志的 keyed digest 与字节数，`tail` = 截断后保留前缀的 keyed digest，`markers.chain` = 被裁 marker 的 keyed 链），**提交之后**才在 append lock 下原子截断。“floor 已提交、截断未发生或被打断”是下一次 replay 幂等完成的已提交事务（`completeEventLogTruncation`：先核对文件仍以 `prior` 开头，再重写并核对 `tail`），所以这个崩溃窗口不会变成永久拒绝；反过来（先截断、后提交）会让 floor 描述已经不存在的字节，而下一轮的保留尾部与上一轮 floor 的 `tail` 没有可证明的关系，第二次回收崩溃后即不可恢复。当被裁记录与保留记录逐字节相同时（事件桥 at-least-once 下可达），保留尾部恰是 prior 文件的前缀，仅靠摘要无法区分「截断待补完」与「截断后追加重建相同前缀」：ambiguous floor 在 `prior` 上额外记录计划时的 dev/ino，分类器据此判定——同代且完整 prior 摘要匹配为 `deferred`（补完截断），异代（`rename` 已发布新 inode，后续追加保持该 inode）只按 tail 前缀判 `already-truncated` / `unknown`，故同一字节前缀在新代际下不会被再次截断；dry-run 与 doctor 的残尾裁剪同样先问该分类器，pending 截断时拒绝裁剪以免破坏 tail 证明。replay 在没有可信 checkpoint 时要求日志要么以 floor 尾部开头，要么**恰好**是 floor 记录的 `prior` 文件（后者由 `completeEventLogTruncation` 幂等补完那次已提交的截断）；两者都不是就以 `E_DOMAIN_EVENT_LOG_FLOOR_MISMATCH` 拒绝吸收，空文件也不例外（空日志不能证明保留字节没丢，接受它会让下一次追加造出永远对不上 floor 的头部）——裁剪 marker 之后无法再把一条老记录与它的去重身份对上，宁可不吸收也不能重放；这个拒绝没有”猜测式修复“，操作者只能恢复那段被保留的字节或换一个数据根。没有可信外部化器时拒绝截断；证据身份不是安全文件名成分时整体拒绝（`E_DOMAIN_EVIDENCE_ID_UNSAFE`）；没有 floor 时 `digestApplied` 与 checkpoint 字节保持不变。已知边界（不修，写在这里以免误读）：(a) 回收后的领域文档带 `retention` 键，旧版本插件的 strict global schema 会拒绝它，所以**回收后不可降级**；(b) 被裁 marker 的 eventId 不再参与 `E_DOMAIN_EVENT_ID_CONFLICT`：同一身份重新发出时，领域 ledger 会以新 MAC 重新吸收它，而 memory 自己的 4096 条 marker 窗口仍按 id 认得它、于是把记录效果当重复跳过（`applied: 0, duplicates: n`）；两者都不再抛冲突，`test/retention-log-floor.test.mjs` 钉住了这个边界；(c) 段目录里 `.tmp` 形状的 seal 残件既不进变更清单也不被删除，回收照常进行，doctor 的 `state.archives` 报 degraded 并保留现场；(d) doctor 的 `state.retention-floor` 使用运行时同一只读分类器，按 pending 优先读取已提交 floor：保留尾部为 ok、待截断原文件为 degraded、缺失或不匹配为 blocked，不提供 repair；floor 自身不自洽时先报 `floor-inconsistent`（blocked，附 `floorProblems`，早于文件分类，因为“保留字节还对得上摘要”不能证明这份 floor 可信）：被裁 marker 数为 0 却带链、被裁数大于 0 却带空链、累计丢弃字节小于自身最后一次丢弃、`prior` 与 `tail` 摘要相同；pending floor 落后于已提交 floor（被裁数或累计丢弃字节更小、或丢掉已提交的 log 声明）同属这一项，因为 `installPending()` 会用它覆盖已提交 floor。证据里同时给出 `floorSource`、floor 计数器投影，以及在 floor 存在时才列出的回收临时残件（`<log>.<hex>.reclaim.tmp`，只报告不删除——缺日志时它可能是保留字节的唯一副本）。(e) 有 floor 且**确实需要补完已提交截断**时，如果另一个写者持有 append lock，`open`/`flush` 以 `E_DOMAIN_EVENT_LOG_BUSY` 失败（可重试，下一次 pass 会补完），不会静默跳过这一轮；已经补完的 floor 不需要 append lock（只有截断会替换日志头部，而它用一次 rename 发布），所以无关的并发写者不会让启动重放或回收失败。append lock 竞争本身以 `E_EVENT_BRIDGE_APPEND_LOCK_BUSY` 命名，只有它被映射成 `E_DOMAIN_EVENT_LOG_BUSY`；截断自身的其它失败（例如临时文件无法创建、保留字节超过上限）保留原来的错误码，不会被伪装成可重试的锁竞争。(f) 二次日志回收先补完上一轮已提交截断，再验证保留尾部；append lock 竞争以 `E_DOMAIN_EVENT_LOG_BUSY` 拒绝新事务，dry run 只读报告 `pending-truncation`，不会把旧文件头的空行当作新 floor 的推进依据。回收没有定时器或后台调用者。(g) ambiguous floor 的 commit→truncate 窗口由真实 SIGKILL 注入验证（`test/retention-process-boundaries.test.mjs`）：子进程持锁提交带代际的 floor 后被 SIGKILL，新进程补完截断、保留截断后重建的逐字节相同前缀、二次恢复幂等且仍可吸收新事件；反证（移除代际识别）即失败。
17. **共享经验库 schema 2 只在显式离线迁移中产生，身份与去重语义不随布局变化。** 新库由 `openSharedExperience()` 直接创建 `events (id BLOB PRIMARY KEY, digest BLOB NOT NULL) STRICT, WITHOUT ROWID`（`user_version=2`）；写入时把 64 字符小写 hex 的**完整** SHA-256 id/digest 以 `Buffer.from(hex, 'hex')` 绑定为 32 字节 BLOB，读取时用 `Buffer.compare` 比较，不得依赖 SQLite 隐式类型转换。schema 1 库在普通启动下保持原 TEXT 读写（`schemaVersion=1`），普通打开**永不**迁移、不创建备份。唯一转换入口是 `lib/shared-experience-migration.js` / `scripts/migrate-experience-store.mjs`：先 `PRAGMA wal_checkpoint(TRUNCATE)` 要求 `busy=0` 且 WAL 为 0，再 `BEGIN EXCLUSIVE`，锁内重读版本并再次确认 WAL 为 0（否则 `E_EXPERIENCE_MIGRATION_BUSY`，避免备份快照缺帧）；锁内按 id 排序流式校验全部 hex、写入 `events_next`、用 SHA-256 指纹比对源/目标事件与 knowledge 前后指纹，然后 `DROP`/`RENAME` 并设置 `user_version=2`，单事务提交。提交前从 checkpoint 后的主库文件写 `0600` 备份（temp + fsync + rename；既有备份不匹配时拒绝覆盖）；备份路径按 **dev+ino** 判定，与主库同 inode 的硬链接必须拒绝，复用会把唯一 schema 1 恢复副本一起改写。决定成败的完整性指纹必须在 COMMIT 前成立；COMMIT 后的校验只做结构性判定（schema 2 形状、事件与 knowledge 计数不减少、`integrity_check`），因为新宿主可以在提交后立即追加事实，精确指纹比较会把成功迁移误报为失败（`E_EXPERIENCE_MIGRATION_DATA` 只表示转换真的缺行）。提交后才 checkpoint + `VACUUM`（仅迁移脚本显式执行，日常写入路径绝不 `VACUUM`）。失败或中断必须回滚到未改动的 schema 1（`SIGKILL` 后只允许完整 v1 或完整 v2）；迁移后旧版本以未知 `user_version` 拒绝打开，仍在运行的旧进程的 TEXT 写入被 `STRICT` 拒绝，不会产生混合格式账本。永久去重与同 id 冲突语义必须与 schema 1 完全一致（`test/shared-experience-schema-v2.test.mjs`、`test/shared-experience-migration.test.mjs`、`test/review-fix-shared-experience-migration-backup-and-postcommit.test.mjs` 钉住）。结论部分索引 `knowledge_conclusions_recent` 只由新库创建或显式离线命令 `--install-conclusion-index` 安装：普通打开/读写路径绝不补建、不扫描、不迁移，历史无索引库继续以原全表扫描工作且结果不变；安装不改 `user_version`、表集合或数据，仅新增一个可由 `DROP INDEX` 删除的索引对象，schema 1/2 与旧 baseline 均可继续打开/读写（`test/shared-experience-conclusion.test.mjs`、`test/shared-experience-migration.test.mjs` 与基准差分钉住）。

## 5. 验证要求

从仓库根执行，按变更选择必要检查：

```sh
npm ci --ignore-scripts                          # 需要安装依赖时；与单测 CI 一致
node --max-old-space-size=4096 --test test/trial-recovery-boundary.test.mjs  # 聚焦测试示例
NODE_OPTIONS=--max-old-space-size=4096 npm test  # 仓库回归入口；堆上限是硬要求，见下条
npm run pack:check                               # 开发阶段：分发内容、权限、锁文件、文档一致性 + 工作树/固定点关系
npm run pack:check -- --release                  # 发布阶段：额外要求工作树就是固定内容（漂移即失败）
npm run release:verify                           # 固定产物：字节 + 内容摘要 + 条目 + 权限
npm run release:verify -- dist/<build>.tgz --content-only   # 本机重建只比内容
node scripts/release/verify-provenance.mjs --tag vX --require-source-commit
```

- `npm test` 展开为 `node --test "test/**/*.test.mjs" "test/**/*.test.js"`。`pack:check` 两种模式都执行 17 项检查：开发模式包含“固定点描述自己的提交”与“工作树是固定点或已提交后继”，`--release` 把这两项换成“固定点固定本树内容”与“工作树构建出固定内容”。验收证据按两条通道核对：固定点 `verifiedHosts` 里的宿主核对 `release/` 固定产物（内容与字节），工作树新增的宿主核对本树构建的内容（新增宿主没有固定产物可比，只核内容摘要）；固定点的 `verifiedHosts` 还必须等于固定产物 `package.json` 声明的宿主集合。它把"工作树是固定点的已提交后继"作为独立结论打印，所以读结果时要区分"17 项通过"与"这棵树就是发布产物"；分发文件存在**未提交**改动时它一律失败。
- **分发文件的验证顺序**：改动 `package.json#files` 覆盖的文件时，先跑受影响的聚焦测试，再本地提交；之后才运行全量 `npm test` 与 `npm run pack:check`（若本任务需要）。二者校验的是已提交内容，`test/release-pin.test.mjs` 在未提交工作树上会以 `this tree ships uncommitted changes` 失败，这是预期结果，不要在提交前用它判断回归。

- **全量测试必须带 V8 堆上限，不要裸跑 `npm test`。** 2026-10-20 的实际事故：用 `/tmp/nodedist/v24.9.0/bin/node` 跑全量套件时，单个 `node --test` 子进程累计分配约 200 GB 匿名内存（`JetsamEvent` 中 `rpages` = 13,002,874 × 16 KB ≈ 203 GB，`largestProcess` = `node`），被内核以 `memorystatus: killing ... due to low-swap` 强杀，连带弹出「应用程序内存不足」并清理 `cfprefsd` / `suggestd` / Dock 相关等系统进程。01:28–09:19 间共触发 4 次，峰值稳定在约 201,9xx MiB。事故记录把这归为确定性的无界分配；该归因本身没有被本轮验证，边界见 §5 最后一条与 `docs/performance/oom-localization.md`。
  - 全量回归用 `NODE_OPTIONS=--max-old-space-size=4096 npm test`；单文件用 `node --max-old-space-size=4096 --test <file>`。不得用 `--no-max-old-space-size` 或空 `NODE_OPTIONS` 覆盖该上限。
  - 不得用临时下载的 Node 发行版（如 `/tmp/nodedist/v*/bin/node`）跑全量套件 —— 那正是本次事故的触发方式。多版本验证走 `package.json#engines` 声明的范围，并保留堆上限。
  - 出现 `RangeError: Maximum call stack size exceeded`、正则回溯超时或 RSS 单调增长时立即中止、不要重试；先二分到单文件，并确认 `REDACTION_TEXT_BOUND`（`lib/error-boundary.js`）这类输入边界仍然生效。
- 单文件二分**已完成（有界）**：`docs/performance/oom-localization.md` 记录了对 95 个测试文件逐个起独立进程组的复测（`--max-old-space-size=4096`、2 GiB RSS 上限、300 s 超时），全部通过，峰值最高为 `test/dockyard-domain/continuous/continuous.test.js` 的 459 MiB，没有任何文件被上限杀掉（该复测对应当时 95 个测试文件；当前套件为 269 个）；与此同时，事故点名的 8 MiB 病态 `\x` 输入在当前规则表上（绕过 64 KiB `REDACTION_TEXT_BOUND`）只需 27 ms、RSS 增加 9 MiB、不再抛错。结论的边界要说清楚：在本次环境（Node v26.12.0）与当前代码上，那次无界分配与事故点名的 `RangeError` 都无法复现；事故时的 Node 发行版与工作树、以及产生它的中间规则表版本都没有留存，所以这不是对历史根因的定论。「`rpages` ≈ 203 GB」那个具体数值也**未复现**，不要把它当作已被验证的上界。CI 的单元测试作业现在通过作业级 `NODE_OPTIONS` 强制执行同一个上限（`test/workflows.test.mjs` 断言），定位与复测都必须继续在带堆上限的前提下进行。
- 改动 **trial/teardown、跨进程锁、CAS、journal、canary 或重启恢复**时，必须补对应失败路径测试。
- 真实宿主验收：`npm run acceptance:host -- --host <version> --out <evidence-path>`。基础覆盖（安装、lifecycle、promotion、doctor 等）由所有模式共用；它会安装依赖并生成证据，**必须使用隔离 runtime/home**，不得触碰正式 `DSH_HOME`。
- 附加验收：`--experience-evolution` 与 `--cross-entry` 各自追加独立覆盖、互不替代，但都复用同一次运行的基础覆盖。需要两项时在同一次调用中同时传入，基础步骤只执行一次；不要先跑一次基础验收、再分别跑两项。跨入口模式（`--host 0.2.2-rc.5 --no-hmr --cross-entry`）在真实 Web / ACP 入口证明 consumer 只挂载一次、不兼容记录被跳过、源码篡改与撤销生效；该覆盖同样只使用隔离 runtime/home。
- 宿主升级后的 stable 记录重验证分两步：先用 `node scripts/acceptance/run-revalidation.mjs --home ~/.dsh --out <evidence>`（不带 `--apply`）取证，并把证据与撤销状态快照、取证前的 `published.json` 摘要一起人工审阅；再运行 `node scripts/shared-plugins.mjs revalidate --home ~/.dsh --evidence <evidence>`，只采纳已审阅的证据（采纳前需重查快照与摘要并确认人工禁写窗口）。runner 只克隆数据根取证、从不改写插件源码，`--out` 默认写到 `docs/evidence/revalidation-<host>-<date>.json`（同宿主同天会覆盖，再次取证必须换文件名）。`run-revalidation.mjs --apply` 是既有的一步“验证并立即采纳”路径，不用于本流程采纳；细则见 `docs/revalidation.md`。
- Desktop 版本身份验证（只读、不安装/重启正式 DSH）：`ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" scripts/acceptance/desktop-version-probe.mjs --out <evidence>`；证据按 `<electron-resources>` 脱敏。
- task-coupled 收益闭环（隔离、真实模型与真实 Desktop/ACP；不得触碰正式 `DSH_HOME`）：`npm run release:pack` 后运行 `node scripts/acceptance/run-task-benefit-loop.mjs dist/<build>.tgz <evidence.json> --runs 3 --approve "<owner confirmation text>"`。它会产出逐会话证据并执行发现、Trial 功能复验、门禁、确认、canary、stable、fresh consumer、负证据与重启；`--scenario capped` 覆盖 `read` 的字节上限尾部损失（默认 `line` 覆盖单行截断）。证据写入 `docs/evidence/`，不含会话正文或 sentinel 明文。
- 修改任何**分发文件**（`package.json#files` 覆盖的内容）都会改变 `contentSha256`，于是工作树不再是固定点描述的那个包。`pack:check` 默认按开发阶段判定：固定点必须仍然描述它自己记录的 `sourceCommit`（该 commit 在历史中、是 HEAD 的祖先、且发布的内容等于固定内容），工作树要么就是固定点，要么是它的**已提交**后继（逐条点名差异）；未提交的分发改动、浅克隆（缺历史）与“固定点不再描述自己记录的 commit”仍然失败；`pack:check -- --release`（`release.yml` 使用）保持严格语义，工作树不等于固定内容即失败。把漂移转绿的唯一途径是按 `RELEASE.md` 重新构建、重跑宿主验收、再更新固定点，**不手工伪造通过记录**。
- `release:pack` 只生成本地产物；`release:publish` 会更新 `release/` 固定点，不属于只读检查。
- 本机 `npm pack` 压缩字节不一定与已发布 tarball 相同；始终区分字节校验与 `--content-only` 的内容校验。
- 性能或行为改动优先用差分测试（对照固定基线）证明等价，而不只依赖新增用例。
- 只报告本次实际执行的检查；不引用未重跑的历史验收数字。

## 6. 发布边界

- 发布流程与校验命令见 `RELEASE.md`；固定点语义见 `release/manifest.json` 的字段说明。
- 新宿主版本必须**先通过真实安装验收**，才能扩展 `peerDependencies`、CI 矩阵与兼容说明；不得用宽松范围绕过 doctor 的阻断。
- `release/manifest.json` 的 `sourceCommit` 必须是 tag 历史中的祖先，且 source commit、tag 树与 tarball 的 shipped 内容摘要三者相同。
- CI 的 release workflow 只创建 **draft** Release 并上传固定产物，不自动公开；已存在资产的 Release 一律拒绝覆盖，上传不使用 `--clobber`。
- 以下动作属于外部写入，**必须获得明确授权**后再执行：`git push`、创建/移动 tag、创建或公开 GitHub Release、`npm run release:publish`、任何 npm 发布。
- 不读取正式用户数据、密钥、`event-bridge.key` 或旧迁移目录来"补齐"测试；优先使用临时 home。诊断 `--repair`、导入、启停、升级与卸载同样需要明确授权。
- 不提交运行日志、session、凭据、动态 promoted 源码或私有数据。`docs/evidence/` 与 `docs/performance/` 不属于包内容白名单，可发布后写入而不改变发布字节。

## 7. 补丁发布与本机升级的固定序列

发布与本机升级都是容易漏步的流程。下面两段序列是按实际执行顺序写的可复用清单；语义与判据仍在第 5、6 节与 `RELEASE.md` 第 6 节，这里不重复论证。

### 7.1 补丁发布序列

只在不改变 schema、协议、工具面与宿主范围时按此序列走；改变其中任何一项就不是补丁发布。

1. 从 `main` 开 `release/<version>`，确认工作树干净、`baseCommit` 就是当前 `main`。
2. 切片一：`package.json` / `package-lock.json` 的版本号、`CHANGELOG.md` 一节、`README.md` 的版本表与升级 / 回滚文字、`RELEASE.md` 的当前版本与验收小节、本文件。只写本次实际发生的事，不写未执行的验证结论。
3. 先跑受影响的聚焦测试，再本地提交切片一。
4. 切片二：`npm run release:pack`（同一次运行产出两个逐字节相同的包）→ 对每个声明宿主在隔离 `DSH_HOME` 跑 `npm run acceptance:host` 并写 `docs/evidence/dsh-<host>.json` → `npm run release:publish -- --force` 更新固定点 → `npm run release:verify` → `npm run pack:check -- --release`。`release/` 从不手改。
5. 推送前跑 7.3 的四项一次性只读隐私检查；命中或不可判定就不推送，先脱敏。
6. 推送分支、开一个 PR（一个交付组一个 PR），跑独立审核与必需检查。审核 HEAD 必须等于被审提交；交付前重读 HEAD，HEAD 变化即作废结论。
7. 合并提交就是发布提交。打 tag、由 release workflow 产出 **draft**，逐字节核对 draft 附件与 `release/SHA256SUMS`、`release/manifest.json` 一致后再公开；条件不满足就停，不猜。
8. tag 存在后跑 `node scripts/release/verify-provenance.mjs --tag v<version> --require-source-commit`。

### 7.2 本机升级序列

只在获得授权、且升级不会打断活跃会话时执行；否则停在安装之前并如实报告。

1. 先取已发布且校验通过的 tarball（`SHA256SUMS` 与 `manifest.json` 三者一致），不安装本机临时构建。
2. 在 `DSH_HOME` 的备份目录里备份 profile 文件与 promoted 记录；`event-bridge.key` 只记哈希，**不复制**。
3. 用文档化的官方 CLI 逐 profile 升级（`dsh plugin --profile <p> add <tarball>`），只覆盖被要求升级的 profile。
4. 升级后核对：版本号、托管启用 / 禁用标记块未被改写、记录的数据摘要未变。
5. 在真实运行的入口里取证（工具面已注册、既有 stable 插件未被要求 repair），不以 CLI 报 `blocked` 代替真实入口证据。
6. 回滚是把上一个版本的 tarball 用同一命令装回去再重启；先确认本次发布没有改变 schema，否则按 `RELEASE.md` 的降级边界处理。
7. 本机结果只留在本机；进入仓库、PR 或 Release 说明的只有类别与数量，没有标识、路径与会话原文。

### 7.3 推送前的一次性只读隐私检查

任何公开 push（包括新提交、此前未公开的中间提交及其元数据）、PR / 公开评论、tag、Release 之前都要实查一遍。复用既有发布检查与既有禁止内容规则，不新写扫描器。

| 待公开对象 | 检查方式 |
| --- | --- |
| 本次新公开的文件 | `git diff --name-only <base>...HEAD` 逐个过既有禁止内容规则 |
| 被重写的证据文件 | 真实 `DSH_HOME` 值必须已被替换为 runner 占位符 |
| 实际 tarball 字节 | 复用 `npm run release:verify` 与 `pack:check` 的既有判定 |
| 提交 / PR / Release 文案 | 草稿逐条过同一套规则 |

命中即先脱敏；不能脱敏就不公开。报告只写「文件 + 类别 + 数量」，**绝不回显命中值**。历史公开证据里的本机路径只私报类别与数量，不因此重写历史。

### 7.4 需要明确授权的外部写入

`git push`、创建或移动 tag、创建或公开 GitHub Release、修改 GitHub 仓库设置、`npm run release:publish`、任何包管理器发布、诊断 `--repair`、导入 / 启停 / 升级 / 卸载正式 profile，都属于外部写入：没有明确授权不做，也不以“已经授权过同类操作”推断本次授权。
