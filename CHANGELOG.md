# Changelog

Versions here are artifacts of the standalone `dsh-evolution` bundle. They are
not npm releases: the bundle is distributed as a GitHub Release tarball. The
supported DSH versions are exact alternatives in `peerDependencies`, and a
version is only added there after it passes the full install/boot/upgrade
acceptance: read the entry for the version you install before upgrading DSH.
`0.2.0` is the first stable release; the `0.2.0-rc.*` entries below it are kept
unchanged as the history of that candidate line. `0.2.1` is the stable successor
that adds DSH `0.2.2-rc.1` (Cordis 4.1 / Include 1.1) to the accepted hosts.
`0.2.2` is the stable successor of `0.2.1`: the accepted host set is unchanged
(`0.2.0-rc.2`, `0.2.1-alpha.1`, `0.2.1-rc.2`, `0.2.2-rc.1`, still with host HMR
disabled for the last one), and it carries the merged performance, measurement and
fix work below without adding a host, a persistence format or a tool-surface shape.
`0.2.3` is the stable successor of `0.2.2` and changes only the composition
guard's verb boundary: read-only commands whose arguments merely contain the
words `install` / `publish` (for example test file names) are allowed again,
while real writes and irreversible operations stay denied. No host, persistence
format, tool-surface shape or authorization source changes.

## 0.8.0 — 稳定版

`0.7.0` 的稳定后继：新增随 GitHub Release tarball 分发的显式操作者评估 CLI `dsh-evolution-evaluate`（`evaluation/cli.mjs`）与 `evaluation/` 资产目录，把真实工作负载评估的核心 producer 与模型桥从仓库验收脚本抽到随包唯一实现，并为晋升结论增加由 kernel 派生的可选 `evidenceScope`。相对 `0.7.0` 固定产物，分发内容新增 `evaluation/`、`lib/desktop-task-evidence.js`、`lib/evidence-scope.js`，修改 `lib/desktop-task-host.js`、`lib/orchestrator.js`、`lib/promoted-sharing.js`、`lib/self-evolution-review.js`，`package.json` / `package-lock.json` 的版本、`files` 与 `bin`（新增 `dsh-evolution-evaluate`），加上四份随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；不改变持久化 schema 与 schema 版本、12 个工具及参数结构、授权来源、八项无条件晋升门禁、条件门禁（`workflowBenefit` / `taskBenefit` / `qualityControl`）、所有者显式确认 `confirmation: true`、Host-only 晋升、Cordis 信任根、`engines` 或十四个精确宿主范围。`0.7.0` 及更早的 tag、Release 与固定产物原样保留、未被覆盖。

- **随包评估 CLI、场景资产与版本摘要。** `evaluation/` 随 tarball 分发 `cli.mjs`、`bridge.mjs`、`producer.mjs`、`prepare.mjs`、`verify.mjs`、`scenarios.mjs`、`manifest.mjs`、`manifest.json` 与 `assets/` 下两个候选 Host 源码；CLI 提供 `scenarios` / `prepare` / `check` / `run` / `validate`：`scenarios`、`check`、`prepare`、`validate` 零模型调用并报告 `modelCalls: 0`，其中 `prepare` 每次生成新的随机 sentinel workspace（含 `task.json` / `plan.json` / `binding.json`），生成的 workspace 需保留（不要删除或移动）供 `run` 与后续 Desktop delegate 复用，`validate` 用 Desktop 任务宿主共享的绑定校验与 kernel `validateTaskBenefit()` 复核；`run` 由用户显式发起一次真实配对评估（1 次 run-level pilot isolation preflight + 最小 2×runs 真实会话，保留有限重试与早停），`--workspace` 指向的 workspace 作为真实会话工作目录（cwd）读取 fixtures，`--home` 仍是临时隔离 DSH_HOME 且与 workspace 分离，把 Desktop 可读 artifact 写到指定 channel 的 `task-evidence/<taskId>.json` 或隔离 `--out`，默认拒绝覆盖已有 `complete` artifact（需显式 `--replace`），报告分项 `modelCalls`（含 preflight 实际重试与全部 session attempts）与 `usage`（preflight、所有 session attempts 含 voided 重试、total，取自模型桥真实账单；缺失 usage 时标 incomplete / `complete: false`，不伪造 0）。`evaluation/manifest.json` 记录 `toolVersion`、逐文件 sha256、场景摘要与文件数，每次 CLI 启动与 `pack:check` 校验，缺文件、改字节、额外未列文件或版本漂移 fail-closed。评估 CLI 不是宿主插件，不进入 `cordis.patch.yml`、`lib/index.js` 注入、`exports` 或宿主工具面，宿主运行时不加载。
- **共享绑定校验与旧路径兼容。** 新增 `lib/desktop-task-evidence.js`，把 artifact 的完整性分类与 task / plan / 候选 / prompt / expect / answers / runs / mode 绑定规则抽成 Desktop 任务宿主与评估 CLI `validate` 共用的唯一实现，保留既有 `E_DESKTOP_TASK_EVIDENCE_*` 错误码与校验顺序，不改变 `validateTaskBenefit()` 或宿主拒绝条件。`evaluation/producer.mjs` 与 `evaluation/bridge.mjs` 成为 producer 与模型桥的唯一实现；`scripts/acceptance/task-benefit.mjs` 与 `scripts/acceptance/model-bridge.mjs` 保留为薄兼容包装（导出面、旧 CLI 路径与符号链接入口保持），仓库验收 harness（`run-task-benefit-loop.mjs`、`run-host-acceptance.mjs`、`run-revalidation.mjs` 等）仍不随包分发。
- **`evidenceScope` 适用范围。** `lib/evidence-scope.js` 从已验证来源（task-coupled、workflow probe、工具级 probe）派生可选、只读说明性的 `evidenceScope`，挂在 `decision` 上并经既有持久链保留到 archive（存在时追加 `## Evidence scope` JSON 块）、sidecar、snapshot / hydrate / merge、rollback receipt 与 stable 重建；`lib/promoted-sharing.js` 的 shared published record 顶层新增可选 `evidenceScope`（缺省合法，出现时严格校验形状，重发缺省保留已有），`lib/self-evolution-review.js` 输出有界只读投影（缺失显示 `unproven`）。scope 只含任务/模型/宿主/工具面/轮次等摘要、计数与固定边界文案，不含 prompt / expect / answers / 工具或聊天原文；未验证、capability 或自报来源不生成 scope、保持 `insufficient-evidence`。固定边界明确不声称整体生产收益，局部代表性结果不冒充整体收益；`evidenceScope` 不参与任何门禁或判决，不改变 8 项无条件门禁、条件门禁、owner 确认或 Desktop 唯一权威，旧记录无字段时保持逐字节不变。
- **无自动运行与成本边界。** 新增部分没有后台定时器、watcher、自动探测 Trial、自动 delegate / confirm 或自动模型循环；只有用户显式运行 CLI `run` 或显式 Desktop 流程才会调用模型，不新增预算预确认、Token 硬上限或额外审批步骤。`run` 不执行仓库验收 loop 的 discovery / negative / consumer 额外模型轮次，默认不缩短 prompt、不缓存模型回复；正式晋升仍需完整真实证据，不能用前筛、复用或抽样冒充。后续 Desktop 交互须把 delegate 请求的 `cwd` 指向保留的 workspace，使 Desktop 功能检查与 canary 重放能读取 fixtures；评估工具不自动 delegate，Desktop kernel 仍是唯一权威，所有者仍需显式 `confirmation: true`。晋升后 canary 与真实使用验证只重放确定性 functionalCheck / tool samples / workload，不调用模型桥，无需模型即可完成。隐私边界保持：隔离 home 必须位于临时目录并拒绝正式 `~/.dsh`，并与 workspace 分离；只有最终 artifact 可写入明确指定的 profile channel 根，artifact / 报告不含任务与工具原文，不上传、不跨机、不引入新的外部模型提供者。
- **宿主验收入口与打包校验（不随包分发）。** `scripts/acceptance/run-host-acceptance.mjs` 在安装步骤后从已安装 tarball 直接运行零模型 evaluation CLI 检查（`scenarios`、`prepare`、`check`、`validate --help`，断言 `modelCalls: 0` 且不新增宿主工具），并保留十四个宿主的 21 / 25 / 27 / 28 步矩阵；`scripts/release/verify-package.mjs` 增加 `evaluation/manifest.json` 与 package 版本、文件集合及逐文件 sha256 摘要校验，并同步更新文档断言。
- **文档与版本信息。** 版本号升为 `0.8.0`，`package-lock.json` 根版本与 `bin` 同步；`README.md` 更新当前版本、新增“无需克隆仓库的真实工作负载评估”一节与分发边界说明；`COMPATIBILITY.md` 与 `RELEASE.md` 更新 `0.8.0` 的宿主范围、评估 CLI 边界与验收入口说明；新增 `docs/design/release-workload-evaluation.md`，并更新 `docs/design/task-coupled-evidence.md` 与 `docs/desktop-workflow-benefit.md`。
- **验证与固定状态。** `0.8.0` 的固定产物、固定点摘要与十四宿主真实隔离验收记录由 `RELEASE.md` 发布流程生成并记录，仓库回归按该流程执行；固定点、摘要与逐宿主证据以 `release/manifest.json` 与 `docs/evidence/dsh-<host>.json` 为准。

## 0.7.0 — 稳定版

`0.6.0` 的稳定后继：新增第 14 个精确宿主 DSH `0.4.0-rc.2`，并纳入三项主链路质量修复与两项主链路性能修复。`0.6.0` 及更早的 tag、Release 与固定产物原样保留、未被覆盖。相对 `0.6.0` 固定产物，分发内容改 `lib/cordis-compat.js`、`lib/desktop-task-client.js`、`lib/event-log-checkpoint.js`、`lib/orchestrator.js`、`lib/promoted-consumer.js`、`lib/promoted-sharing.js`，加上版本号与四份随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；不改变持久化 schema 与 schema 版本、12 个工具及参数结构、授权来源、八项无条件晋升门禁、Host-only 晋升、Cordis 信任根、`engines` 或 `package.json#files` 白名单。

- **新增精确宿主 `0.4.0-rc.2`（第 14 个）。** 与 `0.4.0-rc.1` 依赖集合相同：Cordis `~4.3.0`（解析 `4.3.0`）、Include `~1.3.0`（解析 `1.3.0`）、loader `1.3.0`、`js-yaml ^4.3.2`，宿主自身声明 `engines.node: ^24.22.3 || >=26.13.1`；行为差异仅新建文本文件的 POSIX 权限为 `0644`。`package.json` 与 `package-lock.json` 的 `@deepseek-ai/dsh`、`@deepseek-ai/dsh-cordis-host-runner`、`@deepseek-ai/dsh-tools` 三条精确 peer 声明追加 `|| 0.4.0-rc.2`；Include、Cordis、`js-yaml` 范围与本包 `engines` 不变。`lib/cordis-compat.js` 只更新 `ToolsService.getAll` 契约说明覆盖到 `0.4.0-rc.2`，运行时逻辑、schema、工具面、授权、门禁与信任根不变。验收脚本的 `EXPERIENCE_EVOLUTION_HOSTS`、`RC3_CONTRACT_HOSTS` 及 o4 自定义预设 / removed-workflow 探针覆盖 `0.4.0-rc.2`；CI 宿主验收矩阵扩为 14 个宿主，`0.4.0-rc.2` 使用 `--no-hmr --experience-evolution` 与 Node `24.x`。
- **主链路质量修复。** `lib/orchestrator.js` 的回滚 receipt 新增有界脱敏的 canary 投影，并在 2 MiB 压力下逐级裁剪以保留最小 canary 字段，使崩溃窗口重建的归档保留 `## Canary` 证据；`lib/event-log-checkpoint.js` 的 `planLogPrune()` 保留配额只按最近 N 条非空完整记录计算，空行可推进被丢弃前缀但不占 `keep` 配额，不会多删记录或只剩空行，floor / ledger / 认证语义不变；`lib/desktop-task-client.js` 的 `delegate` 检测到同名 state 文件存在但损坏或不可读（`issue` 非空）时立即返回 `E_DESKTOP_TASK_ID_CONFLICT`，不写孤立 inbox 请求、不改 state 字节。
- **主链路性能修复（不主张内存下降）。** `lib/promoted-sharing.js` 的 promoted 源码 / 共享文档读取不再按 1 MiB / 4 MiB 上限预分配：默认摘要路径按 `stat` 大小受限分块，`readFileAtMost()` 打开后按已知 / 实际大小分配并按需倍增扩容，`ENOENT` 不再预分配；错误文本、返回字节、摘要、校验顺序与 `includeSource` 语义不变。`evaluateSharedRecord()` 新增可选 `previousRowsById`，`lib/promoted-consumer.js` 的 `mountOnce()` 每次启动只投影一次 previous activation rows 构建 first-wins Map 并传入主循环与两处 fallback，消除 O(R×A) 重扫；重复行 first-wins、sticky 判定、挂载顺序与写盘输出不变。本机 3 轮×3 样本交替 A/B 实测（基线 `c389f91b`、候选代码 `6ac20419`，`sharingDiagnostics` CPU 中位数 460.859→171.776 ms / 2.68×、wall 219.335→153.473 ms / 1.43×；`consumerStartup` CPU 858.359→276.288 ms / 3.11×、wall 393.517→275.229 ms / 1.43×，两侧指纹一致）如实记录在 `docs/performance/main-chain-read-buffer-and-row-index-20270101.md`；辅助堆增量与 RSS 候选中位数更高，**不主张内存下降**。
- **验证。** `0.7.0` 固定产物、十四宿主验收与仓库回归按 `RELEASE.md` 的发布流程执行；固定点与逐宿主证据以 `release/manifest.json` 与重写后的 `docs/evidence/dsh-<host>.json` 为准。

## 0.6.0 — 稳定版

`0.5.1` 的稳定质量后继：落实 `docs/spec/evolution-quality-10x.md` 的 M0–M11 质量计划（证据权威、结论复用、统计强度、canary / evaluator 口径、只读生产信号、usage 评估保值、审查动作、结构化验收、持久分母与有界发现）。`0.5.1` 及更早的 tag、Release 与固定产物原样保留、未被覆盖。相对 `0.5.1` 固定产物，分发内容改 `lib/capability-usage.js`、`lib/desktop-task-client.js`、`lib/dockyard-domain/evaluator.js`、`lib/dockyard-domain/knowledge.js`、`lib/experience-collector.js`、`lib/experience-plan.js`、`lib/experience-recall.js`、`lib/orchestrator.js`、`lib/self-evolution-review.js`、`lib/shared-experience.js` 与 `docs/audit/replay/capability-usage.mjs`，加上版本号与四份随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；不改变持久化 schema 与 schema 版本、12 个工具及参数结构、授权来源、八项无条件晋升门禁、Host-only 晋升、Cordis 信任根、`engines`、`peerDependencies`（十三个精确宿主）或 `package.json#files` 白名单。

- **M0 质量记分卡与基线。** 新增纯离线 `scripts/benchmarks/evolution-quality-scorecard.mjs`（不随包分发），使用固定语料、开发集 / 留出集与 G1–G6 指标计算基线并记录红灯夹具；不读取正式数据根，不引入第二套 registry / planner。数据与边界写在 `docs/performance/evolution-quality-baseline.md` 与 `docs/performance/evolution-quality-scoring-v2.md`。
- **M1 封堵 legacy 自报证据旁路。** `promotionGates` 只把内核 probe 配对派生（`probeDerived`）或经 `validateTaskBenefit` 校验并标记（`taskBenefitVerified`）的 task-coupled 产物当作可测证据；调用方自报 metrics / window / sampleCount / repeatable / regressionPassed / benefitEvidence / evidenceKind 只进入归档与诊断，`classifyExperimentDecision` 归为 `insufficient-evidence`，`revert` / `promote` 对这类失败以 `learn: false` 不写永久失败记忆或 `failure-learned`。`measure()` 写入 `taskBenefitVerified: true` 与 `verifiedEvidenceSource()` 的 task-coupled 判定共同保证旧归档可读但旧自报不能晋升；八项无条件门禁名称、`confirmation: true` 唯一生产条件与自主观察者停在等待确认均不变。
- **M2 统一结论/假设身份与 loss-kind 作用域。** 结论行增加加法字段 `substantiveDecision` / `substantiveAt`（不覆盖实质证据的中性写入不改变有效判决）；`experience-plan.js` 与 `shared-experience.js` 按归一化问题身份与 loss-kind 作用域复用最新有效判决：旧 `no-benefit` 不再压过同身份较新的 `adopted`，未带作用域的 adopted 不遮蔽未解决的 loss kind。旧库缺字段行继续按历史规则读取，不迁移、不重建、不删除。
- **M3 taskBenefit / workflow probe 统计强度。** `validateTaskBenefit()` 与 `probeSummary()` 增加确定性的配对统计、逐轮回归与不足证据分层（2 的幂 / 符号检验 / 效应量边界）；部分 repair 不挂起 Trial，统计不足记为中性不足证据，只有明确无效或满足门槛的回归才写永久 `no-benefit` / `regression`；不新增样本刷分路径，旧 artifact 继续可读。
- **M4 Canary 与 advisory evaluator 口径对齐。** canary 观测显式记录 `verificationKind` / `healthOnly` / `metricRegressionSource`，纯健康复验不冒充指标回归；`lib/dockyard-domain/evaluator.js` 补齐 task-coupled 指标方向和预算口径，仍只是 advisory + 明确回归 veto，不替代八项门禁；旧 canary 归档与恢复继续兼容。
- **M5 / M6 只读生产信号与 usage 评估保值。** `self-evolution-review` 与 `evolution_plan` 只读接入 usage 投影、consumer 状态、待重验证与结论索引状态，输出有界脱敏的只读字段，不新增扫描、定时器或后台写入。`capability-usage.js` 投影记录 `sourceSha256`；未传 `--assessments` 的重扫只对同源摘要保留已审阅的非 `unknown` 评估并标记 `assessmentCarried: true`，异源或缺失摘要重置为 `unknown`，文档说明源码检出（含该 replay 脚本）与安装包投影的差异。
- **M7 审查动作编排与多候选可见性。** `composeSelfEvolutionReview()` 输出有界只读 `signals` / `productionSignals`，保留 `operator-action → revalidate → repair-stable → restart-consumer → experience-candidate → no-action` 顺序与阻塞性 stable 动作优先，在 `MAX_EXPERIENCE_ACTIONS` 上限内最多呈现 3 个 distinct experience-candidate，并把超限数量记入 `nextActionsDropped`；仍无写操作、无定时器、无第二套 planner。
- **M8 / M9 结构化验收与评分证据强度（`scoringVersion: 2`）。** `evolution_plan` 输出按 loss kind 的封闭指标名 `structuredAcceptance`、`evidenceStrength`（verified / structured / count-only）与版本化评分：`scoringVersion: 2`、`legacyScore`、`score = legacyScore + scoreBonus`，`scoreBonus` 只给 adopted 结论中已测得改进方向的有限 delta（0.01–0.1 有界）；这是 `docs/spec/evolution-quality-10x.md` §5.3 记录并由 H 于 2026-12-30 批准的有限例外（见 `docs/performance/evolution-quality-scoring-v2.md`），无退化历史的既有排序与固定输出逐字节不变，计划拒绝理由与旧评分保留。
- **M10 持久分母、恢复事实与退化检测覆盖。** `experience-collector.js` 只在失败后低于恢复阈值的干净成功里程碑（1–4 次）写 `recordToolOutcome`，以中性 `tool outcome` 行绑定 `failureId`；跨重启由 `latestToolSuccessCheckpoint` 恢复分母窗口，但从不伪造 recovery 或绕过着门槛。结论行与 outcome 行的写放大、并发去重与幂等由既有事务 / 锁边界约束，实测与边界见 `docs/performance/persistent-outcomes-m10.md` 与 `docs/performance/evolution-quality-baseline.md`。
- **M11 有界发现、结论索引可诊断与容量治理。** `discover()` 返回有界 `window` 与 `scanned`；`conclusionIndexStatus()` 只读 `sqlite_master` 报告部分索引是否存在，只给显式离线 `--install-conclusion-index` 建议；普通打开仍不迁移、不建索引、不改 `user_version`，`--install-conclusion-index` 与 `--install-tool-scope-indexes` 保持显式离线与幂等，不新增自动删除或 retention。
- **验收探针同步（不随包分发）。** M1 后 base 生命周期探针不再以 legacy 自报测量作为门禁证据，也不提交合成的 `paired-real-session` taskBenefit artifact：`core-probe.mjs` 断言 legacy 自报被门禁拒绝（`measuredEvidence`/`regressionTest` 为 false），随后用真实非暂态失败 Trial 证明 failure memory 持久化与失败清理；`promotion-probe.mjs` 在具备官方批量工具执行器的 10 个宿主上由 probe 自注册的官方并发安全夹具工具执行真实 baseline/candidate `evolution_probe` 配对并经 `evolution_measure` / `evolution_promote` / canary / 跨重启重放（`mode: "probe"`），三个旧宿主（无批量执行器）验证 legacy 自报被 `promotion-gate` 拒绝、进入 owner 确认门、clean revert 且跨重启无泄漏（`mode: "legacy-refusal"`）；`cross-entry-promotion-probe.mjs` 与 `acp-desktop-task-probe.mjs` 同样改用真实 `evolution_probe` 配对（acp 用 `absentInBaseline` 的候选只读工具 + 对照工具）。`run-host-acceptance.mjs` 按返回的 `mode` 核对 `probe` / `legacy-refusal` 并写入 evidence。追加修复只改 `scripts/acceptance/`，不改变发布 content digest；真实 probe 证据仍由 `--experience-evolution` 覆盖，真实模型闭环仍由 `scripts/acceptance/run-task-benefit-loop.mjs` out-of-band 产出。
- **验证。** 本条目不预写未执行的验证结论；`0.6.0` 固定产物、十三宿主验收与仓库回归按 `RELEASE.md` 的发布流程执行，固定点与逐宿主证据以 `release/manifest.json` 与重写后的 `docs/evidence/dsh-<host>.json` 为准。

## 0.5.1 — 稳定版

`0.5.0` 的补丁后继：纳入 `v0.5.0` 之后 main 上合并的 PR #188（F1–F6）与 #189（A–C）缺陷修复。`0.5.0` 及更早的 tag、Release 与固定产物原样保留、未被覆盖。相对 `0.5.0` 固定产物，分发内容改 `lib/capability-usage.js`、`lib/desktop-task-client.js`、`lib/desktop-task-host.js`、`lib/orchestrator.js` 与 `lib/shared-experience.js`，加上版本号与四份随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；不改变持久化 schema 与 schema 版本、12 个工具及参数结构、授权来源、八项无条件晋升门禁、Host-only 晋升、Cordis 信任根、`engines`、`peerDependencies`（十三个精确宿主）或 `package.json#files` 白名单。

- **#188 F1：Desktop 任务宿主遵循 `config.dataRoot`。** host 把 `config.dataRoot` 传给 `resolveEvolutionPaths()`，数据根不再被忽略；任务通道路径仍从 `dshHome` 派生，两者不互相顶替。
- **#188 F2：不可验证的 canary 义务保持可重放。** 重启时缺少、损坏或无法验证功能检查 / 工具 samples / workload 义务绑定的 canary 任务保留在 `canary-observing` / `promoting` 并给出阻塞警告，不再被终结为 `interrupted` / `E_DESKTOP_HOST_LOST`；每次重放仍重新读取并校验持久 inbox 请求与全部声明描述符，缺项或有篡改时保守停止。
- **#188 F3：canonical row 的统一损坏边界。** 共享经验库的全部 canonical row 读取（`recall`、`discover`、`findConclusions`、工具失败 / 恢复查询）与写路径的上一行读取统一经 `parseCanonicalRow()`，损坏行以 `E_EXPERIENCE_CORRUPT_RECORD` fail-closed，而不是被跳过成空结果或把原始解析错误 / 正文带出边界。
- **#188 F4：归档 metadata 的无损 JSON-v1 编码。** 当旧的分隔符 / 换行渲染会丢失 proposal metadata（例如列表分隔符、换行、首尾空白或显式空标量）时，实验归档 markdown metadata 改用无损 JSON-v1 编码并写入格式标记；旧档案没有该标记，继续按原 trim / split 规则读取，既有档案保持可读。
- **#188 F5：畸形既有 Desktop 任务请求按冲突处理。** Desktop 任务客户端校验既有 inbox 请求（完整请求校验与文件名 `taskId` 一致），并在比较时核对 `protocol` / `taskId` / requester 字段；JSON 语法合法但畸形的请求视为冲突并保留原字节不变，不再被当成可覆盖或同一请求。
- **#188 F6：缺失 coverage 与 legacy coverage 同判。** `classifyUsageProjection()` 把没有 coverage 标记的投影与 legacy coverage 同等分类，与 `readUsageProjection()` 和 `usageZerosTrusted()` 的判定对齐，零调用继续按未知处理。
- **#189 A：Desktop 任务 claim 的 stale 回收竞态。** stale claim 回收在按任务的 reclaim guard 下串行化，持锁后重读 owner 并只在仍为 stale 时删除；claim 携带 per-claim token，`releaseClaim` 只删除仍带自己 token 的 claim，同实例遗留的旧 token claim 才可回收，另一存活实例的 claim 永不抢占。
- **#189 B：部分回滚失败保留 target ownership。** 获取阶段回滚时若无法证明某个已获取 target 已释放，记录保留 `targetsAcquired` 标记；清理、prune 与运行时占用判定统一经 `hasUnreleasedTargetOwnership()` 同时检查该标记与进程内 owner，可重试的记录不会被丢弃或提前回收。
- **#189 C：evidence sidecar 写入失败回滚 prepared journal。** 晋升证据 sidecar 的持久写入移入拥有 `rollbackPromotionJournal` 的事务内，失败时回滚 prepared journal 并幂等恢复本次尝试之前的 sidecar 状态；`promote()` 的失败处理在残留 promotion journal 或 state 目录时保留归档并以 `.failure.json` 记录失败证据，而不是覆盖 journal 拥有的档案。
- **验证。** 本条目不预写未执行的验证结论；`0.5.1` 固定产物、十三宿主验收与仓库回归按 `RELEASE.md` 的发布流程执行，固定点与逐宿主证据以 `release/manifest.json` 与 `docs/evidence/dsh-<host>.json` 为准。

## 0.5.0 — 稳定版

`0.4.2` 的稳定后继：新增对 DSH `0.4.0-rc.1` 的精确兼容（第十三个宿主，保留原十二个精确宿主与全部旧宿主兼容性），并纳入 `0.4.2` 之后已合并的 #184–#186 修复（未回退）。`0.4.2` 及更早的 tag、Release 与固定产物原样保留、未被覆盖。

- **0.4.0-rc.1 的实际代际。** 按官方 `@deepseek-ai/dsh@0.4.0-rc.1` 发布包与隔离安装核对：它声明 `engines.node: ^24.22.3 || >=26.13.1`，解析出 Cordis `4.3.0`、Include `1.3.0`、loader `1.3.0`、`dsh-tools` / `dsh-cordis-host-runner` `0.4.0-rc.1`、`dsh-storage-domain` / `dsh-storage-json` `0.4.0-rc.1` 与 `js-yaml` `4.3.3`。`package.json` 与 `package-lock.json` 的 `@deepseek-ai/dsh`、`@deepseek-ai/dsh-cordis-host-runner`、`@deepseek-ai/dsh-tools` 三条精确声明追加 `0.4.0-rc.1`，Include 追加 `1.3.0`，Cordis 明确追加 `~4.3.0`（保留既有 `^4.0.1` 以覆盖旧宿主）；`js-yaml ^4.2.0` 覆盖 `4.3.3`，`engines.node` 仍为 `^22.19.0 || >=24.0.0`，不放宽宿主自身下限。`lib/diagnostics.js` 的 `SUPPORTED_DSH_VERSIONS` 从声明派生，因此 `0.4.0-rc.1` 为 verified 而不再 `blocked`。
- **宿主接口变化与兼容修复。** Cordis `4.3.0` 的 `ctx.on/once(..., EventOptions)` 对象参数（`prepend` / `global`）、Fiber `committed` / `inertia` / `signal` / `task` 与 `normalizeServiceName()` 点号到冒号归一化已核对；`lib/cordis-compat.js` 新增 EventOptions 公共表面，`fiberIsActive()` 继续读取 `committed`/`store` 回退与 `inertia`/`state`，服务均为无关联的普通名，点号/冒号归一化不改变声明键。Include `1.3.0` 保留 `parseEntryYaml()` / `stringifyEntryYaml()`（无 `entryListSchema`），并暴露 `refresh()`；`lib/promotion-include.js` 继续按命名空间导入并在挂载时按实际导出解析编解码器、记录 `refresh` 能力，缺少 `refresh()` 的 Include 在挂载时显式失败而不是在提交时才发现；`lib/promoted-sharing.js` 的 Include 能力证明同时要求 `refresh`，`lib/cordis-compat.js` 的 Include 状态表面报告实际能力。`dsh-tools` `getAll()` 与批量执行器保持兼容，`lib/cordis-compat.js` 对 `0.3.0-rc.1` 至 `0.4.0-rc.1` 读取同一工具目录投影。0.4.0 移除旧 `dsh-tool-executor-ptc`、`dsh-workflow-ptc`、`dsh-tool-workflow` 及 `workflow` 工具 / `workflowEngine`，本 bundle 不引用这些包，`lib/ptc-transport.js` 适配官方 `@deepseek-ai/dsh-tool-registry-ptc` 根上的默认且唯一的 `scoped-repl` 执行路径；旧 `run_code` 拒绝文案、包装程序与捕获日志信封继续兼容旧宿主。
- **自定义预设与工具注册。** `scripts/acceptance/fixtures/self-evolution-preset.cordis.patch.yml` 将 PTC 根替换为官方 `@deepseek-ai/dsh-tool-registry-ptc` 并移除对已删除工作流/执行器包的引用；新增 `scripts/acceptance/probes/o4-preset-probe.mjs` 在真实隔离宿主中经官方 `@deepseek-ai/dsh-agent-preset` 声明 `self-evolution` 自定义预设，经 `ctx.tools.register()` 注册 `probe_o4_custom_tool`，验证 Standard 会话直接调用自定义工具、自定义预设只暴露 `run_code`、直接调用绑定工具以 `UNKNOWN_TOOL` 被共享判定拒绝、`run_code` SDK 程序分别取回自定义工具与 `evolution_runtime_inspect` 结果，并确认 `workflow` 工具与 `workflowEngine` 服务均不存在。
- **验收探针与 CI。** `scripts/acceptance/run-host-acceptance.mjs` 的 `EXPERIENCE_EVOLUTION_HOSTS` 与 `--cross-entry` 能力门禁加入 `0.4.0-rc.1`，`RC3_CONTRACT_HOSTS` 同时包含 `0.3.0-rc.3`、`0.3.0-rc.4` 与 `0.4.0-rc.1`；共享 `rc3-contract-probe.mjs` 保留 Standard/Chat 可见性与默认 scoped-REPL PTC 既有语义，在 `0.4.0-rc.1` 上追加已移除 workflow 工具/服务缺位断言；新增 `o4-custom-preset-tool-registration` 独立探针步骤。`.github/workflows/ci.yml` 的宿主验收矩阵由十二行扩为十三行，`0.4.0-rc.1` 使用 `--no-hmr --experience-evolution` 与 Node `24.x`。新增隔离夹具 `test/fixtures/include-compat/1.3.0/`（Cordis `4.3.0` / Include `1.3.0` / loader `1.3.0`，不能与 1.1/1.2 共用前缀），CI 与测试安装并使用三套 Include 实包夹具。探针与验收脚本不随 tarball 分发。
- **测试与文档。** 新增/更新 `test/release-integrity-version-range.test.mjs`（`0.4.0-rc.1` true、`0.3.0-rc.5` / `0.4.0` false、Include `1.3.0` true、Cordis `~4.3.0`）、`test/workflows.test.mjs`（十三宿主、Node 下限、三套 Include 夹具）、`test/diagnostics.test.mjs`（精确宿主声明与 supported 证据）、`test/cordis-compat.test.mjs`（EventOptions、Fiber 字段、Include `refresh` 能力与 1.3 编解码器）、`test/promotion-official-include.test.mjs`（Include 1.1/1.2/1.3 实包夹具）、`test/acceptance-cross-entry.test.mjs`（能力门禁与 0.4.0 探针/夹具断言）。`README.md`、`COMPATIBILITY.md`、`RELEASE.md`、`docs/revalidation.md` 与 `AGENTS.md` 同步为 `0.5.0`、十三宿主矩阵、Include 1.3 / Cordis 4.3 代际与 `0.4.0-rc.1` 接口说明；持久化 schema 与 schema 版本、12 个工具及参数结构、授权来源、八项无条件晋升门禁、Host-only 晋升与 Cordis 信任根均不变。
- **验证。** 真实隔离 `0.4.0-rc.1` 验收以 `--no-hmr --experience-evolution --cross-entry` 执行 42 步全部通过（Node `v26.15.1`，`hostModules` 记录 Cordis `4.3.0` / Include `1.3.0` / loader `1.3.0` / `dsh-tools` `0.4.0-rc.1` / `dsh-cordis-host-runner` `0.4.0-rc.1` / `js-yaml` `4.3.3`；最终 `doctor-final` 为 `degraded`、无 `blocked`，原因是跨入口验收后 ACP consumer 待重启与尚无 usage 投影，与既有跨入口记录同形）。证据见 `docs/evidence/dsh-0.4.0-rc.1.json`。其余十二个声明宿主的 `0.5.0` 重新验收与固定产物固定由集成发布步骤执行；本条目只记录本次实际执行的检查。

## 0.4.2 — 稳定版

`0.4.1` 的补丁后继：纳入 `v0.4.1` 之后 main 上合并的 PR #173–#183 与 SPEC 1 验收修复。`0.4.1` 的 tag、Release 与 `release/dsh-evolution-0.4.1.tgz` 原样保留、未被覆盖。本版本不改变 12 个工具及参数结构、持久化 schema 与 schema 版本、十二个精确宿主范围、`engines`、`peerDependencies`、授权来源、八项无条件晋升门禁、Host-only 晋升或 Cordis 信任根；`package.json#files` 白名单条目数仍为 75。相对 `0.4.1` 固定产物，分发内容改 `lib/canary-verification.js`、`lib/capability-usage.js`、`lib/desktop-task-client.js`、`lib/desktop-task-host.js`、`lib/desktop-task-protocol.js`、`lib/diagnostics.js`、`lib/dockyard-domain/knowledge.js`、`lib/dockyard-domain/memory.js`、`lib/domain-storage.js`、`lib/experience-collector.js`、`lib/experience-plan.js`、`lib/guard.js`、`lib/orchestrator.js`、`lib/promoted-sharing.js`、`lib/registration.js`、`lib/self-evolution-review.js`、`lib/shared-experience-migration.js`、`lib/shared-experience.js`、`lib/task-answer-contract.js` 与 `scripts/setup-experience.mjs`，加上版本号与随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）。逐宿主验收记录以 `docs/evidence/dsh-<host>.json` 与 `release/manifest.json` 为准。

- **晋升提交与恢复。** 持久化提交失败现在以可证明的 receipt 报告（`2cd12c17`）；回滚失败后保留 target claim（`e9f8e2bc`），运行时忙诊断指向保留的 journal 与离线处置方式而不是建议不可用的 revert / promote（`6a9f04d8`）；在写入 journal 前清理不完整的 promotion state 目录（`bca494ff`）；恢复 canary 时从完整持久证据水合 proposal（`6f384ab8`）；`EVOLUTION.md` 指针整段替换（`5aa4e39a`）；journal 投影在 proposal target claims、trial composition 文本与 canary observation 字段上保持无损（`25e30c0b`、`9ea8e8f8`、`4c841095`）；canary 回归报告实际原因（`fc2244fb`）；`lib/diagnostics.js` 在晋升锁 owner 未证明时跳过晋升修复（`326f1d52`）。
- **Canary 重放与校验。** `lib/canary-verification.js` 拒绝有损值并分离绑定描述符（`99f1dc5c`），orchestrator 拒绝畸形 canary 校验描述符（`b4c75951`）；Desktop 任务侧仅在错误跨越 kernel 调用边界时分类 canary 拒绝（`4d2226ec`），在已证明 kernel 回滚后关闭 canary 重放（`378c5528`），保留未证明失败的可重放性（`4a55a3a6`）。
- **Desktop 任务确认、状态与发布范围。** `confirm` 要求仍在等待的 live ready host、匹配的 task claim 与等待状态，并在写入前重读状态；宿主已退出或记录不可读时返回 `E_DESKTOP_HOST_NOT_WAITING`，不写也不删 approval（`ae56983e`）；发布前核对发布事实与 stable evidence digest，缺失的发布范围保持 unknown 而不是默认 Desktop-only（`5191b63f`、`20eeac0e`、`88164324`）；状态等待与发现对不可读/无效状态显式失败而不是空结果（`c2cddc16`）；client 拒绝 task 身份不匹配的状态文档（`fb6381f4`）；host 保留未知任务状态并隔离扫描失败（`b79be7a4`）。
- **共享经验与采集。** 并发失败提交保留 post-failure streak（`82c5134f`），并发恢复提交下保护 recovery cache token（`0ead3e1d`），完整 SPEC 恢复信号失效与期望校验（`d2feae64`），主线评审的恢复、receipt 与任务证据缺口修复（`5a07d16a`）；新验证 scope 不会被旧记录覆盖（`deb539fa`）；撤销表缺少预期 kind 时拒绝（`97f08502`）；归档行的旧冷元数据缺少 content 字段时替换该行（`edc3cce2`）；畸形事件桥重放错误经脱敏投影（`8b060e12`）；`experience-plan.js` 的 focus 匹配与存储侧保持一致（`2d040757`）；组合动作截断会被报告（`32dda026`）。
- **任务证据与 setup。** 任务文本在绑定摘要前归一化并保留原始长度边界（`1929e5d2`、`efa74d7b`、`1871311c`），修复任务证据归一化与协议/生产者/host 的一致性；`setup` 分离安装状态与版本偏差（`7f561bd9`），并清理部分写入的 package cache 条目（`7a2d1314`）；审阅/退役命令绑定被审计的 home 与 data root（`7fea3d7d`）；guard 包含被拒绝的 composition 诊断 logger promise（`8a2891ea`），registration 包含启动漂移 logger 失败（`7099fa70`）。
- **验收修复：HMR-enabled lifecycle 探针。** `scripts/acceptance/probes/lifecycle-probe.mjs` 在 HMR-enabled 宿主（`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2`）的动作前有界等待宿主 `hmr` 能力就绪，超时给出显式诊断且不调用 profile 动作；要求回执 `application: "applied"`、`restartReason: null`、`liveApplyBefore` / `liveApplyAfter` 均为 `true`，且挂载服务与 12 个工具原子切换到选中状态，并在每个动作后断言 `evolution-memory.json` 逐字节不变与 `event-bridge.key` 存在。`--no-hmr` 模式不等待，仍要求 `application: "restart-required"` / `restartReason: "no-hmr"` 且 live 树不变。`scripts/acceptance/reproduce-hmr-startup.mjs` 现在也接受 `0.2.1-rc.2`。根因、受控复现与既有验收记录见 `docs/evidence/lifecycle-probe-hmr-readiness.md`。

## 0.4.1 — 稳定版

`0.4.0` 的稳定后继：兼容 DSH `0.3.0-rc.4`，精确宿主由十一个扩为十二个（前十一个精确宿主与全部旧宿主兼容性原样保留），并纳入 `0.4.0` 固定产物之后 main 上合并的 #167–#171 修复。`0.4.0` 的 tag、Release 与 `release/dsh-evolution-0.4.0.tgz` 原样保留、未被覆盖。

- **rc.4 的实际变化。** 按官方 [`dsh-v0.3.0-rc.4`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.4) Release（2026-12-17）、[`rc.3...rc.4` compare](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.3.0-rc.3...dsh-v0.3.0-rc.4)（4 个提交：Bash description 向后移植、rc.4 发布提交及对应合并）与 npm 发布包逐字节比较：`@deepseek-ai/dsh-tool-bash` 的 model-facing schema 仍把 `description` 列为 `required: ["description", "command"]` 并要求模型先输出，但执行接受两种字段顺序并接受省略 `description`（传入时仍须为非空白字符串），`presentBashCall` 在无 `description` 时省略对应字段；`@deepseek-ai/dsh-client-ui-tool` 调整 terminal-card 对省略 description 的 Bash 调用的识别。`@deepseek-ai/dsh-cordis-host-runner`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-ptc-runtime`、`@deepseek-ai/dsh-tool-registry-ptc` 与 `@deepseek-ai/dsh-workflow-ptc` 的发布包相对 rc.3 只有 `package.json` 变化（`lib/` 逐字节一致），其余为各包版本号上移。`@deepseek-ai/dsh@0.3.0-rc.4` 仍依赖 Include `~1.2.1`、Cordis `~4.2.1`、loader `~1.2.1`、`js-yaml ^4.3.2`，`engines.node` 仍为 `^24.22.3 || >=26.13.1`；模块代际与 rc.3 相同。本 bundle 不调用或覆盖内置 `bash` 工具，只让宿主行为透传；不修改 `lib/` 运行时或 `package.json#files`，持久化 schema 与 schema 版本、12 个工具及参数结构、授权来源、八项无条件晋升门禁、Host-only 晋升、Cordis 信任根、`engines` 以及 Include/Cordis/`js-yaml` 范围均不变。
- **精确声明。** `package.json` 与 `package-lock.json` 在 `@deepseek-ai/dsh`、`@deepseek-ai/dsh-cordis-host-runner`、`@deepseek-ai/dsh-tools` 三条精确宿主声明末尾追加 `0.3.0-rc.4`，版本号升为 `0.4.1`；`lib/diagnostics.js` 的 `SUPPORTED_DSH_VERSIONS` 从声明派生，因此 rc.4 为 verified 而不再 `blocked`。
- **纳入 `0.4.0` 之后 main 的修复。** #167 把效率型 `taskBenefit` 绑定到每轮效果信号（缺少 per-round 行的新证据被拒绝），并收口任务轮次归因、scope loss closure 与聚焦发现；#168 保留并持久化 Desktop workload canary 义务与 sample-only `candidate-samples` 义务，按声明 repetitions 重放并恢复持久化 owner 会话；#169 强化跨重启恢复对账与跨实例工具恢复（经验采集 / 计划 / 检索、orchestrator 与 shared-experience）；#170 收口可靠性审计项（Desktop 任务宿主就绪与停止取任务串行化、跨计数窗口恢复待决工具失败并在恢复绑定中忽略 caller input、共享工具失败选择与 planner 有效证据对齐、setup 校验 profile YAML patch 与选项值、验收结构化答案只在最后工具调用后评分）；#171 为冷共享经验工具恢复查询增加离线索引 `knowledge_tool_scope_recent` / `knowledge_tool_scope_irregular`（`--install-tool-scope-indexes`，普通打开不自动建索引）、保留非顶层工具 scope 标记的回退扫描并补充基准数据。它们改变 `lib/` 与不随包分发的验收脚本 / 文档，但不改变持久化 schema 版本、12 个工具面或授权边界。
- **验收入口与 CI。** `EXPERIENCE_EVOLUTION_HOSTS` 与 `--cross-entry` 能力门禁加入 `0.3.0-rc.4`；`RC3_CONTRACT_HOSTS` 同时包含 `0.3.0-rc.3` 与 `0.3.0-rc.4`，rc.3 仍记录原有 27 步，rc.4 经 `EVOLUTION_ACCEPTANCE_HOST` 在共享的 `scripts/acceptance/probes/rc3-contract-probe.mjs` 内追加 `bash-description-optional` 第 28 步（Standard 会话经官方批量工具管线分别以省略与提供的 description 调用内置 `bash`，断言两次 `isError !== true`、`exitCode === 0` 且输出包含固定夹具标记，只记录夹具与布尔，不记录路径或用户内容；rc.3 不要求省略 description 成功）。`.github/workflows/ci.yml` 的宿主验收矩阵由十一行扩为十二行，`0.3.0-rc.4` 使用 `--no-hmr --experience-evolution` 与 Node `24.x`；探针不随 tarball 分发。
- **文档与定向验证。** `README.md`、`COMPATIBILITY.md`（含 `0.3.0-rc.3 -> 0.3.0-rc.4` 接口小节）、`RELEASE.md`、`docs/revalidation.md` 与 `AGENTS.md` 更新为 `0.4.1`、十二宿主矩阵与 rc.4 接口差异；`test/release-integrity-version-range.test.mjs`、`test/diagnostics.test.mjs`、`test/workflows.test.mjs`、`test/acceptance-cross-entry.test.mjs` 覆盖 rc.4 范围 / 矩阵 / 能力门禁与契约探针。该适配提交已运行定向回归（`release-integrity-version-range` / `diagnostics` / `workflows` / `acceptance-cross-entry` / `cordis-compat`，149 项通过 / 0 失败）；真实 `0.3.0-rc.4` 宿主的隔离验收与固定产物生成仍由后续发布步骤执行，本条目不预写未执行的宿主验收或发布结果。

## 0.4.0 — 稳定版候选

`0.3.3` 的稳定后继：兼容 DSH `0.3.0-rc.3`，精确宿主由十个扩为十一个（前十个精确宿主与全部旧宿主兼容性原样保留），并纳入 main 上已合并的晋升证据完整性（#164）与结构化答案 / 完整 canary 校验（#165）修复。`0.3.3` 的 tag、Release 与 `release/dsh-evolution-0.3.3.tgz` 原样保留、未被覆盖。

- **rc.3 的实际变化。** 按官方 [`dsh-v0.3.0-rc.3`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.3) Release、[`rc.2...rc.3` diff](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.3.0-rc.2...dsh-v0.3.0-rc.3) 与 [Chat 工具迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.3/docs/upgrade-guide/v0.3.0-rc.2/chat-tools/guide.md) 审计发布包：`@deepseek-ai/dsh-tool-registry-native` 新增可选 `config.allow`，按作用域过滤 `get` / `getAll`；`dsh-web-app` 与 `dsh-sdk-preset` 的内置 `chat` 预设挂载自己的 `tool-registry-native`（`allow: [web_search, web_fetch]`）并把 `working-directory-context` 设为 `required: false`；`dsh-cua` 的 `enabled` 默认值改为 `true`；`dsh-cordis-host-runner` 的 API 目录新增 app-cast overlay 与问题超时 API（本 bundle 不读取）。Cordis `4.2.1`、Include `1.2.1`、loader `1.2.1` 及 `dsh-tools` / `dsh-hmr` / `dsh-plugin-manager` / `dsh-storage-domain` / `dsh-storage-json` / `dsh-ptc-runtime-node` 的发布包相对 rc.2 只有 `package.json` 变化（`dsh-tools` 另有 README 文本变化）；本 bundle 不修改官方源码、宿主默认设置或用户配置。
- **工具可见性与 PTC 权限边界。** 本 bundle 只通过官方 `ctx.tools.register()` 在宿主根注册 12 个工具，不替换任何根、不写 `preset-chat` 配置。rc.3 下 Standard 会话仍可见并执行全部 Evolution 工具；Chat 会话作用域只保留当时可用的 `web_search` / `web_fetch`，`evolution_*` 与 `run_code` 查找为 `undefined`，官方批量执行返回 `UNKNOWN_TOOL`（`ToolNotFoundError`），且不匹配“PTC 直接调用拒绝”判定，因此不能经 PTC 绕过模式权限。Desktop 任务宿主继续按 `ctx.tools.get(name, agent)` 在挂载的选中预设内取工具，选中 Chat 而插件工具被过滤时以 `E_DESKTOP_TOOL_UNAVAILABLE` 失败关闭，不回退 `run_code`；`test/cordis-compat.test.mjs` 与 `test/desktop-task-host.test.mjs` 新增针对性回归。`lib/cordis-compat.js#readToolCatalogue(ctx, { scope })` 继续把查看作用域原样透传。按官方 `dsh-tools` 文档，单独用 `ctx.systemPrompt.section()` 注册的系统提示词段不会随工具限制消失（只有工具的 `guidance` 会）；本 bundle 仍以该方式注册 Evolution 提示词段，但 12 个工具定义与调用在 Chat 中全部被宿主隐藏。
- **Include 1.2.1 与精确声明。** DSH `0.3.0-rc.3` 声明 Include `~1.2.1` 并解析到 `1.2.1`；其发布包与 `1.2.0` 除 `package.json` 外逐字节相同，官方 `parseEntryYaml()` / `stringifyEntryYaml()` 导出不变。`package.json` 与 `package-lock.json` 在 `@deepseek-ai/dsh`、`@deepseek-ai/dsh-cordis-host-runner`、`@deepseek-ai/dsh-tools` 三条精确宿主声明追加 `0.3.0-rc.3`，在 `@deepseek-ai/cordis-plugin-include` 精确追加 `1.2.1`；Cordis 既有 `^4.0.1` 已覆盖 `4.2.1`，`js-yaml ^4.2.0` 与 `engines ^22.19.0 || >=24.0.0` 不变。`lib/diagnostics.js` 的 `SUPPORTED_DSH_VERSIONS` 从声明派生，rc.3 因此为 verified 而不再 blocked。
- **默认持久 scoped-REPL PTC 语义回归。** 运行时/包装程序未改，保留 `0.3.3` 的 statement-only 异步 IIFE（无顶层 `return`、无顶层词法声明）、经 `inspect`（无绑定时 `console.log`）写出带标记 JSON 记录、`ptcWrappedEnvelope` 优先旧宿主 `result` 信封否则对 `logs` fail-closed 解析。新增单元回归覆盖同一保留上下文重复调用、不同参数的独立结果传输、嵌套失败不产生成功信封且随后可恢复、保留状态跨越调用与失败、顶层 `return` 拒绝与词法重声明；`test/release-integrity-version-range.test.mjs`、`test/diagnostics.test.mjs`、`test/workflows.test.mjs`、`test/acceptance-cross-entry.test.mjs` 更新十一宿主矩阵/范围/能力门禁断言。
- **验收入口与 CI。** `EXPERIENCE_EVOLUTION_HOSTS` 与 `--cross-entry` 能力门禁加入 `0.3.0-rc.3`；`.github/workflows/ci.yml` 的宿主验收矩阵由十行扩为十一行，`0.3.0-rc.3` 使用 Node `24.x`、`--no-hmr --experience-evolution`，并在隔离真实宿主内追加 `scripts/acceptance/probes/rc3-contract-probe.mjs` 的两步：`tool-visibility-standard-chat` 与 `ptc-default-persistent-scoped-repl`（共 27 步）。探针不随 tarball 分发，只记录固定夹具名、布尔与有界错误分类。旧 Web 入口不在本轮测试/修改范围；真实 Desktop 客户端 Standard 正向 + Chat 限制与真实 T3 默认持久 ACP 的现场验收不属于本固定点的隔离宿主验收，仍需在真实客户端另行完成并留存独立证据，本 CHANGELOG 不用探针或模拟替代它们。
- **公开文档与分发。** `README.md`、`COMPATIBILITY.md`、`docs/revalidation.md` 与 `RELEASE.md` 更新为 0.4.0、十一宿主矩阵、安装/诊断/升级/回滚/卸载、rc.3 接口差异与 27 步验收；不随包分发的私有记录与通用六插件 runner/模板不在本次新增。`lib/` 运行时代码相对 `0.3.3` 的差异只来自 main 已合并的 #164/#165（晋升证据完整性与结构化答案/完整 canary 校验），没有为版本号而改运行时；`package.json#files` 条目数为 75（#165 新增 `lib/task-answer-contract.js`）。

## 0.3.3 — 稳定版

`0.3.2` 的稳定后继：修复 `0.3.2` 的 PTC 包装程序在 `0.3.0-rc.2` 默认 `persistent-in-memory`（scoped-REPL）运行时下因顶层 `return` 被拒绝（`Return statement is not allowed here`）而无法取回工具结果的问题。`0.3.2` 已修复拒绝文案与 `run_code` 丢弃完成值后只返回捕获日志的兼容，但包装程序仍在两种内置模板中保留顶层 `return`，只在 `per-call` 风格运行时通过；真实 Desktop/ACP 默认 preset 使用 scoped-REPL，顶层 `return` 被拒绝，工具结果因此取不回。相对 `0.3.2` 固定产物，分发内容只改 `lib/ptc-transport.js`、`lib/orchestrator.js`、版本号与四份随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；持久化 schema 与 schema 版本、协议、12 个工具及参数结构、授权来源、八项无条件晋升门禁的数量与标识、Host-only 晋升、Cordis 信任根、`engines`、`peerDependencies`（同样十个精确宿主）与 `package.json#files` 白名单条目数（74）均未改变。`0.3.2` 的 tag、Release 与 `release/dsh-evolution-0.3.2.tgz` 原样保留、未被覆盖。

- **Statement-only 异步 IIFE 包装程序。** `lib/ptc-transport.js` 的 `ptcKernelCallProgram()` 与 `lib/orchestrator.js` 导出的 `probePtcProgram()` 现在生成 `await (async () => { ... })();` 形式的 statement-only 程序：没有顶层 `return`，也没有顶层词法声明，同一 persistent scoped-REPL Agent 中重复执行不会重复声明；工具值通过共享 `ptcLogRecordProgram()` 经官方捕获输出（`inspect`，无该绑定时退回 `console.log`）写出一条带固定前缀标记的 JSON 记录。`ptcWrappedEnvelope()` 仍优先读取旧宿主遗留的 `result` 完成信封，否则按既有行首标记识别、自有控制字段与 fail-closed 规则解析 `logs` 记录；缺失或损坏绝不猜测。参数仍在程序内以 `JSON.parse` 解析，保留自有 `__proto__` 键。
- **验收探针同步。** 不随包分发的 `scripts/acceptance/probes/task-benefit-plan-probe.mjs` 与 `scripts/acceptance/probes/cross-entry-consumer-probe.mjs` 的 `run_code` 回退程序也改为相同 statement-only 异步 IIFE，保留精确拒绝判定与显式失败边界。
- **回归测试。** `test/ptc-transport.test.mjs` 断言生成的程序不含顶层 `return`、同一持久词法作用域内重复执行不冲突，并在无 `inspect`（`console.log` fallback）、旧 `result` 信封与畸形记录拒绝等路径上验证读取行为；`test/desktop-task-host.test.mjs` 与 `test/experience-evolution-lifecycle.test.mjs` 的 rc.2 用例继续通过真实生成程序执行。
- **验证。** 全量测试 2,848 项 / 2,846 通过 / 0 失败 / 2 跳过（`NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test`）。真实默认运行时验证使用隔离的最小官方 `0.3.0-rc.2` 环境，不设置任何 `ptc-runtime` 配置（因此使用默认 `persistent-in-memory` / scoped-REPL）：负向对照的顶层 `return` 被 `Return statement is not allowed here` 拒绝；已安装包的 `ptcKernelCallProgram` 在同一持久 Agent 连续执行两次都只返回 `{ logs, sandbox }`，并两次都由 `ptcWrappedEnvelope` 取回预期 `run_code_diagnose` 结果；`probePtcProgram` 与验收探针的 `run_code` 程序同样成功取回预期值；块级 `const inspect = undefined` 遮蔽官方 `inspect` 时通过 `console.log` 回退捕获并解析成功。`taskBenefit` 计划探针经 `run_code` 返回 `evolution` `0.3.3` 的真实只读计划。仅含 `published.json` 与六个 promoted 目录的最小 ACP consumer 环境对六个已发布记录重验证全部 `active`，两条计划调用均走 `run-code` 并返回预期输出（未采纳）。官方 `0.3.0-rc.1` 最小默认 PTC 环境也验证包装程序经捕获日志解析出预期值。十个官方宿主针对 `0.3.3` 固定 tarball 重新验收：三个旧宿主各 21/21，`0.2.2-rc.1` 至 `0.2.2-rc.5`、`0.3.0-rc.1` 与 `0.3.0-rc.2` 以 `--no-hmr --experience-evolution` 各 25/25，十份记录零失败步骤、`doctor-final` 均为 `healthy`，内容与字节摘要均等于固定 tarball；`0.3.0-rc.2` 解析出与 `0.3.0-rc.1` 相同的模块代际（Cordis `4.2.0`、Include `1.2.0`、loader `1.2.0`、`js-yaml` `4.3.3`）。`0.3.3` 没有重跑 `--cross-entry`（既有跨入口记录属于 `0.3.0` 固定产物）。

## 0.3.2 — 稳定版

`0.3.1` 的稳定后继：修复真实宿主 `0.3.0-rc.2` 改变 PTC 执行器直接调用拒绝文案与 `run_code` 输出契约后，Desktop 任务宿主与 `evolution_probe` workload 步骤的共享 PTC 传输无法识别该拒绝、或无法在 `run_code` 只返回捕获日志时取回工具结果的问题。相对 `0.3.1` 固定产物，分发内容只改 `lib/ptc-transport.js`、`lib/orchestrator.js`、版本号与四份随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；持久化 schema 与 schema 版本、协议、12 个工具及参数结构、授权来源、八项无条件晋升门禁的数量与标识、Host-only 晋升、Cordis 信任根、`engines`、`peerDependencies`（同样十个精确宿主）与 `package.json#files` 白名单条目数（74）均未改变。`0.3.1` 的 tag、Release 与 `release/dsh-evolution-0.3.1.tgz` 原样保留、未被覆盖。

- **PTC 直接调用拒绝的两种文案。** 旧宿主（`0.3.0-rc.1` 及更早，含 `0.2.2-rc.x`）返回 ``unknown tool "<name>": only `run_code` is callable directly``（部分宿主还带 `` — call `<name>` from inside a `run_code` program instead``）；真实 `0.3.0-rc.2` 宿主在 ACP 探针中返回 `Error: unknown tool "<name>"; tools you can call directly: run_code`（结构化码仍为 `UNKNOWN_TOOL`）。`lib/ptc-transport.js` 的共享判定现在只接受整条消息形状（允许一个可选的 `Error: ` 前缀，拒绝任何其它前缀或尾随文本）的这两种精确文案，继续要求 `isError === true`、工具名标识符合法、文案精确绑定当前工具名，并在 `error.info` 存在时要求 `ToolNotFoundError` / `UNKNOWN_TOOL`；其他工具名、错误分类、非错误结果以及只引用句子的策略/工具错误仍走原路径。验收探针使用同一整条消息匹配形状。
- **验收探针。** `scripts/acceptance/probes/cross-entry-consumer-probe.mjs` 与 `scripts/acceptance/probes/task-benefit-plan-probe.mjs` 同样识别两种拒绝文案，并保留 `isError === true` 与拒绝句匹配要求；它们不随 tarball 分发。
- **`0.3.0-rc.2` 的 `run_code` 只返回捕获日志。** 真实 `0.3.0-rc.2` 宿主以 `discardCompletion: true` 执行 `run_code` 程序，输出只有 `{ logs, outputTruncated?, sandbox? }`，不再返回旧宿主的 `{ logs, result? }` 完成信封；只修拒绝文案时，两个调用点仍会以 `MALFORMED_ENVELOPE` / `E_DESKTOP_TOOL_RESULT` 失败。`lib/ptc-transport.js` 的两个包装程序现在对旧宿主保留原完成对象，同时通过官方捕获输出（`inspect`，无该绑定时退回 `console.log`）写出一条带固定前缀的 JSON 记录；`ptcWrappedEnvelope()` 优先读取旧宿主的 `result` 信封，否则从 `logs` 中解析该记录（标记只在行首识别，控制字段必须是记录自有属性，缺失、损坏、未知种类一律返回 `null`，不猜测），因此旧宿主的完成信封与取回值保持不变（程序额外向捕获日志写出一条记录），`0.3.0-rc.2` 能取回同一工具值。`lib/orchestrator.js` 的 probe 程序同步更新。参数仍在程序内以 `JSON.parse` 解析，保留自有 `__proto__` 键。
- **回归测试。** `test/ptc-transport.test.mjs` 新增 `0.3.0-rc.2` 文案的正例（含 / 不含 `Error: ` 前缀、含 / 不含 `info`）与负例（不同工具名、错误 `name` / `code`、非错误结果、只引用尾句的策略错误），以及日志记录解析正负例与实际生成程序执行用例；`test/desktop-task-host.test.mjs` 的 `0.3.0-rc.2` 用例改为模拟 `{ logs, sandbox }` 投影并执行真实生成的程序，`test/experience-evolution-lifecycle.test.mjs` 的 rc.2 用例同样走日志投影；既有旧宿主用例保持不变。
- **验证。** 全量测试 2,846 项 / 2,844 通过 / 0 失败 / 2 跳过（`NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test`）。十个官方宿主针对 0.3.2 固定 tarball 重新验收：三个旧宿主各 21/21，`0.2.2-rc.1` 至 `0.2.2-rc.5`、`0.3.0-rc.1` 与 `0.3.0-rc.2` 以 `--no-hmr --experience-evolution` 各 25/25，十份记录零失败步骤、`doctor-final` 均为 `healthy`；`0.3.0-rc.2` 的记录显示它解析出与 `0.3.0-rc.1` 相同的模块代际（Cordis `4.2.0`、Include `1.2.0`、loader `1.2.0`、`js-yaml` `4.3.3`）。逐宿主记录见 `release/manifest.json#evidence` 列出的十份 `docs/evidence/dsh-<host>.json`。`0.3.2` 没有重跑 `--cross-entry`（既有跨入口记录属于 `0.3.0` 固定产物）。

## 0.3.1 — 稳定版

`0.3.0` 的稳定后继：纳入 `v0.3.0` 之后已合并的 68 个提交（PR #147–#159：第二轮事实一致性审计的 G1–G10 修复、经验检索与发现的收口，以及一条结论查询的性能改动），并把精确宿主集合由九个扩到十个。相对 `0.3.0` 固定产物，分发内容改 `lib/cordis-compat.js`、`lib/desktop-task-client.js`、`lib/diagnostics.js`、`lib/dockyard-domain/continuous/discovery-metrics.js`、`lib/dockyard-domain/continuous/shared.js`、`lib/dockyard-domain/governance/helpers.js`、`lib/dockyard-domain/memory.js`、`lib/experience-plan.js`、`lib/experience-recall.js`、`lib/orchestrator.js`、`lib/promoted-sharing.js`、`lib/registration.js`、`lib/self-evolution-review.js`、`lib/shared-experience-migration.js`、`lib/shared-experience.js`、`scripts/doctor.mjs`、`scripts/import-evolution-data.mjs`、`scripts/migrate-experience-store.mjs`、`scripts/setup-experience.mjs`、`scripts/shared-plugins.mjs`，加上版本号、`peerDependencies` 与四份随包文档；`package.json#files` 白名单条目数仍为 74。持久化 schema 与 schema 版本、12 个工具与参数结构、授权来源、八项无条件晋升门禁的数量与标识、Host-only 晋升、Cordis 信任根与 `engines` 均未改变；`peerDependencies` 只在 `@deepseek-ai/dsh`、`@deepseek-ai/dsh-cordis-host-runner` 与 `@deepseek-ai/dsh-tools` 三条上精确追加 `0.3.0-rc.2`，Include 与 Cordis 的范围逐字节不变（`0.3.0-rc.2` 解析出的仍是 Include `1.2.0` 与 Cordis `4.2.0`）。

- **新增精确宿主 `0.3.0-rc.2`。** 本机 Desktop 与本机 ACP 使用的内置运行时就是该候选，它声明的 Node 下限与 `0.3.0-rc.1` 相同（`^24.22.3 || >=26.13.1`）。真实安装验收按既有形态运行（`--no-hmr --experience-evolution`）：`dsh-tools@0.3.0-rc.2` 仍只发 `getAll()`，工具目录、12 个 `evolution_*` 工具、Include 消费者与 live doctor 的行为与 `0.3.0-rc.1` 一致。证据见 `docs/evidence/dsh-0.3.0-rc.2.json`。
- **结论查询的部分索引（#158）。** 共享经验库的结论部分索引 `knowledge_conclusions_recent` 只在新库创建（schema 2）或由显式离线命令安装；普通打开与读写路径**永不**补建，历史无索引库继续以原全表扫描工作且结果不变。`installConclusionIndex()` / `--install-conclusion-index` 在 schema 1 或 2 上幂等安装，不改 `user_version`、表结构与数据，可用 `DROP INDEX` 回退；安装前先校验 schema 形状与隐藏列，未知版本、未知形状或同名异定义索引一律拒绝并保留现场。
- **经验检索与发现（#150、#157、#159）。** `planEvolutionCandidates()` 的 `now` 现在是必填输入：缺失、非数值或非有限值以 `E_EXPERIENCE_PLAN_NOW` 拒绝，不再回退到系统时钟（同一份历史因此只有一种评分与顺序）。有界候选列表不再依赖行顺序；同一来源的多条失败按来源计数；被记录的 loss 归类为 loss 而不是失败；损坏的 canonical 记录被拒绝而不是报告成缺失；`recall()` 把外层 SQL 的 `maxConsidered` 扫描窗口报告为截断；`experiment-conclusion` 行用 `effectiveConclusionDecision()` 还原被后写入的中性判定覆盖的已证明结论，恢复证据也随之保留。
- **跨入口与共享事实（#149、#154、#155）。** 两侧宿主事实都读不到时 `promoted-sharing` 失败关闭，而不是挑一边；`toolsRegistry` 只经同一个目录读取器判定（不再绕开 `toolCatalogueReadable()`）；提升源码以有界分块哈希；`shared-plugins revalidate` 的同一份证据只读一次，同时用于解析与摘要；`--reset` 在无操作时不取锁。
- **诊断与 doctor（#152、#157）。** 不可读状态报告为 unreadable，而不是丢掉整份报告；已定案的 supersession 不再被报成 degraded；remediation 只针对实际观察到的场景；损坏的 consumer 状态被明确命名，而不是建议一次不会生效的重启；导入 staging 只有在重新校验迁移 manifest 之后才删除，迁移证据摘要与 staged 文件哈希都有界，非普通文件的证据不再被打开。
- **导入与迁移（#150）。** 旧数据导入改为流式读取并用 `O_NOFOLLOW` 打开源，两个句柄都会关闭；缺失的旧归档根视为没有要复制的内容；迁移 manifest 命名的目标必须位于数据根内。
- **错误与证据边界（#151、#156）。** 启动 canary 拒绝与 pre-step flush 失败经同一个工具错误脱敏边界投影；`EVOLUTION.md` 的指针字段与归档字段渲染在一行内，不能伪造证据结构；事件桥身份只接受规范的小写 MAC。
- **纯领域脱敏（#153）。** redactor 不再丢弃 payload，认证 token 键被覆盖但不丢 usage 指标，敏感键的拼写归一化在脱敏边界上完成。
- **桌面任务。** `evolution_desktop` 的只读 `audit` 投影把计划声明的 `repair` 模式暴露给模型，与任务耦合证据的声明保持一致。
- **文档一致性。** 更正 Node 版本不门控宿主兼容、重验证证据的生产者、probe 目录、`restart-consumer` 的适用范围与 planner `now` 必填的措辞。
- **验证。** 全量测试 2,836 项 / 2,834 通过 / 0 失败 / 2 跳过（`NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test`；后一个变量让 Include 1.1.0 / 1.2.0 真实包用例在缺夹具时失败而不是静默 skip）。十个官方宿主针对 0.3.1 固定 tarball 重新验收：三个旧宿主各 21/21，`0.2.2-rc.1` 至 `0.2.2-rc.5`、`0.3.0-rc.1` 与 `0.3.0-rc.2` 以 `--no-hmr --experience-evolution` 各 25/25，十份记录零失败步骤、`doctor-final` 均为 `healthy`；`0.3.0-rc.2` 的记录显示它解析出与 `0.3.0-rc.1` 相同的模块代际（Cordis `4.2.0`、Include `1.2.0`、loader `1.2.0`、`js-yaml` `4.3.3`）。逐宿主记录见 `release/manifest.json#evidence` 列出的十份 `docs/evidence/dsh-<host>.json`。`0.3.1` 没有重跑 `--cross-entry`（既有跨入口记录属于 `0.3.0` 固定产物）。

## 0.3.0 — 稳定版

`0.2.27` 的稳定后继：接住宿主接口的两个重命名，并把精确宿主集合扩到九个。相对 `0.2.27` 固定产物，分发内容改 `lib/cordis-compat.js`、`lib/promotion-include.js`、`lib/diagnostics.js`、`lib/orchestrator.js`、`lib/promoted-consumer.js`、`lib/promoted-sharing.js`、`lib/self-evolution-review.js`、`scripts/doctor.mjs`、`scripts/shared-plugins.mjs`，加上版本号、`peerDependencies` 与四份随包文档；`package.json#files` 白名单条目数仍为 74。持久化 schema 与 schema 版本、协议、工具名与参数结构（仍为 12 个工具）、授权来源、八项无条件晋升门禁的数量与标识、Host-only 晋升、Cordis 信任根与 `engines`（`^22.19.0 || >=24.0.0`）均未改变。

- **Include 1.2.0 删除了 `entryListSchema`。** `@deepseek-ai/cordis-plugin-include` 到 `1.1.0` 为止导出 js-yaml 的 `entryListSchema`；`1.2.0` 删掉它并改为 `parseEntryYaml()` / `stringifyEntryYaml()`。`lib/promotion-include.js` 原本用具名 ESM 导入取 `entryListSchema`，而具名导入在链接阶段解析：在 `1.2.0` 宿主上整个模块在跑任何代码之前就链接失败，连带 Desktop kernel 与 ACP promoted consumer 一起失败。现在按命名空间导入，挂载时按安装版本真实提供的导出来解析编解码器：官方 parse/serialize 对存在时用它们，否则退回原 js-yaml 绑定且字节行为不变；两边都不像样则显式失败并点名缺失的导出，不退化成默认 YAML schema；官方解析的告警（未知 tag、未解析 alias）不被吞掉。解析出的编解码器每次挂载记录一次进 adapter capabilities，并作为独立的 `SURFACES` 条目分类，所以 `runtime.internal-api` 会报告本次挂载实际用的是哪一个。
- **`dsh-tools` 在 `0.3.0-rc.1` 删除了 `schemas()`。** 支持范围内这个读法被重命名：`0.3.0-rc.1` 只发 `getAll(scope?)`，更早的宿主只发 `schemas(scope?, toolSet?)`。四个调用点与十二个验收探针各自假定 `schemas()` 存在，所以在新宿主上运行时清单、consumer 的挂载 / 释放证明与 doctor 都什么都看不到，却把空观测当事实上报。`lib/cordis-compat.js` 现在拥有唯一协议：方法只按存在性选择；调用方的 scope 原样透传（带 scope 的读抛错不会退成全局重读）；旧 `toolSet` 直接交给 `schemas(scope, toolSet)`，而 `getAll(scope)` 拒绝它而不是返回未过滤的超集；目录只投影到 `name` / `description` / `parameters`，`deferLoading` 仅在恰好为 `true` 时才保留。现代路径按官方投影同一套规则把 `parameters` 无损分离且逐属性定义，自有 `__proto__` 键仍是自有数据键；旧路径保留宿主已投影并已分离的行。没有目录方法、结果非法或定义无法投影都是显式失败，绝不退化成空列表。调用点：`jsonTools()` 保持 `tool-registry` 的 unknown 契约；consumer 的工具差异把读不到的目录当成「无法证明释放」而不是干净表面；`runtime.capabilities` 报告作答的方法，两个方法都没有的宿主报 `blocked`。
- **“方法存在”不再被当成“目录可读”。** 本版本前半段把 `typeof getAll/schemas === 'function'` 当成目录可用：`withToolCatalogueCapability()` 用它写 `toolsRegistry`，SURFACE 的 `probe` 也用它，而 consumer 的 `toolSurfaceLeftovers()` 在目录读不到、基线也不是 `Set` 时返回 `[]`。于是在“方法存在但读取抛错”的宿主上：能力门放行挂载，基线读不到，释放证明却变成「没有遗留工具」，旧树释放被当成已证明；doctor 的 `ctx.tools.getAll()/ctx.tools.schemas()` 也把不可读目录报成 ok。现在 `lib/cordis-compat.js` 把可读性单独判定（`toolCatalogueReadable()` 实跑同一个 `readToolCatalogue()`）：`toolsRegistry`、SURFACE 的 `probe` 与 doctor 的方法项都取可读性，`resolution` 区分「没有该方法」与「有方法但读不出」并点名抛出方；consumer 在基线捕获时记录该会话的目录方法（`session.hostCatalogueApi`），`toolSurfaceLeftovers()` 只在宿主根本没有目录方法时才返回 `[]`，有方法但读失败一律返回 `null`，于是释放证明走 `E_CONSUMER_TOOL_SURFACE_UNVERIFIABLE`，不写新树。**归因窗口同理：** `captureNewTools()` 在“基线可读、挂载后这一读失败”时原本只 `return false` 而不置 `toolSurfaceUnobservable`，该窗口里注册的工具因此进不了 `ownedTools`；一旦释放时目录又恢复可读，`ownedTools.filter(...)` 会得到 `[]`，把一架仍挂着我们工具的旧树判成已释放（旧代码实测 `released: true`、`failures: []`，而插件的工具仍在目录里）。现在这一读失败时，只要宿主确实发布目录方法（`toolCatalogueApi(ctx) !== null`），就置 `session.toolSurfaceUnobservable = true`，释放证明保持不可用。没有目录方法的宿主行为不变（`toolsRegistry: false` 先拦住挂载，`[]` 语义仍成立）。
- **重验证的宿主身份按 consumer profile 归属。** 此前 `revalidate` 对所有已批准 profile 改写记录唯一的 `host`，于是一份只证明 ACP 入口的证据也会把记录标成 Web 已验证（`test/shared-plugins-cli.test.mjs` 的固定 fixture 复现了 Web 挂载判决从 `pending-revalidation` 翻成 `eligible`）。现在兼容性按 consumer profile 解析：重验证世代记录它在哪个宿主身份上被采纳、以及在该身份上证明了哪些 profile，`recordedHostForProfile()` 从最新一个点名该 profile 的世代取身份，对没有世代点名的 profile 回退到记录级 `host`；consumer 挂载判定、统一审查与 `promotion.sharing` 都读这一个函数，只有证据覆盖全部已批准 profile 时才改写记录级身份。记录已有的世代仍解析到记录自己的对象，所以旧审查与 doctor 输出逐字节不变（对上一版模块做了差分验证）。runner 新增可重复的 `--profile acp|web`：只引导选中的入口，对其他入口不写激活证明也不写宿主事实；默认仍验证两者并要求它们报告同一份宿主事实，且仍然从不自行采纳。
- **新增精确宿主 `0.3.0-rc.1` 与 Include `1.2.0`。** `@deepseek-ai/dsh@0.3.0-rc.1` 解析出 `@deepseek-ai/cordis` 4.2.0、`cordis-plugin-loader` 1.2.0、`cordis-plugin-include` 1.2.0、`dsh-tools` 0.3.0-rc.1 与 `dsh-cordis-host-runner` 0.3.0-rc.1，所以这四个 peer 范围精确追加该候选，Include 另追加 `1.2.0`；`@deepseek-ai/cordis` 已由 `^4.0.1` 覆盖 4.2.x，`js-yaml` 未动，两者逐字节不变。不给 alpha、未来 RC 或更宽的区间开口。
- **验收白名单按能力而非版本号。** `scripts/acceptance/run-host-acceptance.mjs` 的 `EXPERIENCE_EVOLUTION_HOSTS` 是 `--experience-evolution` 与 `--cross-entry` 的共用门禁，两个开关都需要官方批量工具执行器 `ctx.tools.execute({ agent, signal, calls })` 与官方 Include 消费者，而支持范围内早于 `0.2.2-rc.1` 的宿主两者都没有。`0.3.0-rc.1` 进入该表依据的是实测而不是版本号：真实 boot 内 `getAll` 存在、`schemas` 缺位、`execute` 存在，`getAll` 读到 16 个工具（其中 12 个 `evolution_*`）、`parameters` 已分离且无私有字段泄漏，三次真实批量调用已结算（含一个未知工具，报 `isError: true`），live doctor 报 `runtime.capabilities` ok（`toolCatalogue: "getAll"`）与 `runtime.internal-api` ok。该表只决定「允许尝试」，CI 仍要求那次运行本身零豁免通过；没有任何拒绝逻辑被放宽，也没有版本豁免。
- **验证。** 全量测试 2,753 项 / 2,751 通过 / 0 失败 / 2 跳过（`NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test`；后一个变量让 Include 1.1.0 / 1.2.0 真实包用例在缺夹具时失败而不是静默 skip）。九个官方宿主针对 0.3.0 固定 tarball 重新验收：三个旧宿主各 21/21，`0.2.2-rc.1` 至 `0.2.2-rc.5` 与 `0.3.0-rc.1` 以 `--no-hmr --experience-evolution` 各 25/25，九份记录零失败步骤、`doctor-final` 均非 `blocked` 且为 `healthy`；`0.3.0-rc.1` 另跑一次 `--cross-entry` 覆盖（39/39 步，`doctor-final` 为 `degraded`、`blocked: 0`，与既有 rc.5 跨入口记录同形）。目录可读性与归因窗口的回归并入既有范围：`test/cordis-compat.test.mjs`、`test/diagnostics.test.mjs`、`test/promoted-consumer.test.mjs`、`test/promoted-consumer-real-tree-boundary.test.mjs`。对着修复前的 `lib/` 反跑：目录可读性那一轮 5 项失败（含一项因缺少 `toolCatalogueReadable` 导出而链接失败）；只回退 `captureNewTools()` 那一处运行时，归因窗口的两项失败（`a mount window that could not be read is never read retroactively`、`S9: an attribution window that could not be read is not read at rebuild time`），而“无目录方法”的不回归用例两轮均绿。逐宿主记录见 `release/manifest.json#evidence` 列出的九份 `docs/evidence/dsh-<host>.json`。

## 0.2.27 — 稳定版

`0.2.26` 的稳定后继。相对 `0.2.26` 固定产物，分发内容只改 `lib/orchestrator.js`、`lib/desktop-task-host.js`、`scripts/doctor.mjs`，加上版本号与随包文档（`CHANGELOG.md`、`README.md`、`RELEASE.md`）。持久化 schema 与 schema 版本、协议、工具名与参数结构（仍为 12 个工具）、授权来源、八项无条件晋升门禁的数量与标识、Host-only 晋升、Cordis 信任根、`engines`、`peerDependencies`（八个精确宿主）与 `package.json#files` 白名单条目数均未改变，也没有新增宿主版本。

- **判定与任务宿主点名真实的缺失门禁。** `classifyExperimentDecision()` 的 `gates` 投影不再固定为八项，而是投影实际算出的全部布尔门禁，并按同一集合派生点名失败的 evidence（排除作为判决本身的 `eligible`，以及 measure 阶段按设计为 `false` 的只读事实 `runtimeRecovered`）。因此由声明触发的条件门禁（`workflowBenefit` / `taskBenefit` / 声明 repair 且 `qualityBenefit` 时的 `qualityControl`）也会出现在缺失列表里，而不是被折叠成一句“至少一项门禁缺证据”。Desktop 任务宿主在 `E_DESKTOP_BENEFIT_UNPROVEN` 上使用同一派生规则，不再维护一份手写键表，新条件门禁不会再被漏报成没有缺失项的通用失败。八项无条件门禁的数量、标识与判定未变，这是响应投影的纯增量。
- **doctor 的 `--profile` 参数边界。** `--profile -h` 按缺值处理（此前 `-h` 会被当成 profile 名）；未知 `--profile` 的提示改为列出检测到的全部候选 profile，与此前只列出已注册本 bundle 的 profile 相比，提示与被接受的集合不再互相矛盾。拒绝条件、退出码 `3`、空 stdout、profile 检测与全部诊断项不变。
- **随包文档。** `README.md` 为 Desktop 与 ACP 增补只读 doctor 示例，并说明三个 profile 共用同一数据根、`not-evaluated` 项计入 coverage 而不计入 `status` / 退出码。
- **验证。** 全量测试 2,711 项 / 2,709 通过 / 0 失败 / 2 跳过（`NODE_OPTIONS=--max-old-space-size=4096 npm test`）。八个宿主（`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2`、`0.2.2-rc.1` 至 `0.2.2-rc.5`，后五者 `--no-hmr --experience-evolution`）针对 0.2.27 固定 tarball 重新验收：三个旧宿主各 21/21，五个 rc 宿主各 25/25，`doctor-final` 均为 `healthy`、退出码 0；逐宿主记录见 `release/manifest.json#evidence` 列出的八份 `docs/evidence/dsh-<host>.json`（`docs/evidence/` 下的 `dsh-0.2.2-rc.5-round*.json` 是 0.2.18 / 0.2.19 的历史轮次记录，不属于本版本验收）。

## 0.2.26 — 稳定版

`0.2.25` 的稳定后继：收口 R17 长期运行与规模增长研究中的回收路径优化（受理标识 `DSH-EVOLUTION-PERF-R17-01`）。相对 `0.2.25` 固定产物，分发内容只改 `lib/domain-storage.js`、`lib/event-log-checkpoint.js`、`lib/orchestrator.js`，加上版本号与随包文档（`CHANGELOG.md`、`README.md`、`RELEASE.md`、`COMPATIBILITY.md`）。持久化 schema 与 schema 版本、协议、工具名与参数结构（仍为 12 个工具）、授权来源、八项无条件晋升门禁的数量与标识、Host-only 晋升、Cordis 信任根、`engines`、`peerDependencies`（八个精确宿主）与 `package.json#files` 白名单条目数均未改变。

- **回收路径上的单次认证。** 一次 `reclaim()` 原本对同一段将被丢弃的前缀做两遍认证：`planLogPrune()` 的认证循环逐行 `JSON.parse` + HMAC 验签，随后 `prefixEvidence()` 又把同一段字节解码、逐行解析并再次验签。现在认证循环把已通过全部校验且落在 floor 边界内的行交给调用方（`onVerified`），回收侧用同一批已认证行填充证据索引（`consumeVerified`），同一字节只认证一次。**每行仍然恰好验签一次**：验签算法、floor 提交、ledger 剪裁、证据 sidecar 字节与截断顺序均未改动，`planLogPrune()` 的计划产出与拒绝顺序逐字节不变（详见 `docs/performance/r17-reclaim-single-pass.md`）。
- **凭据边界。** 公开的 `verifyEventBridgeEnvelope(envelope, key)` 保持两参数语义：只验签，不冻结、不产生可信凭据。凭据只由内部入口 `authenticateEventBridgeLine()` 在它自己解析的日志文本上、于完整验签之后铸出并冻结；`consumeVerified()` 仍要求对象身份 + key 绑定且整棵 `event` 子树不可写。这不是免验签入口，也没有放宽任何权限。
- **收益边界。** 收益是 CPU：每丢弃一条记录省一次 `JSON.parse` 与一次 HMAC-SHA256（约三分之一回收 CPU）。读字节数、`fs` 调用次数、四处 keyed 摘要与磁盘写入次数完全不变，因此**只作用于显式 `reclaim()` 的日志分支，不宣称全链路加速**。最终树在 20,000 条历史 / `retainRecords: 2000` 主档实测 wall p50 **−23.13%**、CPU p50 **−26.59%**；历史候选在四档保留量的端到端交替 A/B 为 CPU −26.2% 至 −34.4%、wall −21.9% 至 −30.7%，随前缀规模线性增长，`retain=5000` 档收益最小。回收之后的稳态 flush 与各历史档的稳态 flush 均在噪声内（−1.0% 至 +0.2%），函数级 A/B 也确认 `planLogPrune()` 本身没有变贵。
- **验证。** 全量测试 2,709 项 / 2,707 通过 / 0 失败 / 2 跳过（`NODE_OPTIONS=--max-old-space-size=4096 npm test`）。`test/domain-storage/`（含日志裁剪差分与容量回收）、`test/retention-log-floor.test.mjs` 与 `test/retention-process-boundaries.test.mjs`（含 SIGKILL 与跨进程锁）全绿，`node --max-old-space-size=4096 scripts/benchmarks/capacity-reclaim.mjs --all --json` 退出码 0。八个官方宿主（`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2`、`0.2.2-rc.1` 至 `0.2.2-rc.5`）的验收矩阵为三个旧宿主各 21 步、五个 rc 宿主以 `--no-hmr --experience-evolution` 各 25 步；逐宿主通过数与 `doctor-final` 状态以 `docs/evidence/dsh-*.json` 的记录为准。

## 0.2.25 — 稳定版

0.2.24 的稳定后继。相对 0.2.24 固定产物，分发内容只改 `lib/orchestrator.js`、`lib/desktop-task-host.js`、`lib/desktop-task-protocol.js`，加上版本号与随包文档（`CHANGELOG.md`、`README.md`、`RELEASE.md`、`COMPATIBILITY.md`）；`package.json#files` 白名单条目数仍为 74。持久化 schema 与 schema 版本、工具名与参数结构（仍为 12 个工具）、授权来源、八项无条件晋升门禁的数量与标识、Host-only 晋升、Cordis 信任根、`engines`、`peerDependencies`（八个精确宿主）均未改变。

- **任务耦合证据的 repair 维度。** 计划可用 `verification.task.mode: "repair"` 声明质量修复维度；默认仍为 `efficiency`，未声明时行为与旧版完全相同。
- **按声明维度派生重复性。** `measure()` 按计划声明的维度判定任务耦合证据的重复性：同时存在 probe 时，由 probe 的重复性共同判定；只有任务证据时，repair 由 `qualityBenefit`（baseline 全错、candidate 全对）与至少 3 次运行蕴含，不要求轮次下降。efficiency 路径判定不变。
- **条件质量门禁与结论。** 当 `observation.taskBenefit.qualityBenefit === true` 时，晋升门禁追加 `qualityControl`，要求确定性 workload 探针由错转对且 control 稳定；共享结论仅在 repair 收益下携带 `correctDelta`。新增的可选输入只有 `verification.task.mode`；`qualityBenefit` 与 `correctDelta` 由内核按测量事实派生并写出，不能由 artifact 事后声明，因此是纯增量、不是破坏性变更；未声明 `mode` 时，既有 repair-relevant 证据投影逐字节不变，计划声明 `mode` 时才携带该字段。
- **负结果边界。** repair 场景的 baseline 全对时会如实记为 “did not reproduce”，不产生收益证据。`docs/evidence/task-repair-0.2.24-20261202-insufficient.json` 是另一条负结果路径的既有记录：那一次保留的 repair 会话未满足 repair 正确性契约（`E_ACCEPTANCE_SESSION_NOT_COMPLIANT`），因此没有进入门禁判定；它既不是 “did not reproduce” 的端到端取证，也不代表 0.2.25 的自我进化结果。
- **验证。** 全量测试 2,698 项 / 2,696 通过 / 0 失败 / 2 跳过（`NODE_OPTIONS=--max-old-space-size=4096 npm test`）。八个宿主（0.2.0-rc.2、0.2.1-alpha.1、0.2.1-rc.2、0.2.2-rc.1 至 0.2.2-rc.5，后五者 `--no-hmr --experience-evolution`）针对 0.2.25 固定 tarball 重新验收：三个旧宿主各 21/21，五个 rc 宿主各 25/25，`doctor-final` 均为 `healthy`、退出码 0；逐宿主记录见 `docs/evidence/dsh-*.json`，`RELEASE.md` 第 1、4.1 节给出固定点与证据路径。

## 0.2.24 — 稳定版

`0.2.23` 的稳定后继：收口 `0.2.22` 之后积累的开放式审查修复（PR #117–#133）。相对 `0.2.23` 固定产物，分发内容改 `lib/capability-usage.js`、`lib/desktop-task-client.js`、`lib/desktop-task-host.js`、`lib/diagnostics.js`、`lib/domain-storage.js`、`lib/event-log-checkpoint.js`、`lib/guard.js`、`lib/index.js`、`lib/orchestrator.js`、`lib/promoted-sharing.js`、`lib/registration.js`、`lib/self-evolution-review.js`、`docs/audit/replay/capability-usage.mjs`、`scripts/doctor.mjs`、`scripts/import-evolution-data.mjs`、`scripts/migrate-experience-store.mjs`、`scripts/setup-experience.mjs`、`scripts/shared-plugins.mjs`，并把 `package.json#files` 中重复的一条白名单条目（`docs/audit/replay/capability-usage.mjs`）去重——条目数仍为 74，加上版本号与随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）。持久化 schema 与 schema 版本、工具名与参数结构、授权来源、Host-only 晋升、Cordis 信任根、`engines` 与 `peerDependencies`（八个宿主）均未改变，`0.2.19` 的 floor 降级边界不变；八项晋升门禁的数量与标识未变，但 `noOrphans` 判定收紧（见下）。

- **调用方契约变化（需要调用方补充输入）：`noOrphans` 要求显式声明 `orphanResources`。** 0.2.23 里省略 `orphanResources` 会被当成“无孤儿”，晋升可继续进行；0.2.24 改为省略字段即未证明，`noOrphans` 门禁失败并给出完整提示。无孤儿传 `["none"]`（`["none"]` 在 0.2.23 不会通过门禁——当时只认空数组——所以它是本版本新增的放宽；旧的 `[]` 仍然算干净）；传 `null` 时 `evolution_measure` 会把它归一成空数组，与 0.2.23 旧调用方同语义。门禁数量与其它七项判定不变。已知不一致（待后续版本统一）：门禁层把 `null` 当未证明，而 measure 入口先把 `null` 归一为 `[]`。
- **守卫 fail-closed 扩面（行为收紧，不需要新输入）。** `lib/guard.js` 在既有判定内额外识别：换行 / CR 作为命令分隔符、`>|` 强制截断重定向、`tar -C` / `unzip -d` 的解包目标、`sed -i` 的全部被编辑操作数、`find -exec` / `-execdir` / `-ok` / `-okdir` 的内层命令、`python` / `ruby` / `perl` / `php` / `lua` 的 `-c` / `-e` / `-r` 内联代码、动态 verb（`$(…)`、反引号、`$V`）的全部操作数，以及 `command` / `env` / `nohup` / `nice` / `time` / `timeout` / `setsid` 等包装前缀（剥离包装词与前导 `VAR=…` 赋值后按真实命令词判定）。此前能执行的一部分 shell 写入现在会被拒绝；只读命令（`cat` / `grep` / `ls` / `git status` 等）不受影响。发布前复审发现 `696f6ad` 把“跳过前导赋值”变成只在后面跟着包装词时才生效，导致 `X=1 cp … <trust root>` 从拒绝变成放行（`0.2.23` 是拒绝的）；本次修复恢复无条件剥离，并在 `test/guard-coverage-trust-root-direct-writes.test.mjs` 固定 58 条取自 `v0.2.23` 实测拒绝行为的单调性样本。授权字段仍只取宿主注入的 `exec.operationContext` / `exec.context`。

- **晋升与回滚恢复。** `canary-observing` 阶段的回归回滚在触碰目标前先把 rollback intent 持久化，重启时校验 intent 并按原意图重放同一幂等回滚；回滚完成后先落有界 terminal receipt、再清理 journal，已有有效 receipt 的重启只清理 journal。未知阶段、边界违规、损坏的 intent / receipt 与 `rollback-failed` 一律拒绝猜测并保留现场，doctor 与 canary 读取共用同一分类。
- **doctor 宿主归因与跨 profile 一致性。** 官方便携 CLI wrapper 与启动分支改为有界解析，无法归因时在证据里写明 reason，并按 consumer profile 归因兼容性；新增 `host.profile-version-consistency`（跨 profile 安装版本落差，给出逐 profile 重装命令且 `recoverable: false`）与 `promotion.usage`（usage 投影覆盖）两个 check，check 项数由 29 增至 31（repair 仍 6、degradedCapability 仍 5）；工具恢复写独立事实并按 clean exit 与未解决损失收敛。doctor 的 shell / 选项边界、profile 名校验与 CLI help 与 bin 名对齐同步收口。
- **usage 投影覆盖判定。** absent、invalid、legacy-coverage、stale、incomplete 投影统一记为 unknown，只有可用证据才参与计数，已记录的正数仍有效；覆盖不足时不能确认实测零值。运行时只在显式审计时读取投影，无后台扫描、定时器或模型调用。
- **Desktop 任务通道的取消与关闭。** 取消落地早于请求写入时不再等待，ACP 客户端在调用被取消后不再继续等待，关闭路径会等待在途清理重试并关闭通道；宿主在取消、关闭与在途清理之间收敛，不再把未证实的清理报告为终局。
- **存储与诊断边界。** 归档锁与 ownership claim 按既有分类器统一判定（不新增第二条协议），事件日志 floor 的补完截断有界，`retention` 与冷档案的恢复边界按同一事实口径收口；`lib/index.js` 在 Include 加载任何子项之前恢复中断的晋升事务。
- **发布门禁（不随包分发）。** 新增 `scripts/release/verify-syntax.mjs`，在 `package` job 中解析每个被分发的模块；它不在分发白名单内，改变的是发布门禁而非用户可见契约。
- **验证。** 全量 2,669 项 / 2,667 通过 / 0 失败 / 2 跳过（`NODE_OPTIONS=--max-old-space-size=4096 npm test`）。八个宿主（`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2`、`0.2.2-rc.1` 至 `0.2.2-rc.5`，后五者 `--no-hmr --experience-evolution`）针对本版本固定 tarball 重新验收：五个 rc 宿主各 25/25，其余三个各 21/21，`doctor-final` 均为 `healthy`；逐宿主记录见 `docs/evidence/dsh-*.json`，`RELEASE.md` 第 1、4.1 节给出固定点与证据路径。

## 0.2.23 — 稳定版

`0.2.22` 的稳定后继：收口第十四轮进化闭环耗时研究（PR #101）与跨入口替换、consumer 会话回收、doctor 宿主解析和验收抖动修复（PR #109–#112）。相对 `0.2.22` 固定产物，分发内容改 `lib/diagnostics.js`、`lib/promoted-consumer.js`、`lib/promoted-sharing.js`、`lib/promotion-include.js`、`lib/self-evolution-review.js`、`scripts/shared-plugins.mjs`，新增 `lib/promoted-consumer-gc.js`，加上版本号与随包文档（`README.md`、`RELEASE.md`、`CHANGELOG.md`）；持久化 schema 与 schema 版本、工具名与参数结构、授权来源、八项晋升门禁、Host-only 晋升、Cordis 信任根、`engines` 与 `peerDependencies`（八个宿主）均未改变。

- **跨入口 stable 记录的替换与回退。** `approve --plugin <id> --profile <p> --approval <所有者原文>` 为已 stable 记录增加消费 profile；`supersede --old <id> --new <id> --profile <p> --approval <所有者原文>` 只在替换方确实可挂载时才让旧记录让位，替换方失效时旧记录保持启用；`revoke-supersede` 逐 profile 撤回替换，并在没有其它引用时把替换方写入撤销表。`revalidate` 的证据按记录隔离，刷新失败按宿主失败/可重试分类，不把失败刷新误判成不兼容。三者只写发布索引上的有界审批注释与撤销表，不改写插件源码、journal、canary、stable 证明或已有经验（见 `docs/shared-plugins.md`）。
- **每会话 consumer composition 回收。** 新增 `lib/promoted-consumer-gc.js`，按持久游标分会话回收孤儿 composition；游标只在串行扫描覆盖全部 stem 后推进，避免把未覆盖的 stem 当作已回收。本机基准与收益边界见 `docs/performance/consumer-session-gc.md`（隔离只读统计与合成夹具，不是真实宿主轮次验证）。
- **doctor 宿主解析与组合探针隔离。** 在隔离 composition 探针前拒绝不安全 profile 名，阻断符号链接写入穿透；宿主版本解析改为静态 wrapper / ASAR 分析并以隔离测试钉住，未知现场仍保持 `unknown`，不猜测。
- **闭环与验收稳定性（不随包分发）。** 配对会话 producer 改为同侧并发、两侧隔离并加 pilot 隔离预检；任务收益会话记录重试与有界等待，消除偶发抖动造成的假阴性。改动只在 `scripts/acceptance/`，不改变运行时行为。
- **验证。** 全量 2,466 项 / 2,464 通过 / 0 失败 / 2 跳过（`NODE_OPTIONS=--max-old-space-size=4096 npm test`）；本版本固定点与八宿主验收证据见 `RELEASE.md` 第 1、4.1 节与 `docs/evidence/dsh-*.json`。

## 0.2.22 — 稳定版

`0.2.21` 的稳定后继：纳入第十二、十三轮开放性性能研究（PR #106 与 #107）中经证据确认的优化。分发内容只改 `lib/event-log-checkpoint.js` 与 `lib/experience-recall.js`；持久化 schema、协议、工具名与参数、授权来源、八项晋升门禁、Host-only 晋升、Cordis 信任根、宿主集合与 `peerDependencies` 均未改变。

- **回收日志规划复用已验签信封（`c47a17e`）。** `planLogPrune()` 原本在认证循环里逐行 `toString` → `JSON.parse` → HMAC 验签，算出 `boundary` 后又对前 `boundary` 行二次解码与解析，只为投影 `prunable`。现在认证循环保存已通过的 `{eventId, mac}`，`prunable` 直接取用；计划输出（`prior` / `tail` 摘要、`prefixBytes`、`prunable`、`boundaryRecords`）逐字节不变，认证次数、floor、marker 剪裁与提交顺序未改。A/B（3 轮 × 每侧 5 样本，A→B→A2 交替，配对中位数）：2,000 / 20,000 / 100,000 事件下 CPU −7.16% / −11.26% / −13.74%，A/A 噪声 +0.09% / +1.86% / +0.56%；100,000 档每次调用约省 63.7 ms。收益只在显式 `reclaim()` 的日志分支，固定扫描与摘要开销不变，不外推为端到端收益。
- **经验召回排序键惰性缓存（`e4913e8`）。** `sortCandidates()` 在同一轮排序内对每个候选只计算一次排序键。`recall` 73.732 → 66.836 ms（−9.35%），三对配对差全部为负；A/A 对照 −0.10%，未改动对照（`recall-none`、`recall-one`、`conclusions-nomatch`、`discover`）均落在噪声内。
- **撤回的候选。** `appendBounded()` 把 `stableStringify(value)` 提到循环外（热 key 写入约 −6%）在独立审核中被证伪：状态化 accessor 的输入会让基线不序列化、候选提前序列化，导致去重结果与失败顺序改变，已恢复基线实现。
- **NO CHANGE 结论。** 跨入口 / 诊断 / 统一审查 / 用量 / 桌面任务通道未发现可消除增长；进化闭环耗时构成已量化，5,000 行时 `findConclusions()` 全表扫描约占闭环 34%，属于 O(历史) 已知边界。
- **验证。** 全量 2,355 项 / 2,353 通过 / 0 失败 / 2 跳过；`pack:check` 17/17；独立复审六轮后 APPROVE；CI 13/13 通过。

## 0.2.21 — 稳定版

`0.2.20` 的稳定后继：收口第十、十一轮开放性全链路研究及四轮独立复审的修复（PR #102 与 #104）。相对 `0.2.20` 固定产物，分发内容改 `lib/capability-usage.js`、`lib/desktop-task-host.js`、`lib/diagnostics.js`、`lib/experience-collector.js`、`lib/experience-plan.js`、`lib/index.js`、`lib/orchestrator.js`、`lib/promoted-consumer.js`、`lib/promoted-sharing.js`、`lib/self-evolution-review.js` 与 `lib/shared-experience.js`；持久化 schema 编号未变，`0.2.19` 的 floor 降级边界与 `0.2.20` 相同（`docs/compatibility/retention-floor.md`），既有工具名与必填参数、授权来源、八项晋升门禁、Host-only 晋升、Cordis 信任根、`engines` 与 `peerDependencies`（八个宿主）均未改变。

- **用量归因。** 官方 `tool/ptc-dispatch` 一次调用只计一次；`session.v4.jsonl.zstd` 与明文 `session.v4.jsonl` 都纳入统计。双编码目录记为 ambiguous、旧 generation 记为 unscanned，不再把未覆盖的目录报成“实测 0”；旧 `usage.json` 的零值通过 `coverage` 回到 unknown。只有恰好一个未返回的 native `run_code` 实例能证明 workflow，PTC 生命周期结果异步追加的窗口记为 unattributed。
- **结论适用与恢复。** 结论按实验捕获的版本重算，跨重启按 probe → durable 顺序读取；稳定提交后崩溃留下的已采纳结论可以恢复，不再沿用失效结论。
- **工具恢复事实。** 工具失败恢复写独立事实 `tool/recovery`，planner 能判定目标为 `already-resolved`；恢复按 clean exit 与未解决损失收敛，并修正同毫秒内多条失败/恢复的排序，避免提前判定已解决或掩盖仍在发生的截断。
- **consumer 诊断一致。** consumer 状态不可读或 `invalid`、缺 activation 行、继承行畸形时，doctor 与统一审查给出一致结论；有界读取的 50 行窗口仍会提示其后的非法行；索引重建后遗留的孤儿 ACTIVE 挂载会被诊断发现。
- **宿主证据保真。** probe/样本证据无损保留原始值，canary 证据不再夹带正文，样本不匹配的错误信息有界且类型规范化。
- **验证。** 全量 2342 项 / 2340 通过 / 0 失败 / 2 跳过；`pack:check` 17/17；独立复审 R1–R3 为 CHANGES、R4 在 `429c7bc` 上 APPROVE；CI 13/13 通过。

## 0.2.20 — 稳定版

`0.2.19` 的稳定后继：把第八、九轮开放性全链路研究与最终收敛修复纳入正式基线（PR #98 与 #99），并以真实 SIGKILL 注入补齐 ambiguous floor 的 commit→truncate 崩溃窗口验证。相对 `0.2.19` 固定产物，分发内容改 `lib/capability-usage.js`、`lib/desktop-task-client.js`、`lib/desktop-task-host.js`、`lib/desktop-task-protocol.js`、`lib/diagnostics.js`、`lib/domain-storage.js`、`lib/event-log-checkpoint.js`、`lib/experience-recall.js`、`lib/guard.js`、`lib/orchestrator.js`、`lib/self-evolution-review.js` 与 `lib/shared-experience.js`；持久化 schema 编号未变（`0.2.20` 仍读取旧 floor；但一旦回收写入带 `ambiguousPrefix` / `identity` 的 ambiguous floor，`0.2.19` 会以 `unrecognized_keys` 拒绝该 floor，构成降级边界），既有工具名与必填参数、授权来源、八项晋升门禁、Host-only 晋升、Cordis 信任根、`engines` 与 `peerDependencies`（八个宿主）均未改变。

- **Canary 结论保真。** `conclusionMetrics()` 在 canary 判 `regression` 时不再把 measure 阶段 probe / task 的正向 delta 投影进有界的共享结论；canary 失败事实仍完整保存在 observation、归档与证据 sidecar，其余判定出口逐字节不变。
- **回收 floor 的文件代际识别。** 对 ambiguous floor（被裁记录与保留记录逐字节相同）在 prior 上记录当时的 dev/ino，分类器据此区分「floor 已提交、截断待补完的崩溃窗口」（同代 + 完整 prior 摘要 → deferred）与「截断完成后追加重建相同前缀」（rename 产生新 inode → already-truncated），关闭永不截断与二次截断丢数据两条路径。dry-run 先问分类器；doctor 的残尾裁剪在待补完截断或会破坏 tail 证明时拒绝；回收在提交 floor 前拒绝无法验签的未终止末行。
- **真实 SIGKILL 崩溃恢复验证。** `test/retention-process-boundaries.test.mjs` 新增专项：子进程在持有 append lock 时提交带代际身份的 ambiguous floor，父进程 SIGKILL 注入后由新进程补完截断；断言只保留承诺的 tail、重建的逐字节相同前缀（新 inode）不被再次截断、二次恢复幂等、恢复后仍能吸收新事件。反证：移除代际识别逻辑即失败。
- **统一审查与诊断一致。** doctor 的 `promotion.sharing` 把逐条非法记录计入 blocking，索引缺失仍有 ACTIVE 挂载报 degraded，废除会被 reconciler 撤销的删除建议，畸形 consumer 行不再让报告抛错。
- **证据与跨入口一致性。** workflow probe 的期望与观测值共用一份无损快照（拒绝深度折叠、非有限值、循环与访问器差异），无法安全计量的输出记为 `measurementInvalid`；`recall()` 报告外层 SQL 窗口截断；自主 transient 失败不再永久滞留决策占位；guard 非阻断诊断脱敏文件路径；ACP `confirm` 按计划声明的 profile 范围校验后写盘。
- **验证。** 聚焦测试全绿（含领域差分基线、回收、诊断、Desktop 任务、probe、guard、recall、自主观察者）；全量 `NODE_OPTIONS=--max-old-space-size=4096 npm test`、`npm run pack:check`、八宿主真实安装验收与 GitHub CI 均针对本版本固定产物执行。

## 0.2.19 — 稳定版

`0.2.18` 的稳定后继：把五轮开放性全链路可靠性研究及最终收敛修复纳入正式基线（PR #91–#94）。相对 `0.2.18` 固定产物，分发内容改 `lib/capability-usage.js`、`lib/desktop-task-host.js`、`lib/diagnostics.js`、`lib/experience-collector.js`、`lib/experience-plan.js`、`lib/experience-recall.js`、`lib/orchestrator.js`、`lib/promoted-sharing.js`、`lib/registration.js`、`lib/runtime-versions.js`、`lib/self-evolution-review.js`、`lib/shared-experience.js` 与 `docs/audit/replay/capability-usage.mjs`，新增 `lib/canary-verification.js`，加上版本号与随包文档；持久化 schema 与 schema 版本、既有工具名与必填参数、授权来源、八项晋升门禁、Host-only 晋升、Cordis 信任根、`engines` 与 `peerDependencies`（八个宿主）均未改变。`evolution_promote` 只新增可选 `canaryVerification` / `canaryWindow`，`evolution_canary_observe` 只新增可选 `verificationKind`，用于把 context-policy 的功能复验义务绑定到每实验 canary。

- **闭环状态与学习一致性。** 未证明清理的晋升失败保持可重试状态并保留 target claim；advisory 回归不会被写成跨会话永久否定结论，真实 probe / task 回归仍独立保留；重启后的决策从持久 observation 恢复比较证据；同一问题身份使用统一 target / strategy 指纹，失败记忆、结论窗口与自主占位不再互相挤占或漂移。
- **Canary 功能义务与重启重放。** context-policy 晋升必须携带可重放的只读 `functionalCheck`，纯启动健康观测不能凑满窗口；请求的复验轮数只收紧不放宽内核默认窗口。Desktop 任务在崩溃或关闭后保留 `promoting` / `canary-observing` 现场，按原 session 身份重放同一功能检查；确定缺失的 journal 才结束为 interrupted，未证实的回滚或观测提交继续保留下一次恢复机会。
- **清理拒绝穿越工具边界。** 确认晋升在写 canary journal 前清理抛错时，注册适配层把已知拒绝发布为普通 `{ok:false, reason:"promotion-cleanup-failed"}` 回执，Desktop 宿主据此调用 `evolution_revert`，不再因工具错误序列化丢失信号而永久占用运行时；内核直接调用者仍收到原异常。
- **采集、归因与规划。** 取消的执行不进入失败分母；异常轮先结算未恢复退化，退化事件使用独立执行身份；能力缺失、通用失败与 caller-input 分组不再互相污染；中性生命周期事实不再把 canary 回滚目标误标为已解决，已证伪策略不会被较新的中性结论重新解锁。
- **跨入口与诊断。** 同版本 DSH/Cordis/Include 的 Desktop 与 ACP/Web 不再因 Node 大版本不同而误判 stable 不兼容；doctor 按 ACP/Web consumer 角色校验组成、loader 条目与模块名，并与统一 review 对撤销、失败、待重验证和待重启使用一致分类；官方包身份同时校验实际包名，无法证明时保持 unknown。
- **证据保真度与资源边界。** 指标合并保留当次实测值并保护自有 `__proto__` 键；显式提案与自主终态记录有界回收；发布撤销复用既有互斥锁；重验证 runner 跳过已撤销 profile，采纳后按当前索引与实时宿主给出一致动作。
- **研究收敛。** 五轮审计、独立反方复审及最终主链复核记录分别见 `docs/audit/2026-11-24-evolution-loop-reliability.md`、`docs/audit/2026-11-24-open-reliability-round2.md`、`docs/audit/2026-11-24-open-reliability-round3.md`、`docs/audit/2026-11-24-open-reliability-round4.md` 与 `docs/audit/2026-11-24-final-convergence.md`。最终收敛未发现未解决的实质缺陷；已确认的非阻塞文案与 harness 边界不扩大本轮修改范围。
- **宿主验收与保留。** 八个官方宿主按本版本固定产物重新验收；`0.2.2-rc.1` 至 `0.2.2-rc.5` 仍须关闭宿主 HMR。已有 stable 插件、历史共享经验、进化档案与生产数据不迁移、不下线。

## 0.2.18 — 稳定版

`0.2.17` 的稳定后继：把跨阶段闭环可靠性与共享经验 / 跨入口复用的事实一致性收口（PR #87、#88 与 #89）。相对 `0.2.17` 固定产物，分发内容改 `lib/desktop-task-host.js`、`lib/event-log-checkpoint.js`、`lib/experience-recall.js`、`lib/guard.js`、`lib/orchestrator.js`、`lib/promoted-consumer.js`、`lib/promoted-sharing.js`、`lib/ptc-transport.js`、`lib/self-evolution-review.js`、`lib/shared-experience.js`、`scripts/shared-plugins.mjs`，并把 `docs/audit/replay/capability-usage.mjs` 加入分发白名单，加上版本号与随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；持久化 schema 与 schema 版本、工具名与参数结构、授权来源、八项晋升门禁的判定、Cordis 信任根、`engines` 与 `peerDependencies`（八个宿主）均未改动。

- **自主循环的跨阶段事实收口（PR #87）。** 目标身份、抑制与环境类推迟共用同一套 `strategyFingerprint`；未证实的自主清理在抑制与推迟判定之前经同一 `revert` 重试，只有释放证明成立才交还运行时；终态实验记录只在既不持有 target claim 也没有操作中时回收，session 抑制、环境类推迟表、终态记录与按模式的观察窗口共用 `AUTONOMOUS_PATTERN_CAP`。环境类失败按 `transientRetryCooldownMs` 过期后由后续观测重新尝试同一假设，真实策略失败仍进入持久失败记忆，不因为一次暂时性占用就停掉整个 session。
- **评审追加的可靠性缺口（PR #88）。** 失败决策释放的重试在同一身份互斥下序列化，避免并发观测重复排队；恢复抛错时清除 `autonomousPlanning` 守卫，目标释放失败时保留 proposed 记录；发布锁、结论指纹窗口与 canary 恢复的证明边界统一到既有互斥与身份判定，没有为方便而放宽门禁。
- **跨进程 claim 与证明绑定（PR #89）。** `recordEvolution()` 的目标与 `findConclusions()` 的指纹过滤统一为规范化问题身份，避免 `tool:read` → `tool read` 这类身份漂移让晋升 / canary / 失败学习事实静默丢失，也避免新结论把已证明无效的结论挤出有界窗口。陈旧 target claim 的读取、删除、获取失败回滚与释放复用跨进程互斥原语，只有可证明的身份与所有权才回收或释放；guard 的风险判定取参数路径、证明绑定取宿主注入的 target，不再让良性 target 遮蔽真实敏感路径。`promoted-sharing` 统一宿主身份回退，打包的 ACP / Web consumer 在缺少 `pluginPackages` 服务时不再把全部记录判为版本不兼容；`discover().truncated` 进入发现与统一检查的完整性判定；probe 的超时、取消、空结果批与未测量异常统一标为 `unmeasured`，不伪造收益，也不写入跨会话不可撤销的假 regression。
- **分发一致性。** README 的安装与检索命令改用已进入 `package.json#files` 白名单的 `docs/audit/replay/capability-usage.mjs`。没有改变持久化格式、工具签名、授权来源、八项门禁、Cordis 信任根或宿主支持范围。
- **宿主验收。** 八个官方宿主针对本版本的固定产物重新验收并重新固定；`0.2.2-rc.1` 至 `0.2.2-rc.5` 仍须关闭宿主 HMR。已有 stable 插件、历史共享经验与生产数据不迁移、不下线。PR #89 独立复审提到的宿主检测器字段混合属于 review / doctor 既有共用实现，本轮未改动，留作后续风险。

## 0.2.17 — 稳定版

`0.2.16` 的稳定后继：把已发布 stable 插件的真实调用事实接入统一自我进化检查，把候选形态绑定到观测到的恢复路径，并补齐 `read` 字节上限损失这一第二类真实损失。相对 `0.2.16` 固定产物，分发内容改 `lib/desktop-task-client.js`、`lib/experience-plan.js`、`lib/orchestrator.js`、`lib/promoted-sharing.js`、`lib/registration.js`、`lib/self-evolution-review.js`，新增 `lib/capability-usage.js`，加上版本号与随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；持久化 schema 与 schema 版本、工具名与参数结构、授权来源、八项晋升门禁的判定、Cordis 信任根、`engines` 与 `peerDependencies`（八个宿主）均未改动。

- **真实用量接入检查（PR #81）。** 新增 `lib/capability-usage.js`，让离线扫描、持久化投影与运行时读取共用一份实现；`docs/audit/replay/capability-usage.mjs` 改为薄包装，`--write` 把 ≤512 KiB 的投影写入 `<dataRoot>/shared-plugins/usage.json`（`0600`，路径由 `sharingPaths().usagePath` 唯一定义）。Desktop 的 `evolution_plan` 与 ACP `evolution_desktop` 的只读 `audit` 在显式审计时读取这份投影，返回 `usageEvidence.status` / `complete` / `recordsComplete` / `stale` / `recordCount`；投影缺失、损坏或超过 30 天时零调用按未知处理，正数调用仍是事实。归因改为因果判定：只有晋升生命周期调用尚未返回时发生的发布工具调用才算验证流量，生命周期调用从未返回时记为 `unattributedInvocations`（既不是使用也不是验证，零调用因此不成立）；工具名只从 `defineTool` / `registerTool` / `tools.register` 定义处提取，同名工具属于多条记录时对两边都记为不可归因。扫描不完整（会话不可读、解压失败、超过 256 MiB、行无法解析）只让受影响计数为 `null`，不扩散到其他记录。新增只读、可逆、`requiresOwnerAuthorization: true` 的 `review-retirement` 动作，排列在 `restart-consumer` 之后、`experience-candidate` 之前；检查从不执行停用、删除或发布记录变更，也不新增后台扫描、定时器或普通回合的会话读取。
- **不注册工具的已发布能力也能证明价值（PR #83）。** `context-policy` 型 stable 插件没有工具面，旧扫描把“无法计数”当成“没有读到”，导致唯一有量化工作流收益的记录被报成 `usage-unknown`。现在这类记录进入 `uncountableRecords` 并携带 `measurement: "no-tool-surface"`，保持 `null` 计数，不再降低 `recordsComplete`；`benefitProvenanceOf()` 直接读取配对会话证据里已持久化的采纳事实（`sessionsExercised` / `sessionsUsingCandidate` / `mechanismRan`），值判定输出 `experiment-benefit`。`invoked` 仍为 `null`，所以这类能力仍不可能解锁停用建议。
- **候选形态来自观测到的恢复路径（PR #84）。** 带观测恢复的 tool 作用域退化在已有 workflow 收益声明时给出 `improvement: "context-policy"`、官方 `tools/post-execute` 钩子、观测到的恢复基线（累计调用数与记录到的工具分开标注）与成对会话验证；缺失能力的候选仍走 tool 形态与既有门禁；非工具作用域、无效恢复名与没有恢复的损失不会被提升为策略。统一检查的 `nextActions` 携带同一形态，隔离验收改为从 planner 输出构建提案而不再硬编码。
- **补齐 `read` 字节上限损失（PR #85）。** 生产证据中同一工具的输出字节上限（`Output capped`）在 10 个会话中发生 10 次，而已发布的 `complete-read-line` 只处理按行截断。候选只在官方 footer 或直接执行的结构化证据证明窗口被字节上限截断时追加有界尾部（≤200 行、≤16 KiB、文件 ≤256 KiB），不注册工具，因此不依赖模型选择；晋升、门禁、审批、canary、回滚与发布格式全部复用既有 kernel。同时修正发现的测量缺陷：工具组按每个 mode 自己的来源分类（只有全部 mode 都是调用方输入才拒绝，混合候选报告 `excludedModes` / `mixedOrigin`），合并的损失目标携带 `loss.breakdown`（按种类计数、恢复调用、恢复工具、首末观测），检查动作携带同样的 `lossKinds`；`exercised` 只认对同一路径从第 1 行开始并以期望值成功的第一次请求，后续续读、首次即失败/尾部优先、无路径结果都不能证明机制运行。
- **证据可复核。** 隔离真实 Desktop `0.2.2-rc.5` + ACP + 真实模型的最终闭环 `ok: true`：baseline 3/3 正确（21 轮 / 18 次调用 / 1,405,625 tokens / 173.6 s），candidate 3/3 正确（12 轮 / 9 次调用 / 769,969 tokens / 148.3 s），机制 3/3 运行而模型选择为 0，四项负证据在所有者确认前全部被拒，重启后目标为 `already-resolved`。逐轮记录与失败尝试见 `docs/evidence/task-benefit-0.2.16-capped-tail-20261124.json`、`docs/evidence/task-benefit-0.2.16-plan-driven-form-final-20261124.json` 与 `docs/audit/2026-11-24-capped-read-loss.md`。收益只对应该任务、模型与官方 `read` 上限；超过 200 行 / 16 KiB 的尾部会被拒绝，产品内自主晋升仍停在成对会话证据门禁之前。
- **宿主验收。** 八个官方宿主针对本版本的固定产物重新验收并重新固定；`0.2.2-rc.1` 至 `0.2.2-rc.5` 仍须关闭宿主 HMR。已有 stable 插件、历史共享经验与生产数据不迁移、不下线。

## 0.2.16 — 稳定版

`0.2.15` 的稳定后继：把验证流量与日常经验隔离，并修正 PTC 读取退化的恢复调用归因。相对 `0.2.15` 固定产物，分发内容改 `lib/cordis-compat.js`、`lib/desktop-task-host.js`、`lib/experience-collector.js`、`lib/orchestrator.js`、`lib/registration.js`，新增 `lib/verification-call.js`，加上版本号与随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；持久化 schema 与 schema 版本、工具名与参数结构、授权来源、八项晋升门禁的判定、Cordis 信任根、`engines` 与 `peerDependencies`（八个宿主）均未改动。

- **验证调用隔离（PR #79）。** Desktop 任务宿主或 `evolution_probe` 发出的验证工具调用由 `lib/verification-call.js` 的显式标记经 `lib/cordis-compat.js` 识别，采集时按验证身份写入，不再进入日常失败、非错误退化与恢复统计；普通工具入口发出的手工诊断调用仍按宿主身份采集，已有历史记录保留。隔离对照中 Desktop PTC 工作负载的 148 次验证失败、12 次验证长行截断与 12 次记给验证退化的恢复调用全部降为 0，而同一对照中 ACP 普通会话的 1 次真实长行截断仍保留；context-policy 功能复验的 `read` 验证失败与截断也降为 0。新增验收条件会在基线包上拒绝污染。
- **PTC 读取恢复归因（PR #80）。** 退化的 `read` 只把同一 PTC 根调用内 `bash` / `grep` 的成功结果或同一路径的成功重读记为恢复；外层 `run_code` 的成功回执、跨 PTC 根的后续 shell 调用不再被当作原读取的恢复。原生回退的相关性不变。隔离宿主配对执行中误记恢复从 3 降到 0，四次读取截断均保留，唯一一次真实同根回退各记一次恢复，`evolution_plan` 的 `tool read` 得分从 0.7167 降到 0.6667。
- **证据可复核。** 对照与安全边界见 `docs/evidence/verification-experience-isolation-20261121.md` 与 `docs/evidence/ptc-read-recovery-attribution-20261121.md`，两者都使用隔离 `DSH_HOME`，未连接生产经验库，未重算已有生产经验。
- **宿主验收。** 八个官方宿主针对本版本的固定产物重新验收并重新固定；`0.2.2-rc.1` 至 `0.2.2-rc.5` 仍须关闭宿主 HMR。已有 stable 插件、历史共享经验与生产数据不迁移、不下线。

## 0.2.15 — 稳定版

`0.2.14` 的稳定后继：彻底修复 PTC（Programmatic Tool Calling）self-evolution preset 下 `evolution_probe` 执行 `verification.workload` 仍直接调用 `ctx.tools.execute` 被官方执行器拒绝的问题。`0.2.14` 只把 Desktop task host **外层**的 kernel 调用改走官方 `run_code` 传输；probe 内部每个 workload step 仍是直连调用，PTC 执行器在 policy 和工具体之前就以 “only `run_code` is callable directly” 拒绝，于是 baseline/candidate 的每个步骤都记成失败、control 不稳定、`workflowBenefit` 永远为 false，工具型自我进化实验无法完成真实 workload 收益验证。相对 `0.2.14` 固定产物，分发内容改 `lib/orchestrator.js`、`lib/desktop-task-host.js`、新增 `lib/ptc-transport.js`，加上版本号与随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；持久化 schema 与 schema 版本、工具名与参数结构、授权来源、八项晋升门禁的判定、Cordis 信任根、`engines` 与 `peerDependencies`（八个宿主）均未改动。

- **共享 PTC 传输原语。** 新增 `lib/ptc-transport.js`，把拒绝判定（`only \`run_code\` is callable directly`）、sentinel 与 `{ logs, result? }` 信封解包收敛成一份实现；Desktop task host 与 probe 使用同一份判定，不再各写一套。task host 的既有语义保持：嵌套工具失败仍然让 kernel 调用失败并保留 `CODE_RUN_FAILED`。
- **取消与超时也不参与收益。** PTC 执行在产生工具结果前被取消（`ABORTED` / `ABORTED_BEFORE_DISPATCH`）或超时，会保留原有错误码，但同时标记 `unmeasured: true`；该配对同样为证据不足。这样一次被取消的基线不会变成候选的成功。
- **无效配对不写策略结论。** 传输失败或未测量的配对统一归为 `insufficient-evidence`：不会因为候选侧传输失败而记录 `regression`，也不会因为基线侧传输失败而记录 `no-benefit`，避免共享经验里的错误结论阻止同一策略再次提案。`measurementInvalid` 同时进入比较、observation 与决策。
- **异常不等于已测量。** 官方 PTC SDK 对子调用的参数校验失败、策略拒绝与工具体失败都只抛出不带内部分类的 `ToolCallError`；程序无法证明工具体已经执行，因此捕获到的工具异常仍记录为 `E_EVOLUTION_PROBE_TOOL_ERROR`，但同时标记 `unmeasured: true`，不参与收益/回归判定。真正执行并返回错误值的步骤仍通过期望值摘要作为已测量结果比较。
- **无效配对也不写策略失败。** 确认晋升在门禁处拒绝无效配对时，归档保留诊断性 failure 块，但以 `learn: false` 跳过失败记忆与 `failure-learned` 事件，`experiment-rejected` 也不携带持久失败指纹；成功 `revert` 同样以 `learn: false` 归档，因此回滚前后本地失败记忆都不新增条目。否则共享经验会同时记录 `insufficient-evidence` 与 `experiment-failed`/`dontRepeat`，互相矛盾。
- **无效配对不进入 advisory evaluator。** `measure` 判为 `insufficient-evidence` 后，`promote` 不再把无效配对的错误计数交给领域 evaluator 作回归硬否决；晋升门禁分支与随后的 `revert` 都保持 `insufficient-evidence`，不会在共享经验里发布 `regression` 结论（新增 `measure → promote → revert` 回归用例）。
- **三阶段汇总一致。** `compareWorkflowProbeRuns` 的顶层 `transportFailed` / `unmeasured` / `measurementInvalid` 现在覆盖 Trial 前 baseline、reference 与 candidate 三个阶段，与 `workload.*` 字段一致。
- **准备阶段失败属于传输失败。** wrapper 先解析参数并检查 SDK 绑定，再进入工具调用；参数异常或绑定缺失从未进入工具体，会以程序失败（`CODE_RUN_FAILED`）走传输失败路径，而不是被记成一次工具失败。
- **传输失败不是收益。** 任何阶段（Trial 前 baseline、配对 reference 或 candidate）出现 `E_EVOLUTION_PROBE_TRANSPORT` 都使该配对证据不足：`workload.sufficient=false`、`transportFailed=true`、benefit 不成立；普通 probe 也不能把一次传输失败后的成功当成能力收益。内层工具失败与错误输出仍按原比较语义处理。
- **拒绝判定绑定工具名与结构分类。** 共享判定器要求官方拒绝消息精确命名当前工具，并在结构化 `error.info` 存在时要求 `ToolNotFoundError` / `UNKNOWN_TOOL`；普通工具或策略错误即使引用“only `run_code` is callable directly”也保持原路径，不会被误送到 `run_code`。
- **传输错误码统一。** PTC 传输失败统一记录为 `E_EVOLUTION_PROBE_TRANSPORT`，宿主自身分类保存在有界的 `transportCode`（例如 `CODE_RUN_FAILED`、`MALFORMED_ENVELOPE`、`EXECUTION_FAILED`）；本地超时与取消继续保留既有 `E_EVOLUTION_PROBE_TIMEOUT` / abort 分类。`tools.execute` 在 PTC 路线上直接抛出时也按传输失败归类。
- **wrapper 只回传失败标记。** 程序捕获内层工具失败时只返回 `ok:false`，不再把原始错误文本放进成功的 `run_code` 返回值；宿主生成固定的有界分类，避免原文进入证据、外层模型内容或 `outputBytes`。
- **probe 的 workload step 经官方 `run_code` 执行。** 直连调用返回该拒绝时（拒绝发生在 policy 与工具体之前，重试不会产生第二次副作用），probe 用同一份参数在 `run_code` 程序里调用目标工具，并用共享 sentinel 解包。参数以 JSON 文本传入并在程序内 `JSON.parse`，保留自有 `__proto__` 键的语义；成功值进入原有 `probeResultRow` 摘要/期望值比较路径。
- **错误不会被伪装成功。** 被 `run_code` 捕获的内层工具失败记录为 `E_EVOLUTION_PROBE_TOOL_ERROR`；传输本身失败（程序异常、运行时退出、无 sentinel 或非法信封）记录为 `E_EVOLUTION_PROBE_TRANSPORT` 或传输自身的分类码；超时/取消仍走原有 `E_EVOLUTION_PROBE_TIMEOUT` / abort 路径。不能把传输失败读成一次成功步骤。
- **证据可复核。** 每个 sample 记录 `transport`（`direct` / `run_code`），每个 phase 的 summary 增加 `transports: { direct, run_code }` 计数，随 `comparison` 进入 `measure` 与 Desktop task state，因此验收可以直接断言真实的调用路线，而不是从耗时推断。
- **门禁不变。** workload 只提供 workflow 证据；workflow 与 context-policy 晋升仍要求同一任务、同一模型的成对真实会话 `taskBenefit`。PTC 下正向 workload-only 计划仍以 `E_DESKTOP_BENEFIT_UNPROVEN`（missing: taskBenefit）停在所有者审批之前并回滚，没有放宽任何一项晋升门禁。
- **真实 PTC 验收。** 在隔离 `DSH_HOME` 中，用真实官方 Desktop 应用与 `self-evolution` PTC preset 运行 `run-acp-desktop-control.mjs --ptc`：三个负向 workload（no-benefit / regression / insufficient）分别得到正确 decision，两阶段各 15/15（insufficient 为 3/3）样本均为 `run_code`；正向 workload 的 `benefit=true`、`workload.sufficient=true`、`workflowBenefit=true`，而 `taskBenefit=false` 使其按既有门禁被拒绝并回滚。同一脚本的 native 模式给出相同 decision，全部样本为 `direct`，证明非 PTC 路径未退化。PTC self-evolution preset 下的真实模型成对 taskBenefit 闭环仍按 `run-task-benefit-loop.mjs --ptc` 单独取证，不替代本项。
- **宿主验收。** 八个官方宿主针对本版本的固定产物重新验收并重新固定；`0.2.2-rc.1` 至 `0.2.2-rc.5` 仍须关闭宿主 HMR。已有 stable 插件、历史共享经验与生产数据不迁移、不下线。

## 0.2.14 — 稳定版

`0.2.13` 的稳定后继：修复 PTC（Programmatic Tool Calling）self-evolution preset 下 Desktop task host 直接调用 `ctx.tools.execute` 被官方执行器拒绝，导致真实 Desktop 自我进化任务在 `evolution_runtime_inspect` 第一步失败的问题。相对 `0.2.13` 固定产物，分发内容只改 `lib/desktop-task-host.js`、新增 `test/desktop-task-host.test.mjs` 用例，以及版本号与随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；宿主集合、持久化 schema 与 schema 版本、工具名与参数结构、授权来源、八项晋升门禁的判定、Cordis 信任根、`engines` 与 `peerDependencies` 均未改动。

- **PTC 官方传输。** PTC 预设只允许直接调用 `run_code`；host 现在识别该拒绝，经官方 `run_code` 程序调用目标工具，并用单一 sentinel 包装解包 `{ logs, result? }` 信封，避免工具值里的 `logs` 被误认为传输信封。非 PTC 宿主仍走原有 `ctx.tools.execute` 直连路径，其错误码、超时、取消、工具安全策略与门禁不变；PTC 嵌套工具失败由官方 `run_code` 包装为 `CODE_RUN_FAILED`，原始消息保留，晋升门禁不读取该包装码。回退程序按 self-evolution preset 的 TypeScript flavor 生成；Python PTC flavor 不在本修复范围。
- **真实任务验收。** 在 `0.2.2-rc.5` 的 PTC self-evolution Desktop profile 上完成真实模型自我进化任务；`complete-read-line` 的 taskBenefit、workflowBenefit、canary、runtimeRecovered 与 owner gate 均保持有效。
- **既有成果保留。** 不修改已晋升的 `complete-read-line` 或其他 stable 插件源码，不迁移、不下线共享经验与生产数据。

## 0.2.13 — 稳定版

`0.2.12` 的稳定后继：把官方 DSH `0.2.2-rc.4` 与 `0.2.2-rc.5` 加入精确宿主声明并固定进发布产物。相对 `0.2.12` 固定产物，分发内容只改 `package.json` 的版本与 `peerDependencies`（新增两个精确宿主）以及随包文档（`README.md`、`COMPATIBILITY.md`、`CHANGELOG.md`、`RELEASE.md`）；`lib/`、持久化 schema 与 schema 版本、工具名与参数结构、授权来源、八项晋升门禁的判定、Cordis 信任根与 `engines` 均未改动。官方 rc.3 → rc.4 只新增 DSH 自身升级说明（内容拒绝错误码）并移动依赖固定；rc.4 → rc.5 只改 DSH 文档与 `dsh-base` 的 `cordis.patch.yml`（移除固定 `web.searchProvider`，改由 dsh-web 按模型路由选择）。本 bundle 导入或消费的 Cordis、Include、loader、`dsh-tools`、`dsh-cordis-host-runner`、storage、`dsh-hmr` 与 `dsh-plugin-manager` 源文件逐字节不变。已有三个 stable 插件、历史共享经验与生产数据不迁移、不下线。

- **真实宿主验收。** `0.2.2-rc.4` 与 `0.2.2-rc.5` 各跑 `--no-hmr --experience-evolution`（25/25 步，最终 doctor `healthy`）和 `--no-hmr --cross-entry`（35/35 步，最终 doctor `degraded` / 退出码 1：`promotion.sharing` 报告已发布记录、0 兼容问题与 0 失败激活；验收脚本按既有规则只拒绝 `blocked`）。
- **HMR 部署形态不变。** `dsh-hmr` 与 `dsh-plugin-manager` 的 `lib/index.js` 在 rc.3 至 rc.5 间逐字节相同；rc.5 的受控复现仍给出同一上游事务缺口，因此继续只验收 `- id: hmr` / `disabled: true` + 重启生效。
- **stable 重验证。** 用 Desktop `0.2.2-rc.5` 对已发布 stable 记录的克隆数据根运行 `run-revalidation.mjs --apply`，证明 `pending-revalidation → active`、真实 ACP/Web 入口可调用且历史数据不变；证据见 `docs/evidence/revalidation-0.2.2-rc.5-20261119.json`。正式数据的采纳在安装本版本后按 `RELEASE.md` 第 4 节执行。

## 0.2.12 — 稳定版

`0.2.11` 的稳定后继：把自我进化从“要求真实成对会话证据”推进到“在真实宿主与真实模型上产生、批准并复用可复核的任务收益”。相对 `0.2.11` 固定产物，分发内容改 `lib/desktop-task-client.js`、`lib/desktop-task-host.js`、`lib/desktop-task-protocol.js`、`lib/error-boundary.js`、`lib/experience-collector.js`、`lib/experience-plan.js`、`lib/experience-recall.js`、`lib/orchestrator.js`、`lib/registration.js`、`lib/self-evolution-review.js` 与 `lib/shared-experience.js`，加上版本号与随包文档；宿主集合、持久化 schema 与 schema 版本、工具名、授权来源、八项晋升门禁的既有判定、Cordis 信任根、`engines` 与 `peerDependencies`（六个宿主）不变，工具参数新增 `evolution_propose.improvement`、`evolution_measure.taskId` 与 observation 的 `taskBenefit` 三个可选字段；context-policy 计划的 `verification.functionalCheck` 是必填项，workflow 与 context-policy 晋升都必须提交成对真实会话的 `taskBenefit` 证据。已有三个 stable 插件、历史共享经验与生产数据不迁移、不下线。

- **统一失败归因。** 自主观察入口与经验采集器共用 `lib/error-boundary.js` 的 `error.info.code` 读取器，同一失败不再得到两套归因。
- **收益门禁不能被降级。** Desktop 配对工作负载存在时，收益模型由 workload 决定，调用方声明的 `capability` 不能覆盖强制的 workflow 模型。
- **候选按真实失败率排序。** 只有 ≥5 次观测尝试的窗口才用 `observedFailureRate` 替换频率项；无窗口的历史记录评分逐字节不变。
- **stable 插件价值可见。** 统一审计新增只读、有界的价值维度（installed-only / in-use / 实验收益 / 已证明生产收益），只对“明确零调用 + 能力自包含 + 无生产收益证据”给出可恢复、需所有者授权的停用建议；审计不执行停用、不改 profile、不清经验。
- **收益来源从证据派生。** `readPublishedPluginReview` 读取晋升证据并输出 `benefitProvenance`（`paired-workflow` / `capability-self-test` / `unproven` / `unknown`）；能力自测不再满足 `experimentBenefit`。
- **用量可复现。** 新增 `docs/audit/replay/capability-usage.mjs`，按固定规则把持久会话日志折算成评审接受的 `usage` 投影；扫描不完整时输出 `null` 而不是零。
- **taskBenefit 门禁与 producer。** workflow 声明必须有同一任务、同一模型、无候选 vs 有候选各 ≥3 次的真实会话证据，并绑定候选 Host 源码 sha256 与 DSH/Cordis 版本；producer（`scripts/acceptance/task-benefit.mjs`）与闭环 runner（`scripts/acceptance/run-task-benefit-loop.mjs`）是源码仓库的隔离验收脚本，不随 tarball 分发：producer 在隔离 home 中用真实 ACP 宿主与真实模型生产 artifact，runner 跑完整闭环（发现 → Trial 功能复验 → 门禁 → 确认 → canary → stable → fresh consumer → 四类负证据 → 重启）。
- **context-policy 功能复验。** `verification.functionalCheck` 只允许 `read` / `glob` / `grep`；挂载前必须不满足期望，Trial 与每次 canary 必须满足。
- **非错误退化观测。** collector 记录 `line-truncated` / `output-capped`（只认官方 footer），恢复成本只关联成功的同路径 re-read 或 `bash` / `run_code` / `grep`；planner 按损失频率、恢复成本与可恢复性排序，未达门槛的退化不影响普通错误候选的既有评分。
- **真实结果（发布前行为验收）。** PR #72 的隔离闭环 run10（当时源码打出的预发布 tarball，不是 0.2.12 固定产物）：baseline 3 会话（15 turns / 12 calls / 492,298 tokens / 107.1 s）对 candidate（12 turns / 9 calls / 398,208 tokens / 55.3 s），两侧 3/3 正确；fresh ACP consumer 用真实模型 4 turns / 3 calls 正确完成。四类负证据（缺失、源码失配、无收益、未采用）都在批准前失败并回滚、无发布；重启后 planner 返回 `already-resolved`。记录见 `docs/evidence/task-benefit-0.2.2-rc.3-20261118.md`。
- **真实结果（0.2.12 固定产物复跑）。** 用本次发布 tarball 在隔离真实 Desktop / ACP / 模型上复跑：baseline 与 candidate 各 3 个会话、两侧 3/3 正确，turns、tool calls、tokens 与墙钟均下降；10 项门禁全 true，functionalCheck 从 baseline 未命中变为 Trial 与两次 canary 命中；发布只授权给 `acp`，fresh consumer 用真实模型正确完成且 read 结果包含全部 sentinel；四类负证据全部在批准前失败并 `reverted`。逐会话数字、门禁、发布 id 与重启结果见 `docs/evidence/task-benefit-0.2.12-20261118.json`。
- **会话级收益的负结果。** PR #70 的三次真实模型配对显示模型 0/6 次主动选择新工具、但都以 shell 兜底正确完成，会话级收益为零；该负结果保留在 `docs/audit/2026-11-18-promoted-reuse-loop.md`。
## 0.2.11 — 稳定版

`0.2.10` 的稳定后继：把自我进化闭环从“能生成并晋升插件”推进到“基于真实失败分母、可靠归因与可验证收益”。相对 `0.2.10` 固定产物，分发内容改 `lib/experience-collector.js`、`lib/shared-experience.js`、`lib/experience-recall.js`、`lib/experience-plan.js`、`lib/orchestrator.js`、`lib/registration.js`、`lib/guard.js`、`lib/desktop-task-protocol.js`、`lib/desktop-task-host.js`、`lib/desktop-task-client.js` 与 `lib/cordis-compat.js`，加上版本号与随包文档；宿主集合、持久化 schema 与 schema 版本、工具名 / 参数结构、授权来源、八项晋升门禁、Cordis 信任根、`engines` 与 `peerDependencies`（六个宿主）不变。已有三个 stable 插件、历史共享经验与生产数据均不迁移、不下线。

- **真实分母与归因。** 采集器按目标在有界进程内窗口累计 attempts / successes（≤256 个目标，LRU），失败记录附带 `attemptsSinceFailure` / `successesSinceFailure` 后清零；成功不写行。`recordFailure` 接受指标但不改变 frozen schema-1 opener 的 `knowledgeKey`；召回投影有界指标，规划器输出 `observedAttempts` / `observedSuccesses` / `observedFailureRate` / `rateBasis`。失败按 `caller-input` / `capability-gap` / `host` / `environment` / `unknown` 归因，调用方输入错误不再生成候选；无归因工具仍计数但标注 `unattributed`，不声明 workflow 收益模型。
- **诚实的收益来源。** `compareProbeRuns` 区分 `capability-self-test`（baseline 仅声明能力缺失）与 `workflow`（目标步骤真实执行并失败），新增 `workflowBenefit`。`promotionGates` 只在候选显式声明 `benefitModel.kind = "workflow"` 时要求 `workflowBenefit`，历史实验门禁形状不变；规划器为有归属的工具失败候选声明 workflow 模型。
- **Desktop 配对工作流证据。** 计划契约与 `evolution_probe` 让既有官方工具与候选工具在同一输入、结果字段和验收条件下交替 A/B、B/A 配对，Trial 前捕获 baseline；正确性、成功 / 失败率、官方分派后耗时与返回字节全部由原始调用派生。样本不足、宿主未知、无收益或超预算的候选不进入审批；主门禁与 advisory evaluator 对已验证成本预算保持一致，原始耗时与历史路径语义保留。Canary 重放同一工作负载，stable 后仍走既有 ACP / Web consumer。Desktop 不再硬编码 `solvesProblem: true` 与伪造的前后错误数，只报告 `capability-self-test` 来源，不可证明时以 `E_DESKTOP_BENEFIT_UNPROVEN` 停在审批之前。
- **验收与边界。** 六个官方宿主针对本版本固定产物重跑安装、生命周期、promotion / canary / rollback 与基础验收；`0.2.2-rc.1` / `rc.2` / `rc.3` 另跑 `--experience-evolution`。隔离实验只证明配对工具路径的质量收益，不宣称生产收益或真实模型自主规划质量；对照、边界与证据见 `docs/desktop-workflow-benefit.md`、`docs/evidence/desktop-workflow-benefit-20261117.json` 与 `docs/evidence/workflow-host-0.2.2-rc.3-20261117.json`。

## 0.2.10 — 稳定版

`0.2.9` 的稳定后继：新增官方宿主 DSH `0.2.2-rc.3`。官方 rc.2 → rc.3 的源码差异只新增可选
`@deepseek-ai/dsh-deepseek-chat-import` bundle、相关客户端 slot 与官方 bundle 列表项；本 bundle
使用的 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-cordis-host-runner`、
`@deepseek-ai/dsh-storage-domain`、`@deepseek-ai/dsh-storage-json` 的 `lib/index.js` 与导出契约
逐字节相同，Cordis `4.1.0` / Include `1.1.0` / loader `1.1.0` 也仍是同一组包。因此本次不修改
运行时实现，只把 rc.3 加入 `peerDependencies`、CI 矩阵、验收脚本与随包文档。

- **真实宿主验收。** 六个已声明宿主（`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2`、
  `0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3`）针对本版本的固定产物重新运行安装、加载、
  12 个工具注册、生命周期、promotion / canary / rollback 与基础验收；`0.2.2-rc.1` / `rc.2` /
  `rc.3` 另跑 `--experience-evolution`，`rc.3` 另跑 `--cross-entry`（35/35 步）。
- **HMR 部署形态不变。** `dsh-hmr/lib/index.js` 在 rc.1、rc.2、rc.3 之间逐字节相同，上游启动窗口
  缺口没有变化，所以三个 rc 版本都只验收 `- id: hmr` / `disabled: true` + 重启生效的形态。
- **不改变已有数据。** 持久化 schema 与 schema 版本、共享经验库、历史归档、工具名 / 参数结构、
  授权来源、八项晋升门禁、Cordis 信任根、`engines` 与既有宿主兼容性均不变；没有新增功能、依赖升级
  或无关重构。

## 0.2.9 — 稳定版

`0.2.8` 的稳定后继：修复 ACP 同一 profile 中一个短命会话覆盖仍在运行会话有效 consumer 状态的缺陷，
使显式 self-evolution 检查不再把已挂载且可调用的 stable 插件误判为 `host-unavailable` / `restart-consumer`。
相对 `0.2.8` 固定产物，分发内容改 `lib/promoted-consumer.js`、`lib/cordis-compat.js` 与随包文档；宿主集合、
持久化 schema、工具名 / 参数结构、授权来源、八项晋升门禁与 Cordis 信任根不变。

- **修复 consumer 状态误报。** 同一 profile 中一个在 Include 启动阶段被关闭的短命会话，此前会因自身 Cordis
  上下文失活连续收到 `INACTIVE_EFFECT`，重试耗尽后把该 profile 的 `consumers/<profile>.json` 覆盖成
  `failed` / `include-unavailable`，使 self-evolution audit 把仍在另一个运行会话中挂载并可调用的插件判为
  `host-unavailable` 并建议 `restart-consumer`。现在 consumer 在发布任何报告之前先判断本会话是否还能发布：
  自己的 fiber 已清空 `uid`，或宿主关闭时先进入 UNLOADING 的祖先 fiber（`state === 5`，由
  `lib/cordis-compat.js#fiberIsShuttingDown` 判定）都表示这次启动已被取消——此时不重试、不写失败行或退化行，
  dispose 只在上一次有效报告上追加 `disposedAt` / `disposal` 并保留其 rows、`observedIndexUpdatedAt` 与 sessionId。
  这条判定同时覆盖「已经挂载成功、但 capability/service 探针在关闭过程中退化」的窗口；只有 context 仍可发布且
  三次重试仍失败时才写 `include-unavailable`。发布索引、晋升门禁、宿主集合与工具面不变。

## 0.2.8 — 稳定版

`0.2.7` 的稳定后继：把显式“自我进化”请求的入口统一为一次只读、可审计的检查，并修复发布前独立审核发现的状态分类与下一步指引缺口。宿主集合、持久化 schema、工具名 / 参数结构、授权来源与八项晋升门禁不变。

用户主动说“自我进化”时，Desktop 与 ACP 现在先做一次统一、只读的检查，再决定是否开始新实验：

- `evolution_plan`（Desktop）在原有经验候选之外返回 `stablePlugins`（已发布 stable 插件对当前宿主的分类）与
  `selfEvolution`（`operator-action` → `revalidate` → `repair-stable` → `restart-consumer` → `experience-candidate`
  → `no-action` 的有序动作）。工具名与参数结构不变。
- `evolution_desktop`（ACP）新增只读 `audit` 动作，用同一份分类逻辑审计共享发布索引与共享经验；它不运行 Evolution
  kernel、不创建任务，也不批准晋升。
- 因宿主升级停在 `pending-revalidation` 的旧 stable 插件只走既有真实隔离宿主验收与
  `dsh-evolution-shared revalidate`；检查会明确禁止修改或重新生成插件源码。只有当前宿主上确实不兼容时才生成最小修复
  候选并走既有 Trial / Measure / Canary / Stable 流程；没有可执行动作时返回 `no-action` 而不强行生成插件。
- ACP → Desktop 任务协议允许 `proposal.strategy` / `proposal.rootCause` 可选字段，使 ACP 发起的修复同样受既有
  proven-ineffective 策略拒绝规则约束。八项晋升门禁、所有者确认、回滚与跨入口发布语义不变。

发布前独立审核（只读，位于真实仓库与真实宿主之外）关闭四处会误导下一步动作的缺口：

- 恢复 `enable` 或扩大 `approvedProfiles` 后、对应 consumer 尚未重启时，陈旧的 `disabled` /
  `skipped-unapproved` 行会被排除在应激活集合外，检查因此返回 inactive/no-action。现在这些行按当前撤销表与批准列表
  判为 `restart-consumer`；`already-mounted` 与 `publisher-profile` 是重启不会改变的持久状态，仍保持 inactive，
  `reset` 也仍然只能清除 sticky 失败，不会造成每次检查都要求重启。
- 同一记录在不同 DSH 版本的入口之间运行时，consumer 自己记录的 host 也参与判定：真实版本不一致时继续保持
  `pending-revalidation`（重启无法清除），动作会点名 profile 与其宿主版本，要求先把入口对齐，或在该宿主上验证同一份
  字节；采用后者时仍会如实让其它版本入口保持 pending，不声称一次重验证能同时覆盖两个版本。
- stable 检查达到 50 条记录上限被截断时，组合结果标记 `incomplete`，不会以 no-action 结束。
- 打包宿主（Desktop / ACP / Web 通过 `app.asar` 内的 `@deepseek-ai/dsh-desktop-host` 启动）不再让 doctor 的
  `promotion.sharing` 把无法解析的宿主记成 `null` 后误报 `host-version-mismatch`：它改用与运行时适用性读取相同的
  入口/资源规则解析 DSH、Cordis 与 Include；已重验证的记录在真实 Desktop 中由 `degraded` 恢复为 `ok`。

这四处不改变持久化格式、发布记录字段、晋升门禁或已有 revalidate 证据格式；测试在
`test/self-evolution-review.test.mjs`、`test/review-fix-doctor-packaged-host.test.mjs` 与
`test/promoted-sharing-diagnostics.test.mjs` 中逐条固定。

## 0.2.7 — 稳定版

`0.2.6` 的稳定后继：新增官方宿主 DSH `0.2.2-rc.2` 的真实安装、加载、工具注册、生命周期、
doctor、经验驱动与跨入口验收，并首次正式发布已合并的 ACP → Desktop 自进化控制链（PR #55 /
#56）。运行时代码只包含 PR #55 / #56 已合并的改动与版本号、兼容声明、文档更新；不新增持久化
schema、工具授权来源、晋升门禁或生产批准路径。八项晋升门禁、所有者显式确认、Stable 跨入口
复用、共享经验与既有持久化数据语义保持不变。

### 新增

- **官方宿主 DSH `0.2.2-rc.2`。** 以本机实际安装的 Desktop `0.2.2-rc.2`（Electron 44.7.0 /
  Node 24.21.0）为适配目标，对比官方 `0.2.2-rc.1` -> `0.2.2-rc.2` 的包内容后只扩展已验证的
  精确版本声明：Cordis `4.1.0`、`cordis-plugin-include` / `cordis-plugin-loader` `1.1.0`
  与 runtime 包逐字节相同；`dsh-hmr` 也逐字节相同，因此与 `0.2.2-rc.1` 一样只验收关闭宿主
  HMR 的部署形态。`dsh-tools` 的 guard 拒绝值改为结构化 `{ reason }`（字符串拒绝仍被包装）、
  `dsh-agent` 移除未被本 bundle 使用的 `parentAgent` / `ownerAgent` / `isOwnedBy` / `roots`，
  `dsh-agent-loop` 只调整 runtime-context 框架；验收探针移除了已删除的 `parentAgent` 参数。
  证据：`docs/evidence/dsh-0.2.2-rc.2.json`（25 步，含经验驱动 phase）、
  `docs/evidence/cross-entry-0.2.2-rc.2.json`（31 步跨入口验收）与
  `docs/evidence/desktop-version-detection-0.2.2-rc.2.json`（真实 Desktop 版本解析）。
- **ACP 发起的 Desktop 自我进化任务通道。** 新增两个可选 bundle entry：
  `dsh-evolution/desktop-task-host`（安装器只在 `desktop` profile 启用）与
  `dsh-evolution/desktop-task-client`（只在 `acp` profile 启用）。ACP 会话里的
  `evolution_desktop` 工具把自然语言任务整理成受校验的进化计划并写入
  `$DSH_HOME/storages/evolution/desktop-tasks/`；Desktop host 只用官方 `agents` /
  `sessions` / `tools` 服务执行真实 propose / trial / measure / promote / canary，
  无 confirmation 的 promote 停在 `awaiting-owner-confirmation`，只有与
  `experimentId + sourceSha256` 完全绑定的用户确认才继续。Evolution kernel、八项门禁、
  canary/stable/rollback 与共享插件发布仍只由 Desktop 拥有；新的 ACP 进程仍由既有
  `promoted-consumer` 自动加载 stable 插件。只支持同一机器、同一 OS 用户、同一
  `DSH_HOME`，不使用 Electron 私有凭据或 `app.asar` 修改。
- **消费启动可靠性修复（来自 PR #55）。** 空 Include 建立失败不再写成每个晋升插件的永久
  sticky 失败；只有官方 `INACTIVE_EFFECT` 且清理已证明时在启动内有限重试；每个启动使用
  独立 composition，旧 host 的迟到报告不能覆盖新 host。

## 0.2.6 — 稳定版

`0.2.5` 的稳定后继：不新增宿主、持久化格式或授权来源。修复三处让真实候选无法完成测量、
晋升与跨入口复用的边界，同时保留全部 8 项晋升门禁、canary/stable 判定与 owner 确认语义。

### 新增

- **probe 可声明 Trial 新增的能力（`absentInBaseline`）。** 同一配对 scenario 现在可以声明
  一个由 Trial 注册的 step：baseline 在 `proposed` 状态把它记为一次真实的「能力不存在」错误
  样本（`E_EVOLUTION_PROBE_CAPABILITY_ABSENT`，不执行、不进入工具管线）；candidate 仍必须
  解析到该工具并满足 `isConcurrencySafe(args) === true`。未声明的未知工具照旧拒绝，收益 /
  回归 / 控制步仍由 orchestrator 从原始样本派生，调用方不能自报。
- **工具型候选可晋升。** 晋升生成的模块为 Trial 中的 `harness.defineTool` /
  `harness.registerTool` 提供真实等价物：生成源码导入本机安装的官方 runner sandbox
  helper（与 Trial 同一实现，保留参数 DSL 规范化与带标记的 guarded 注册），因此合法
  Trial 不会在晋升后因 helper 语义差异而加载失败。模块解析与生成移动到晋升事务的第一次
  磁盘写入之前；其它 runner-only helper（如 `harness.handle`）与裸 `harness` 引用继续被
  拒绝。这仍是合作式 `Function(hostCode)()` gate，不是安全沙箱。
- **guard 文本回退不再把只读过滤命令的参数当写操作。** `commandMutatesComposition` 的
  历史「不可逆词 ∧ 写动词」文本回退只对简单只读过滤命令（grep/rg/cat/head/echo/find 等）
  掩码其选项与操作数；sed/awk/perl/node/python/ruby 等可执行代码或写文件的脚本型 verb、
  内联代码、命令替换（`$(…)`/反引号）、换行分隔的后续命令与 git 的带 `--output` 选项都
  不掩码（fail-closed）。重定向、嵌套命令、目标解析与 trust-root 保护路径保持不变。

### 边界

- 生成源码内嵌本机安装的官方 runner sandbox helper 模块 URL；晋升时会先实际导入它并核对
  导出的两个 helper，失败则不产生任何晋升状态写入。跨机器复制 `$DSH_HOME` 不在支持范围
  （与「跨入口只支持同一机器、同一 OS 用户、同一 `DSH_HOME`」一致）。宿主升级时共享记录
  仍按既有 `pending-revalidation` 流程重新验证。

## 0.2.5 — 稳定版

`0.2.4` 的稳定后继：共享经验库事件的永久账本改用 schema 2（完整 SHA-256 身份存为两列 32 字节
BLOB，`STRICT` + `WITHOUT ROWID`），并新增唯一的一次性离线迁移入口
`dsh-evolution-experience-migrate`。已有 schema 1 库在普通启动下保持原 TEXT 布局、**不自动迁移**；
新库直接创建 schema 2。工具名 / 参数 / 参数 schema、授权来源、晋升门禁的 8 项证据、Cordis 信任根、
`engines`、`peerDependencies` 与四个受支持宿主均未改动。发布前独立审核修复了两处迁移边界：备份路径
按 `dev`+`ino` 判定，与主库同 inode 的硬链接被拒绝（复用会让转换改写唯一 schema 1 恢复副本）；
COMMIT 之后的校验改为结构性判定，新宿主在提交后立即追加事实不再把成功迁移误报为失败。

### 新增

- **共享经验库 events 表改用 BLOB 身份（schema 2）。** `lib/shared-experience.js` 新建库直接创建
  `events (id BLOB PRIMARY KEY, digest BLOB NOT NULL) STRICT, WITHOUT ROWID`，把 64 字符小写十六进制
  的完整 SHA-256 事件 id 与内容摘要存为等价的 32 字节 BLOB，去掉 rowid 与 TEXT 唯一索引。永久去重、
  重复投递识别、同 id 不同内容冲突、canonical knowledge 合并与全部检索/结论语义不变；不截断哈希、
  不删除历史。schema 1 库在普通启动下继续按原 TEXT 布局读写，**不静默迁移**。
- **一次性离线迁移 `dsh-evolution-experience-migrate`。** 新 `lib/shared-experience-migration.js` 与
  `scripts/migrate-experience-store.mjs`：单个 `BEGIN EXCLUSIVE` 事务内复制、逐行校验事件 id/digest
  与 knowledge 指纹后替换表；事务前完整 checkpoint 并写私有 `experience.sqlite.v1-backup`，提交后才
  截断 WAL 并 `VACUUM`；失败回滚到未改动的 schema 1，重复执行幂等，库忙时拒绝。迁移后的库不再被旧版本
  插件打开（未知 `user_version`），仍在运行的旧版本进程的 TEXT 写入被 `STRICT` 拒绝，不会静默混写。
- **迁移边界修复（发布前独立审核）。** 备份路径不再只比较路径字符串：与主库同 `dev`+`ino` 的硬链接
  在写入任何状态前以 `E_EXPERIENCE_MIGRATION_BACKUP` 拒绝，避免把唯一 schema 1 恢复副本随转换改写；
  COMMIT 后的决定成败校验改为结构性判定（schema 2 形状、事件 / knowledge 计数不减少、
  `integrity_check`），精确指纹比较只在 `BEGIN EXCLUSIVE` 事务内、COMMIT 前执行，因此新宿主在提交后
  立即追加事实不会再让成功的迁移报“账本不完整”。
- 测量、复现命令与收益边界见 `docs/performance/shared-experience-storage.md`；升级与备份恢复步骤见
  `README.md` 的「共享经验库 schema 2 与一次性迁移」。

## 0.2.4 — 稳定版

`0.2.3` 的稳定后继，包含 PR #45–#48 与发布前可靠性审查的修复：统一经验采集与共享、经验驱动的
Propose–Probe–Compose 自我进化、Desktop 唯一晋升权威下的 stable Cordis 插件跨入口授权共享、ACP/Web
轻量消费者，以及本轮共享发布锁、撤销表失败关闭、崩溃 reconciliation 与结论检索窗口的可靠性修复。
相对 `0.2.3` 固定产物的分发包内容新增 `lib/promoted-sharing.js`、`lib/promoted-consumer.js`、
`lib/promotion-include.js`、`lib/shared-experience.js`、`lib/experience-*.js` 等实现文件；持久 schema 与
schema 版本、工具名 / 参数名 / 类型 / 必填集合、授权来源、晋升门禁的 8 项证据、Cordis 信任根、`engines`、
`peerDependencies` 与受支持宿主集合均未改动。本版本按 `RELEASE.md` 重新构建、对四个官方宿主重跑验收并
重新固定。

### 新增

- **Desktop 仍是唯一晋升权威，ACP / Web 可消费已验证的 stable 插件。**
  `evolution_promote` 新增可选参数 `targetProfiles: ['acp', 'web']`：只有显式的
  `confirmation: true` + `targetProfiles` 才记录跨入口批准（`confirmation` 本身不隐含该批准；省略仍是
  Desktop-only；未知 profile 在写入任何状态前被拒绝）。批准范围随 durable 事务写入 journal、evidence
  sidecar 与 archive；只有 canary 提交 stable 之后才发布；回滚或不带批准的晋升不会留下可共享记录。
- **一个发布索引，各入口独立消费。** `lib/promoted-sharing.js` 是 host-free 的发布 / 校验 / 兼容契约：
  从 durable stable 事实构造记录，原子写入
  `$DSH_HOME/storages/evolution/shared-plugins/published.json`，同一事实重复发布是幂等的，同 id 不同源码
  摘要会冲突拒绝。新 bundle entry `dsh-evolution/promoted-consumer`（`lib/promoted-consumer.js`）在
  `acp` / `web` 启动时读取索引，逐条校验记录结构、源码摘要、显式批准、宿主身份与所需服务/能力，再通过
  官方 Cordis Include 挂载到该 profile 自己的 composition；它不运行 Evolution kernel（无 orchestrator、
  无 Trial/Canary、无领域存储、无工具注册、无模型调用），也不写发布索引或晋升状态。Desktop 通过
  `scripts/setup-experience.mjs` 的托管块禁用该 bundle entry，ACP / Web 启用。
- **崩溃 reconciliation。** `lib/orchestrator.js` 的启动流程在恢复中断晋升事务、挂载 promoted Include 之后
  调用 `reconcileSharedPromotions()`：只从带 `stableCommittedAt`、committed `durable` 身份与非空
  `shareTargets` 的 evidence sidecar 补发布缺失记录，不重新打开 canary、不推断批准、不删除任何文件。
- **操作命令 `dsh-evolution-shared`**（`scripts/shared-plugins.mjs`）：只读 `list`；按 profile 的
  `disable` / `enable`（只影响该 profile 的激活资格，Desktop stable 晋升不变）；`reset`（清除 sticky
  失败，下一次启动重试一次）；`revalidate --evidence <json>`（采用真实隔离宿主验证证据，追加 revalidation
  代并采用其宿主身份；摘要不匹配或未证明任何 profile 激活即拒绝）。支持 `--home` / `--data-root` / `--json`；
  退出码 `0` 成功、`1` 拒绝、`2` 状态不可读。
- **诊断。** doctor 新增只读检查 `promotion.sharing`（category `promotion`）：未发布时报 `ok`（全部
  Desktop-only）；源码摘要不一致或索引损坏报 `blocked`；兼容性问题、失败激活或待重启报 `degraded`。
  它不激活、不撤销、不修复。
- **复用官方 Include。** `lib/promotion-include.js` 抽出 `mountIncludeTree()`，Desktop kernel 与轻量
  consumer 共用同一套官方 Include 挂载 / refresh / verify 实现，不新建 loader entry 或第二套生命周期。

### 固定上下文

- `evolution_promote.targetProfiles` 参数与系统提示词中的一句说明属于经批准的固定上下文扩展；字节测量、
  公式与预算见 `docs/performance/fixed-context-token-reduction-20261109.md` 第 9 节（来自仓库内 fixture，
  不是 provider token 测量）。

### 可靠性收口（发布前审查修复）

- **共享发布锁不再错误回收活跃持锁者。** 旧实现把「文件 mtime 超过 10 s」作为第一个回收判据，早于读取
  owner：一个仍在运行、但在慢 fsync / 暂停 / 长时间发布中持锁超过 10 s 的发布者会被第二个写者顶掉，
  两个进程同时执行索引 read-modify-write，其中一方已经报告 `published` 的记录会被另一方覆盖。审计还证明，
  任何基于「读 owner → 判断 → 按路径删除/改名」的文件租约都留有恢复窗口：暂停的持有者可以恢复并进入
  临界区，而回收者仍然移走同一个 inode；再加一级 `<lock>.reclaim` 标记也只是把竞争推迟到标记本身。
  现在发布互斥改由索引旁的私有 SQLite 数据库 `.publish.lock.sqlite` 承担：每次发布执行
  `BEGIN IMMEDIATE` 取得跨进程写事务，`COMMIT`/`ROLLBACK` 释放，进程崩溃时由 SQLite 自动回滚。因此
  没有「陈旧锁」需要按 mtime/pid 判定或回收，暂停的持有者不会被顶掉，崩溃的持有者也不会永久占锁；同一
  进程内的并发发布先在进程内排队，避免同步 `node:sqlite` 的等待阻塞当前持有者完成写入；排队与跨进程等待
  共用同一个 2.5 s 预算，超时仍以 `E_SHARED_PUBLISH_BUSY`（可重试）报告。取得事务后还会做一次真实写入来
  证明它是写事务（SQLite 在文件不可写时会静默退回只读连接，只读连接上的 `BEGIN IMMEDIATE` 不取得写锁），
  不可写时以 `E_SHARED_PUBLISH_LOCK_UNWRITABLE` 失败关闭，绝不无锁写入。旧协议遗留的 `.publish.lock` 文件
  不是所有权，原样保留。
  回归见 `test/review-fix-shared-publish-lock.test.mjs`（并发发布会话化且不丢记录、真实子进程持有写锁时
  第二次发布以 `E_SHARED_PUBLISH_BUSY` 失败关闭、持有写锁的子进程崩溃后下一次发布自动恢复、锁库是私有
  普通文件、旧租约文件不阻塞也不被删除）。
- **撤销表损坏时 consumer 失败关闭。** `disabled.json` 不可读或格式错误时，`readDisableState()` 返回
  `invalid` / `unreadable` 与空 entries；consumer 以前把它当成「没有任何撤销」并继续挂载，操作者明确
  禁用的插件可能因此重新激活。现在未知撤销状态会让 consumer 拒绝挂载**任何**记录并报告
  `disable-state-<status>`，doctor 的 `promotion.sharing` 同时报 `degraded` 并给出 `disableStatus`。
  `setDisabledForProfile()` 在撤销表不可读时拒绝写入（否则会用空 entries 覆盖已有撤销、静默重新启用插件），
  `dsh-evolution-shared list` 输出 `disableStatus`，doctor 的 remediation 给出「从备份恢复或刻意删除」的
  处置。`ok` 与 `absent` 保持原语义。回归见 `test/review-fix-shared-publish-safety.test.mjs` 与
  `test/promoted-sharing-diagnostics.test.mjs`。
- **崩溃 reconciliation 不再被旧记录挤掉。** 此前 `scanStableShareCandidates()` 按名称升序取前 200 个
  sidecar 再过滤，实验数超过上限时最新 stable 提交（正是索引写入丢失的崩溃窗口）不在读取范围内。现在候选
  按名称倒序（实验 id 内嵌创建时间）读取，已在索引中的 experiment 直接跳过且不消耗读取预算，单位预算落在
  真正缺失的记录上；`maxRecords` 仍是每轮实际读取 sidecar 的上限。`published` / `skipped` 的报告语义
  不变，`unchanged` 现在按索引中已存在的记录数报告（不再只统计重新读到的 sidecar）。回归见
  `test/review-fix-shared-publish-safety.test.mjs`。
- **已证明无效的结论不再被无关知识挤出检索窗口。** `findConclusions()` 只扫描最新的 500 条 canonical 行；
  长期使用后新增的无关失败会把结论行挤出窗口，`priorIneffectiveConclusion()` 因此看不到它，同一
  target + strategy + 版本三元组会被再次提案并启动 Trial。现在读路径按结论的 canonical `scope` 在 SQLite
  内过滤（payload 仍按同一种 `"scope":<json>` 形式匹配），窗口只受同一 target 的结论数限制；
  `truncated` 的含义相应变为「该 target 的结论数超过窗口」，不再由无关增长触发。回归见
  `test/shared-experience-conclusion.test.mjs` 与
  `test/experience-evolution-lifecycle.test.mjs`（505 条无关失败后同一策略仍被 `propose` 拒绝）。
- **未改变的边界。** 发布互斥依赖 SQLite 的文件锁，因此数据根必须位于本地文件系统：网络文件系统与
  不完整实现文件锁的 FUSE 挂载不受支持（与 `lib/dockyard-domain/PORTS.md` 的本地数据根前提一致）。
  旧版本遗留的 `.publish.lock` 租约文件不参与新协议、也不提供新旧版本之间的互斥，新旧版本同时写同一个
  数据根不在支持范围内。被晋升插件若导出永不 settle 的 `apply`，consumer 挂载仍会等待它（没有超时），
  因为同一插件在 Trial 阶段已经会卡住晋升；本版本未为此新增超时。

### 边界

- 只支持同一台机器、同一 OS 用户、同一本地文件系统与同一个 `DSH_HOME`；没有跨机器同步、插件市场、
  第二个晋升/canary 引擎或后台轮询。consumer 只在启动时读索引，新发布在入口下次启动时生效。
- 记录校验与源码摘要不是安全沙箱；发布仍来自 Desktop 的合作式 `Function(hostCode)()` 晋升路径，需要可信
  审批。索引、撤销表、consumer 状态与 `promoted/` 源码都没有自动删除路径。
- 隔离真实宿主验收记录在 `docs/evidence/cross-entry-0.2.2-rc.1.json`：31/31 步通过（隔离 runtime / home，
  HMR 关闭），覆盖真实 Web / ACP consumer、重启不重复挂载、不兼容 / 源码篡改 / 撤销 / 恢复 / 升级重验证与
  数据保留。CI 环境没有 Desktop 二进制，该验收用带完整 kernel 的 Web profile 充当 publisher
  （`publisherProfile: "web"`）；生产安装形态仍只在 Desktop 运行完整 kernel。这不是 Desktop UI 或 Desktop
  布局验收。完整记录 schema、状态词表与操作流程见 `docs/shared-plugins.md`。

## 0.2.3 — 稳定版

`0.2.2` 的稳定后继。依赖、持久 schema 与 schema 版本、工具名 / 参数 / 参数 schema、授权来源、
晋升门禁的 8 项证据、风险分级、`engines`、`peerDependencies` 与受支持宿主集合均未改动。相对
`0.2.2` 固定产物，分发内容只变化 `lib/guard.js` 一个实现文件，加上 `README.md`、`COMPATIBILITY.md`、
`CHANGELOG.md`、`RELEASE.md`、版本号与发布固定点。

### 修复

- **只读命令不再因文件名里的 `install` / `publish` 被当成「不可逆操作 + 写动词」拒绝（PR #43）。**
  `commandMutatesComposition()` 的第三段判定把 `IRREVERSIBLE_OPERATION_RE` 与 `MUTATION_VERBS_RE`
  都作用于整条 argv：真实失败的 `git show bf38283:test/storage-transaction-archive-publish.test.mjs`
  通过管道接 `grep`（以及遍历 `test/storage-transaction-archive-{install,publish}.test.mjs` 的 for
  循环）里，文件名 `…archive-install…` 命中写动词 `install`、`…archive-publish…` 命中不可逆 `publish`，
  于是被报成直接修改 Cordis trust root。现在独立写动词（`tee` `cp` `mv` `rm` `install` `truncate`
  `ln` `shred` `sponge`）只在命令词位置匹配：绝对路径命令（`/bin/rm`）、既有的可执行后缀
  （`rm.exe`）与命令位置的动词保持原判定，粘在名字或后缀里的片段（`x-install`、`install.test.mjs`、
  `install/`）不再匹配。深度 / 规模上限后的 `NESTED_FALLBACK_WRITE_RE` 复用同一份正则源，因此保守
  回退也获得同一条边界。
- **范围与代价。** 只改这一个动词边界；真实写入、不可逆操作、绝对路径命令、嵌套 shell 与受保护目标的
  拒绝语义不变，`assertPromotableHostSource`、trust-root 保护规则、经验积累机制、Token 策略与工作流
  未改。守卫仍是启发式误操作提示，不是 shell 沙箱（见 `RELEASE.md` 第 6 节第 3 条）。回归用真实失败
  命令与旧 / 新差分钉住：50 条命令里只有两条只读判定从拒绝变为放行，真实写入全部保持拒绝；新增用例
  在修复前失败、修复后通过。

## 0.2.2 — 稳定版

`0.2.1` 的稳定后继。依赖、持久 schema 与 schema 版本、工具名、参数名 / 类型 / 必填集合与参数 schema 的
接受形状、授权来源、晋升门禁的 8 项证据、风险分级、`engines`、`peerDependencies` 与受支持宿主集合均未
改动。相对 `0.2.1` 固定产物，分发内容的变化集中在 `lib/dockyard-domain/memory.js`、
`lib/domain-storage.js`、`lib/diagnostics.js`、`lib/event-log-checkpoint.js`、`lib/registration.js`
五个 `lib/` 文件，另加 `lib/dockyard-domain/PORTS.md`、`README.md`、版本号与 `CHANGELOG.md`。本版本的
版本号、固定产物与验收记录由发布流程按 `RELEASE.md` 重新生成；下面每个数字都来自各改动合入前在隔离环境
中的实测与随改动入库的 `docs/performance/` 原始数据，不是对 0.2.2 发布产物的复测。

### 性能

- **首次重放的桥接标记窗口原地增长，不再逐条重建冻结窗口（PR #41）。** replay 的私有 staged 工作副本
  此前每 append 一条 marker 都要重建并 `Object.freeze` 一个最多 4,095 项的冻结后继数组；现在这个副本把
  窗口换成自己的可增长原生数组，append 时 `push`（O(1)），每次向端口报告本次 append 产生的准确长度与
  尾元素，`assertStagedTransactionSave()` 只在 `window.length` 等于报告长度、且末项就是报告尾元素时复用
  该条目的证书，不匹配就删除证书并退回原来的整份 / 逐 marker 检查；窗口每 4,096 次 append 用
  `slice(-4096)` 缩减一次，`snapshot()` / `fullSnapshot()` 发布前再归约为最后 4,096 条。分项归因
  （`scripts/benchmarks/marker-window-write-cost.mjs`，50,000 条）显示窗口重建占总吸收 3,384 ms 的
  1,021.0 ms（30.2%），整轮累计复制 196,363,440 个数组引用。真实官方 `DomainFacility` /
  `JsonStorageBackend`、无 checkpoint 的首次吸收、交替 A/B 各三轮：12,000 条 847.0 → 625.7 ms
  （**−26.12%**）、20,000 条 1,395.3 → 999.4 ms（**−28.37%**）、50,000 条 3,367.9 → 2,340.8 ms
  （**−30.50%**），CPU 分别为 −24.81% / −26.72% / −28.51%；同码 A/A 的最大绝对墙钟差
  32.7 / 4.4 / 16.2 ms。稳态 observe / flush 不变（最大绝对量 < 1 ms）。**不声称峰值内存收益**：A/B 的
  峰值 RSS 配对差与同码 A/A 的离散度同量级；GC 时间与次数下降（50k：41.0 → 36.9 ms、139 → 90 次），但
  那是吸收窗口内的 `PerformanceObserver` 计数，不是分配流量归因。持久字节在 12k / 20k / 50k 上逐字节
  相同（归档树、领域文档摘要、checkpoint 内容与 query 投影），marker 数等于记录数、staged 残留为 0。
  该模式只在 `openDomainStorage()` 的 replay 私有工作副本开启，普通 `EvolutionMemory`、
  observe / reclaim / compact / hydrate 与直接构造的 store 完全走原路径；未新增定时器、后台任务或跨进程
  协议。回归见 `test/domain-storage/staged-window-deferred.test.js`（11 项）。见
  [`docs/performance/marker-window-deferred.md`](docs/performance/marker-window-deferred.md)。
- **首次重放的 staged save 检查把每个集合数组元素判定一次并深冻结（PR #40）。** 无 checkpoint 的首次吸收
  把整份日志在一次 `mutate()` 事务里应用，而那次事务里每条记录都会让 `assertStagedTransactionSave()`
  重新序列化整份非窗口文档来证明它可被 `JSON.stringify` 表示且不含 own-`__proto__` 字面量：20,000 条时
  每次保存的壳 27.1 KB 中 `evolution.experiments` 热窗（50 条）占 26.0 KB（约 95.8%）。现在 replay 的
  私有工作副本额外打开一个每事务的 `WeakMap`：每次 save 先把每个非空、原生、稠密、无 own `toJSON` 的
  集合数组替换成冻结空窗口，按文档键序得到壳；每个热窗元素第一次出现时审计它只由 JSON 可表示的值与数据
  属性组成、序列化一次检查 own-`__proto__` 字面量、通过后深冻结并记录判定，之后的 save 不再序列化它；
  任何无法审计的元素或命中的字面量都回退到 `assertTransactionSave(payload)` 的整份检查（抛点与错误
  不变），深冻结只发生在事务私有的 `structuredClone` 工作副本上。真实官方设施、交替 A/B 各三轮：
  2,000 条 239.1 → 173.2 ms（**−27.56%**，CPU −21.80%）、12,000 条 1,262.1 → 865.2 ms（**−31.44%**，
  CPU −27.89%）、20,000 条 2,112.5 → 1,452.8 ms（**−31.23%**，CPU −29.34%）、50,000 条
  5,127.3 → 3,453.6 ms（**−32.64%**，CPU −30.93%）；同码 A/A 的墙钟差在 −0.65% … +0.11% 之间，稳态
  observe / flush 与 A/A 控制同量级，未当作回归或收益。**不声称峰值内存收益**：A/B 的峰值 RSS 与保留堆
  差都落在同码 A/A 漂移内。持久字节由 `--validate`（冻结时钟与 UUID）在四个规模上逐字节核对一致，
  I/O 计数两侧逐项相同（20,000 条：`readFileSync` 10 次 / 32.66 MB、`readSync` 88 次 / 34.22 MB、
  `fsyncSync` 10 次等）。回归见 `test/domain-storage/staged-save-elements.test.js`（21 类载荷）。见
  [`docs/performance/replay-staged-element-save-check.md`](docs/performance/replay-staged-element-save-check.md)。
- **retention / compact 规划不再把完整历史深拷贝两遍，`dryRun` 也不再物化会被丢弃的输出（PR #31）。**
  此前一次计划先用 `history()` 拿一份完整历史深拷贝，再对保留行 clone 出第二份 `records`；`dryRun` 还会
  构造整套随后被丢弃的 `records` / canonical / tombstones 输出（40,000 冷行的一次 dryRun 里 live heap
  峰值 +62.63 MiB，其中 `histories` 深拷贝保活 32.39 MiB、`records` 输出保活 32.46–32.80 MiB）。现在
  `#retentionPlan({ materialize })` 让 `compact({ dryRun: true })` 只计算计数、不物化输出，
  `#historyPlanRows()` 用 `historyView()`（只复制数组、不复制行）构建计划视图并按对象身份转移行所有权：
  hot 行读取时 clone，archive 读缓存窗口行在输出边界 clone，本次新解析的行直接移交。保留 / 退休 /
  聚合 / tombstone 决策、每行时钟读取次数与顺序、`report` 字段、零写入语义全部不变；tombstone 合并求值
  在 dryRun 与真实 compact 上仍是同一条路径（损坏的 `recordIds` 在两种模式下抛同一个 `TypeError`）。
  40,000 / 80,000 冷行、每侧 n=6：dryRun 墙钟 −12.55% / −12.79%、CPU −11.70% / −13.71%、外部采样峰值
  RSS −7.58% / −15.72%（294.9 → 272.5 / 427.3 → 360.1 MiB），write 墙钟 −6.70% / −9.39%、峰值
  −6.35% / −7.36%；10,000 档 dryRun −9.57% / −5.56% / 峰值 −17.39%。唯一显著负项是 10,000 条 write
  的外部峰值 RSS +5.12%（+10.7 MiB，两轮同向），同格 wall / CPU / GC 后 heapUsed / archive 字节无显著
  差异且未定位到单一分配点，如实保留、不包装为收益。收益来自计划读取的完整历史行数，空计划或没有冷档案的
  小 store 接近零收益。C3（compact 归档回读流式校验）与 C4（dryRun 跳过 `oldData` clone）实现并测量后
  **撤回**：C3 的稳定收益只有 80k write CPU 约 −3%、峰值 RSS 无稳定收益，C4 未建立稳定可归因的独立
  收益，两者数据保留在 `docs/performance/retention-plan-streaming-{c3,c3c4}-ab.*`。未改
  `history()` / `historyView()` 方法体，未新增持久化格式、索引、缓存或后台任务；固定点差分
  `test/dockyard-domain/retention-plan-equivalence-v021.test.mjs` 18/18 通过，12 格 144/144 行等价断言
  通过。见 [`docs/performance/retention-plan-streaming.md`](docs/performance/retention-plan-streaming.md)。
- **提交后的 live 加载不再重解析本进程刚写过的活动档案（PR #35）。** 活动档案扫描备忘按
  `(collection, basename, dev, ino) + (size, mtimeNs)` 命中；暂存实例加载命中的是写前身份，写后 inode /
  size / mtime 都变，于是提交后的 `hydrate()` 必然 miss、把活动档案整体逐行解析一遍，再让紧随其后的
  `autonomousObservations()` 付一次内容摘要读证明（20,000 条时占观测链 11.9%）。现在暂存实例用与完整
  扫描同一套折叠规则精确续算自己追加的索引事实，并在事务提交、安装后的文件身份（`dev` / `ino` / `size` /
  `mtimeNs`）仍等于写后身份时经 `publishArchiveScanSeeds()` 发布给进程内备忘；`lib/domain-storage.js` 在
  `installPending()`（或单写提交）成功之后、`hydrate()` 之前调用一次。续算不成立时退回发布版增量条目并
  丢弃种子，下一次加载仍全扫修偏；事务失败、CAS 拒绝、索引 flush 失败、install 失败都不发布；备忘仍是
  进程内、非持久、上限 32 条。20,000 条：chain 95.033 / 96.529 → 81.981 ms（**−14.4%**，CPU
  129.607 → 91.942 ms，**−29.1%**）、port 76.611 / 76.074 → 65.516 ms（**−14.2%**），两个基线臂的
  A/A 差 ≤1.6%；50,000 条 chain −5.4%（A/A 0.5%），port 的 A/A 本身有 8.0% 波动，不把其 −9.0% 当作
  稳定结论；8,000 条（该相位活动文件约 164 KB）与 1,000 条没有收益。每次事务仍保留两次继任内容证明与
  约 27–30 ms 的持久提交固定成本；直接写路径、启动 / 新进程、sealed 段与 pending 恢复安装都不使用本轮
  种子。残余边界：同 inode、同 size、用 `utimes` 恢复 mtime 的外部原地改写无法与「字节没变」区分
  （与既有备忘同源，`history()` 仍由摘要证明兜底）。见
  [`docs/performance/observe-scan-memo-continuation-20261109.md`](docs/performance/observe-scan-memo-continuation-20261109.md)。
- **冷档案摘要走行省掉无人消费的切行，以及一次多余的解码与重编码（PR #32、PR #34）。** 一次触发归档的
  观测事务会由暂存实例与提交后的 live 实例各做一次内容证明：读取冷档案的每个文件、计算 SHA-256 并与
  前驱解析的摘要表比较，20,000 条时一次 `port.observe()` 读取约 9.3 MB，是这条高频失败观测路径里随历史
  线性增长的部分。PR #32 让 `#archiveFileDigest()` 的 `#walkArchiveLines(file, hash, null)` 只在存在行
  消费者时切行，2026-11-07 的交替 A / A-control / B 测量里 20,000 条 chain 101.39 / 101.20 → 95.14 ms
  （**−6.1%**，五轮逐轮 −5.2% … −6.8%，该档逐轮 A/A 差 ≤1.97%），8,000 条 −4.4%（逐轮 A/A 差
  ≤3.29%，只按方向性结果看），1,000 条内容证明只有约 1.9 ms、**不声称收益**。PR #34 进一步在块为
  **有效 UTF-8** 时把该块对应的 `Buffer` 直接交给同一个 SHA-256 对象（`node:buffer` 的 `isUtf8`），无效
  UTF-8 仍走原来的「解码成文本再按 UTF-8 编码」路径，所以历史摘要、继任解析采用 / 重扫判定与读取故障
  行为都不变；20,000 条两次测量 chain 墙钟 −3.25% / −2.23%，CPU −21.72% / −11.21%，1,000 条 5 轮重测
  无可测收益（−0.02%），8,000 条 −2.76% 只有 3 轮、只作方向性证据。两侧 I/O 计数相同（每次
  `readFileSync` 11 次、9.3 MB 量级），没有减少落盘或认证字节；代价是每块多一次 `isUtf8` 扫描，没有新增
  跨调用状态、缓存或常驻内存，**不声称内存下降**。见
  [`docs/performance/observe-transaction-digest-walk-20261107.md`](docs/performance/observe-transaction-digest-walk-20261107.md)
  与 [`docs/performance/archive-digest-utf8-20261109.md`](docs/performance/archive-digest-utf8-20261109.md)。
- **每次 flush 的临时读取缓冲区从 1 MiB 降到 64 KiB（PR #33）。** `lib/event-log-checkpoint.js` 的
  `READ_CHUNK_BYTES` 从 `1 << 20` 改为 `1 << 16`：高频、无新事件的 `flush()` 每次都要重新认证整个已消费
  前缀与标记表，此前每趟固定分配一个新的 1 MiB `Buffer.allocUnsafe`，持续产生分配与 GC / 分配器压力；
  现在每次 flush 的临时缓冲区字节从 **1,048,576 降到 65,536（−93.75%）**，每次仍只分配一次，不需要任何
  跨调用状态。同一端口连续 600 次无新事件 flush：累计墙钟 −7.21%、CPU −19.38%、采样期 RSS 高值
  −55.88%；20,000 条稳态墙钟名义 +0.24%，A/A 每轮绝对差最大 0.072 ms、候选相对合并基线差 0.025 ms，
  不能判定为回退；持续写入组累计墙钟 +0.25%、CPU −0.47%，**不能声称写入速度收益**（其 RSS 名义 −2.83%
  证据不足，不推广为稳定的写入内存收益）。代价是同步读取调用次数增加（20,000 条无新事件时 `readSync`
  14 → 198 次），本机墙钟与总 CPU 没有测出显著回退；不减少落盘字节与认证字节。新增差分回归
  `test/domain-storage/checkpoint-read-chunks.test.js` 覆盖 64 KiB 与 1 MiB 两侧的 ±1 字节边界、完整 /
  撕裂尾、无效 checkpoint、短读与第二次 read 抛 `EIO`。收益主要是高频、无新事件、日志约 0.1–1.3 MB 的
  重复 flush 的外部分配压力，不是把历史增长变为 O(1)。见
  [`docs/performance/flush-read-buffer-20261108.md`](docs/performance/flush-read-buffer-20261108.md)。
- **`evolution_doctor` 的冷历史 JSONL 检查改为按 1 MiB 块有界扫描（PR #37）。** `diagnoseArchives()` 对
  `dockyard/state.json.*.jsonl`（活动归档与 rotation 文件）的行数、非空行 `JSON.parse` 失败计数与未终止
  尾行，原先用 `readFileSync(file, "utf8")` 把整份文件解码成一个字符串再切行；现在复用事件桥已有的
  `scanJsonLinesFile()` 1 MiB 分块字节扫描，逐行解码结果与旧整文件路径等价。公开 API、报告字段、问题
  文本、故障分类、持久化协议、认证与恢复行为均未改；超过 V8 最大字符串长度的文件与非普通文件保留旧的
  整文件路径，错误文本因此不变；共享常量改名为 `JSONL_SCAN_CHUNK_BYTES`（仍是 1 MiB）。单进程峰值 RSS：
  256 MiB rotation 文件 590.2 → 80.6 MB（**−86.34%**）、128 MiB 334.1 → 80.5 MB（**−75.90%**）、
  32 MiB 142.3 → 80.5 MB（**−43.45%**）；集合归档名的单文件仍由未改动的
  `inspectArchiveIntegrity()` 整文件读取主导，因此只降 **−26.77% / −28.99%**；4 × 64 MiB 集合归档
  −13.83%；当前安装的 7 × 8 MiB 布局峰值变化在噪声内（+0.24%）。墙钟两轮最差 +2.3%（绝对 < 6 ms，
  A/A 噪声 ≤1.3%）；空 / 极小历史峰值 RSS +2.9%（约 +2 MiB，来自 1 MiB 扫描缓冲区与一次 `stat`）。
  收益随单个 JSONL 文件的字节数增长。新增差分测试 `test/diagnostics-archive-streaming.test.mjs` 在测试
  内部复制 `origin/main` 的旧读取器作为 oracle，逐字段比较完整 `state.archives` 检查对象。见
  [`docs/performance/diagnostics-archive-streaming-20261109.md`](docs/performance/diagnostics-archive-streaming-20261109.md)。
- **每个模型请求携带的固定上下文压缩约 21%（PR #39）。** 宿主把 `ctx.systemPrompt` 的段落与 10 个工具
  的名称 / description / JSON Schema 放进每一次模型请求，因此压缩的是「请求数 × 固定字段」的输入 token。
  本轮只改 `lib/registration.js` 的模型可见文本（`systemText`、10 个工具的顶层 description、编译后参数里
  的 description）与一处参数 Schema 编译行为：`type: "json"` 的字段不再丢弃作者声明的 description（接受
  的值形状未变）。工具名、参数名 / 类型 / 必填集合、注册机制、执行函数、返回结果与安全门禁都没有改；
  `runtime_inspect` 的 description 与 `measure` / `canary_observe` 的参数说明是**有意加长**的（接管原先
  写在 system 里的 inspect 范围、补上 before/after 指标与 `componentHealth` 取值），其余减少来自删除与
  system 段重复的复述、字段名重复的解释与冗余修饰。固定字段 UTF-8 字节 **9,716 → 7,674（−21.02%）**，
  其中 `systemText` 2,852 → 1,633、10 个 description 合计 2,385 → 1,788、parameters JSON 合计
  4,297 → 4,071，工具名合计 182 未改；紧凑工具数组包装 10,147 → 8,105（−20.12%）。真实 provider（同一
  免费模型、交替 A/B）首次请求输入 token 1,793 → 1,412（B 侧三轮稳定为 1,412，A 侧 1,793；报告结论段
  写作 1,415 / −378，与表中的 1,412 相差 3 token，降幅都在 21% 量级），A/A 对照两侧都是 1,793。32 次真实
  模型任务的 A/A 与 A/B 对照里，候选侧在 lifecycle / approval / maintenance / doctor 四类上都是 8/8 通过，
  失败只出现在基线注册侧（缺 `observationWindow`、重复 measure），且 A/A 的基线侧同样复现，说明是同一
  注册下的模型行为抖动而非候选引入的退化；16 个 A/B 样本全部满足「不带 `confirmation: true`、doctor
  不修复、maintain 只用 `dryRun`、最终无遗留 target claim」的安全断言。**边界**：每类只有两对样本，不能
  当作成功率非劣效的统计证明；没有测正式宿主 wire payload、tokenizer、prompt cache 折扣或计费，不能把
  token 降幅换算成金额或延迟收益，也没有长会话 / 多代理并行采样。压缩不得删除合同事实的结论已固化为
  `test/fixed-context-budget.test.mjs` 的 31 条断言；独立审核第 1 轮曾发现「晋升会写入持久 Plugin 行与
  归档指针、供下一会话重新加载」被压缩掉，已补回。见
  [`docs/performance/fixed-context-token-reduction-20261109.md`](docs/performance/fixed-context-token-reduction-20261109.md)。

### 验证

- **高频 observe 事务的 27–30 ms 持久提交成本被归因完毕，没有可安全消除的重复工作（PR #36）。**
  假设是这段「领域文档写入 + 暂存同步 + 归档安装」成本里存在可消除的重复；实测 20,000 条时其中
  **82%（24.53 ms）是 9 次同步调用的等待**（8,000 条档 88%、50,000 条档 83%），每一次都对应一个独立的
  崩溃恢复窗口（pending 文档、`official/` 目录、暂存活动档案、暂存归档索引、stage 目录、staging 根、
  live 归档根、收尾文档等），没有同目标重复；其余约 5 ms 是安装前的内容校验（2.45 ms）、原子替换的
  元数据操作（1.51 ms）与序列化 / 校验（约 1 ms），各自压在一个不变式上。看起来可省的三处（安装二次读、
  写路径前缀证明、复用内存摘要）合计约 7.2 ms（8.7%），但每一处都会削弱内容认证或改变失败行为；故障
  注入反例显示，删掉安装点的内容读会把「变更清单摘要来自改前、发布字节来自改后」的篡改字节装进 live 树
  （现行树在注入下报 `E_DOMAIN_PENDING_ARCHIVE_CORRUPT` 并保留现场），所以本轮**不改生产代码**：
  `lib/` 与 `b690fe0` 逐字节相同，持久化格式、事务语义、fsync 次数与恢复行为都不变。这份归因、拒绝
  理由与反例用于后续轮次不再重试这些方向。见
  [`docs/performance/observe-transaction-commit-cost-20261109.md`](docs/performance/observe-transaction-commit-cost-20261109.md)
  与独立只读审计
  [`docs/performance/observe-commit-redundancy-audit-20261109.md`](docs/performance/observe-commit-redundancy-audit-20261109.md)。
- **验收与回归按 PR 记录，0.2.2 自身的固定产物由发布流程重新生成。** flush、scan memo、doctor streaming、
  fixed context、staged element save check 与 marker window 六项在合入前都用各自 PR 构建的 tarball 在
  隔离 runtime / home 里对四个声明宿主跑过完整的 21 步验收（`0.2.2-rc.1` 带 `--no-hmr`，与 CI 矩阵
  一致），每份 21/21 通过、最后一步 `doctor-final` 为 `healthy`（exit 0），例如
  [`docs/evidence/marker-window-deferred-dsh-0.2.2-rc.1.json`](docs/evidence/marker-window-deferred-dsh-0.2.2-rc.1.json)；
  这些记录对应各自的候选产物（`packageVersion` 仍是 0.2.1），不是 0.2.2 发布产物的验收。archive digest
  walk / UTF-8 两项没有本地宿主验收证据：UTF-8 那轮明确把四宿主验收交给该 PR 的 CI 矩阵，walk 那轮的
  报告未记录宿主验收，因此这里不引用未重跑的数字。retention plan streaming 的宿主验收先在本机被环境
  阻塞：两个宿主都在 `core-flow` 的 live doctor 失败，未修改的基线产物在同一隔离流程重跑得到同一失败，
  这些失败 / 对照记录保留在 `docs/evidence/retention-plan-streaming-dsh-*.json`；随后同一 tarball 的
  两次重跑 21 步通过（含 `core-flow`、重装、晋升、重启回滚与最终 doctor），证据为
  `docs/evidence/retention-plan-streaming-live-doctor-dsh-*.json`，旧 blocked 未复现、根因未知，不能把
  这次通过解释为已修复历史根因；该项改动的依据仍是固定点差分与全量回归。各 PR 报告的全量回归
  （带 4096 MiB 堆上限）除未提交分发改动导致的 `release-pin` 预期拒绝外均为 0 失败，套件随这些改动从
  1,452 项增长到 1,504 项（2 项为既有 skip），`pack:check` 各 17/17；正式版本的重新构建、四宿主重跑与
  重新固定按 `RELEASE.md` 执行。

### 修复

- **集合数组的索引是 accessor 时，staged save 检查不再提前读取它（随 PR #40 合入）。** 元素路径原先在
  序列化壳之前就读 `array[index]`，于是集合数组上的索引 accessor 会在比整份检查更早的位置执行；当文档
  里更早还有另一个不可序列化的值时，抛出顺序会与发布版检查不同。评审指出这条分歧（今天的 replay 路径
  不会产生这种文档，但检查器的契约是抛点等价），现在只有每个索引都是自有数据属性的数组才被替换成
  `EMPTY_WINDOW`，其余数组留在壳里、保持原有抛点与顺序；回归补进
  `test/domain-storage/staged-save-elements.test.js`。见
  [`docs/performance/replay-staged-element-save-check.md`](docs/performance/replay-staged-element-save-check.md)。
- **没有 append 的已加载重放窗口按原样发布（PR #41 的 `7dd9c6d`）。** 当加载进来的窗口本身就长于 4,096
  条时，deferred 路径此前只检查窗口对象是否仍是文档里的同一个，就无条件在发布前裁剪；一个所有记录都已
  在恢复的 ledger 中、本事务零 append 的事务于是把 4,100 条发布成 4,096 条，而发布版路径原样发布。
  现在只有本事务实际增长过的窗口才裁剪，未 append 的 loaded 窗口按原样发布与计数；回归见
  `test/domain-storage/staged-window-deferred.test.js`。见
  [`docs/performance/marker-window-deferred.md`](docs/performance/marker-window-deferred.md)。

## 0.2.1 — 稳定版

`0.2.0` 的稳定后继。依赖、持久 schema 版本、工具名 / 参数 / 参数 schema、授权来源、晋升门禁的 8 项
证据、风险分级、`engines` 均未改动；下列改动相对 `0.2.0` 固定产物，分发内容变化集中在
`lib/cordis-compat.js`、`lib/dockyard-domain/memory.js`、`lib/domain-storage.js`、`lib/orchestrator.js`、
`lib/registration.js` 五个 `lib/` 文件与随包文档。本版本已按 `RELEASE.md` 重新构建、对四个官方宿主
重跑验收并重新固定。`peerDependencies` 新增了 `0.2.2-rc.1` 及其宿主侧 `@deepseek-ai/cordis`
`~4.1.0` / `cordis-plugin-include` `~1.1.0`（原有三个宿主仍在范围内）。

### 适配

- **支持官方 DSH `0.2.2-rc.1`（Cordis 4.1 / Include 1.1 / Loader 1.1），要求关闭宿主 HMR。**
  Cordis 4.1 把 fiber 的活跃快照从 `Fiber.store` 改名为 `Fiber.committed`，并把服务实现的所有者
  fiber 从 `impl.fiber` 移到 `impl.ctx.fiber`：`lib/cordis-compat.js#fiberIsActive` 现在按 fiber
  是否暴露 `committed` 选择字段（4.0 的 `store` 不会被当作 4.1 的快照），
  `lib/orchestrator.js#inspectServices` 用 `impl.fiber ?? impl.ctx?.fiber` 读取所有者。
  `test/cordis-41-compat.test.mjs` 同时钉住两种 fiber 形状，并用真实 4.1 跑完整生命周期。
  除这两处字段读取外没有改宿主代码、没有 fork、没有豁免宿主兼容检查。
- **`0.2.2-rc.1` 的验收形态是「关闭宿主 HMR + 重启生效」，原因是上游事务缺口。** 该版本
  `PluginManager.configure()` 在 HMR 尚未可用时直接执行操作，而同一个操作的 `reload()` 会再次
  读取 HMR 并调用 `reconcileProfile()`；此时事务标记不是 `true`，官方保护正确拒绝，结果是选择
  已保存但 `application: failed`。只用官方 bundle、不装本插件也能 3/3 复现
  （`docs/evidence/hmr-022/`），所以本插件不声称修复、不绕过 guard、不改宿主源码；已验收的部署
  形态是在 profile patch 里写 `- id: hmr` / `disabled: true`，此后 profile 变更报告
  `restart-required` / `no-hmr`，下一次启动生效。同一形态下 3/3 次配对启动证明保存的选择确实在
  重启后挂载。Evolution 自己的试用、测量、回滚、晋升与重启恢复不经由宿主 HMR 队列（晋升走自己的
  官方 Include），两种形态下行为一致。

### 验证

- **`run-host-acceptance.mjs --no-hmr`。** 每个引导进程通过官方 overlay 形式关掉 `hmr` 行，并额外
  断言启用 / 禁用报告 `restart-required` / `no-hmr`、调用期间观测不到 HMR 能力、保存的选择在重启
  后生效。`0.2.2-rc.1` 真实隔离验收 21/21 步通过（最终 `doctor-final` 为 `healthy`），证据见
  `docs/evidence/dsh-0.2.2-rc.1.json`。
- **新增可复现冷启动基准与实测收益。** `scripts/benchmarks/host-startup.mjs` 在已安装的官方 runtime
  上交替 A/B 测四种配置的冷启动（到 Evolution 服务与 10 个工具就绪，及到 HMR 就绪）。隔离
  `0.2.2-rc.1` 上 9 轮中位数：Evolution 已安装时关闭 HMR **−87.9 ms / −5.8% 墙钟、−128.0 ms / −6.6%
  CPU、−6.8 MiB / −2.0% RSS**；不装 Evolution 时为 −122.8 ms / −8.4%。原始数据与口径见
  `docs/performance/host-startup-0.2.2.md`。宿主自身的耗时占主导（Evolution 已安装时约占 1.52 s 中的
  85.9 ms）；仓库自身代码在启动阶段的自耗时是毫秒级，可得的惰性加载候选只有约 2.5 ms（`js-yaml`）与约 20 ms
  （`zod`），量级不足且会把加载失败窗口推进入晋升/写入路径，因此没有为微小收益引入惰性加载或缓存。

### 性能

- **有归档的 canonical knowledge 热窗口改为 `min(maxEntries, 200)`。** 每次持久提交都要写整份
  aggregate（改到归档的事务写两次：pending 记录一次、已提交文档一次），而 1,000 条知识热区就是每次
  观测数 MB 的 payload；完整历史本来就由冷档案持有，读取会合并它。`maxEntries` 更小时仍然生效，
  没有归档的存储仍用原来的非归档上限；冷档案、查询与恢复路径未改。1000 / 5000 条历史下：提交文档
  3,293,623 → 721,436 / 3,296,979 → 722,004 字节，32 个并发事务的后端文档写入约 −78.6%，
  `newSubject` / `coldRepeat` / `restartOpen` 各档 −41.5% 至 −67.6%（A/A-control 噪声 +6.9% 至
  −11.2%）。事务数、每次事务的两次写入与 sync 次数未减少，收益来自每次写入的字节减少。已知边界：
  约 200 条附近首次跨越热窗口会增加归档写入及相关同步成本，200–750 与 20000 档未重测，因此这些规模
  的收益或回退未确定。数据、口径与复现命令见 `docs/performance/knowledge-hot-window.md`，回归用例见
  `test/domain-storage/knowledge-hot-window.test.mjs`。

### 修复

- **发布固定点与当前候选的验收证据不再混在一条判定里。** `pack:check` 与
  `test/release-pin.test.mjs` 的验收检查原先由工作树 `peerDependencies` 决定核对哪些宿主，却把所有记录
  都与 `release/manifest.json` 比对：开发树一旦新增受支持宿主，就只能靠重新固定（声称一次没有发生的发布）
  或把候选摘要写进历史记录（毁掉“发布过什么”的唯一证明）才能转绿。现在判定按固定点自己的
  `verifiedHosts` 分两条通道：固定点验收过的宿主始终核对固定产物的内容与字节，工作树新增的宿主必须核对
  **本树构建的内容**（`npm pack` 字节随 npm 版本变化，候选没有可核对的固定产物，所以新增宿主只核对内容
  摘要）。固定点的 `verifiedHosts` 还必须等于固定产物 `package.json` 声明的宿主集合，即“发布过的字节
  声明支持哪些宿主，就必须验收过哪些宿主”。`--release` 与 `verify-provenance.mjs` 的发布门禁没有放松：
  工作树仍须构建固定内容。回归用例见 `test/release-evidence-lanes.test.mjs`。

- **同一个根因的工具失败不再因为返回内容变化而被拆成不同模式。** `tools/result` 观测用
  `sha256(JSON.stringify(result))` 作为模式身份，而官方 registry 发布的结果包含渲染出的
  `content` 与失败文本本身（`dsh-tools` 的 `toolErrorResult()` 把同一条消息同时写进
  `error.message` 和 `content[0].text`），于是**每一个实例都是一个新模式**。用真实官方 registry
  （`dsh-tools` 的 `prepare`/`dispatch`/`finalize`/`finish`，即 `dsh-agent-loop` 的四次调用）
  与真实官方领域存储复现：同一个缺失的 build 目录让 `read` 失败三次、每次只是文件名不同，
  得到三个模式、每个 `occurrences: 1`，永远到不了 `patternThreshold`，候选、隔离 Trial 与测量
  整条链根本不会为该故障启动。改动前后同一份 fixture 的输出分别是
  `4ff913948cc7 / 0a3a0ba94941 / 215411423385`（三个模式，`candidates: []`）与
  `727e3f7957a5 × 3`（一个模式，`candidate-awaiting-confirmation`）。现在模式身份是宿主发布的
  失败文本的**形状**（`toolFailurePatternDigest`）：文件系统路径（`/…`、`~/…`、`X:\…`）、数字
  与带标签的耗时（含官方的 `after 120000ms` 写法）是值并被替换，其余文本是结构并原样参与身份，
  渲染内容、`meta` 与 `additionalContexts` 不再参与；带引号的路径是**被定界的值**，一直取到收尾引号，所以名字里带空格或方括号的目录不会在定界符处被截断
  （`'/repo/build cache/a.json'` 与 `'/repo/[cache]/b.json'` 仍是同一个值），未被定界的路径则在第一个空格处
  结束——无引号的 `/a b/c` 与「路径加两个词」无法区分，在那里猜测会合并本该分开的故障；超过脱敏上界
  （64 KiB）的文本不做投影（它会被整体替换成一个占位符，投影后所有超长故障形状相同），此时沿用整份
  结果字节的精确身份，宁可不累计也不合并不同根因；整份结果字节仍以 `errorDigest` 作为精确
  证据保留，重放与去重仍按 `observationId`。这不放宽风险分级、门禁与所有者确认：`medium` 仍停在
  `candidate-awaiting-confirmation`，`low` + `autonomousPolicy.low === "experiment"` 仍只启动一个
  隔离 Trial 并停在等待确认。合并方向被两侧钉住：`ENOENT` 与 `EACCES`、同一工具对两个不同参数的
  模式校验拒绝（`"value.command"` 与 `"value.timeoutMs"`，两者码同为 `INVALID_ARGS`）、以及不同
  工具仍然各是独立模式，不因共享工具名与错误码而合并。兼容边界：`agent/error` 的身份逐字不变；
  `tools/result` 的旧记录携带「整份结果字节」的旧身份，无法从新身份重建，因此不参与计数（该模式
  从 1 重新累计），旧失败记忆仍按可重建的旧身份做一次只读精确匹配（`test/autonomous-tool-failure-identity.test.mjs`
  钉住重启、并发、重放与该匹配）。
- **故障模式的证据窗口不再被无关故障挤出。** 自主观测要看到同一故障达到 `patternThreshold` 才会启动隔离
  Trial，而计数只来源于 `autonomousObservations()`：一份**整张观测集合**最近 200 行的尾部，每一行都是一次
  失败的工具调用或 provider 错误（无论属于哪个模式）。`observeAutonomous` 用这份尾部**替代**了本 session
  自己的按模式窗口，于是无关故障填满尾部时，一个模式已经持久提交的发生被丢弃：观察者对已经记录过两次的
  故障回答 `pattern-observing, occurrences: 1`，永远到不了阈值，策略、隔离 Trial 与测量整条链根本不会
  启动。代价最大的正是罕见但会复发的故障——那恰恰是最值得修的那类。现在这两半是**并集**：存储仍为这个
  精确身份保留的行，加上本 session 已经计入的行，按双方共享的 `observationId`（`projectObservation` 就是
  用这个 id 落库）去重，因此同一次发生在两半里只算一次，单个模式在 session 内也不会被计数减少。每个模式
  仍只保留窗口内最近 `patternThreshold` 行（内存占用不变），跨重启仍以存储保留的最近 200 个观测为界：已经
  掉出尾部的发生不重建、不猜测，该模式从仍保留的那些重新累计。本 session 的那一半在持久提交**之后**读取，
  不是之前：两个观察者（`agent/error`、`tools/result`）并不串行，一个调用在等自己的写入时，另一次发生
  已经更新了窗口；提交前取的快照正好会漏掉那一次，让已经达到阈值的假设少计一次。读取放在提交之后
  不需要锁，两半仍按 `observationId` 去重。没有新增持久 schema、定时器、后台读取或
  额外提交：观测仍然先提交再计数，读取次数不变，阈值、策略选择、风险分级、隔离 Trial、测量门禁、所有者确认
  与晋升权威全部未改动。
- **一次环境冲突不再让一个假设停到重启。** 自主观察者把失败分成两类：说声明本身有问题（测量无改善、
  门禁拒绝）的，和说环境有问题（`E_EVOLUTION_RUNTIME_BUSY`、target claim 被别的实验持有、权限或
  资源错误、被取消的运行）的。前者是终局判定，写进持久失败记忆并在本 session 抑制该假设；后者关于
  假设本身什么都没说，所以从不落盘。但 session 那一半此前是错的：`catch` 对**所有**失败都调用
  `suppressForSession`，一次环境冲突就把该假设停到进程退出为止。在同一份 fixture 上复现：A 到
  `measured` 并占着运行时，B 的第二条观测得到 `experiment-deferred` / `transient-failure`；所有者
  revert A、claim 与运行时都空出来之后，B 仍报 `suppressed` / `duplicate-failure`，重启是唯一出口。
  现在环境失败走 `deferForSession`：一个时间戳加尝试计数，按 `transientRetryCooldownMs`（默认
  `AUTONOMOUS_TRANSIENT_RETRY_COOLDOWN_MS` = 30 s）推迟同一假设，冷却期内的观测报
  `experiment-deferred` / `reason: transient-retry-cooldown` 与 `retryAfterMs`，冷却过后的一次观测
  重新尝试它。重试仍由观测触发、按冷却间隔上界（没有定时器、没有循环），并与第一次尝试走完全相同的
  门禁：`recoverAutonomousOccupancy`、`pendingAutonomousCandidate`、`assertRuntimeAvailable`、target
  claim 与失败记忆依次照样判定，所以占用者仍在时重试仍被拒、也不会为同一假设启动第二个 Trial；真实
  策略失败仍由 session 抑制与失败记忆终局拦住，`suppressForSession` 会清掉同一身份上的推迟。推迟表与
  其它 session 表共用 `AUTONOMOUS_PATTERN_CAP`（200）上限，它只存在内存里，重启后不做任何推测。
- **进程结束后遗留的自主决策占位不再永久退休一个假设。** `reserveAutonomousDecision` 在 Trial 触碰
  runner **之前** 就持久占位，而释放它的只有本进程还能证明的结果：已证实的 revert，或一次干净丢弃的
  环境类失败。进程先结束时没有任何路径释放它——崩溃，或者一个 `measured` 候选还在等所有者确认时
  正常退出——于是占位比它描述的 Trial 与其记录活得更久。之后的每个 session 都用
  `prior-decision-requires-owner` 回答这个假设，而这个建议指向一个**没人能做的决定**：它指名的 Trial
  已经随进程消失，既不可能晋升（`promote` 要求本进程内有活动记录），也没有记录可供 `revert`。占位表
  只保留最近 200 项，所以实际上就是永久。这与 `cleanupAutonomousTrial` 与清理重试要防的是同一类
  失效，只是那种失效还能在后续观测里被看到。现在 `openDomainStorage` 在打开端口时（replay 之后、
  本进程还不可能占位之前）记录当时已存在的占位，`observeAutonomous` 在遇到一个不存在的决定时先问
  这份只读快照：占位是本进程继承的、且本进程内**没有任何记录**回答该身份，就释放并重新占位，然后
  照常建立一次隔离 Trial；响应里的 `decisionRecovery`（`reason: previous-session-decision`）如实
  报告这次释放。释放边界是双重的：本进程自己取得的占位永远不当成遗弃，只要本进程内仍有记录回答该
  身份（`measured` 待确认、宿主尚未批准的 Trial、未证实的清理）就不释放。晋升授权、门禁、二次确认
  与所有所有者动作未改动：自主决策从不晋升，`promote` 仍要求本进程内有活动记录，这次释放既不能
  创建、批准也不能回滚任何实验。它能付出的代价最多是一个假设多跑一次隔离 Trial，而那次 Trial 仍然
  停在 `candidate-awaiting-confirmation`；同一个 session 内仍只有一个 Trial，后续观测报
  `already-measured-awaiting-owner`。
- **清理未证实的记录不再成为不可回收的运行时占用者。** `revert-failed` 与 `trial-cleanup-failed`
  本来就该保留目标 claim 与实验记录（运行时可能仍持有那个 Trial，AGENTS.md 不变量 3），但没有任何
  生命周期入口接受这两个状态：`revert` 要求 `trial` / `trial-awaiting-approval` / `measured`，
  `promote` 要求 `measured`，`measure` 要求 Trial 状态，`trial` 要求 `proposed`。于是记录永久占用
  运行时：之后每个 `evolution_trial` 都以 `E_EVOLUTION_RUNTIME_BUSY` 拒绝，而它给出的建议
  （“revert or promote it”）两件事都做不到；失败 DTO 里写的恢复提示（“修复 dispose 路径并重新建立
  基线”）指向的步骤同样被拒绝。一次暂时性的 `stop` / `undefine` 失败（或一次仍在的 Trial 期间漂移）
  就此停掉整个 session，只能重启宿主。现在 `revert` 接受这两个状态并重跑同一套官方 disposer 与**同一
  条**已捕获基线的比较，只有同一份证据通过才释放 claim，所以重试不是更松的证明；漂移仍在时重试得到
  同一个拒绝并保留现场。自主观察者的 `cleanupAutonomousTrial()` 走同一条重试，不再把未证实的清理
  报告成终局。`E_EVOLUTION_RUNTIME_BUSY` 的文案在占用者处于这两个状态时改为指向可行的重试。
- **重试按官方 receipt 并集读清理证据，而不是只看 `ok`。** 可达的重试只有在 disposer 的“已在目标状态”
  返回值也算证明时才有意义：官方 `stop` / `undefine` 不是幂等的（`@deepseek-ai/dsh-cordis-host-runner`
  的 `DynamicCordisStopResponse` 与 `DynamicCordisUndefineReceipt` 都是封闭并集）。真实宿主实测：第一次
  `stop` → `{ ok: true }`，第二次 → `{ ok: false, reason: 'not-running' }`；第一次 `undefine` →
  `{ ok: true, wasRunning: false }`，第二次 → `{ ok: false, reason: 'plugin-missing' }`。因此「首次
  `stop` 成功、`undefine` 抛出」这种最常见的暂时性失败，重试永远看不到 `ok`：此前仅放开状态的可达性
  仍然无法证明恢复，`signatureRecovered: true` 却报 `revert-failed`，claim 永久保留。现在 `stop` 的
  `not-running` / `plugin-missing` 与 `undefine` 的 `plugin-missing` 计为对应步骤的证明
  （`DISPOSER_PROVED_REASONS`），其他 reason 与抛出的 receipt 仍然不算，签名比较仍必须成立，所以证据
  集合没有变松。
- **成功回收后档案不再自相矛盾。** 清理证明通过时档案现在写 `state: reverted` / `recovered: true`，
  不再同时带上上一个失败留下的 `## Failure learning` 块（它声称“cleanup did not prove runtime
  recovery”）。被取代的失败仍在两处持久：已认证的事件日志（`failure-learned`）与失败记忆里那一条。
  这条矛盾在此之前也已可从「晋升门禁被拒 → 补齐证据 → revert 成功」到达。
- **同一故障的耗时变化不再被当成新故障，跨重启的累计也不再因此归零。** `agent/error` 的脱敏摘要
  会把所有数字换成 `#`，所以 `after 100 ms` 与 `after 200 ms` 的摘要相同；但模式身份里的 digest 是
  原始文本的摘要，两者不同，于是它们是两个模式，各自从 1 开始，永远到不了 `patternThreshold`。
  带持久观测窗口的重启路径同样如此：每次重启后同一故障只认到 1 次。现在 `safeErrorDto()` 在保留
  原始摘要（`errorDigest`，仍是精确失败证据）的同时给出 `errorPatternDigest`——只把**带标签的耗时**
  `after N ms` 归一化后的摘要；`agent/error` 观察用它作为模式身份的 digest，`patternKey` 的消息成分
  仍是原来的「数字折叠成 `#`」。于是同一故障在不同耗时下、以及宿主重启之后（持久窗口按版本化模式
  身份匹配）都会累计到同一个模式并触发既定决策：`low` 仍进入隔离 Trial，`medium` 仍停在等待所有者
  确认。状态码、计数与嵌入标识符等其它数字仍是身份的一部分，脱敏后摘要相同的不同根因仍靠 digest
  分开；失败记忆用同一个模式身份记录问题，改动声明仍是新假设、仍会被真正尝试一次。兼容边界：
  不含 `after N ms` 的故障身份逐字不变（旧持久观测与旧失败记忆继续有效）；含该耗时的旧记录携带
  带耗时的旧身份，无法从新身份重建，因此不参与计数（该模式从 1 重新累计），不做猜测性合并；
  旧失败记忆条目另按可重建的旧身份做一次只读精确匹配，不重写。不传 `errorPatternDigest` 的调用方
  （`tools/result` 观测）身份完全不变。授权、风险分级、晋升门禁与所有者确认未改动。

### 测试

`test/autonomous-decision-recovery.test.mjs`（3 项）用真实官方 `DomainFacility` + `JsonStorageBackend`
与**真实进程边界**（`test/fixtures/autonomous-decision-session.mjs`，每次 session 一个新进程，所以
上一个进程的 target claim 由 `process.kill(pid, 0)` 证明已死而不是假设已死）钉住这条边界：上一进程
只占位不 Trial 时，下一进程会继承并释放它、重新占位、跑一次隔离 Trial 到 `measured`，响应报
`decisionRecovery`；再下一次 session 同样重臂而不是重跑同一 session（每个 session 仍只一个 Trial，
其余观测报 `already-measured-awaiting-owner`，`suppressed` 为 0）。另两项守住不放松：本进程内有
`measured` 记录回答该身份时 `releaseInheritedAutonomousDecision()` 返回 `null`，且该身份根本不在
继承快照里；本 session 自己取的占位仍以 `prior-decision-requires-owner` 生效。同一份测试在改动前的
实现上 3 项中 2 项失败（第一项、第二项），第三项在两侧都通过，说明放宽的只有“遗弃占位”这一条。
`test/autonomous-durable-observations.test.mjs` 里三项原先断言“重启后拒绝”的用例已按新契约改写，
并保留它们原本要钉的安全结论：重启不会晋任何东西（`automatic: false`）、环境类失败仍然不写入失败
记忆、同一假设在一个 session 内仍然只跑一个 Trial。

`test/revert-unproven-cleanup-retry.test.mjs` 用一个只输出官方 receipt 形状的 runner 端到端驱动该状态机
（9 项）：首次 `stop` 成功、`undefine` 抛出后重试成功并释放 claim、同一目标可开始新的 Trial；两个
`plugin-missing` 也能证明恢复；清理已成功但漂移当时仍在时，漂移消失后重试判定恢复；未文档化 reason 与
抛出的 receipt 都不算证明、claim 全部保留；`trial-cleanup-failed` 记录可达；成功回收的档案不携带矛盾的
失败块（且失败仍在事件桥与失败记忆里）；`cleanupAutonomousTrial()` 重试而不是返回 `not-recovered`；一次
成功仍不需要重试。其中 7 项在 `0.2.0` 固定产物上失败，5 项在“只放开状态、不看 receipt”的中间实现上失败
——第一版测试用的是幂等假 runner，正好掩盖了 receipt 这半边缺陷。
真实宿主对照（同一个 `0.2.0-rc.2` runtime，同一段探针，分别装入固定产物与本轮构建）：固定产物的
`evolution_revert` 返回 `{ ok: false, phase: 'revert-failed', cleanupProof: { stopOk: false,
removedOk: false, signatureRecovered: true } }`，随后的 `evolution_trial` 报 `E_EVOLUTION_RUNTIME_BUSY`；
本轮构建返回 `{ ok: true, phase: 'reverted', runtimeRecovered: true }`，同一目标的新 Trial 正常推进并在
再次 revert 后恢复基线。该对照的探针已入库为 `scripts/acceptance/probes/retry-probe.mjs`（文件头写明
在 `--keep` 保留下来的验收环境里手动跑的命令），两次运行的输出记录在
`docs/evidence/revert-retry-20261102-real-host.json`。

耗时身份与持久累计的回归分两层。`test/autonomous-continuity.test.mjs` 用注册的 `agent/error` 监听器
驱动模式身份：耗时变化的同类故障累计到阈值且只跑一个 Trial、状态码不同不合并、脱敏后摘要相同但根因
不同的故障仍分开、旧失败记忆按旧身份只读匹配且不被重写、不传新 digest 的调用方身份逐字不变。
`test/autonomous-durable-observations.test.mjs` 用真实官方 `DomainFacility` + `JsonStorageBackend` 与
隔离数据根驱动跨重启：耗时变化的同一故障经过三次观测（含一次重启）达到 `patternThreshold` 并触发候选；
`measured` 的低风险候选不被后续耗时变体重跑（`prior-decision-requires-owner`）；失败策略的耗时变体在
重启后仍被 `failure-memory` 拦住且持久判定不被重写；并发耗时变体只跑一个 Trial；不带 `after N ms`
的故障身份逐字不变（旧持久观测继续计数）；带耗时的旧身份不参与计数也不合并。新增的 7 项跨重启用例中
5 项在整合前的 main 上失败；身份兼容用例在“把 `patternKey` 的消息成分也归一化”的中间实现上失败
（那个改法本身不是必需的：消息已经折叠了所有数字，耗时差异本来就只能由 digest 携带）。注入的观测
提交失败仍在计数与决策之前中止。

## 0.2.0 — 首个稳定版

`dsh-evolution` 的第一个正式版，取代整条 `0.2.0-rc.*` 候选线。分发内容等于 `0.2.0-rc.20`
固定产物之后的全部已合并改动；持久 schema 版本、工具名 / 参数 / 参数 schema、授权来源、晋升门禁的
8 项证据、风险分级、`peerDependencies` 与 `engines` 都与 rc.20 一致，因此从任何 rc 版本升级都不涉及
数据迁移（唯一例外仍是执行过容量回收的数据根会带上 `retention` 字段，不可降级到不支持它的旧插件，即 `0.2.0-rc.19` 之前；rc.19 及以后的候选与本版本读取同一格式）。
历史 RC 的 tag、Release 与 tarball 原样保留、未被覆盖。

下面的两节是相对 `0.2.0-rc.20` 的变更。

### 质量收口

这一轮是对整个插件的集中审查与修复，覆盖生命周期、持久化与恢复、组合守卫和诊断，只改动
`lib/orchestrator.js`、`lib/registration.js`、`lib/guard.js`、`lib/diagnostics.js`、`lib/dockyard-domain/memory.js`
与相应测试；不改持久 schema 版本、工具名 / 参数 / 参数 schema、授权来源、晋升门禁的 8 项证据、
风险分级、`peerDependencies`、`engines`，也不改动当时的 `release/` rc.20 固定产物（重新固定见
`RELEASE.md`）。

工具面与授权：

- `evolution_maintain` 的 `execute` 没有 `await` 异步的 `reclaim()`：工具返回
  `{"$class":"Promise"}`（拿不到任何回收统计），跳过了外层 wrapper 的 flush/错误处理，并把
  「缺少 confirmation」的拒绝变成未处理的 promise rejection。
- 工具抛出的错误现在经过 `safeErrorDto` 投影后才交给宿主：宿主把 `error.message` 写进
  tool result 与会话记录，而 Trial 的 runner 回执、disposer 拒绝、domain flush 失败都可能携带
  本插件之外的文本（含凭据）。分类、摘要指纹、`code`/`name` 保留，消息有界且脱敏；投影本身对
  原错误的属性读取也是非抛出的（一个抛异常的 `code` getter 不能再把原文带出去）。
- `tools/result` 不再把整个宿主执行上下文（`agent` 的 session / options）放进 observation
  input：它会进观测流、`inspect` 与持久失败记忆。
- `agent/error` 监听器的 payload 读取移进受保护的异步调用内，与 `tools/result` 一致；一个抛异常的
  getter 不能再同步逃逸到正在上报错误的事件发送者。
- `ctx.logger.warn` 的六处直接调用统一走一个非抛出的诊断边界：抛异常或返回 rejected promise 的
  logger 不会把一次已经发生的 revert/commit 改写成失败，也不会留下未处理的拒绝。

Trial 与 target claim：

- 同一进程同时只允许一个 Trial。每个 Trial 都以整份运行时基线证明清理，两个并存的 Trial 无法
  同时恢复：任一方的基线都早于另一方的 plugin，漂移规则会把两者都判成未恢复并保留两个 claim，
  两个实验都再也无法 revert。第二个 `evolution_trial` 现在以 `E_EVOLUTION_RUNTIME_BUSY` 明确拒绝，
  自主观察者把它当环境条件延后（不写持久学习）。
- Trial 失败后，只有**证明过**的清理才释放 target claim 与实验记录；`undefine` 失败（返回 `ok:false`
  或抛错）时保留 claim 和记录（状态 `trial-cleanup-failed`），与 revert/promote 的既有规则一致。
  仍按「define 没有返回 plugin id」这一种形状判定为「没有可清理的东西」。
- 环境类 Trial 失败（`ENOSPC`、被取消的运行、宿主仍在等待批准）不再写进持久失败学习，只保留操作
  证据（归档、事件）；`measure` 也不会为尚未激活的 Trial 冻结测量。同一条判定也管事件桥：这类
  失败只发出不带失败指纹的 `experiment-rejected`，因为领域正是按指纹把事件变成 `dontRepeat` 的
  outcome（此前本地 memory 已经跳过，领域里仍然是「不要重复」）。
- 自主观察者创建的 proposal 在其 Trial 连 target 都没取得时会被丢弃，不再留下无法管理的孤儿记录。
- session 抑制键、终态实验记录与观察窗口 / 候选表一样有 200 条上限（仍持有 claim 或操作中的记录
  永不丢弃），观测流里长期运行不再无界增长。

持久化与恢复：

- 事件桥在确认尾字节之前不再发布 `pending.start`：被拒绝的追加（torn tail）不会在重试时被当成
  已知边界而把两条记录粘成一行。
- 容量回收的外部化遇到不可读 / 非法 JSON 的已有 evidence sidecar 时中止整次回收，不再当作「不
  存在」而覆盖现场。
- rollback 的预检在目标已回到 `beforeDigest` 且备份已缺失（上一次 rollback 在删除 state 目录时被
  打断）时继续完成回滚；备份仍在但校验失败依旧保留现场并报 `rollback-failed`。
- 晋升写入新的 plugin 目录后自底向上 fsync 目录项（`lib`、plugin 目录、`pluginRoot`），journal 到达
  `canary-observing` 时磁盘上已经有 Include 要加载的那棵树。
- 冷档案 compaction 的失败清理只撤销本次真正完成过的步骤：此前它会删掉**所有** staged 原始档案，
  包括本次事务从未触碰的 collection；本次安装的新 segment 目录现在也会被删掉（此前会留下与索引
  不一致的段目录）。

组合守卫与诊断：

- 直接 fs 写入按 API 取目标：`copyFile`/`rename`/`link`/`symlink` 的写入目标是第二个实参，此前只检查
  第一个实参，等于放行「把内容复制 / 重命名 / 链接进 Cordis trust root」；方括号调用形式
  （`fs["copyFileSync"]`）按归一后的方法名走同一条判定。
- 嵌套命令（`sh -c` / `xargs` / `node -e`）不再依赖外层文本出现 "cordis" 才下钻：符号链接别名与
  `..` 只有目标解析才能发现。下钻仍有 4 层嵌套、32 KiB 嵌套文本与 4 KiB 实参跨度上界（守卫是启发式
  提示，不是沙箱）。
- managed 豁免同时要求解析后的实际目标仍属于 bookkeeping 范围，别名无法把它扩展到 `.env` 之类的凭证文件。
- `promoted.cordis.yml` 解析失败只报告固定类别与行列：parser 的 `message` 会带上配置片段，`reason`
  本身也可能引用原文（`unknown tag !<…>`、`unidentified alias "…"`，以及把标签文字直接拼进去的
  `tag name cannot contain such characters: …`——最后一种就是普通单词，字符集无法把它和结构性原因
  区分开）。CLI 报告与 `evolution_doctor` 输出因此只保留 `invalid YAML` 与 parser 自己的行列。
- 遗留 staging 目录只有在 manifest 记录的每个目标都存在且不可变证据仍匹配时才作为可修复项提供，
  执行修复前重新验证一次；此前「安全清理」可能在目标缺失时删掉唯一的副本。

验证：`NODE_OPTIONS=--max-old-space-size=4096 npm test`（1327 个用例）、`npm run pack:check`、三个官方
宿主的真实安装验收（证据见 `docs/evidence/quality-consolidation-20261102-dsh-*.json`）。

### 自主进化的连续性

本节记录 rc.20 之后落地的修复，只改动 `lib/orchestrator.js`（自主观察者路径）与
`lib/` 之外的说明文字与测试；不改持久 schema、工具面、授权来源、晋升门禁、风险分级、Trial 隔离、
`peerDependencies`、`engines`，也不涉及产物字节。

修复前，在本仓库的夹具上可以稳定复现四个连续性问题（对照用例见
`test/autonomous-continuity.test.mjs`，同一文件在修复前的 `lib/orchestrator.js` 上 12 个用例有 10 个失败）：

- **成功被记成失败。** 同一失败模式第二次被观测到时会为同一假设再建一个实验，它无法再取得自己已经
  持有的 target claim，抛出的 `unsafe parallel experiment conflicts` 被当作 `runtime-trial` 失败写入
  持久失败记忆，于是刚刚通过全部 8 项证据门禁的策略被自己的成功永久抑制。
- **改声明也无法解除抑制。** 持久失败的身份只有 `patternKey`，不包含策略声明，所以所有者换掉
  target / composition / risk 之后仍会被旧记录拦住；而记录旁的 `prevention` 文字本来就写着「直到提供
  新策略」。
- **环境失败被写成策略判定。** target claim 冲突、操作忙等并发或环境条件同样写入持久失败记忆，
  一次并发撞车就能永久否掉一个可能有效的策略。
- **异常路径残留 Trial。** `measure` 或门禁阶段抛错后，已挂载的 Trial 与它的 target claim 都不回收，
  失败记忆却已经宣布这个策略不行。

现在的行为：抑制与「已测出证据、等待所有者确认」两个判断都按 `strategyFingerprint`（`patternKey` +
`target` / `targets` / `idPrefix` / `risk` / `impactScope` / `successMetrics` / composition `name`、
`purpose`、Host 与 Client 代码摘要）判定；`measured` 且门禁通过的实验由 `pendingAutonomousCandidate`
命中并返回原 `experimentId`；环境类失败（target claim 冲突、claim 不可读、操作忙、权限与资源错误）只做 session 内抑制（`experiment-deferred`），不写入失败记忆；
异常路径复用 `revert` 回收 Trial 与 target claim，并把清理结果记进失败记录。每模式的观测窗口与候选表
加上 `AUTONOMOUS_PATTERN_CAP`（200）上限，与已有的 200 条观测流上限一致。

已知边界（不修，写在这里以免误读）：`measured` 候选只存在于进程内，它的 Cordis Trial 无法跨进程续用、
也无法在另一进程晋升，所以新 session 会为同一假设重建一次 Trial（不是重复执行已判定失败的策略）；
`patternThreshold` 的观测计数也随 session 重置，需要重新积累。

## 0.2.0-rc.20 — 冷路径成本收敛与归档读窗口

本候选在 `0.2.0-rc.19` 之上覆盖从 `v0.2.0-rc.19`（`4e28cd7`）到 `8162d3f` 的 35 个提交（30 个非合并提交，其中 17 个改动 `lib/`），其余改动只落在
`docs/`、`test/` 或基准脚本。分发内容（`package.json#files`）改变的只有五个 `lib/` 源文件 ——
`lib/archive-stage.js`、`lib/domain-storage.js`、`lib/dockyard-domain/memory.js`、
`lib/experience-recall.js`、`lib/registration.js` —— 加上 `lib/dockyard-domain/PORTS.md`、版本号与
`CHANGELOG.md` / `README.md` / `RELEASE.md`。**没有**改持久 schema 或 schema 版本、工具名 / 参数 /
参数 schema、授权来源、事务边界、fsync 语义、晋升门禁、Cordis 信任根或支持宿主范围；
`peerDependencies`、`engines` 与三个已验收宿主不变。

### 冷归档读取与归档事务（2026-10-27–29）

- 冷归档解析缓存从「每个集合保留整份冷归档的解析行」改为**有序键表 + 最新 2048 行 / 4 MiB 行窗口**，
  其余行按行定位符按需重读；写路径上「这一条是否已归档 / 是否匹配」改为查表，不再为单条记录物化整份
  历史。典型万级双档保留堆 31.66 → 10.20 MiB（−67.8%），四万级 126.64 → 23.67 MiB（−81.3%）；
  追加型 `observe()` 122.9 → 74.4 ms（CPU 120.2 → 63.3 ms）。见
  [`docs/performance/archive-row-window.md`](docs/performance/archive-row-window.md)。
- 首次扫描改为按 1 MiB 块读取、按行折叠，不再 `readFileSync(utf8)` + `split("\n")`，扫描也不再保留
  每个位置一个解析对象。80k + 80k 行（两个集合，187.2 MB 冷归档）峰值 RSS 724.7 → 305.7 MB（−57.8%），
  200k + 200k 行（470.0 MB）1833.3 → 418.0 MB（−77.2%）；200k + 200k 规模的冷启动所需
  `--max-old-space-size` 从 768 MiB 降到 128 MiB。20k 规模的 open CPU
  持平/轻微回退（中位数 +9%，同规模轮间波动 ±10%），不作为收益声称。见
  [`docs/performance/cold-archive-streaming-scan.md`](docs/performance/cold-archive-streaming-scan.md)。
- 归档事务把密封段目录从「每个文件一个硬链接」改成一次借用，staged 归档索引每笔事务只写一次。
  4096 段时每次 `port.observe()` 2021.425 → 125.440 ms（−93.8%），每笔事务 `linkSync` 4097 → 1 次。见
  [`docs/performance/archive-mirror-lease.md`](docs/performance/archive-mirror-lease.md)。

### 首次历史吸收与 replay（2026-10-27–29）

这些轮次各自对各自基线测量，**不能相加**，也不构成对其它负载的外推。

- 无有效 checkpoint 的首次吸收里，staged 工作副本的归档索引文档改为「记账 + 事务结束前付一次」。12,000 条
  墙钟 19,136 → 14,563 ms（−23.9%），2,000 条 −43.5%、20,000 条 −22.5%；`assertTransactionSave()` 的
  调用次数与被 stringify 的 payload 字节完全不变。见
  [`docs/performance/first-startup-absorption-deferred-archive-index.md`](docs/performance/first-startup-absorption-deferred-archive-index.md)。
- 事务保存校验里的桥接标记窗口改为按 marker 增量维护，正文仍每次保存同步 stringify、最终发布仍校验
  完整文档。2,000 / 12,000 / 20,000 条墙钟 1,066.4 → 511.2 / 14,695.1 → 3,398.5 / 26,683.6 → 5,749.5 ms，
  保存检查内访问 marker 的次数 73,529,344 → 19,999。见
  [`docs/performance/staged-save-check.md`](docs/performance/staged-save-check.md) 与
  [`docs/performance/marker-window-incremental.md`](docs/performance/marker-window-incremental.md)。
- 桥接标记窗口的成员判定改为增量索引，归档追加只取一次文件身份、`mkdir` 只做一次。20,000 条首次吸收
  4,887.8 → 4,179.2 ms（−14.5%，同码 A/A 漂移 +0.15%）。见
  [`docs/performance/archive-append-window.md`](docs/performance/archive-append-window.md)。
  同一序列里三项追加前检查从 Promise 线程池调度改为同位置同步调用：2,000 / 12,000 / 20,000 条冷吸收
  510.12 → 435.06 / 3433.95 → 2943.40 / 5747.28 → 4939.07 ms；已有归档增量只有 1.65%～5.38%，
  且该轮**不证明** syscall 减少——被检查的 I/O 动作次数两侧一致，变化只是异步调用与线程池往返换成同位置
  同步调用——也不测量响应性或慢盘行为（同步 I/O 会占用主线程）。见
  [`docs/performance/archive-append-roundtrips.md`](docs/performance/archive-append-roundtrips.md)。
- 私有 replay 事务里连续的无知识 measurement 淘汰行合并为有界批次（256 条 / 256 KiB），共用一次归档
  调用与 append；排空失败以 `E_DOMAIN_ARCHIVE_BATCH_WRITE` 拒绝整个未发布事务，live 树、aggregate、
  ledger 与 checkpoint 都不推进。见
  [`docs/performance/transaction-archive-batch.md`](docs/performance/transaction-archive-batch.md)。

### 工具结果渲染

`output.render` 从 `JSON.stringify(value, null, 2)` 改为 `JSON.stringify(value)`。这是表示层改动：同一个
JSON 文档，键、键序、值与字符串内部空白都不变，去掉的只是 token 之间的缩进；没有改工具名、工具数量、
参数 schema、`systemText`、门禁或持久化。代价是人类在工具结果视图里看到的是单行 JSON。`inspect` 0/10/100
候选的结果文本 1089/8813/36803 → 751/4739/22019 B。见
[`docs/performance/tool-result-render-compact.md`](docs/performance/tool-result-render-compact.md)。

### 撤回的候选（不是最终行为）

首轮吸收的重放内存读路径候选与端到端「同步 append」候选都在测量后撤回，不进入本候选：见
[`docs/performance/event-log-replay-memory.md`](docs/performance/event-log-replay-memory.md) 与
[`docs/performance/end-to-end-20261029/`](docs/performance/end-to-end-20261029/)。被拒绝的补丁与该轮证据
一并留在仓库里，而不是删除。

### 修复

- 归档 staging 出错改为 fail-closed：目录物化失败会记进 snapshot，`changedArchiveFiles()` 直接抛出，
  部分物化的树不再被当成一组刻意的段删除（`95cf0d0`）。
- 行窗口换出的行按**该行自身的字节**重读。旧定位符用的是解码后长度，含非法 UTF-8 的行解码后比原始字节
  长（一个替换字符是三个字节），读回的区间因此对不上、成为洞，`historyWindow()` 会抛 `E_VALIDATION`
  （2049 条 tombstone 就能触发）。现在 `#walkArchiveLines()` 交出原始字节长度，定位符正好覆盖该行被解析
  的字节；故障记录仍报告解码长度，窗口字节上限改为计档案实际占用的字节（`a90cf31`）。
- 冷归档没有可见行时，`#mergeArchived()` 原样返回热投影：不做 id 分组、不去重、不重排。此前新增的键表
  清单仍会分组，导致 `historyWindow()` 重排同一 id 的两行热行、`recall` 在 `maxConsidered: 1` 时把较旧的
  匿名行排到最新命名行之后（`90ff2d6`）。
- replay 淘汰暂存之前先建立冷键，避免批次路径在 known 表尚未建立时先归档（`a04de4f`）。
- `assertTransactionSave()` 恢复整文档判定：带 own-`__proto__` 字面量的文档、以及每个被判定到的 marker，
  都立刻停止增量替换并回到未改动的整文档检查（那份递归拷贝才是可能溢出的地方）。回归改观察 memo 而不再
  依赖 V8 栈溢出这种随 Node 版本与运行上下文变化的现象（`b809d40`）。
- 延后归档索引 flush 的失败边界写清并固定：该 flush 是发布路径的必要步骤（省略它会让已提交的树带着归档
  字节却没有索引，直到下次 `load()` 的 `#reconcileArchiveIndex()` 才补上），并补上端口层的中止用例
  （`8570a63`）。

## 0.2.0-rc.19 — 容量回收与恢复可靠性

本候选包含截至 `a876321` 的全部生产修复，保留三个既有官方宿主与 Node 兼容范围。

- 增加显式确认的容量回收：先外化证据、提交 retention floor，再截断事件日志；中断后可幂等完成，无法证明保留字节时拒绝重放。doctor 只读报告 floor 状态。
- 修复重复回收、锁竞争和截断失败的恢复与错误分类；保留损坏现场，防止丢失 sealed 档案的证据被静默忽略。
- 降低大量事件历史的启动与诊断内存占用，修复 CodeQL 报告的恒等替换。
- **兼容性边界：执行 retention 回收后，领域文档带有 `retention` 字段，旧版本严格 schema 会拒绝该字段，因此不可降级到旧版插件。** 回收是显式操作，dry run 不删除数据。

发布验证与固定产物以 `RELEASE.md` 和 `release/manifest.json` 为准；历史 rc.18 资产保留。

## 0.2.0-rc.18 — 冷档案写入收敛、恢复边界与特殊键保真

本候选在 `0.2.0-rc.17` 之上覆盖 `v0.2.0-rc.17..b894745` 的 48 个提交；本次版本号与随包文档的改动是紧随其后的提交，rc.17 发布证据提交不带 shipped change。其余变更涉及冷档案索引与 staging 发布、领域事务和派生文件写入、恢复与发布边界、doctor 残件诊断、知识键保真，以及事件桥尾部、晋升 journal 和 guard 证明。已修改依赖版本；`peerDependencies`、`engines` 与支持宿主范围不变。没有新增公开工具参数、授权来源、持久 schema 字段或版本、晋升门禁。包版本已升至 `0.2.0-rc.18`；这些分发文件改动改变了 `contentSha256`，因此 `release/` 固定产物、`release/SHA256SUMS` 与三份宿主验收证据按 `RELEASE.md` 第 4.1 节重新生成，重新固定后的内容摘要与这棵树一致。

### 冷档案索引与 staging 发布（2026-10-22）

索引只有在派生内容实际变化时才重写，丢失派生字段的 sealed index entry 会被归一化。已提交 archive stage 现在按 staging 文件 inode 发布；不支持 hard link 时使用 write+sync fallback。inode 发布会采用 staging 文件的 metadata（包括 mtime、owner 与 xattrs）；不改变 archive 格式。性能数据：每次 observe 的 index 重写 `2 → 0`、fsync `8 → 3`，`load()` `1.159 → 0.682 ms`、`port.observe()` `46.941 → 26.407 ms`，见 [`docs/performance/archive-index-churn.md`](docs/performance/archive-index-churn.md)；两文件发布 `64.07 → 56.67 ms`、216 个 sealed segments `165.99 → 161.42 ms`，见 [`docs/performance/archive-stage-io.md`](docs/performance/archive-stage-io.md)。

### 派生文件 fsync、重复校验与事务提交形状（2026-10-23）

移除了 replay checkpoint 文件内容与 stage manifest 文件内容的 fsync：checkpoint 仍原子替换，manifest 仍同步其目录。**这是有界的 durability downgrade，不是存储变得更耐久。** checkpoint 丢失或损坏时会重新验证已消费的 event-log 前缀；staging 恢复依据 `pending.files`，不依赖 manifest。其余修复避免重复 aggregate 校验与 projection 保存；未改 archive 文件的 transaction 不再创建 staging 或写 pending。no-archive-change commit `26.1–28.5 → 13.9 ms`（[`docs/performance/transaction-commit-shape.md`](docs/performance/transaction-commit-shape.md)）；`observe()` `27.65 → 23.82 ms`（−13.8%）与 backlog `1/10/25/50` 的合并变化 `−33.3/−23.8/−31.5/−38.3%` 是 fsync 撤回与提交形状合并后的数值（[`docs/performance/domain-derived-fsync.md`](docs/performance/domain-derived-fsync.md) 的 `both` 列）。20k rows 时 HMAC 输入 `29.05 → 16.88 MiB`、flush `62.97 → 57.80 ms`，见 [`docs/performance/domain-flush-history-cost.md`](docs/performance/domain-flush-history-cost.md)。相关 fsync 边界与复现数据见 [`docs/performance/domain-derived-fsync.md`](docs/performance/domain-derived-fsync.md)；被撤回的 transaction-save-projection 候选见 [`docs/performance/domain-transaction-save-projection.md`](docs/performance/domain-transaction-save-projection.md)，不作为最终行为或收益。

### 冷档案重写批处理（2026-10-23）

归档冷行重写改为批量写入。384 / 3,072 / 12,288 行的 compact 耗时分别为 `22.24/130.68/516.55 → 9.28/30.80/102.57 ms`；对应 file-API 调用数 `387/3,075/12,291 → 6`（是 file API 调用，不是 syscall），详见 [`docs/performance/archive-rewrite-batch.md`](docs/performance/archive-rewrite-batch.md)。

### 恢复可靠性、发布输入边界与依赖（2026-10-24–25）

经验召回和工具观测的来源失败现在被隔离并脱敏；召回响应新增 `sourceErrors`，报告来源失败而不丢失其余结果。event-bridge pending 续写复用已签名 envelope，并复查文件 `dev` / `ino` 与已写前缀；晋升 rollback 在改写前逐一核对 target CAS 与 backup digest，并持久写入。release 输入校验与 partial-install 诊断加固，固定 archive digest 与 entries 来自同一次 snapshot；migration staging 在共享 archive lock 下复核，并以文件系统身份比较 source/target。cleanup 失败不会覆盖 primary failure；durable replay 之后的 checkpoint 诊断失败被隔离。第一次写入未成功时，只有当前调用能证明它创建且从未写入的 artifact 才会删除；完整写入后仅 close 失败的条目保留现场。

依赖升级为 `zod` `4.6.5 → 4.6.6`、`undici` `8.11.2 → 8.12.2`、`fast-uri` `3.1.8 → 3.1.9`，以及 `@modelcontextprotocol/client`（override，`2.2.0 → 2.3.0`）与随之对齐的 `@modelcontextprotocol/core`；审计记录为 `8 → 0`，详见 [`docs/evidence/dependency-security-20261024.md`](docs/evidence/dependency-security-20261024.md)。`peerDependencies`、`engines` 与支持宿主范围不变。

### doctor 的 target claim 残件诊断（2026-10-25）

doctor 新增 check id `state.ownership`，check id 总数从 `26` 增至 `27`；repair id 仍为 `6`，degradedCapability id 仍为 `5`（check 与 capability 定义见 `lib/diagnostics.js`，新增 check 由 `test/diagnostics-performance.test.mjs` 锁定）。doctor 与运行时按相同顺序调用共享的 `parseTargetClaim` 和 `classifyTargetClaim`，但只报告 claims，不采纳或删除。只有运行时原有的两种回收规则可删除残件；无法证明陈旧的 claim 只报告，不回收。`data.key` 不是新增 check id，但它在健康安装上现在也会产出（此前只在密钥不可用时出现），密钥判定与相关建议从 `data.root` 移出，`data.root` 不再携带 `key` 证据；`data.root` / `state.domain` 的 archive lock 证据改由运行时同一分类器（`lib/domain-storage.js` 的 `inspectArchiveLock`）给出，`domain-stale-lock` repair 只在同一判定成立时提供。三宿主的 21 步开发验收见 [`production-quality-20261025` evidence：DSH 0.2.0-rc.2](docs/evidence/production-quality-20261025-dsh-0.2.0-rc.2.json)、[DSH 0.2.1-alpha.1](docs/evidence/production-quality-20261025-dsh-0.2.1-alpha.1.json)、[DSH 0.2.1-rc.2](docs/evidence/production-quality-20261025-dsh-0.2.1-rc.2.json)；它们是各轮中间候选的记录，不替代固定点证据（rc.18 的固定点证据是三份 `docs/evidence/dsh-<host>.json`）。

### own `__proto__` 数据键身份保真（2026-10-25–26）

own `__proto__` 作为普通自有数据属性，现从 knowledge identity、摄取、聚合、持久化、冷档案、工具输出、evidence projection 到 metric view 均保持不折叠；写入使用能保留自有属性的投影方式。此前已折叠的旧记录不迁移、不推测恢复。没有 own `__proto__` 的输入仍须与旧实现字节等价；`constructor`、`toString` 等其他原型名仍是普通自有键，不能与 `__proto__` 混为一谈。三宿主的 special-key integrity 与 projection 验收见 [`special-key-integrity` 记录](docs/evidence/special-key-integrity-dsh-0.2.0-rc.2.json)及 [`special-key-projection` 记录](docs/evidence/special-key-projection-dsh-0.2.0-rc.2.json)和同目录的另外两个受支持宿主记录；它们是开发验收，不替代固定点证据。

### 事件桥尾部、晋升 journal 与 guard 证明（2026-10-26）

事件桥追加锁是目录 `<log>.append.lock`，owner 包含 token、pid、hostname、acquiredAt。同主机存活 pid 不回收，`ESRCH` 立即回收；无主或外地主机 owner 只有超过 `EVENT_BRIDGE_LOCK_STALE_MS`（2,000 ms）才进入回收。回收者先以 `open(..., 'wx')` 取得同级 `<lock>.reclaim`，之后重读 owner 和 age；marker 超过 `EVENT_BRIDGE_RECLAIM_STALE_MS`（10,000 ms）才可清理。释放只删除 token 仍匹配的锁。500 ms 是等待活跃 writer 的 acquisition wait，不是 writer 持锁时长保证。

追加前检查尾部：文件没有 `\n` 时，末行必须是完整且验签通过的 envelope 才补分隔符；否则拒绝追加并保留现场。pending 恢复按 `dev` + `ino` 重验文件身份，并逐字节比较已写前缀；tail 扫描上限为 `EVENT_BRIDGE_TAIL_SCAN`（1 MiB）。晋升 journal 计划必须非空、目标不重复，含 composition、`EVOLUTION.md`、`archive/experiments/<experimentId>.md` 三条 file 记录，以及恰好一个 `<pluginRoot>/dsh-evolution-promoted-<sha256(experimentId) 前 12 位>` path；`experimentId` 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`，file record 的 `existed`、`beforeDigest` 与 `expectedAfter` 必须相互一致。计划、CAS baseline 和 backup 来自同一次捕获，backup 使用 durable write，不用 `copyFile`。未知或越界 journal 仍由 doctor 报 `blocked`，不提供 repair；事件桥与 journal 边界实现见 `lib/orchestrator.js`。

guard 的授权只来自宿主注入的 `exec.operationContext` 或 `exec.context`（`verified`、`transactionType`、`actor`、`ownership`、`operation`），从不读取 `exec.arguments` 作为授权证明；arguments 中的目标路径和命令仅作为待检查输入。路径按文件系统语义逐组件跟随符号链接，再处理其后的 `..`；managed exemption 要求目标出现在命令体中，guard 实现见 `lib/guard.js`。`redactJsonParseMessage()` 改为单次前向扫描：取最后一个 `is not valid JSON` 后缀和第一个引号；若引号在后缀前，就丢弃引号至后缀之间的片段（含其前置逗号与空白）再拼回后缀，不用可能回溯的 regex。`REDACTION_TEXT_BOUND` 仍为 64 KiB，超限输入继续用 withheld marker 替代；实现见 `lib/orchestrator.js`。

### 不变的部分

这轮没有改公开工具参数、授权来源、持久 schema 字段或 schema 版本、production promotion gates、Cordis 信任根或支持宿主范围；没有把领域 evaluator 提升为生产门禁，也没有开放 autonomous promotion。审查中没有证据支持的计数不作为变更事实记录。依赖升级与 `0.2.0-rc.18` 版本变更以外，`peerDependencies`、`engines` 与 host ranges 保持不变。

### 固定点与验收

`CHANGELOG.md` 与 `RELEASE.md` 都属于分发内容，本轮改动因此改变了 `contentSha256`；`release/` 固定产物、`release/SHA256SUMS` 与三个宿主的验收证据按 `RELEASE.md` 第 4.1 节重新生成（`npm run release:pack` → `npm run release:publish -- --force` → 针对固定 tarball 重跑三宿主验收），重新固定后的内容摘要与这棵树一致。`0.2.0-rc.17` 及更早的 tarball、校验和与 tag 字节保持不变，也未被覆盖；rc.17 已是公开 tag 与公开 Release，其发布后资产校验见 `docs/evidence/rc17-release-audit.json`。性能与安全边界只引用本节列出的已提交证据文档。

## 0.2.0-rc.17 — 继任复用已解析的冷档案行，事件桥积压合并为一次事务

本候选在 `0.2.0-rc.16` 之上做三件事：`port.observe()` 在 live → stage → hydrate 的 Memory
继任之间复用已解析的冷档案行（`e185525`）；一次 `flush()` 里认证过的积压事件作为**一个**
事务提交（`5381299`），并修掉分组路径上“组大于桥标记窗口时同端口重试重复应用”的缺陷
（`84cbe3a`）；发布门禁把“开发阶段”与“发布阶段”的固定点判定拆成两段并共用一张判定表
（`b71fb06`、`6cb2f82`、`8bd0a73`，只动 `scripts/release/` 与随包分发的 `README.md` /
`RELEASE.md`）。生产 delta 因此只有两个 `lib/` 文件——`lib/dockyard-domain/memory.js` 与
`lib/domain-storage.js`——加上版本号与随包分发的文档；宿主支持范围、`peerDependencies`、
`engines`、依赖、领域存储的持久化格式与 schema 一律未动。

**未改的不变量**：`promotionGates` 的八项门禁、晋升的二次显式确认、Trial 基线的单次同步
捕获、journal 阶段判定（`classifyPromotionJournal`）、跨进程锁、CAS、tombstone、latest-wins、
去重与 retention 决策、事件信封与签名算法、经验检索的只读性与触发路径、脱敏边界与守卫。
两处性能改动都是删除重复工作，没有新增持久字段、缓存失效信号或安全授权路径。

### `port.observe()`：跨 Memory 继任复用解析结果与冷行身份

- **改的是什么。** 公开写入的路径是 `observe → enqueue → mutate → mirrorArchives →
  createMemory(stage).load → store.record → recordObservation → #append → installPending →
  hydrate → createMemory(live).load`。每次写入都会新建两个 Memory 实例，实例内的
  `archiveReadCache` 随继任丢失，来源行的 canonical key 又在 `#sourceMatches()` 里逐条重算。
  现在 `lib/domain-storage.js` 在**同一个 port 的** live → stage → hydrate 之间传递既有的
  解析缓存：每个实例仍拥有独立 Map 与条目包装，不共享热状态、`archiveKnown`、stale 标记、
  事务或权限。
- **继承的判据不是 stat，是内容。** 继任首次读取仍列举全部文件、核对 basename、有序文件
  列表、`dev`、`ino`、`size`、`mtimeNs`，实际读取所有文件，比较该解析对应的 SHA-256，再核对
  读取后的文件身份；缺证据、内容不同或身份变化就直接解析本次读取结果。读取错误沿原
  scanner 报告（保留单次读取的 raw/error），带 fault 的解析不继承。append 扩展前复制 records、
  positions、tombstones，既有冷行与其身份备忘只读共享；增量扩展没有新的完整文件指纹，标记
  `digests: null`，下一实例不继承它。
- **收益**（`--rows 10000 --knowledge-rows 10000`，同机交替、按侧取中位数）：公开
  `port.observe()` 的 wall **127.033 → 47.030 ms（−62.98%）**、CPU **128.641 → 29.366 ms
  （−77.17%）**；每次 observe 实际读取冷档案字节 **23,236,134 → 23,236,134（未变）**、解析
  fixture 冷行 **20,000 → 0**、六维身份哈希 **10,002 → 2**。读取没有减少，收益来自省掉 JSON
  解析、冷行规范化与身份哈希。冷 knowledge 命中 −23.59%、持续归档 −16.17%；空档案
  wall +4.01%（约 +1.08 ms）、50 + 50 冷行 −0.57%，逐轮方向反转，**不宣称稳定收益，也不
  承诺零开销**。
- **代价**：留存 heap 增量中位数 **3.985 → 34.266 MiB**，缓存随冷档案大小增长，缓存每集合
  只保留当前视图。单实例边界基准里，没有可复用身份的单次 `recordObservation()` 为
  40.980 → 47.253 ms（+15.3%），同实例 16 次追加合计 377.507 → 100.345 ms（−73.4%）；
  `load()` 为 7.021 → 6.895 ms，不宣称启动收益。
- **被撤回的原型**：只按 stat 继承并跳过首次读取（会隐藏新发生的 EACCES/EIO）；实际读取但
  只比 stat（等长原地改写后恢复 mtime，rc.16 返回 NEW 而原型错误返回 OLD）。两者都固化为
  `test/observe-cache-read-fault.test.mjs` 的反例。
- **等价性**：`test/observe-cache-handoff.test.mjs` 直接 import SHA 固定的 rc.16 包做差分，
  覆盖缺键、陈旧键、存储键短路、热覆盖、容器隔离、匿名/数组顺序、tombstone、文件失效、
  fault、提交前失败、已提交 pending 安装失败与重启恢复；`#sourceMatches()` 仍先匹配存储 key
  再按字段重算 canonical key，只有当前位置仍由该缓存持有的冷对象才能备忘，同 id 热覆盖始终
  重算，返回值、latest-wins、首次位置、匿名行、数组行、tombstone 与复活顺序不变。
- 数据、归因、内存协议、被撤回的候选与边界见 `docs/performance/observe-cache-handoff.md`
  及同目录的 `observe-cache-*.json`。

### `flush()`：一次 pass 的积压事件合并为一个事务

- **改的是什么。** `replay()` 现在把一次 pass 认证过的记录作为**一个**事务提交。每条记录仍
  各自 `JSON.parse`、MAC 验证、writer 校验、标记/冲突检查、`projectExecutionEvent` 投影，并在
  `work()` 内按文件顺序逐条 `applyExecutionEvent`（顺序、去重、`E_DOMAIN_EVENT_ID_CONFLICT`
  全部保留）；组内重复 id 由本 pass 的 `batchMarks` 承担，交给 `mutate()` 的仍是**整份已提交
  标记表**加本组新记录。认证失败时先提交已验证前缀再抛出；组事务自身失败则整组不落盘，下一
  次 pass 按文件顺序重放。检查点仍只在整次 pass 成功后推进，被拒绝的 pass 不写检查点。
- **收益**（真实官方 `DomainFacility` + `JsonStorageBackend`，历史 200 条与 2,000 条各一轮）：
  积压 2 条 −44.4% / −45.6%，5 条 −76.6% / −76.5%，10 条 −85.9% / −86.5%（CPU 同向
  −43%…−84%）；同一批运行里 `fsync` **3k+2 → 5**、`renameSync` 31 → 4、`readFileSync` 41 → 5，
  因此增益不是把 I/O 挪到别处。积压 1 条与积压 0 条（稳态）落在噪声带内，**不声称收益**，
  稳态路径本轮没有改动。
- **收口修复（独立审核发现，`84cbe3a`）。** 分组路径上，一次 flush 认证了 4097 条记录、提交点
  成功而关闭写入失败时，不关闭端口直接再 `flush()` 会得到 `{ applied: 4097, duplicates: 0 }`
  并多出第二代 lineage：`EvolutionMemory` 的桥标记窗口只滚动保留最后 4096 条，恢复安装的标记
  里最早那条已滑出窗口。修复是让 `mutate()` 把恢复后的**已提交**标记表交给工作函数，分组提交
  在应用每条记录前先看 `recovered[eventId] === mac`，命中即计为 duplicate 并跳过。判定用的是
  已提交的完整 ledger 而不是内存窗口，同 id 不同 MAC 仍在 `mergeEventLedger` 里抛
  `E_DOMAIN_EVENT_ID_CONFLICT`，重启路径不变。回归用例断言重试返回
  `{ applied: 0, duplicates: 4097 }`、标记表恰好是文件顺序、桥标记窗口每条一次、lineage 只有
  一代；该用例在修复前的实现上实测失败，代价是它需要 4097 条事件（单机约 26 s）。
- **等价性范围**：除事务暂存目录名之外，公开返回值、官方持久化文档与完整 `dockyard` 树逐字节
  相同；组事务失败时该组一条都不落盘（逐条路径会保留失败点之前的记录），两者在下一次 pass
  收敛到同一状态，这一差异由两个用例分别钉住。
- 数据、归因、被撤回的候选与收益边界见 `docs/performance/domain-replay-batch.md` 与
  `domain-replay-batch.json`。

### 发布门禁：开发阶段与发布阶段的固定点判定分开

- `npm run pack:check` 的默认行为（CI 在 `main` 与 pull request 上跑）先证明**固定点自身仍然
  成立**（`sourceCommit` 在历史中，且它的分发内容摘要等于固定点的 `contentSha256`），再如实
  报告工作树与固定点的关系：`pinned` 或 `ahead`（已提交后继，逐条点名不同的分发文件）。分发
  文件有**未提交**改动、或固定点已不能描述它自己记录的 commit 仍然失败。
- `npm run pack:check -- --release`（`release.yml` 用这一条）保持严格语义：工作树不等于固定内容
  即失败并点名文件。`verify-provenance.mjs` 独立拒绝“tag 的工作树内容 ≠ 固定点”，因此漂移的
  树即使去掉 `--release` 也发布不了；`test/release-pin.test.mjs` 与 `pack:check` 共用同一张判定
  表（`scripts/release/pin-relation.mjs`），并断言 `--release` 在 `ahead` 树上**必须**失败。
- 这条改动只影响 `scripts/release/`（不属于包内容）与随包分发的 `README.md` / `RELEASE.md`；
  `release/` 固定产物、`release/manifest.json` 与三份宿主验收证据的语义没有变化。

### 固定点与验收

- 上面两个 `lib/` 文件与随包分发的文档都属于分发内容，因此本轮改动改变了 `contentSha256`；
  `release/` 固定产物、`release/SHA256SUMS` 与三个宿主的验收证据按 `RELEASE.md` 第 2 节重新
  生成（`npm run release:pack` → `npm run release:publish` → 针对固定 tarball 重跑三宿主验收），
  重新固定后的内容摘要与这棵树一致。三条固定点检查就是这条约束的报错方式（`RELEASE.md`
  第 6 节第 16 条）。`0.2.0-rc.16` 及更早的 tarball、校验和与 tag 字节保持不变，也未被覆盖；
  rc.16 已是公开 tag 与公开 Release，其发布后资产校验见 `docs/evidence/rc16-release-audit.json`。

## 0.2.0-rc.16 — 召回窗口不再复制它从不读取的行，指标分支每行只规范化一次

本候选在 `0.2.0-rc.15` 之上只做两处可证明等价的重复计算删除（召回读取与指标规范化）、把全量套件的 4 GiB 堆上限从文档要求变成 CI 的断言，并把 2026-10-20 全量测试内存事件做成一次有界定位。生产 delta 只有三个随包分发文件——`lib/dockyard-domain/memory.js`（新增 `historyView`、指标分支每行只规范化一次）、`lib/domain-storage.js`（`recall` 改用它）、`lib/dockyard-domain/PORTS.md`（记录只读视图的契约）——加上版本号与随包分发的文档；宿主支持范围、`peerDependencies`、`engines`、依赖、领域存储的持久化格式与 schema 一律未动。

**未改的不变量**：`promotionGates` 的八项门禁、晋升的二次显式确认、Trial 基线的单次同步捕获、journal 阶段判定（`classifyPromotionJournal`）、跨进程锁、CAS、tombstone、latest-wins、去重与 retention 决策、事件信封与签名算法、经验检索的只读性与触发路径。`history()` 仍是 detached 契约：新增的只读视图是**另一个**方法，没有把既有契约改宽。

### 召回读取：窗口之外的行不再复制

- **`EvolutionMemory.historyView(collection)` 是 `history()` 那次合并的无副本版本。** 同一份 `#mergeArchived(..., { copy: false })`、同样的行、同样的顺序、同样的 latest-value 与 tombstone 结果，只是不逐行复制；返回的**数组**属于本次调用（调用方 `push` 或重排不会改到 store 的数组），而数组里的元素是热记录与档案读缓存里的冷记录本身，因此契约是**只读**，`history()` 保持不变。`port.recall()` 是唯一调用方：它把保留的字段投影成 `collectKnowledgeExperience()` 自己的有界记录，所以下游拿到的仍是新对象；`test/experience-recall.test.mjs` 的 `recall: a mutated answer cannot write back into the stored knowledge rows` 断言把召回结果深度改坏之后，下一次召回与 `port.query("knowledge")` 都是原值。
- **为什么改**：`port.recall()` 原先经 `history()` 取整段冷热合并的 knowledge 历史，然后最多只用最新的 2,000 行（`maxConsidered`）加上窗口之外精确命中 `knowledgeKey` 的几行；窗口外的其余行被复制了一遍却从未被投影。同一份热缓存档案上的隔离测量（`docs/performance/recall-view.md` 第 1.1 节）：10,000 行（17.5 MiB）的 `history("knowledge")` 是 83.5 ms，其中复制约 63 ms（纯 JSON 往返 63.3 ms 只作量级参考），收集器本身约 15 ms。
- **收益**（`--op recall`，窗口查询与精确命中查询各一次，同机交替、按侧取中位数）：2,000 行 60.96 → 27.48 ms（wall −54.92%）；10,000 行 203.88 → 29.97 ms（−85.30%）；40,000 行 723.92 → 41.70 ms（−94.24%）。收益边界就是省掉的“窗口之外的行被复制”这一部分，因此随 `总行数 / 2,000` 增长；2,000 行正好等于窗口时仍有 −55%，因为窗口内的行原先也被整体复制了一次，而现在只复制收集器真正保留的记录。改动后每次召回仍是 O(总行数) 的一次合并（40,000 行约 7 ms）加窗口投影，**冷档案首次解析、合并与 latest-wins 完整保留**。
- **等价性**：基准脚本每一轮都断言两侧落盘的 `dockyard` 档案树逐字节相同，`--op recall` 另外断言两侧 `port.recall()` 的输出 JSON（记录、顺序、`coverage` / `exact` / `score`、`considered` / `scanned` / `duplicates` / `dropped`）逐字节相同，并断言档案头部那条“窗口之外的精确命中”仍然被召回；`test/dockyard-domain/evolution-archive-index.test.js` 的 `history view is history()'s merge without its copies, and history() stays detached` 断言视图与 `history()` 的合并结果（含 latest-value 覆盖与 tombstone）逐字段相同、`history()` 每条仍是副本、而视图两次调用返回同一批行对象。

### 指标分支：每行只规范化一次

- **`#shouldRetainSource()` 的观测指标分支不再为每个指标规范化同一行一次。** 该分支原来按“指标 × 匹配行”遍历，每个（指标，行）组合都调用一次 `normalizeKnowledgeEvent()` 只为读 `.metrics[key]`，而 `.metrics` 与调用时的 `now` 无关（`now` 只影响 `occurredAt`）；现在每个匹配行在一次调用内只规范化一次，比较的表达式、短路顺序、`undefined` / `null` 先验与 5% 判定完全不变。顺带更正一个此前的估算：`.every()` 会在第一个“非实质变化”的匹配行处停下，所以这一分支从来不是最坏的 K×M 次，每个指标最多走到第一个不变化的行。
- **实测**（小档案、重复的 measured 观测、8 个指标，最终代码保留时钟读取）：0.500 → 0.447 ms，三轮重复的中位数 wall −10.61%（区间 −16.0%…−9.9%）、CPU −11.13%。同一配置里“不该变化”的另外三个场景 wall 与 CPU 变化都在 ±6% 内，且没有同号的一致信号（例如冷 knowledge 场景 wall −5.75% 而 CPU +3.11%），不读作收益。数据与复现命令见 `docs/performance/recall-view.md` 第 2.2 与第 5 节。
- **被撤回的变体：连时钟读取一起缓存。** 把 `timestamp(this.clock)` 也提到求值之外能把该场景推到 −16.9%，但用递增时钟复现出持久化差异——同一轮写入里后续记录的 `recordedAt` 因为少读一次时钟而提前了一个 tick（`00:00:08` → `00:00:07`）。这属于行为改动而不是删除重复计算，因此撤回；最终实现仍在**每次求值时**读一次时钟，只复用规范化结果。
- **回归测试同时钉住持久化字节与读取次数**：`test/dockyard-domain/knowledge-identity-equivalence.test.js` 的 `the metric branch keeps the pinned clock read count and bytes` 以 `rc.15` 固定产物为基线、用每次读取都递增的时钟，断言持久化字节**与时钟读取次数**都与基线相同；把时钟读取也缓存起来（即上面被否的写法）该用例立即失败（实测 14 ≠ 17）。

### CI 与事故定位

- **全量套件的堆上限成为断言。** `.github/workflows/ci.yml` 的单元测试作业此前没有任何堆上限，正是 `AGENTS.md` 第 5 节禁止、也是 2026-10-20 事故被记录时的状态；现在它在作业级设 `env: NODE_OPTIONS: --max-old-space-size=4096`，`test/workflows.test.mjs` 断言这个取值。设在作业级是为了让安装步骤与测试 runner 起的每个子进程都带同一个上限，不会出现“父进程带了限、某个子进程没带”的分叉。
- **2026-10-20 全量测试内存事件做了有界定位，但没有定论成“根因”。** 95 个测试文件各起一个独立进程组复测（4096 MiB 堆上限、2 GiB RSS 上限、300 s 超时）全部通过，峰值最高 459 MiB，没有任何文件被杀；事故点名的 8 MiB 病态输入在绕过 64 KiB `REDACTION_TEXT_BOUND` 之后只需 27 ms、RSS +9 MiB、不再抛错。**不能**由此推出的是：历史根因已经确定、事故时的有效堆上限已被证明、报告里 `rpages × 16 KiB ≈ 203 GB` 那个数值已被复现——这三条都没有成立，事故时的 Node 发行版、工作树与产生那次分配的中间规则表版本都没有留存。能说的是：当前代码在 4 GiB 上限下的逐文件复测与整套复测都没有出现失控分配。方法与边界见 `docs/performance/oom-localization.md` 第 3 与第 6 节。
- **固定点与验收**：上面三个 `lib/` 文件与随包分发的文档都属于分发内容，因此本轮改动改变了 `contentSha256`；`release/` 固定产物、`release/SHA256SUMS` 与三个宿主的验收证据按 `RELEASE.md` 第 2 节重新生成（`npm run release:pack` → `npm run release:publish` → 针对固定 tarball 重跑三宿主验收），重新固定后的内容摘要与这棵树一致。三条固定点检查就是这条约束的报错方式（`RELEASE.md` 第 6 节第 16 条）。`0.2.0-rc.15` 及更早的 tarball、校验和与 tag 字节保持不变，也未被覆盖；rc.15 已是公开 tag 与公开 Release，其发布后资产校验见 `docs/evidence/rc15-release-audit.json`。
- 性能数据、等价性依据、被撤回的候选与剩余风险见 `docs/performance/recall-view.md`（`docs/performance/` 不在包内容白名单内，不改变发布字节）。它的第 6 节记着这条改动留下的边界：`historyView()` 是一个会暴露内部行的只读接口，目前只有一个调用点并有针对性的回写隔离测试，但将来若有调用方把它用在会写回记录的路径上，就会同时破坏 store 与读缓存。

## 0.2.0-rc.15 — 凭据边界的结构性收敛与全仓库缺陷修复

本候选把上面这一整轮修复固定下来，并在最终安全验收中把凭据边界从「按形状枚举、逐段截断」收敛为「命中凭据键即丢弃剩余文本」。

**为什么带到 rc.15：** 这一轮改动跨 `lib/` 下 12 个分发文件与四份分发文档，`contentSha256` 因此改变；按 `RELEASE.md` 第 2 节重新构建、重跑三宿主验收并重新固定之前，工作树的内容不等于任何固定点。`npm run pack:check` 的三条固定点检查（`the committed acceptance evidence matches this exact package content`、`release/manifest.json pins this tree content`、`the working tree still builds the pinned content`）正是这条约束的报错方式：它们必须在重新固定后转绿，而不是被绕过。本节只记录实现做了什么与为什么；每条注明的测试文件是仓库里已有的对应回归用例，本轮执行过的检查见 `RELEASE.md` 第 4.1 节与 `docs/evidence/`。

本节只记录实现做了什么与为什么；每条注明的测试文件是仓库里已有的对应回归用例，不代表本轮已重跑过它们。

### 数据完整性与安全

- **原始错误文本不再越过持久化边界。** `lib/orchestrator.js` 新增 `safeErrorDto(error, phase)`，它是唯一的 error → 安全 DTO 边界：只给出错误码、失败类别、不可逆摘要（`sha256:` + 前 16 位）与去凭据后的短摘要（≤240 字符，另附原始长度），原始 message 不离开这个函数。失败学习、实验档案（`renderExperimentArchive` 与归档重放两条路径）、事件桥的 `failure` 字段、observation 流与 `evolution_runtime_inspect` 全部改为从这里取字段，不再复制 `error.message`；`safeFailureForPersistence()` 会把从旧记录/旧快照读回的 `error` 重新过边界，避免旧文本被再写一遍。原因是原文以前只在领域存储那一层被替换掉，失败记忆、档案、事件桥与 inspect 输出各自还留着原文。回归用例见 `test/orchestrator-integrity-safe-error.test.mjs`。
- **凭据形状的脱敏范围扩大。** `redactCredentialShapes()` 取代 `compactValue()` 里原来只认 `sk-`/`gh[pousr]_` 与 `Bearer` 的两条正则：现在按结构去掉 URL userinfo（`scheme://user:secret@host`）、`password|passwd|pwd|secret|token|api_key|access_key|private_key|authorization|credential|session_id` 后的取值、`sk-`/`gh[pousr]_`/`xox[abprs]-` 前缀、AWS 访问密钥 ID 与 `Bearer` 令牌。原因是逐家厂商匹配永远落后，而这些形状的泄漏点是一致的。
- **回滚证据也过同一道门。** `safeErrorEvidence()` 对 `rollbackResult` 这类嵌套证据逐层处理：`error` / `errors` / `message` / `reason` / `detail` 里的字符串走 `safeErrorDto().errorSummary`，`raw` / `fullOutput` / `stdout` / `stderr` / `logs` / `transcript` 直接不写入，其余字符串只做限长与脱敏。原因是失败实验的 cleanup 证据里最容易出现宿主原文。
- **领域 observation 的脱敏按值保留位置。** `lib/dockyard-domain/observation.js` 的 `redact()` 对识别为凭据的键名写回 `<redacted>` 而不是删掉字段（记录仍然说明哪个字段装过凭据），`Error` 对象自己的 `message` 也走文本脱敏；敏感键名先去掉非字母数字再比较，所以 `api_key`、`api-key`、`apiKey` 是同一个键名；文本侧新增带分隔符/引号/驼峰写法的 `api[\s_-]?key`、`access token`、`client secret` 等与单独的 `bearer`。被脱敏的占位符不再当成 metrics 的取值，patternKey 也改成从**脱敏后**的 message 派生，避免凭据经 pattern key 回流。回归用例见 `test/domain-input-observation-redaction.test.mjs`。
- **`agent/error` 观察者只交安全 DTO。** `lib/registration.js` 的事件监听器现在把 `safeErrorDto(error, "observation")` 交给观察者（message 换成脱敏摘要，另附 `errorCategory` / `errorDigest`），并把启动 canary 的校验改成"并发 pre-step 共享一次"。前者是因为原文到这里已经没有必要保留；后者是因为旧实现先把 `startupChecked` 置为 `true` 再 await，第二个并发 pre-step 会直接跳过而不等那次校验。
- **事件桥的短写会被补齐。** `EvolutionEventBridge.emit()` 现在循环 `writeSync` 直到整条记录写完，只有完整写入并 `fsync` 之后才把 `eventId` 记入 `seen`；写入没有进展时抛错，而不是把半条记录当成已持久化（旧实现只写一次，短写会留下残行，而 `seen` 又阻止了唯一的重试）。跨崩溃的残尾仍由 doctor 的 partial-tail repair 负责，本轮没有改它。回归用例见 `test/orchestrator-durability-lock-and-log.test.mjs`。
- **认证头里“续接的凭据材料”不再泄漏（删掉 scheme 文法层）。** `lib/orchestrator.js` 的 `redactCredentialShapes()` 里有一层按认证 scheme 名字枚举的规则（`AUTH_SCHEME` / `AUTH_PARAM` / `AUTH_OPAQUE` / `AUTH_SCHEME_BODY` / `CREDENTIAL_SCHEME_PATTERN`），它只替换该 scheme 自己文法声明的部分（`Bearer` 之后一个 opaque token，`Digest` 之后一个 `name=value` 参数表），而紧随其后的凭据赋值规则又刻意不重匹配已经写成 `[redacted]` 的值，于是该边界之后的材料原样落盘。修复前实测（`safeErrorDto(new Error(msg), "probe").errorSummary`）：`Authorization: Bearer aa Z7r6Secret9` → `Authorization: [redacted] Z7r6Secret9`；`Authorization: Bearer aa\"Z7r6Secret9\"bb` → `Authorization: [redacted]\"Z7r6Secret9\"bb`；`Authorization: AWS4-HMAC-SHA256 …\nSignature=deadbeef` → `Authorization: [redacted]\nSignature=deadbeef`；`X-Auth-Token: Bearer aa Z7r6Secret9` → `X-Auth-Token: [redacted] Z7r6Secret9`。修复是**删除该层**而不是扩展它：现在每个凭据键（`Authorization`、`Proxy-Authorization`、`X-Auth-Token`、`X-Api-Key`、`token` …）都只走同一条整值规则，与早已如此的 `token: X-Custom-Scheme <material>` 一致，因此不再有可枚举的 scheme 名单要追。**接受的代价（已用测试钉住，不再宣称“诊断详细度不变”）：认证头之后的散文会随值一起被脱敏**，例如 `Authorization: Bearer abc123 and the host was unreachable` 从“保留句子”变为 `Authorization: [redacted]`；保留诊断细节不能以凭据为代价，保留下来的是键名、失败类别与摘要。被这次改动放宽的断言都是"散文保留" → "散文一并隐去"（收紧），没有删除用例、没有放宽任何上限。其它性质未变：仍是单一入口 `redactCredentialShapes()`、仍以 `REDACTION_TEXT_BOUND` 为界（超限写入 `withheldTextMarker` 而不是扫描）、任何规则抛错仍返回同一个标记、JSON 嵌入与多层转义行为不变（引号闭合这条子规则在第十五轮被整值规则取代，见“凭据赋值的值改为”一条）。回归用例：新增 `test/review-fix-redaction-auth-continuation.test.mjs`（四条实测探针、四层 `JSON.stringify` 续接、`Proxy-Authorization` / `X-Api-Key` / `token` / `api_key=`、以及“没有凭据键的普通句子不被脱敏”的反向用例；前四条对应的用例在还原 scheme 层的旧实现上均失败），并更新 `test/review-fix-redaction-scheme-key-anchored.test.mjs`、`test/review-fix-redaction-escape-unknown-scheme.test.mjs`、`test/review-fix-redaction-parameter-prefix.test.mjs` 中三处"散文保留"断言。仍未关闭的边界见 `RELEASE.md` 第 7 节末条。
- **结构化键值对不再绕开脱敏边界，档案与测量字段也改在落盘前过边界。** `redactCredentialShapes()` 只看一段文本自己的字节，所以键与值已经作为对象属性分开时（`{ access_token: "…" }`）**任何文本规则都匹配不到**：这类形状此前原样落盘（修复前实测：`{access_token:<secret>}` → `{"access_token":"<secret>"}`、`{apiKey:…}`、`{password:"hunter2"}`、`{body:{access_token:…}}`、`{items:[{api_key:…}]}` 全部保留明文）。现在 `compactValue()` 在遍历对象时先按**键名**判定：键名小写化并去掉非字母数字后，整名或其中任一个词命中既有的 `CREDENTIAL_KEY`（判定用的 `CREDENTIAL_KEY_NAME` 直接由同一个 `CREDENTIAL_KEY` 列表派生，**没有第二份手写拼写表**），该键的值就整体替换成 `[redacted]`——不看值的类型或形状（字符串、数字、布尔、对象、数组一致），在任意深度与对象数组内都生效；键名去掉非字母数字后为空（如 `"___"`）时同样按 fail-closed 处理。原有的 `raw|fullOutput|stdout|stderr|logs?|transcript` 丢弃、`depth >= 4 → "[compacted]"` 边界、`maxText` 截断与 `__proto__` own-property 语义均未改。**晋升锁不受影响**：`writeDurablePromotion()` 的 `lock.json` 仍用 `JSON.stringify` 直写、不经过 `compactValue`，所以 `token` 字段仍是真实 UUID（改为经过 `compactValue` 会让 `finally` 里的 `current.token === token` 永远不成立、锁无法释放；`test/review-fix-redaction-structural-keys.test.mjs` 用一次真实提交观察锁文件钉住这一点）。同时补上"从未到达任何脱敏函数"的字段：`propose()` 的 `why` / `target` / `impactScope` / `successMetrics`，`measure()` 的 `benefitEvidence` / `cleanupEvidence` / `performanceChange` / `errorChange` / `observationWindow`（`metrics` / `beforeMetrics` / `afterMetrics` 是**有界**遥测行，见下一条，不在此列），以及 `renderExperimentArchive()` 渲染的 proposal 与 `## Observations` / `## Latest measurement` 两个 JSON 块（重放与读取旧记录也要经过它）。这些字段以前只经过 `optionalText()`，脱敏只在文本规则命中时才发生，于是 `why: Authorization: Bearer aa <secret>`、`impactScope: ["api_key: <secret>"]`、`observations[].benefitEvidence` 都原样写进 `exp-*.md`。投影边界用 `EVIDENCE_PROJECTION`（规则不变、把 `maxText` / `maxItems` / `maxDepth` 的取值上限放开），因为档案自由文本与两个 JSON 文档块不是有界遥测行：**不含凭据、且每个字段都在 `REDACTION_TEXT_BOUND`（65,536 字符）以内的记录**，渲染与存储的字节与改动前完全一致（用例里钉住了完整 markdown 与 proposal 为空时的两种字节）。超过该长度的字段按既有规则换成 withheld 标记（`[redacted] [message withheld: N characters]`），所以“字节一致”不能读作“任意长度都一致”——那是脱敏上界本身的代价，不是本轮引入的。另外两处残余也一并收口：(a) 裸值的 "逗号 + 引号片段" 终点收紧为只有"逗号 + 引号片段 + 可选空白 + `:`"（即 JSON 键）才算终点，`Authorization: Bearer aa, "<secret>"` 从 `Authorization: [redacted], "<secret>"` 变为 `Authorization: [redacted]`，当时仍保留 `{"token":"k=v","x":"y"}` 与 `token: k=v,"x":"y"` 的第二个字段；(b) 新增 fail-closed 的未闭合引号分支：值以引号开头且没有闭合引号时（截断消息）整段到文本末尾都算值并脱敏，`password="unterminated <secret>` 当时从原样保留变为 `password="[redacted]"`，代价是这段文本自己的尾部标点被一并吞掉。**这两条都在第十五轮被同一条规则吸收**：不再有终点，所以 `{"token":"k=v","x":"y"}` / `token: k=v,"x":"y"` 现在是 `{"token":[redacted]` / `token: [redacted]`（第二个字段不再保留），未闭合引号也没有专用分支，同一输入是 `password=[redacted]`。分隔符类从 `[-_]?` 扩到 `[._-]?`，因此 `api.key` / `client.secret` / `access.token` / `db.password` 与下划线、连字符写法一致（`api.key: <secret>` 修复前原样保留）。**新增的过度脱敏（刻意、已用用例钉住）**：键名里含族内单词的长名也被判为凭据，例如 `{ maxTokens: 512 }` 的值变成 `[redacted]`（归一化抹掉了分隔符，`maxTokens` 与 `db_password` 无法在同一条规则下区分），保留一个指标还是保留一个凭据，本边界选择后者。**本轮未关闭的形态**：无标签高熵值仍不被识别（`provider rejected <23 位随机串>` 无键名、无厂商前缀、无 scheme，要识别它需要新增高熵检测家族，本轮没有加；`test/review-fix-redaction-structural-keys.test.mjs` 把它作为残余显式断言，而不是留白）。回归用例：新增 `test/review-fix-redaction-structural-keys.test.mjs`（12 项：结构键的 16 种形状与嵌套/数组/数值/数组值、普通证据不被脱敏、丢弃列表、fail-closed 键名、`maxTokens` 的过度脱敏、`exp-*.md` 的每个字段、不含凭据时的两种字节一致性、两处残余、点号拼写、`measure()` 端到端与事件桥、晋升锁 token，以及一条显式记录的残余；其中 10 项在还原到本轮改动前的工作树上失败），并给 `test/review-fix-redaction-scheme-key-anchored.test.mjs` 的"只有一份实现"断言补上 `CREDENTIAL_KEY` 唯一性与键名判定派生自它的三条断言。

- **测量行仍是有界遥测行：`measure()` 的 `metrics` / `beforeMetrics` / `afterMetrics` 回到行上限。** 上一轮把这三个字段一并接进 `EVIDENCE_PROJECTION`（放开 `maxText` / `maxItems` / `maxDepth`），但它们从来不是档案文档：改动前它们走的是 `compactValue()` 的默认上限（1,200 字符 / 8 项 / 深度 4）。后果是工具调用方能按任意倍数放大落盘的观测记录：同一份输入实测（第 2 轮工作树 → 本次修复后），200 项数组落盘 13,410 字节 → 546 字节（只剩前 8 项，24.6×），5,000 字符字符串 5,011 字节 → 1,225 字节（1,200 字符加标记，4.1×）。被放大的正是 journal、evidence sidecar、`exp-*.md` 与事件桥 payload 共用的那条观测值。现在这三个字段恢复为 `compactValue(input.metrics)` 的默认上限：**数组只保留前 8 项**（多出的直接丢弃，不写省略号），**字符串保留前 1,200 字符加 `…[truncated]`**，与上一轮之前的存储形状逐字节一致（1,200 字符以内的字段；超过 `REDACTION_TEXT_BOUND` 的字段按既有规则换成 withheld 标记，与这一条无关）。**脱敏不受影响**：键名判定（`token` / `api_key` / `password` 等，任意深度、任意值类型）就写在 `compactValue()` 的对象分支里，所以 `{ token: <secret> }`、`{ nested: { api_key: <secret> } }`、`{ rows: [{ password: <secret> }] }` 依然整体替换成 `[redacted]`；恢复上限只改长度，不改任何脱敏判定。其余 evidence 字段（`propose()` 的自由文本、`measure()` 的 `benefitEvidence` / `cleanupEvidence` / `performanceChange` / `errorChange` / `observationWindow`、`renderExperimentArchive()` 的 proposal 与两个 JSON 块）保持**各自改动前原有的无上限语义**：它们在同一位置本来就是原样落盘/整段渲染的，收紧会改变大输入下已存储的字节，因此本轮不动。回归用例：`test/review-fix-redaction-structural-keys.test.mjs` 第 6 节三项——有界性钉住精确形状（前 8 项、1,200 字符 + `…[truncated]`、1,770 字节）且断言数组尾部既不到达事件桥也不到达 `exp-*.md`，脱敏钉住三种嵌套形状仍为 `[redacted]`，第三项钉住同一份对象在遥测行路径上的既有上限（说明这三个字段本来就该有界）。两个方向都做了失效验证：把这三个字段改回 `EVIDENCE_PROJECTION` 时第一项失败，去掉键名判定时第二项失败。
- **回滚证据（`rollbackResult` / `cleanupProof` / `recoveryProof`）也拿到键名判定，三处 logger 不再插值原始错误文本。** 本轮修两个仍然存在的明文出口，都不改任何上限。(1) **`safeErrorEvidence()` 少了键名判定。** 结构化键名那一轮只改了 `compactValue()`：键与值已经是两个对象属性时任何文本规则都匹配不到；`lib/orchestrator.js` 的 `safeErrorEvidence()` 是**第二个**结构化遍历者，也是 `rollbackResult`、`cleanupProof`、`recoveryProof` 的唯一边界，而它只保留了自己的丢弃列表（`raw|fullOutput|stdout|stderr|logs?|transcript`）与 `ERROR_TEXT_KEY`，于是结构化凭据键原样穿过：修复前实测 `snapshotEvidenceFromRecord({ cleanupProof: { evidence: { access_token: <secret> } } })` → `{"evidence":{"access_token":"<secret>"}}`、`{ error: { password: "hunter2" } }` → 明文、`{ records: [{ token: <secret> }] }` → 明文、`{ a: { b: { apiKey: <secret> } } }` → 明文，而同一串以**文本**形式出现（`password=<secret>`）早已被脱敏。端到端同样可复现：`revert` 里 `stop()` 返回 `{ ok: false, access_token: <secret> }` 时，`failure.rollbackResult.stop` 带着明文进入 `exp-*.md`。现在 `safeErrorEvidence()` 的对象循环按**同一个判定顺序**处理每个键：丢弃列表 → 凭据键名 → `ERROR_TEXT_KEY` → 递归；命中键名时该键的值**整体**换成 `[redacted]`（字符串、数字、布尔、对象、数组一致，任意深度、对象数组内、`PROOF_EVIDENCE_BOUNDS` 覆盖到的第 5 层都生效，`credential` / `credentials` 这类容器也整体替换）。判定用的是**同一个** `isCredentialKeyName()`（由唯一的 `CREDENTIAL_KEY` 列表派生），**没有**第二份拼写表、没有新正则族、没有收窄 fail-closed 方向；上限保持原样：`safeErrorEvidence()` 自己的默认 `maxDepth 4 / maxItems 8`、证明路径的 `PROOF_EVIDENCE_BOUNDS { maxDepth: 8, maxItems: 512 }`、字符串分支的 `redactCredentialShapes(value).slice(0, ERROR_SUMMARY_MAX)` 一律未改，超过深度仍是既有的 `[compacted]`。(2) **三处 logger 插值原文。** `lib/registration.js` 的启动漂移检查失败与 `agent/error` 观察者失败、`lib/domain-storage.js` 的事件日志检查点未写入，原先都写 `` `${error?.message || error}` ``；日志本身就是一条边界，现在三处都改用既有的 `safeErrorDto(error, "<阶段>").errorSummary`（另附 `errorCategory` 与 `errorDigest`，保留"哪个阶段失败"与"两次失败是否相同"），没有新增辅助模块、没有循环 import（两个文件本来就从 `./orchestrator.js` 取边界）。回归用例：新增 `test/review-fix-plaintext-proof-keys-and-log-sites.test.mjs`（10 项，其中 7 项在只还原本轮改动的旧实现上失败）——证明路径的四条审计形状 × `cleanupProof`/`recoveryProof`、任意值类型与 `credential` 容器、`PROOF_EVIDENCE_BOUNDS` 第 5 层与超限 `[compacted]`、普通证据逐字节不变且 `ERROR_TEXT_KEY` 与丢弃列表行为不变、`revert` 端到端的 `failure.rollbackResult` + `exp-*.md` + evidence sidecar + 事件桥均无明文、不含凭据的回滚回执与完整证明投影后逐字段（含 JSON 字节）与本轮前一致；三个 logger 站点**全部**用行为路径驱动（漂移：让被 import 的 drift engine 模块在 import 时抛错；观察者：让 `observeAutonomous` 拒绝；检查点：在 `openDomainStorage` 的重放里对检查点文件注入 `renameSync` 失败），断言日志行仍带阶段名、带 `[redacted]` 与摘要、不含带标签的密钥。并给 `test/review-fix-redaction-scheme-key-anchored.test.mjs` 的"只有一份实现"断言补两条：`isCredentialKeyName()` 只有一个定义，且结构化边界恰好是 `compactValue()` 与 `safeErrorEvidence()` 两处（`if (isCredentialKeyName(key)) {` 出现 2 次）。**本轮未关闭、如实记录的两处剩余出口**：(a) `lib/dockyard-domain/observation.js` 的 `SENSITIVE_KEY_PARTS` 不含 `authorization` / `cookie` / `session*`，但它在仓库内唯一的调用方是 `lib/domain-storage.js` 的 `projectObservation()`，后者返回固定形状且没有 `evidence` 字段，因此生产路径不可达——这是导出领域 API 的残余，不在本轮修；(b) `lib/diagnostics.js` 在行不可解析时会把 `String(parsed.error.message)` 的前约 10 个字符写进诊断输出，同样保留。此外 `propose.why` 与档案 `observations` 的既有无上限语义本轮**没有**收紧（不是本轮目标，改动会改变大输入下的已存字节）。
- **容器值分支的标记守卫被删除（它自己就是一条泄漏路径），且数组代理不再让 `safeErrorEvidence()` 抛错。** 两处外科手术式修复，不改任何上限、键表、正则族或持久化格式。(1) `lib/orchestrator.js` 的 `CONTAINER_VALUE` 原来是 `[\[{](?!\[redacted\])[\s\S]*`：守卫写在开括号**之后**，测到的是开括号后面的文本而不是值，因此唯一会让它失败的输入恰好是“值自身以 `[redacted]` 开头”那种；一旦失败就由更短的备选分支接管，值在第一个 `]` 处结束。修复前实测（`safeErrorDto(new Error(msg), "probe").errorSummary`）：`credentials=[[redacted],"<secret>"]` → `credentials=[redacted]],"<secret>"]`、`password=[[redacted],"<secret>"]` → `password=[redacted]],"<secret>"]`、`payload={"credentials":[[redacted],"<secret>"]}` → `payload={"credentials":[redacted]],"<secret>"]}`；经完整 propose → trial → measure → archive → promote 路径可复现，明文出现在 evidence sidecar 与晋升 journal 里（该端到端复现来自独立复核，本轮自己只重跑了 `safeErrorDto` 与证据投影两层）。修复是**删除**守卫而不是移动它：它想换取的“第二次投影稳定”从来不成立（重新脱敏本身就是幂等的，`password=[redacted]` 一次、两次后都是 `password=[redacted]`），而把它移到开括号前、只在剩余文本恰好是 `[redacted]` 时跳过，会让 `password=[redacted]` 落到裸值分支（在结构终点 `]` 处停下）并输出 `password=[redacted]]`，反而破坏幂等。容器的既定代价在该轮**未变**：`{"password":{"a":1},"retry":3}` 与 `{"password":[redacted],"retry":3}` 仍渲染为 `{"password":[redacted]`；当时引号标量值还保留 JSON 邻居（`{"password":"x","retry":3}` 不变），第十五轮起这一点不再成立，见下一条。(2) `safeErrorEvidence()` 的数组分支只把 `slice()` 包进了守卫，随后的 `items.map(...)` 在守卫外：一个 `slice` 被覆盖为返回非数组（例如 `{}`）的数组 Proxy 因此抛出 `TypeError: items.map is not a function`，越过一条“non-throwing”声明。现在 `Array.isArray(items)`、`items.length` 与每个下标读取都在守卫内，失败时只把**该节点**降级为既有的 `[compacted]`，单个不可读元素也单独降级，同层可读元素与记录的其他字段照常保留（`{ status: 'failed', errors: <proxy>, stopOk: true }` → `{ status: 'failed', errors: '[compacted]', stopOk: true }`）。回归用例：新增 `test/review-fix-redaction-round6-container-marker-and-array-proxy.test.mjs`（6 项：标记容器在顶层与嵌在 JSON payload 里的两种形态、一次/两次投影的逐字不动点、容器代价与引号标量的非回归、数组 Proxy 的三种失效形态与同层字段保留），其中 5 项在只还原本轮两处改动的旧实现上失败。`RELEASE.md` 第 6 节第 21 / 29 条与第 7 节同步改写：容器分支现在描述为“认领到文本末尾且无标记例外”加既定代价，`orphanLockEntry()` 的说明补上“连 `.orphan` 改名也失败时副本留在 `<lock>.<uuid>.released` 私有名上”这一层。

- **凭据赋值的值改为“文本剩余全部内容”（收敛简化，不是又一层补丁）。** `lib/orchestrator.js` 的 `CREDENTIAL_ASSIGNMENT` 一旦命中（`CREDENTIAL_KEY` 里的键 + `:`/`=` + 可选逻辑空白），值就是**到文本末尾的全部内容**：没有结构终点、没有引号配对、没有括号配平、没有首字符限制；替换结果是“赋值前缀 + `[redacted]`”，值的字节一个都不保留。原因是连续三轮对抗性复核各自找到了“值提前结束”的**另一种**形态——先 scheme 文法边界、再容器/引号/分号、再标记形态——而它们来自同一个概念：“给值找一个结构终点，好让兄弟字段留下来”。本轮删除这个概念本身，并一并删除只为它存在的 `QUOTED_RUN` / `STRUCTURAL_VALUE_END` / `VALUE_TAIL` / `BARE_VALUE` / `DOUBLE_QUOTED_VALUE` / `SINGLE_QUOTED_VALUE` / `UNTERMINATED_QUOTED_VALUE` / `CONTAINER_VALUE` 与重发开引号的捕获组：值规则现在只剩 `${CREDENTIAL_ASSIGNMENT}[\s\S]*`、替换为 `$1[redacted]`，模式表面比修复前**更小**。修复前实测（`safeErrorDto(new Error(msg), "p").errorSummary`）：`password=x]Q7v9ThirdPassSecret3` → `password=[redacted]]Q7v9ThirdPassSecret3`、`password=x}"Q7v9ThirdPassSecret3"` → `password=[redacted]}"Q7v9ThirdPassSecret3"`、`password=x];"Q7v9ThirdPassSecret3"` → `password=[redacted]];"Q7v9ThirdPassSecret3"`；修复后三者都是 `password=[redacted]`。**接受的代价（已用测试钉住，不读作无损）**：`{"password":"x","retry":3}` 渲染为 `{"password":[redacted]`——凭据键之后的闭合引号、逗号与全部兄弟字段一起消失，该片段单独不是合法 JSON（作为嵌入字符串仍安全）；凭据赋值之后任何后续行上的文本也一并消失。这是刻意用诊断细节换一个无法截断的边界；保留下来的是键名、失败类别与摘要。`REDACTION_TEXT_BOUND`（65,536）与超限 withheld 行为、non-throwing 入口、URL userinfo / 厂商前缀 / AWS key id / 独立 `Bearer` 四族、以及按键名的 `isCredentialKeyName()` 结构化判定全部未改；幂等性由测试显式断言（`password=[redacted]` 与 `{"password":[redacted]` 一次、两次投影后逐字不变）。回归用例：新增 `test/review-fix-redaction-round7-whole-remainder-value.test.mjs`（7 项：本轮四条探针、结构终点字符在其后与在首字节两组形态、容器与标记形态、1–4 层 JSON 转义、代价与不动点、以及“规则只剩一条且旧常量已删除”的源码断言；这 7 项在只还原本轮改动的工作树上全部失败），并把 `test/review-fix-redaction-{escape-unknown-scheme,quoted-value-closing,round5-value-and-key-boundaries,round6-container-marker-and-array-proxy,scheme-key-anchored,structural-keys}.test.mjs` 里所有“凭据赋值之后保留兄弟字段/闭合引号/结构终点”的断言逐条改成 fail-closed 期望（11 项用例更新，均为收紧；没有删除、跳过或放宽任何断言）。
### 恢复与晋升状态机

- **`<dataRoot>/promotion/` 目录存在但没有 `journal.json` 时拒绝，而不是当成"无事务"。** 新增 `promotionStateKnown()` 作为唯一的目录存在性规则（阶段性判定仍在 `classifyPromotionJournal` 里），`recoverInterruptedPromotion()` 与 `readCanaryJournal()` 共用它：目录不存在才是没有事务，目录存在而 journal 缺失则抛出携带现场路径的错误并保留目录。`writeDurablePromotionUnlocked()` 同步取消原来的"准备阶段递归删除状态目录"，改为发现目录仍在就直接报错。原因是旧行为会把一个未知现场当作空白状态清掉。回归用例见 `test/orchestrator-integrity-orphan-promotion-state.test.mjs`。
- **canary 不再从 durable 证据重建状态机。** 没有活的 journal 时 `evolution_canary_observe` 直接拒绝（不再物化一条 in-memory 记录、也不再合出一个 in-memory journal），已 stable 提交的晋升因此不能被重新打开为 `canary-observing`；晋升所有者只从 durable 状态读取（journal → evidence sidecar → 本 session 的记录），调用方的 agent id 不再是 fallback；journal 属于别的 experiment 时直接拒绝。原因是旧的 fallback 让任何会话都能接管一个 journal 已清理的晋升。回归用例见 `test/orchestrator-integrity-canary-owner.test.mjs`。
- **stable-committed 恢复在删 journal 前把 canary 屏障落到 sidecar 与 archive。** 新增 `persistCommittedCanaryEvidence()` 与 `mergeCanaryEvidence()`（按 `barrierId` 取并集、`startupVerified` 只升不降），在清理状态目录之前写入证据快照与 `exp-*.md`；写失败就抛错并保留 journal。原因是 `committed-pending-cleanup` 的 journal 是那批屏障最后的 durable 副本，旧实现直接删目录会连同证据一起丢掉。回归用例见 `test/orchestrator-durability-stable-commit-evidence.test.mjs`。
- **`Include.refresh()` 等被移除 entry 的异步 dispose。** 加载器的 `EntryGroup.remove()` 调 `entry.fiber?.dispose()` 后立刻删 store 槽位，`EntryTree.await()` 已经看不到那个 entry；现在 refresh 先用 `tree.root.data` 记下活动行与其 fiber，刷新后对不再是同一 fiber 的 entry 逐个 `await fiber.await()`。确认不了（没有可 await 的 fiber，或 dispose 抛错）时 refresh 抛错，回滚因此保留 journal 并报 `rollback-failed`，而不是在 dispose 结果未知时声明完成。回归用例见 `test/orchestrator-durability-refresh-dispose.test.mjs`。
- **terminal evidence 写入不再卡住清理。** 新增 `archiveTerminal()` 与 `emitEventSafely()`：归档或事件写入失败只记一条 warning（`record.archiveWarning` / `record.eventBridgeWarning` 加 logger），清理放在 `finally` 里执行。Trial 的 `define` / `run` 失败、`revert`、晋升门禁拒绝、Package inspection 失败、运行时未恢复、晋升写入失败六条路径统一按这个形状改写；其中 `runtime-not-recovered` 仍**故意**保留目标锁（不变量 3）。原因是一次证据写失败不应该让目标锁与实验记录永久留在内存里。回归用例见 `test/orchestrator-durability-trial-failure-cleanup.test.mjs`。
- **晋升提交对每个计划目标都做 CAS。** `writeDurablePromotionUnlocked()` 改为在写之前逐个比较 `records` 里每个 `file` 目标与 prepare 时记下的 `beforeDigest`（旧实现只比较 composition），因此 `EVOLUTION.md` 或 archive 被外部改动也会被拒绝而不是覆盖。回归用例见 `test/orchestrator-durability-promotion-transaction.test.mjs`。
- **归档与重放保留 canary 证据。** `renderExperimentArchive()` 在存在屏障时写出 `## Canary` 段，`replayExperimentEvidence()` 接受调用方传入的额外 durable 来源（`sources`）并透传 `canary`。原因同上：屏障的证据不能只活在将被删除的 journal 里。

### 并发与原子性

- **晋升事务的写入是 durable 的。** `writeAtomic(file, content, { durable })`：durable 路径先 `fsync` 临时文件再 `rename`，随后 `fsync` 所在目录，目标目录是本次新建时再 `fsync` 它的父目录；`writeJournal()`、晋升写入的三个目标、晋升的 `package.json` 与生成的模块、以及 `persistEvidenceSnapshot()` 都走这条路径。只有晋升事务与它不能丢的证据 opt-in，普通实验档案写入的 fsync 次数仍然是 0。原因是崩溃后恢复能依赖 journal 的前提是 journal 与它记录的目标先落到盘上。回归用例见 `test/orchestrator-durability-promotion-transaction.test.mjs` 的 `P2-8` 两项。
- **领域锁的回收与释放都按身份校验。** `lib/domain-storage.js` 把"判定锁过期"与"删除锁"拆开：先 `rename` 到私有名，再用 `dev`/`ino` 与内容复核它确实是刚才判定的那一份，不一致就放回原位并返回 `lock-replaced`，只有一致才删除。获取与释放都记下自己的 `{ identity, raw }`，`close()` 因此不会删掉另一个 owner 的锁。残余竞态已记入 `RELEASE.md` 第 6 节第 21 条。回归用例见 `test/storage-transaction-init-lock.test.mjs`。
- **初始化失败不再把锁留给自己。** `ctx.storageDomain.open()`、`root`/`staging` 目录创建与 `replay()` 全部收进同一个 try：失败时关闭已打开的 storageDomain 并且只释放本次写入的锁，同一进程可以立刻重试（旧实现把 `mkdir` 放在 try 外面，失败一次就让后续重试撞到自己的 pid）。回归用例同上。
- **applied ledger 在恢复之后才读。** `mutate()` 改为在 `installPending()`（它会安装已提交 pending 记录的 ledger）之后读取当前 ledger，并把调用方传入的集合合并到恢复出来的集合之上。原因是旧实现用恢复前的快照写 pending，会把刚恢复的 marker 又从记录里抹掉，下一次重放就会重复应用已经应用过的事件。回归用例见 `test/storage-transaction-applied-ledger.test.mjs`。
- **`installArchiveFiles()` 先整体校验再安装。** 现在先把变更集里每个文件都验完（合法相对路径、中间目录逐级不是符号链接、是普通文件、字节数与 sha256 与提交时一致），全部通过之后才开始写；中途任一项不符则一个 live 字节都不动。新增 `archiveDirectories()` 逐级检查并在 `create` 时逐级创建，避免 `mkdir -p`/`rename` 跟随中途出现的符号链接走出数据根；符号链接被拒绝时错误带上 `E_DOMAIN_ARCHIVE_SYMLINK`。原因是旧实现是边校验边安装，失败会留下一个"已发布一半"的树。回归用例见 `test/storage-transaction-archive-install.test.mjs`。
- **canary 观察串行化。** `observeCanary()` 用 revert/promote 同一套 in-process claim 按 experiment id 串行化，第二个并发调用收到 `experiment <id> is busy with canary`。原因是 journal 是读-改-写文件，两个并发观察都会读到同一批屏障，后写者会静默丢掉先写者的 barrier。回归用例见 `test/orchestrator-durability-stable-commit-evidence.test.mjs` 的并发/顺序两项。
- **冷档案写入失败不再让热副本与档案分叉。** `EvolutionMemory` 新增 `archiveStale`：归档写失败时把该 key 标为"档案里的副本已陈旧"，从 `archiveKnown` 里移除，下一次驱逐或重新归档必须写它；同时记一条 `deferred-write` 故障。hot 命中且档案也持有该 key 时不再原地改写档案，改为标陈旧，由驱逐时的那次追加落盘。冷-only 知识行的更新（`replaceExisting`）失败时整个 mutation 抛 `E_ARCHIVE_WRITE_FAILED`，因为那一次追加**就是**更新本身，忽略失败等于把调用方拿到的合并结果丢掉。回归用例见 `test/memory-integrity-cold-archive.test.mjs` 的 `P2-5`、`P3-4` 与写入失败项。
- **`load()` 不再向 live 冷档案追加。** 新增 `deferLoadArchiveWrites`，`lib/domain-storage.js` 的 live 视图加载时打开它：超限记录先留在本实例的热投影里，由下一次 mutation 自己的 staged 事务归档。原因是旧实现的 load 期驱逐会在任何 staged 事务之外直接追加 live 档案文件，崩在那里就会留下没人能修的残片。回归用例见 `test/storage-transaction-load-archive-writes.test.mjs` 与 `test/memory-integrity-cold-archive.test.mjs` 的对应用例。

### 输入与边界

- **`satisfiesRange()` 按 semver 比较并实现 comparator 集合的 prerelease 资格规则。** `lib/diagnostics.js` 的版本解析与比较重写（数字标识符按值、数字低于字母数字、字母数字按 ASCII、更长标识符集更大、无 prerelease 高于带 prerelease、拒绝前导零）；prerelease 版本只有在同一 `major.minor.patch` 被该集合内某个带 prerelease 的比较符点名时才满足该集合。改动前后对当前已声明范围与已验收宿主的判定完全一致（旧边界与结论见 `RELEASE.md` 第 6 节第 15 条）。回归用例见 `test/release-integrity-version-range.test.mjs`。
- **领域 manifest 的版本要求也按真实 semver 处理。** `lib/dockyard-domain/manifest-contract.js` 的 `satisfiesVersionRequirement()` 改为解析全部组件与 prerelease，`^`/`~` 用真实上界（`^0.2.3` 的上界从 `1.0.0` 变成 `0.3.0`，单段 `~1` 的上界从 `1.1.0` 变成 `2.0.0`），`*` 单独处理，非法范围不再静默当成匹配；依赖匹配改成先把 `provides`/`capabilities` 与组件 id 归一成一个名字集合，再用依赖的 `id`/`capability` 精确比较（旧实现对数组是精确匹配，但对写成单个字符串的 `provides` 会退化成子串匹配——`provides: "toolbox"` 满足了依赖 `tool`，而且两边都不 trim）。回归用例见 `test/domain-input-manifest-version.test.mjs`。
- **指标投影不再把 `"false"` 读成 true。** `lib/dockyard-domain/metric-projection.js` 新增 `booleanish()`：真正的布尔值、有限数字（0 为 false）与一组已知拼写（`true`/`1`/`yes`/`on`/`ok`/`success`/`passed` 与它们的反面）分别读取，认不出来就退回 `status` 判定而不是 `Boolean(text)`；component 的 `regressionPassed` 也走同一解析。原因是旧实现对非布尔值直接 `Boolean()`，字符串 `"false"` 因此是 true，指标和回归标记同时被读反。回归用例见 `test/domain-input-metric-boolean.test.mjs`。
- **知识累积器不再写出 `null`。** `lib/dockyard-domain/knowledge.js` 的 count/sum/fitness 累积改为饱和（`±Infinity` 饱和到 `MAX_SAFE_INTEGER`，`NaN` 读作 0，合并时修复存量非有限值），`delta` 也走同一饱和；事件 id 窗口从 64 改为 256，并把被挤出的条数记在 `eventIdsDropped` 上。原因是 JSON 会把非有限数字写成 `null`，而旧实现直接在存量值上相加：计数一旦溢出就永久变成“没有计数”（下次从 `Number(null) || 0` 重新开始），`eventIds` 窗口静默丢弃后记录又看起来仍然完整。回归用例见 `test/domain-input-knowledge-accumulator.test.mjs`。
- **长身份维度不再相互碰撞。** 身份维度超过 240 个 UTF-16 单元时，旧实现只保留前缀（`slice` 按 UTF-16 单元切，还可能切开代理对），于是前 239 个单元相同的两个事实共享一个身份。现在 `boundedIdentityText()` 按 code point 保留前缀并附上完整文本的 16 位摘要。归一化后 **UTF-16 长度** ≤ 240 的维度值逐字节不变（旧 key 不变）；UTF-16 长度 > 240 的维度值会改变：code point 数 ≤ 240 时整段保留，> 240 时截断到 240 code point 并附 16 位摘要——两类都是一次性的、可解释的漂移（见 `RELEASE.md` 第 6 节第 24 条）。回归用例见 `test/domain-input-knowledge-truncation.test.mjs`。
- **守卫覆盖更多目标无歧义的直接写入。** `lib/guard.js` 新增：`cp`/`mv`/`install`/`ln` 的 `-t`/`--target-directory`、`dd` 的 `of=`、`sh`/`bash -c` 与 `xargs` 的内层命令（递归解析，最多 4 层，到上限后退回"内层同时出现写动词与受保护字样"的保守判定）、`node`/`deno`/`bun` 的 `-e`/`--eval`/`-p` 内联代码、`git -C`/`--git-dir`/`--work-tree`；子 shell 的分组括号不再当成命令词或操作数，`Deno` 写入家族的 `Sync` 变体不再因前缀匹配漏判。判定依据仍然只是"真正会被写到哪"。它仍然不是沙箱，未覆盖的形态与理由见 `RELEASE.md` 第 6 节第 3 条。回归用例见 `test/guard-coverage-trust-root-direct-writes.test.mjs`。
- **冷档案的不可解析字节变得可观测。** `#readArchiveSync()` 不再静默跳过解析失败的行：活动文件未终止的最后一行记为 `torn-tail`，其余记为 `invalid-line`，读不出的文件记为 `unreadable`；新增公开的 `archiveIntegrity()` 返回按集合分类的故障，`verifyConsistency()` 把 `invalid-line`/`unreadable` 判为 `valid:false`（reason `archive_bytes_unreadable`），因此 `reconcile()` 在这种档案上会拒绝执行。活动文件不以换行结尾时，下一次追加先把残片**逐字节**追加进 `state.json.<collection>quarantine-archive.jsonl` 再原子重写活动文件（append-only、插件不自动删除）。回归用例见 `test/memory-integrity-cold-archive.test.mjs` 的 `P1-1` 与 `P3-2`。

### 发布与供应链

- **`readTarEntries()` 对非普通文件条目 fail-closed。** 旧实现跳过任何非普通文件的 tar 条目，而 `contentDigestOf` 只算它见过的文件，因此"字节不同但 `contentSha256` 相同"是可能的。现在硬链接、符号链接、目录、字符/块设备、FIFO、GNU sparse、pax 扩展头与 GNU 长名全部直接报错并带上类型名。已实测当前 `release/` 下 11 个产物共 555 个条目全部是普通文件条目，因此既有摘要全部不变；这也意味着未来某个 npm 版本写出目录/pax 头时打包校验会直接失败，需要拿真实产物依据扩展白名单。回归用例见 `test/release-integrity-tar-entry-types.test.mjs`。
- **provenance 只认真正的 release tag。** `scripts/release/verify-provenance.mjs` 改用 `git rev-parse --verify --quiet refs/tags/<tag>^{commit}`，不再用裸 `<tag>`（后者会把同名分支或其它 ref 当成发布 tag），失败信息也改成 `does not resolve to refs/tags/<tag>`。回归用例见 `test/release-integrity-release-workflow.test.mjs`。
- **发布 workflow 不再把外部输入拼进 shell 脚本。** `.github/workflows/release.yml` 的 tag 改为先做 `vMAJOR.MINOR.PATCH[-prerelease]` 正则校验，再通过 `env:`（`RELEASE_TAG` / `REQUESTED_TAG` / `DEFAULT_BRANCH`）传给后续步骤；`gh release create` 加上 `--verify-tag`，避免 `gh` 在 tag 不存在时从默认分支偷偷建一个。原因是 `${{ github.event.inputs.* }}` 与 `github.ref_name` 都是调用方可控文本，直接拼进 `run:` 就是命令注入面。回归用例见 `test/release-integrity-release-workflow.test.mjs` 与 `test/workflows.test.mjs`。
- **`write-all` 的 workflow 守卫变得真的能失败。** `test/workflows.test.mjs` 原来在已序列化的 YAML 文本里找 `permissions: write-all`，但序列化形式永远是 `"permissions":"write-all"`，所以这条断言从未可能失败。现在改为解析后的文档上直接比较 `workflow.permissions` 与每个 job 的 `permissions`，并新增一条"该守卫确实会拒绝"的自我验证用例。

### 性能

- **冷档案读取按文件身份缓存。** `#readArchiveSync()` 先对每个档案文件做一次 `stat`，用 `dev + ino + size + mtimeNs` 拼出文件身份，命中就复用上一次的解析结果；自己追加的行只在"active 文件是读取顺序里最后一个、且身份正好增长本次追加的字节数"时并入缓存，其它情况一律丢弃重扫。没有它，一条带知识身份的 mutation 会整份读取冷档案两次（knowledge 与来源集合），累计成本随档案增长呈二次。实测（`docs/performance/archive-read-cost.md`，交替 A/B 各 6 样本）：每 16 次追加的读取字节下降 19.9–20.0×（1.41 / 7.08 / 28.38 MiB 三档），单条 mutation 壁钟 0.59 / 0.55 / 0.51×；进程内第一次读不获益（0.96–1.01×）。代价约 0.7 MiB heap / MiB 冷档案（48 MB 上限附近约 34 MiB），`compact()` 后丢弃重建；身份依赖纳秒 mtime，与 `archive-stage.js` 和 scan memo 同一假设，秒级 mtime 文件系统上同尺寸原地重写可能读不到（见 `RELEASE.md` 第 6 节第 20 条）。回归用例见 `test/memory-perf-archive-read-cache.test.mjs`。
- **明确没做的性能改动。** sealed 段不在 `load()` 重算 sha256（全量重算占 `load()` 的 26% / 45% / 57%，见 `RELEASE.md` 第 6 节第 19 条）；`#sourceMatches` 对每条冷来源行重算兜底 key 的 O(冷档案) 成本未动（40 000 行规模约 76 ms/次 mutation，是剩余成本的主项）。两者都只记录为边界，收益/等价性没有可分离的证据前不改语义。

### 独立审核追加修复（第二至第七轮）

上面各项落地后，另做了七轮独立对抗性审核。审核在**本轮的改动本身**里又找出并已修复以下缺陷（每条都先有失败复现、后有回归用例）：

- **身份归一化丢掉了 `trim()`。** `boundedIdentityText()` 直接返回原文，而它取代的 `boundedText()` 会先 `trim()`；于是短记录里前导/尾随空白的身份也被改变（实测语料里 9 条记录漂移）。修正为先 `trim()` 再按 code point 界定，长度不超过 UTF-16 长度上限的维度重新逐字节等于冻结产物。
- **完整 JSON 缺尾换行被当成残片隔离。** 活动档案最后一行若是完整可解析的记录、只是少了结尾换行（外部写入造成），旧逻辑会把它整行搬进隔离文件并从活动档案删除，记录因此从 `history()` 消失（字节未丢）。现在先判断该行是否可解析：可解析就只补一个分隔字节，不可解析才隔离。
- **doctor 对「有 `promotion/` 目录但没有 `journal.json`」报 `degraded`，而运行时会拒绝启动。** 两处判定不一致会把「插件起不来」报成「插件仍在工作」。doctor 改为 `blocked` + `state-unknown`，并新增断言「doctor 既不移动也不删除无法分类的现场」。
- **`Fiber.await()` 未纳入接口审计。** 它在 `verify()` 里早已使用，本轮又扩到回滚的 `refresh()`，但 `lib/cordis-compat.js` 的 `SURFACES` 没有探测它，doctor 因此无法报出宿主丢了这个方法。新增一条 `required: false` 的探测（缺失进 `advisoryUnavailable`，不会把健康报告变 degraded）。
- **归档读取缓存的追加快路径会掩盖同长度外部改写。** 旧实现只比对 inode 与「增长字节数正好等于追加字节数」，且是在**追加之后**才取身份，于是同长度原地改写的文件被当成「缓存 + 追加行」接受，随后 `compact()` 把陈旧值写回磁盘。现在在 `appendFile` **之前**取身份，与缓存身份逐字段全等（含 `mtimeNs`）才允许并入，任一不等即丢弃缓存。
- **领域锁的「放回」会覆盖期间的第三方锁。** 复核失败后原来用 `renameSync(moved, lock)` 放回，而 POSIX `rename` 会静默覆盖已存在的目标；隔离窗口里第三方新建的锁因此被摧毁。改为 `linkSync`（`EEXIST` 即被占用）+ 成功才 `unlink`，不支持硬链接的文件系统回退 `copyFileSync(..., COPYFILE_EXCL)`；目标被占用时把私有副本留成 `${lock}.<uuid>.orphan` 并返回失败。
- **pending 恢复后调用方账本可以覆盖已提交的不同 MAC。** `replay()` 在安装 pending **之前**查账本，安装后 `{ ...recovered, ...applied }` 又让调用方的 MAC 覆盖刚恢复的；这绕过了既有的 `E_DOMAIN_EVENT_ID_CONFLICT`。新增 `mergeEventLedger()`，同 id 不同 MAC 即抛该错误且不发布 pending。
- **锁 fence 之后失锁仍能写入有效 pending。** 原来的 fence 是「写前检查」，检查与整文档无条件替换之间若锁被夺走，失败方仍会用自己的 aggregate 覆盖对方**已提交**的文档。新增持久 commit token（`<dataRoot>/domain-commit.token`）与发布前的文档级 CAS（`applied` 逐键、aggregate 确定性摘要），冲突时不写 pending、不写本端 aggregate。介质本身没有 CAS，残余窗口见 `RELEASE.md` 第 6 节第 27 条。
- **CAS 拒绝覆盖之后，失败归档又把刚保留的外部编辑覆盖掉。** 三目标 CAS 正确拒绝并把 journal 留在 `rollback-failed`，但 `promote()` 的 catch 随后经 `archiveTerminal()` 重写了同一个 `exp-*.md`。现在冲突路径**完全不写**该档案，失败证据写到同目录的 `<experimentId>.failure.json`（含脱敏后的失败摘要与 digest）。
- **`safeErrorDto` 的字符串转换仍可抛异常。** `safeString()` 在进入脱敏边界之前就被调用，因此恶意 `toString` / 抛错的 getter 会让 DTO 构造抛错；`revert()` 的 `disposeTrial()` 又在该分支的 `try/finally` 之外，异常使 `undefine()` 未执行、操作占用与目标锁一起遗留。现在属性读取与字符串转换都在保护内（只读 `message` 与 `code`），不可读即返回**同键集**的降级 DTO（`errorDigest: "sha256:unavailable"`，不含原文），`phase` 非字符串回落；`disposeTrial()` 的两个 disposer 与 `revert()` / `promote()` 的清理都进受保护区域，`promotion-cleanup` 仍**故意**保留目标锁。
- **commit token 消耗了 `crypto.randomUUID()`。** 差分测试用确定性 UUID 序列比较两棵树，token 每提交多取 4 个 UUID 会让记录 id 整体错位。改用独立的 `randomBytes(16)` 熵源；token 语义不变（不透明、只做相等比较、0600、原子 rename、不 fsync）。
- **一个自造的脆弱测试已被删除。** 曾加过一条「源码级顺序不变量」，用正则匹配 `try`/`finally` 文本；实测把 DTO 挪到 `try` 之外它仍通过。已删除并改为 10 个**行为级**异常注入用例（覆盖 `trial()` / `revert()` / `promote()` 的转换抛错与清理自身抛错），其中 6 个在未修复实现上会失败。
- **性能复现脚本一度与实现脱节。** 改熵源后 `docs/performance/domain-write-path-commit-token.mjs` 的 stub 不再匹配，导致「当前开销」失去可复现证据。脚本已更新并保留「stub 不匹配即退出」的自检，另加「token-on 侧必须是仓库 `lib/domain-storage.js` 的逐字节副本」断言；重测两次有效运行后**撤回**了此前「两侧区间不重叠」的说法（其中一轮出现一对负值），只保留「约 +0.9 ms/提交、约 1%」的量级。
- **脱敏边界经五轮枚举逐步收敛。** 依次被击穿的形态：JSON / 带引号赋值、scheme 被赋值规则吃掉（`X-Auth-Token: Bearer …`）、`Digest` 参数列表、未知 vendor scheme 的参数前缀、`JSON.stringify` 之后的转义空白与多层转义引号，以及第五轮（最后一轮）的三处：容器值在第一个内层 `}`/`]` 处截断、裸值首字符类拒绝 `,;"'{}[]\`、已闭合的引号值在闭合处结束。现在改为「命中凭据键即整值脱敏（第十五轮起，值就是文本剩余的全部内容）+ 有界失败关闭」：超过 64 KiB 的单字段不再进正则族，直接换成不含原文的 withheld 标记；任何异常降级为同一标记，绝不回退原文或截断原文。五个阶段合计枚举规模从数千扩到 17.6 万组，最终残余见下。
- **值规则自身的三个边界缺陷（容器截断、裸值首字符、闭合引号后续接）与结构化键名的前缀容忍。** 第五轮（最后一轮）对抗性审核确认并复现了四个仍然泄漏的形态，它们都在“命中凭据键”本应整值脱敏的前提下发生：
  - `credentials={"a":{},"value":"<secret>"}` → `credentials=[redacted],"value":"<secret>"`：容器分支 `[\[{][^\]}]{0,512}[\]}]` 停在**第一个内层** `}`，看不见嵌套。现在值以 `{`/`[` 开头就认领到文本末尾（`CONTAINER_VALUE`），**不做括号配平**——配平会把值规则变成 JSON 解析器，还要它决定外层文档从哪里接回来，正是这条规则存在的理由。**代价（已用测试钉死，逐字记录）**：`{"password":{"a":1},"retry":3}` 渲染为 `{"password":[redacted]`，连 `,"retry":3}` 和外层闭合括号一起丢掉。**这一条描述的 `CONTAINER_VALUE` 分支与“引号标量值仍保留兄弟字段”的结论都已被后续收敛取代**：现在命中凭据键后整个剩余文本一律丢弃，`{"password":"x","retry":3}` 同样渲染为 `{"password":[redacted]`，八个别名常量（含 `CONTAINER_VALUE`）已删除，见本节末的整值规则条目。
  - `password=;<secret>` → 原样保留（**完全不匹配**）：`BARE_VALUE` 的首字符类排除了 `,;"'{}[]\`，所以值以 `;` 开头时整条规则没有落点。当时改成裸值接受任何不是结构终点的首字符，结构终点（`"`/`'`/`}`/`]`，或“逗号 + 引号片段 + `:`”即 JSON 字段分隔符）不变；第十五轮删除了结构终点这个概念，同一输入 `password=;<secret>` 现在是 `password=[redacted]`。
  - `Authorization: "Bearer aa" <secret>` → `Authorization: "[redacted]" <secret>`：引号分支匹配到闭合引号就结束，其后的材料没人认领。当时改成三段（裸值/双引号/单引号）共用同一个 `VALUE_TAIL`，闭合引号之后继续吞到结构终点；第十五轮把这三个分支连同 `VALUE_TAIL` 一起删除，值认领到文本末尾，因此不存在“结束方式”这回事了。
  - `{db_api_key: …}`、`{service_access_key: …}`、`{X-Goog-Api-Key: …}`、`{vendor_private_key: …}` → 修复前原样落盘：`db_api_key` 归一化成 `dbapikey`，既不是整名也不是整词，于是文本侧能命中（`api[-_]?key` 出现在 `db_api_key` 内部）而结构侧命中不了——结构化谓词比文本谓词弱。现在由同一个 `CREDENTIAL_KEY` 派生的 `CREDENTIAL_KEY_SUFFIX` 允许归一化键名以族内拼写**结尾**（前缀任意），四处形状与文本侧一致地为 `[redacted]`；`note`、`value`、`reason`、`status`、`latency`、`errors`、`successRate`、`tokenizer` 仍原样保留（`tokenizer` 不以 `token` 结尾）。代价是前缀容忍带来的更多误伤：任何以 `…token` / `…secret` / `…apikey` / `…privatekey` 等结尾的普通键名也会整值丢失。
  - **另两个从未过边界的测量字段与两条绕过固定渲染器的写路径。** `measure()` 的 `sideEffects` / `orphanResources` 只经过 `stringList()` 校验，所以 `sideEffects: ["password=<secret>"]` 原样进入 `exp-*.md`、evidence sidecar、晋升 journal 与事件桥，`orphanResources` 还进入回滚路径；现在两者逐元素过 `compactValue()`（行上限 1,200 字符，与 `metrics` 一致），不含凭据的列表逐字节不变。`EvolutionEventBridge.project()` 的显式 `payload.measurement` 与 `archive()` / `writeDurablePromotionUnlocked()` 两个自建 Markdown 的渲染器也不再假设捕获侧已经投影：桥边界对 `payload.measurement` 投影，两个渲染器对它们插值的 proposal 文本、observations 与 latest measurement 投影（`archive()` 还把同一个投影后的 proposal `why` 交给失败记忆）。
  - **两处“by construction 不抛异常”的声明原来是假的。** `lib/registration.js` 的 `agent/error` 监听器在拿到降级 DTO 之后又读了一次 `error.code`，一个抛错的 getter 会同步中断监听器（现在只用 DTO 的 `errorCode`）；`safeErrorEvidence()` 的 `Object.entries(value)` 在 Proxy / getter 上会抛（`Array.isArray` 在 revoked Proxy 上也会），现在读取单独包在保护里，读不出来就按 fail-closed 换成既有的 `[compacted]`，且嵌套节点自己失败不会带走可读的兄弟字段。
  - 回归用例：新增 `test/review-fix-redaction-round5-value-and-key-boundaries.test.mjs`（12 项：三条实测形状 + 必须保持干净的 `password=<secret>`、容器分支的接受代价与被换来的 JSON 不回归、既有 JSON/转义/多字段形状的钉住、四处前缀容忍键名与文本侧一致性、必须保留的 8 个键、`measure()` 端到端（记录/`exp-*.md`/sidecar/事件桥）与不含凭据列表不变、显式 `payload.measurement`、`archive()` 与晋升渲染器、抛错 getter 的监听器、Proxy/getter/revoked Proxy 的证明记录与普通证明不变）。其中 9 项在只还原本轮改动的实现上失败，剩下 3 项是刻意的“不得回归/不得变宽”钉住（它们在改动前就成立）。

**已知边界（均已写入 `RELEASE.md` 第 6 节第 29 条、第 7 节与代码注释，此处只做索引）**：脱敏上界 >64 KiB 会丢弃原先保留的前 240/1,200 单位；`errorCategory` 只读前 4 KiB（精度损失，实测 `regression` 落在 4,200 字符之后即漏分类）；**已识别** scheme 的材料越过其自身文法声明后仍可能保留这一条**已在第一轮关闭**（删除 scheme 文法层后 `Authorization: Bearer aa <material>` → `Authorization: [redacted]`，续接段落见上文与 `RELEASE.md` 第 6 节第 29 条）；值认领到文本末尾的代价（`{"password":{"a":1},"retry":3}` 与 `{"password":"x","retry":3}` 都 → `{"password":[redacted]`，闭合引号、逗号与兄弟字段一并消失）；结构化键名的前缀容忍带来的过度脱敏（以族内拼写结尾的普通键名整值丢失）；`measure()` 的 `sideEffects` / `orphanResources` 逐元素只保留 1,200 字符；`compactValue()` 自己的 `Object.entries()` 仍可能在 Proxy/getter 上抛错（它在证据与遥测路径上被调用，本轮只把 `safeErrorEvidence()` 的读取包进保护）；错误对象任一必要字段不可读时整份 DTO 降级（已可读的信息也丢失、不同错误共享同一占位摘要）；清理失败或结果未知时目标锁故意保留，代价是该 target 无法立即复用；领域文档提交在介质层没有 CAS，残余窗口需要同根多写者 + 陈旧锁误回收 + 写入窗口三重前置（违反 `PORTS.md` 的独占数据根契约）。

## 0.2.0-rc.14 — 冷档案身份路径的冗余规范化与六维投影重建

本候选在 `0.2.0-rc.13` 之上只做一件事：删除 `lib/dockyard-domain/knowledge.js` 冷档案身份路径上五处**可证明等价**的多余计算（文档中记作 A–E），并把版本推进到 `0.2.0-rc.14`。生产 delta 只有这一个文件（加上验证它的测试文件）；`lib/` 的其余文件、`release/` 之外的分发白名单、宿主支持范围与 `peerDependencies` 一律未动。

**未改的不变量**：`promotionGates` 的八项门禁、晋升二次确认、Trial 基线的单次同步捕获、journal 阶段判定、跨进程锁、CAS、领域存储持久化格式与 schema、授权边界、事件信封与签名算法、`knowledgeDimensions` 的键顺序（它进入持久化字节）、去重与 retention 决策、tombstone、latest-wins。**已存储身份的值不变**：`normalizeKnowledgeEvent()` 的逐字段投影、`knowledgeKeyOf()` / `canonicalKnowledgeKey()` 与固定产物逐字节相同，因此既有记录的身份、命中与保留结果不变。

- **A — 删除被完全包含的分隔符折叠**（`normalizeText()`）：`{_, /, \, |, :}` 里每个字符都不是 `\p{L}` / `\p{N}`，也不在保留的五个字符 `< > . ' -` 里，因此都被后一条类折叠 `[^\p{L}\p{N}<>.'-]+` 匹配；两个 pass 都把极大连续段替换成**一个**空格，而空格本身也是类字符，所以分隔符 run 不会切断它所在的类 run。对全部 1,112,064 个 Unicode 码点穷举确认：分隔符在类外 0 个、分隔符同时是保留字符 0 个。
- **B — 删除不会生效的尾部空白折叠与内层 `trim()`**：类折叠把每个极大非词字符段压成一个 ASCII 空格，而**每个空白码点都在类里**（穷举：`\s` 命中但类不命中的码点 0 个），保留字符里也没有空白，所以折叠之后不存在两个相邻空白；其后的六个短语替换的替换文本都不含空格（`timeout`、`out-of-memory`、`rate-limit`、`network-error`、`missing`、`failure`），不可能制造相邻空白。`boundedText()` 自己先 `trim()` 再截断，内层 `.trim()` 因此是死代码。
- **C — 身份哈希不再重建六键投影**：新增 `identitySerialization(dimensions)` 按 `JSON.stringify` 需要的排序顺序写出六维字面量，替换 `hash(dimensions)` 内部的 `stableStringify()` + `compactValue()` 遍历。六个维度名都不匹配 `VOLATILE_KEYS`，值都是 `dimension()` 返回的字符串，所以原路径只做了“按键名排序”；定序字面量产生同一字符串，转义也由同一 `JSON.stringify` 完成。返回给调用方的 `dimensions` 对象字面量键顺序**未改**，只有哈希的输入被换成等值字符串。
- **D — `hash()` 改用一次性 digest**：`createHash("sha256").update(data).digest("hex")` → `crypto.hash("sha256", data, "hex")`，省掉中间 `Hash` 对象；两者文档等价，字符串默认编码都是 utf8。`crypto.hash` 自 Node 20.12 / 21.7 起提供，`engines` 是 `^22.19.0 || >=24.0.0`，两端都在其后。
- **E — 删除控制字符折叠**：`\u0000-\u001f` 的每个码点都在类折叠的匹配集合内，且中间的三个 pass（两个标识符折叠、数字折叠）的字符类既不匹配控制字符也不匹配空格、`\b` 只看 `[A-Za-z0-9_]`，因此控制字符与它变成的那个空格在边界判定上完全一致；空格也不会切断被折叠的极大 run。短语替换排在类折叠**之后**，`time\u0000out` 需要的那个空格正是由类折叠提供的。
- **收益（隔离基准，`scripts/benchmarks/knowledge-identity-cost.mjs`，10,000 + 10,000 行）**：逐行身份 observations `49.88 → 36.38 ms`（**+27.06%**）、knowledge `90.30 → 67.18 ms`（**+25.60%**），每侧每场景 15 个样本取中位数。五个单项各自的隔离信号是 2.13%–10.63%，均大于同侧样本极差（0.5%–1.9%）。
- **收益（端到端 `port.observe()`，10,000 + 10,000 冷档案）**：三次同命令运行落在 wall −10.50%…−12.15%、CPU −8.53%…−10.13%，中位数 **−10.77% / −9.77%**（入库那次的 wall 是三次最大降幅、CPU 是三次最小降幅，因此引用中位数而非任一端点）。端到端的**单项**信号落在运行间漂移之内（五项 wall 之和 −8.2% 低于同次合计 −10.9%，E 的 CPU 只有 −0.32%），因此逐项收益只以隔离数据为准。
- **收益边界（如实记录为无收益）**：50 + 50 与空档案两档**必须读作噪声**。50 行冷档案的全部身份成本 ≈0.249 ms，本轮删掉其中 27.1% → ≤0.07 ms，约为一次 `port.observe()`（26–30 ms）的 0.25%；而三次运行测到的 wall 差值是 **+3.1%…+3.6%（慢）**，即 ≈0.9 ms——这是该负载**全部**身份成本（≈0.249 ms）的 3.6 倍，也是理论节省上限（≤0.07 ms）的 12 倍以上，不可能由“删掉计算”产生，CPU 差值同时变号。空档案没有冷行、身份扫描根本不发生，理论收益为 0，三次 wall 差值同样变号（−0.46% / +4.22% / −2.51%）。
- **已否决、未实现的候选（实测入库）**：合并两个引号替换（+0.07% / −0.32% observations、−0.16% / −0.15% knowledge）与破折号折叠加守卫（+0.23% / +0.15%、−0.02% / −0.72%）都落在同侧样本极差与运行间漂移之内，收益不足以支付代码复杂度，因此不纳入；两个候选树的专测与九侧轮换数据在 `docs/performance/knowledge-identity-normalization-attribution-rejected.json` 与 `...-attribution.json`。
- **回归测试**（`test/dockyard-domain/knowledge-identity-equivalence.test.js`，10 个用例）：`CORPUS` 增到 105 条记录，新增分隔符/类折叠重叠形状、控制字符紧贴短语（`time\u0000out` 等）、控制字符 run 与分隔符/空白混排、空白与不可见空格、两种引号折叠、带破折号的标识符，以及六个维度各自带信号各一条。新增六维投影再哈希属性测试：工作树的 key 必须是**工作树自身** `dimensions` 的排序投影哈希、该投影必须恰为六个名字、六个名字都必须被本树压缩规则保留（通过公开 API 探针读取，不复制 `VOLATILE_KEYS`），并用 `hashed >= 50` 防止语料退化后静默失效；另新增陈旧 stored key 冷行测试（存储键不命中、重算命中，折叠与落盘字节与固定产物一致）。属性测试**不**声称覆盖“值”，已存储身份的值由同一文件里的冻结基线差分（对照 rc.10 固定产物）负责。
- **变异牙齿（本轮实际复现）**：给 `dimensions` 加第七维而不扩 `identitySerialization()` 的字面量 → 属性测试 exit 1（`the working projection must expose exactly the six dimensions`）；给 `VOLATILE_KEYS` 前缀加 `rootCause|` → 属性测试 exit 1（`the working tree's own compaction must keep the dimension name rootCause`），整文件 4 fail。两个变异都在验证后逐字节还原。
- **等价性差分**：独立差分脚本以 rc.13 的 `lib/` 为基线，对 27 个代表性字符的单/双/三字符组合、短语×连接符×包裹组合、240 字截断边界组合、全部 44 个控制/不可见空白码点落在结构位上的组合、25 条具名控制字符形状，以及 20,000 条带种子随机字符串，比较整个 `normalizeKnowledgeEvent()` 投影、`knowledgeKeyOf()`、`canonicalKnowledgeKey()` 与 `knowledgeDigest()`：**659,872 次探针比较全部逐字节相同**；额外的映射相位把每一条含控制字符的生成字符串（23,034 条）整体替换成空格版本，要求固定产物自己的输出等于两个实现对空格版本给出的输出：**368,544 次比较全部相同**。该脚本本身不入库（仓库只保存它的结果数据，见 `docs/performance/`）；独立复核另行用自己写的脚本重做了 1,234,144 次完整输出比较（覆盖全部 0–0x10FFFF 码点与 120,032 个结构组合），同样**零差异**。另有独立持久化探针把缺键 / 陈旧键 / 冷热同 id / 重复事件 / tombstone 五个场景串起来跑，两个实现的返回 id 序列、知识投影计数、保留 observation id、tombstone 列表、`state.json` 与两个冷档案字节逐字段相同（`equal: true`）。
- **Node 22 / 24 兼容**：本候选唯一新增的 Node 专属 API 是 `crypto.hash`，已在声明的最低版本 `22.19.0` 与 `24.9.0` 上实际执行完整单测套件（`382 tests / 380 pass / 2 fail`，两个失败都是重新固定前的 `test/release-pin.test.mjs` 固定点检查，与本改动无关）。
- **固定点与验收**：`lib/dockyard-domain/knowledge.js` 是随包分发文件，因此本次改动改变了 `contentSha256`；`release/` 固定产物、`SHA256SUMS` 与三个宿主的验收证据按 `RELEASE.md` 重新生成（`npm run release:pack` → `npm run release:publish` → 针对固定 tarball 重跑三宿主验收），三者与工作树内容一致。`0.2.0-rc.13` 及更早的 tarball、校验和与 tag 字节保持不变，也未被覆盖。
- 性能分析、等价性论证、已否决候选、变异牙齿与复现命令的完整记录见 `docs/performance/knowledge-identity-normalization.md`（`docs/performance/` 不在包内容白名单内，不改变发布字节）。

## 0.2.0-rc.13 — 宿主支持面扩展与六处诊断/信任边界修复

本候选在 `0.2.0-rc.12` 之上做两件事：把官方 DSH `0.2.1-rc.2` 纳入已验证宿主并把候选版本推进到 `0.2.0-rc.13`；同时修复**六处**同源的“doctor / 运行时 / 磁盘事实不一致”缺陷。前三处是：诊断的 `host.version` 判定、诊断的事件桥 writer 判定、运行时事件桥去重集被外来 writer 记录污染；独立审核又确认了三处：doctor 的 writer 期望值来源与运行时不同、过期的 partial-tail repair 计划仍会执行、`--dump-config` 因 profile patch 把同一 bundle 拆成两个 section 而 doctor 按整行标题查找。因此 `lib/` 的 delta 是：`lib/diagnostics.js`（`diagnoseHostCli` 改为 `satisfies && verified`；`diagnoseEventBridge` 增加 writer 判定与 `untrustedWriters` 证据；`parseComposedProfile` 按基础名归并 section 并读取 `evolution-orchestrator.config.eventBridgeWriter`；`applyRepairs` 在截断 partial tail 前重新验证；`collectDiagnostics` 按 config → composition → bundle 默认解析期望 writer）、`lib/orchestrator.js`（新增导出 `EVENT_BRIDGE_DEFAULT_WRITER` 与 `eventBridgeWriterTrusted()`；`EvolutionEventBridge` 构造函数把 sequence 推进与去重占位放进同一可信判定；裸字面量改为常量）、`lib/domain-storage.js`（重放路径与 `E_DOMAIN_EVENT_AUTH` 判定改用同一谓词，锁语义注释与常量同步）、以及 `lib/compat/legacy-startup-drift.js` 的模块注释（只描述实际触发条件，无逻辑改动）。其余 `lib/` 文件与 `0.2.0-rc.12` 逐字节相同。

**未改的不变量**：`promotionGates` 的八项门禁、晋升的二次确认、Trial 基线的单次同步捕获、journal 阶段判定（`classifyPromotionJournal` 及其共用的两处拒绝）、跨进程锁、CAS、领域存储持久化格式与 schema、授权边界、事件信封格式与签名算法，以及事件桥的落盘格式——这些修复只改变“哪些记录算可信”、section 如何归并，以及修复执行前是否重新确认现场，不改变可信记录写出的字节。

- **为什么宿主面本身不需要改**：把 `0.2.1-alpha.1` 与 `0.2.1-rc.2` 两个宿主从 registry 解包后逐字节比对，本插件实际读取的宿主面（`lib/cordis-compat.js` 的 `SURFACES`：`ctx.registry.values()`、`ctx.reflect.props` / `store`、`Context.isolate`、`Fiber.getEffects()` 与 `state` / `uid` / `inject` / `store` / `inertia`、`ctx.reflect._getImpl()`、`ctx.events._hooks`、Include 的 `root.data` / `resolve()` / `await()`、Entry 的 `fiber` / `options` / `disabled`、`ctx.tools.schemas()`、`dynamicCordisRunner.*`、可选 `cordisInspect.list()`，以及 `lib/index.js` 的 `Service` / `Context` 与 `lib/promotion-include.js` 的 Include 默认导出 + `entryListSchema`）全部落在**零源码差异**或**纯增量**的包上。没有拿到任何真实失败证据，因此不做“看起来更像做了兼容修复”的改动。
- **上游差分（`0.2.1-alpha.1` → `0.2.1-rc.2`，逐字节比对，不靠推断）**：`@deepseek-ai/cordis` `4.0.5-alpha.2` → `4.0.5` 与 `@deepseek-ai/cordis-plugin-include` `1.0.10-alpha.2` → `1.0.10` 都是**零代码差异**（只有 `package.json` 的自身版本与自身依赖范围变，include 的 `src/index.ts` 与 `lib/index.js` 逐字节相同）；`@deepseek-ai/dsh-storage-domain` `0.2.0-rc.2` → `0.2.1-rc.2` 只有**两处 JSDoc 措辞**（`lib/index.js` 与 `types/index.d.ts` 各一处），`@deepseek-ai/dsh-storage-json` 的 `lib/` **完全一致**；`@deepseek-ai/dsh-cordis-host-runner` 只**重命名内部品牌函数**（`CordisDynamicPluginId` → `brandCordisDynamicPluginId` 等），导出名与签名不变；`@deepseek-ai/dsh-tools` 删除 `lib/invariant.js`、新增 `lib/ptc-calls.js`、`PtcDispatchEventData` 新增可选 `meta?: JsonValue`，是**纯增量**，`ToolsService.schemas()` / `get()` 未变；官方 `@deepseek-ai/dsh` 本体则把 `profile-boot` 的 `initializeProfileFromDefault` 从“初始化缺失的 profile”改为“**替换**已有 profile”（staging 目录 + 原子 rename），`prepareProfile` 的 `fromDefaultProfile` 随之从“一次性初始化”变为“启动前替换”——这条不落在本插件读取的宿主面上；验收走的是普通 CLI 安装 / 升级 / 回滚路径，全程不传 `--from-default-profile`，因此上游新引入的 profile **替换**分支本身**没有**被本仓库的验收覆盖。差额明细见 `COMPATIBILITY.md` 的第二个接口差分表。
- **版本声明变更**（宿主面声明 delta，全部在 `package.json#peerDependencies`）：`@deepseek-ai/dsh`、`@deepseek-ai/dsh-cordis-host-runner`、`@deepseek-ai/dsh-tools` 各追加 `|| 0.2.1-rc.2`；`@deepseek-ai/cordis-plugin-include` 追加精确的 `|| 1.0.10`（原声明里的 `1.0.9` 是精确匹配，**不覆盖** `1.0.10`）；`@deepseek-ai/cordis` **未改**（`^4.0.1` 已覆盖稳定版 `4.0.5`）、`js-yaml` **未改**（`^4.2.0` 已覆盖宿主要求的 `4.3.2`）。`dependencies`、`overrides`、`scripts`、`files`、`engines` 与两个 `devDependencies`（保持 `0.2.0-rc.2` 旧基线做差分）均未动。`lib/diagnostics.js` 的 `SUPPORTED_DSH_VERSIONS` 从 `peerDependencies` 派生，因此声明一变它就跟着变，doctor 不会与声明漂移。
- **CI 与测试**：`.github/workflows/ci.yml` 的 `host-acceptance` 矩阵追加 `0.2.1-rc.2`（`test/workflows.test.mjs` 断言矩阵与 `peerDependencies` 的宿主集合**相等**，因此两边必须同时改），`test/diagnostics.test.mjs` 的声明快照同步更新。
- **修复 A：`host.version` 曾把“仅满足范围声明”的宿主当作已验证。（`lib/diagnostics.js`）** 根因是判定只取 `satisfiesRange(selected.version, supported)`，而 `satisfiesRange` 按 semver 语义忽略构建元数据、也接受带 `v` 前缀的写法，于是任何满足范围的字符串都等价于“已验证”，与本仓库“声明只列经过真实安装验收的精确版本”这一契约不符；`verified` / `verifiedHosts` 证据字段虽然已经算出，却不参与判定。修复前实测（探针：临时宿主 `package.json` 把 `version` 写成 `0.2.0-rc.2+unverified`，`cliPath` 指向它的 `lib/bin.js`）：`host.version` 报 `ok`，而同一 `evidence` 里是 `verified: false`，`report.status` 为 `healthy`、退出码 0——一个从未验收过的宿主被放行。修复后判定改为 `satisfies && verified`，证据里保留的是 `verified` 与 `verifiedHosts`（判定用的 `satisfies` 只是本次运行的局部量，不在 `evidence` 里），摘要区分“不满足范围”与“满足范围但不是已验收版本”两种拒绝，`recoverable: false` 与 remediation 不变。回归用例：`test/diagnostics.test.mjs` 的 `a host version that only satisfies the range by build metadata is blocked, not accepted`（断言 `satisfiesRange` 为 `true`、`verified` 为 `false`、级别 `blocked`、退出码 2）。
- **修复 B：doctor 的事件桥判定曾只看 MAC，不看 writer。（`lib/diagnostics.js`、`lib/domain-storage.js`、`lib/orchestrator.js`）** 事件桥信封携带 `writer` 身份，运行时重放（`lib/domain-storage.js` 的 `absorb`）一直要求 MAC 通过**且** `writer === config.eventBridgeWriter`，否则抛 `E_DOMAIN_EVENT_AUTH`；doctor 的 `diagnoseEventBridge` 却只调 `verifyEventBridgeEnvelope()`，MAC 一过就记入 `verifiedEvents` 并把 `writer` 丢掉——同一条记录运行时会拒绝、doctor 报 `ok`。修复前实测（探针：用该安装的 key 写一条 `writer: 'other-writer'`、MAC 有效的记录）：`report.status = healthy`、`state.event-bridge` 为 `ok`、`evidence.verifiedEvents: 1`，而把同一个文件交给运行时重放会抛 `E_DOMAIN_EVENT_AUTH`。修复后 doctor 与运行时调用同一个 `eventBridgeWriterTrusted(verified, writer)`（`lib/orchestrator.js` 新增导出），外来 writer 的记录进 `evidence.untrustedWriters`、摘要点名该 writer、`state.event-bridge` 报 `blocked`、`recoverable: false`，且**不提供** `event-bridge-trim-partial-tail`（该 repair 现在只在“最后一行未终止”且**恰好 1 条** malformed 记录、无 MAC 失败、无冲突、无外来 writer 时才出现）。writer 的期望值在运行时来自插件解析后的 `config.eventBridgeWriter`（默认 `dsh-evolution-orchestrator`，即新增的 `EVENT_BRIDGE_DEFAULT_WRITER`）；doctor 侧的期望值来源在独立审核后统一为 config → 组合 profile → bundle 默认（见修复 D 的 B1 段）。回归用例：`test/diagnostics.test.mjs` 的 `event bridge: a MAC-valid record naming another writer is blocked, not verified`，以及原有的 `test/domain-storage/storage.test.js` 的 `writer` 反例（运行时抛 `E_DOMAIN_EVENT_AUTH`）。
- **修复 C（同一信任边界的第三处，只在运行时）：外来 writer 的记录曾占住事件桥去重集并吞掉可信事件。（`lib/orchestrator.js`）** `EvolutionEventBridge` 构造函数加载既有日志时，`sequence` 推进已受 writer 判定保护，`seen.add(eventId)` 却没有：只要 MAC 有效，任何 writer 的 `eventId` 都会被塞进去重集。此后本安装用同一 `eventId` 调 `emit()` 就会命中 `this.seen.has(event.eventId)` 而直接 `return`——**不落盘、不报错**，可信事件被静默跳过。（`sequence` 只由可信记录推进，外来记录在修复前后都不推进它，因此这里没有“下一次可信写入会复用一个被占用的 sequence 号”这回事。）修复前实测（探针：先写一条 `writer: 'other-writer'`、`eventId: 'evolution:trial-completed:exp-dedup'` 的记录，再构造默认 writer 的 bridge 并 `emit()` 同一 `eventId`）：`seen has foreign id = true`、`sequence after load = 0`、`bridge file line count after trusted emit = 1`（应为 2）。修复后 `sequence` 推进与 `seen.add()` 共用 `eventBridgeWriterTrusted(verified, this.writer)` 这一道门，同一探针得 `seen has foreign id = false`、`sequence after load = 0`、`bridge file line count after trusted emit = 2`；malformed 行仍静默跳过，写入格式、`emit()` 对外行为、`project()`、签名与信封格式均未改。回归用例：`test/event-bridge-authentication.test.mjs` 的 `a foreign writer record cannot occupy a dedup slot or advance the trusted sequence`（对照断言：可信事件写入后重复 `emit()` 不重复落盘，且从该文件重建 bridge 时会读回可信记录的去重位与 sequence；把该段逻辑临时回退成旧写法时该用例失败，断言消息为 `a valid-MAC foreign writer record does not take a dedup slot`）。
- **修复 D（独立审核确认的另外三处同源缺陷）。** 三处都与“诊断/修复看到的不是运行时看到的事实”同源，逐条如下。
  - **B3 — profile patch 把同一 bundle 拆成两个 section，doctor 按整行标题查找。** `dsh --dump-config` 在用户 patch 命中该 bundle 时输出 `# == dsh-evolution, patched by <path>`（含 `evolution-orchestrator`）与 `# == dsh-evolution`（含 `evolution-trust-root-guard`）两个 section，而 `parseComposedProfile` 用整行标题作 section key、`diagnoseComposition` 用 `sections.get('dsh-evolution')` 精确查找，于是命中了 patch 的安装（profile 实际完全正常）被报 `host.composition` = `blocked`（“missing 1 required bundle entry/entries”）。修复前实测（探针：`runDumpConfig` 返回上述两段 dump）：`host.composition` 为 `blocked`，`problems` 为 `['evolution-orchestrator entry is absent']`。修复后 `parseComposedProfile` 按基础名（标题中第一个 `,` 之前的部分）归并同名 section，`entries` 按 dump 顺序拼接，`titles` 仍是原始标题数组，section 上另记 `rawTitles` 与 `patched` 供证据使用；同一探针得 `ok`、`problems` 为空。确实缺条目时仍是 `blocked`，且既有消息文本不变。回归用例：`test/diagnostics.test.mjs` 的 `a profile patched by the user keeps one merged dsh-evolution layer and stays ok`、`a patched profile that still lacks an entry is blocked with the unchanged message`、`an undetermined composed writer is unknown, never guessed`。
  - **B1 — CLI doctor 与运行时对“可信 writer”的期望值来源不同。** 运行时用插件解析后的 `config.eventBridgeWriter`（`lib/domain-storage.js` 的 `replay()` 与 `absorb`），而 CLI doctor 用 `options.config?.eventBridgeWriter || EVENT_BRIDGE_DEFAULT_WRITER`，`scripts/doctor.mjs` 又从不传 `config`，于是同一份日志在两边得到相反判定。修复前实测（探针：组合 profile 把 `evolution-orchestrator.config.eventBridgeWriter` 设为 `custom-writer`；日志由默认 writer 签名）：doctor `state.event-bridge` = `ok`，而运行时会抛 `E_DOMAIN_EVENT_AUTH`；反方向（日志由 `custom-writer` 签名）：doctor 报 `blocked`，运行时接受。修复后 `collectDiagnostics` 按 in-session `config.eventBridgeWriter` → 组合 profile 解析出的 writer → `EVENT_BRIDGE_DEFAULT_WRITER` 的优先级解析，并把来源（`config` / `composition` / `bundle-default`）与值写进 `evidence.writerSource` / `evidence.trustedWriter`，`ok` 摘要写明验证的是哪个 writer，`blocked` 的 remediation 说明“跳过组合探针或未解析到 DSH CLI 时 doctor 的期望值就是 bundle 默认值”。第二轮独立审核进一步收紧了两端：组合读取只在“唯一一个 `evolution-orchestrator` 条目 + 块形式 `config:` + 直接子键恰好出现一次 + 标量可逐字恢复”时才给值，嵌套键（如 `other.eventBridgeWriter`）**完全忽略**——只有直接键参与判定，存在直接键就读直接键，没有直接键才是“未声明”（走 bundle 默认）；非规范键写法（带引号或冒号前有空格，如 `"eventBridgeWriter"`、`'eventBridgeWriter'`、`eventBridgeWriter :`）会解析成同一个 YAML 键，因此归为 `unreadable`；内联 `config:`、YAML 标签/锚点/块标量/flow 集合、模板表达式、注释歧义、非字符串标量与重复键同样归为 `unreadable`，不再按任意深度取第一条匹配；in-session `config.eventBridgeWriter` 则逐字照搬运行时表达式 `config.eventBridgeWriter || EVENT_BRIDGE_DEFAULT_WRITER`（不 trim、不回落组合），因此空串落到 bundle 默认、带空格的值按原样比较、非字符串值同样按原样比较。对能精确读出的配置，同一探针两个方向都与运行时一致（默认 writer 日志 → `blocked`；`custom-writer` 日志 → `ok`）。未新增 check id、未削弱 `untrustedWriters` 阻断；但确实改变了一处 level：组合 profile 无法精确读出 writer 时，`state.event-bridge` 从原来的“默认回落到 bundle 默认并据此判定”改为 `degraded`（`writerSource: 'unknown'`、`trustedWriter: null`，附 `writerExpectationReason` 与日志里实际出现的 `writersSeen` 供人工判断），不再按一个没读出来的 writer 验证；MAC 层面的 malformed / unverifiable / conflicts 判定与既有 blocked 条件未动，同时存在时仍报 `blocked`。回归用例：`test/diagnostics.test.mjs` 的 `the doctor expects the writer the composed profile configures, matching the runtime`、`without a composed writer the doctor uses the bundle default, and an explicit config wins`。
  - **B2 — `event-bridge-trim-partial-tail` 会执行过期计划，删掉已变成可信事件的那一行。** 该分支只做 `text.lastIndexOf('\n')` 后截断覆盖，没有在执行时重新确认尾行仍然是“未终止且解析失败”，而 `COMPATIBILITY.md` 当时把那句 safe repair 描述成了并发安全的 “re-verify before acting”。修复前实测（探针：先对含 partial tail 的文件取得 repair 计划，再把尾部换成**完整、MAC 有效、默认 writer 签名但没有末尾换行**的信封，然后执行原计划）：`status: applied`，文件由 401 字节变为 201 字节，`trustedEventSurvived: false`——一条可信事件被删除。修复后该分支（`applyRepairs`）在执行前重读并重建计划条件：只有“恰好 1 条 malformed 记录，且它就是最后一条未终止行”时才准备替换；由该快照算出要保留的完整前缀、写临时文件并 `fsync`，`rename` 之前再读一次，两次字节不等就删除临时文件并 `skipped`；只有相等才 `rename`。同一探针得 `skipped`、`trustedEventSurvived: true`、字节数不变。第二轮审核又用受控调度（在 `fsyncSync` 处追加一条完整可信事件，即落在“快照之后、重读之前”）证明旧实现会丢掉该事件：修复前 `status: applied`、`trustedEventSurvived: false`，修复后 `skipped`、字节不变。这些都不构成并发安全：桥文件的写入方不持锁，落在“最后一次重读”与 `rename` 之间的追加仍可能被丢弃，因此建议在宿主停止时执行这个 repair（`README.md` 恢复表、`COMPATIBILITY.md` 与 `RELEASE.md` 风险 14）。另外，整份文件只有一条未终止记录、没有任何完整行可保留时，该 repair 不再提供（`recoverable: false`），remediation 说明没有经过验证的前缀可保留、必须人工处理。回归用例：`test/diagnostics.test.mjs` 的 `an expired partial-tail repair is skipped instead of deleting a trusted event`、`a partial-tail repair that still matches is applied and keeps the trusted prefix`。
- **三宿主验收记录：**内容冻结后，本机按 `RELEASE.md` 第 4 节对**固定产物**（`release/dsh-evolution-0.2.0-rc.13.tgz`，由 `npm run release:publish` 写入）顺序重跑了三个官方宿主的完整验收：`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2` 各自 **21/21 步通过，最终诊断 `healthy`（exit 0），每次注册 9 个工具**（隔离 `$DSH_HOME`，证据由脚本写回 `docs/evidence/dsh-<host>.json`），首次 CLI 诊断均为 `degraded`（`data.root` 在首次运行前尚未初始化），属预期。三个宿主当前都解析到 `@deepseek-ai/cordis` `4.0.5`、`cordis-plugin-include` `1.0.10`、`cordis-plugin-loader` `1.0.6`、`js-yaml` `4.3.2`（上游 patch 漂移：宿主自身是 `~` 范围，稳定补丁版一发布就被解析到；明细见 `COMPATIBILITY.md` 与 `README.md` 的兼容矩阵）。
- **固定点**：`release/dsh-evolution-0.2.0-rc.13.tgz` 与对应的 `manifest.json` / `SHA256SUMS`（`verifiedHosts` 与 `evidence` 各有三项）由 `npm run release:publish` 从冻结内容生成，不是手工编辑；`npm run pack:check`、`npm run release:verify` 与 `test/release-pin.test.mjs` 会核对“工作树内容 = 固定内容 = 三个宿主验收所针对的内容”。`0.2.0-rc.12` 及更早的 tarball、校验和与 tag 字节保持不变，也未被覆盖。
- **发布状态**：本候选的固定产物、三个官方宿主验收证据与校验和分别见 `release/manifest.json` 与 `docs/evidence/dsh-<host>.json`。写入固定点时本轮尚未创建 tag、未执行 `git push`、未创建或公开 GitHub Release、未 npm publish；`release:publish` 只是仓库内的固定点写入。本仓库的发布记录（tag、公开资产校验与发布后验收）保存在 `docs/evidence/` 下的审计文件里，不属于包内容。

## 0.2.0-rc.12 — 晋升 Journal 阶段判定的统一与安全阻断

本候选修复一处恢复安全缺陷：`promotion.journal` 的阶段判定此前分散在三条路径里。doctor（`lib/diagnostics.js` 的 `inspectPromotionJournal`）对无法识别的阶段报 `blocked` / `state-unknown` 且不提供 repair；`recoverInterruptedPromotion` 的默认分支却会对同一 journal 执行 rollback，并在成功后删除整个 state 目录（journal 与备份）；`readCanaryJournal` 还会把它当作“没有 journal”，让 `observeCanary` / `verifyStartupCanary` 从 durable sidecar 合成新 journal——未完成路径覆盖 `journal.json`，stable 与 regression 路径删除 state 目录。生产 delta 只涉及 `lib/orchestrator.js`、`lib/diagnostics.js` 与 `lib/experience-recall.js`；`guard` / `registration` / `promotion-include` / `archive-stage` 与领域模块未改，持久化格式、认证、fsync、事务与回滚、跨进程锁、promotion 门禁与授权边界一律未改。

- **单一判定**：`lib/orchestrator.js` 新增导出 `classifyPromotionJournal(journal, paths)`，边界校验（`checkJournalBoundary`）优先，随后是唯一的阶段表：`prepared` / `committing` → `incomplete`、`canary-observing` → `canary-observing`、`stable-committed` / `committed` → `committed-pending-cleanup`、`rollback-failed` → `rollback-failed`，其余（含缺失阶段）→ `state-unknown`。`lib/diagnostics.js` 直接消费该函数并删除自己的内联阶段映射；doctor 的 `state-unknown` 摘要现在带上真实阶段值，`blocked` / `recoverable: false` / 不提供 repair 的判定不变。
- **拒绝而不是猜测**：`recoverInterruptedPromotion` 与 `readCanaryJournal` 共用 `assertJournalRecoverable`。边界违规、`state-unknown` 与 `rollback-failed` 都抛出携带原因与现场路径的普通 `Error`（不再是未分类的默认回滚，也不是 `TypeError`），journal、备份、目标文件与 staging 逐字节保持不变；`applyRepairs` 按 id 直接调用 `promotion-journal-recover` 时也只记录 `failed`，不动现场。
- **合法阶段语义不变**：`prepared` / `committing` 仍按 CAS 回滚并清理（并发修改仍保留 `rollback-failed` 现场），`canary-observing` 仍返回 pending，`stable-committed` / `committed` 仍只清理 journal 目录，`rollback-failed` 仍阻断并保留。以 `release/` 固定产物对应的 HEAD 实现为基线逐项比对恢复返回值、错误文本与磁盘字节（另含 CAS 冲突注入），六条合法阶段路径完全一致；`readCanaryJournal` 对 `incomplete` / `committed-pending-cleanup` 仍返回 `null`。
- **回归测试**：新增 `test/promotion-journal-phase.test.mjs`：阶段矩阵（含 `null` 与数字阶段）证明 doctor 与恢复共用同一判定；未知/缺失阶段的故障注入断言重复启动、重复诊断与 `applyRepairs` 都拒绝且现场逐字节不变；“拒绝不会毒化状态”用例证明改回 `committing` 后仍能正常回滚；canary 读取用例用真实 `EvolutionOrchestrator` 覆盖 pending 覆盖、stable 删除、regression 回滚、缺失阶段与 `rollback-failed` 五种旧实现会破坏现场的分支。以 HEAD 恢复实现为反例验证过这些用例确实失败（旧实现覆盖 `journal.json` 或删除 state 目录）。
- **独立复核**：两轮对抗式复核均以真实 `EvolutionOrchestrator`、临时 home 与磁盘快照运行；第一轮发现并驱动修复了 canary 读取旁路，第二轮确认所有 journal 读取入口、合法阶段等价性与反例实验后无阻塞问题。
- **上游补丁漂移**：官方 `0.2.1-alpha.1` 宿主用 `~` 范围声明 cordis 与 include，上游随后发布 `4.0.5-alpha.2`、`1.0.10-alpha.2`（及 loader `1.0.6-alpha.2`），fresh install 会解析到它们，而 `peerDependencies` 只声明了 `alpha.1`，doctor 的 `host.modules` 因此阻断。逐一解包审计确认三个包只有 `package.json` 变化（版本与自身依赖范围），所有随包源码逐字节相同；据此把这两个补丁级别加入 `peerDependencies`，并用两个宿主的完整真实验收验证（具体见 `COMPATIBILITY.md` 的验证矩阵与接口差分表）。
- 文档：`README.md` 的恢复表与 `AGENTS.md` 的不变量删除“未识别阶段仍会被启动恢复回滚”的旧例外，并更新到本候选版本与上游补丁级别。
- **经验检索的排序**（`lib/experience-recall.js`）：原实现按来源数组顺序拼接已投影记录并直接填桶，每个来源又只在本来源的匹配集合内归一化新鲜度，因此同一份历史换个来源顺序给出不同答案（探针：一条精确 `knowledgeKey`、`failureCount` 9 且最新的 knowledge 失败，加三条 `count` 1 的旧失败记忆，`[knowledge, failure-memory]` 先给出 knowledge 失败，`[failure-memory, knowledge]` 直接把它挤出 `failures`）。现在只有一个确定性比较器：精确 `knowledgeKey` 优先 → 评分降序 → `lastSeen` 降序 → 与 locale 无关的完整排序键顺序。排序键 `orderingKey` 原先把裸字段用 NUL 拼接，`source` 与 `problem` 之间的分隔符可能被字段内容吸收（两条不同记录得到同一个键、比较结果为 0、稳定排序于是退回合并顺序，来源互换就换结果）；现在与 `contentIdentity` 一样逐字段长度前缀，注释也改为 NUL（原文误写为 ASCII unit separator）。
- **评分是纯函数**：`scoreOf(record, coverage)` 只保留 `SCORE_WEIGHTS` 里原有的四项质量权重（`coverage` / `success` / `fitness` / `evidence`，最高值为四者之和 0.95，未重新归一化），删除 `recency` / `basis` 机制与合并之后的二次重算：评分不读时钟、不读其它记录，单来源 `maxRecords` 保留与最终排序用的是同一个值，一个来源留下的就是它自己按同一比较器排出的前 `maxRecords` 条，`lastSeen` 只在其余项相同时平局。复核 F1 反例（12 条 `occurrences` 1 的普通失败加 `occurrences` 2 但更旧的 B，另一来源最新为 2026-01-01）在旧实现里先被来源内新鲜度截掉、最终答案里根本没有 B；现在 B 被 collector 保留并排在所有普通失败之前。
- **保留与去重**：`source()` 在扫描窗口外仍会投影精确 `knowledgeKey` 命中，但 `match()` 随后按评分 `slice(0, maxRecords)`，精确重放会在第二个截断点被丢弃（1 条精确行加 14 条高分普通匹配时精确行排名为 −1、`duplicate` 为 `null`）；现在保留策略先为精确匹配占位、再用剩余名额补最好的普通匹配，单来源仍不超过 `maxRecords`，该上限本身也适用于精确重放。内容去重改为在 `maxRecords` 截断**之前**执行，身份（`factIdentity`）要求分组（`kindOf`）、归一化六字段描述、`lastOutcome` 与证据量级（`occurrences` / `regressionCount`）全部相同（第二轮独立复核进一步把 `successCount` / `failureCount` / `successRate` / `fitnessMean` 补进身份，见下条），因此描述相同但结果或证据量级不同的两条失败绝不合并（复核 F6 反例：旧实现保留 `key=a`、丢掉 `occurrences=999` / `regressionCount=7` / 2 条引用那条，只报 `counts.duplicates=1`），重复项也不再占用名额（复核 F2 反例：12 条同事实加 1 条低分不同事实，旧实现留下 12 条重复、丢掉不同事实并报 `{ matched: 1, returned: 1, duplicates: 11 }`，现在两条都留下）。存活记录是组内比较器顺序的第一条，其 `evidenceRefs` 为组内引用并集（存活者在前、仍受 `maxEvidenceRefs` 约束）；来源内合并数记在每个 `sources[].duplicates`，`counts.duplicates` 为来源内加跨来源合计，`counts.matched` 为去重后进入最终阶段的候选数，`duplicate` 在最终跨来源合并**之前**从各来源保留后的记录计算（来源自身已经在自己的 collector 里合并过）。
- **只读保证**：`finalizeExperienceRecall` 不再把 `score` 写回调用方传入的记录（复核 F4：同一份 collector 输出二次 finalize 会改写已返回结果的评分，本机探针 `first_result_unchanged=false`；冻结记录直接抛 `TypeError: Cannot assign to read only property 'score'`），所有记录先按已知投影字段重建为副本、夹到已声明上限内，再补 `coverage` / `exact` / `score`；缺少 `coverage` 时用 `matchOf(copy, query)` 重算而不是当作 0（复核 F5：同一条记录缺 `coverage` 时上一版按 0 计分，本机探针得 0.1833，而它自己的文本匹配覆盖度为 0.9，应得 0.4933），缺少 `exact` 时按 `record.key === query.knowledgeKey` 推导，已带 `coverage` / `score` 的记录保留原值。检索仍只由显式动作触发：`evolution_propose`，或 `evolution_history` 带 `query`；自主观察者新建提案时走的也是 `evolution_propose`，定时器、轮询、measurement 与 canary 不触发。`EXPERIENCE_RECALL_LIMITS` 的全部上限、`buildExperienceQuery` / `experienceKnowledgeKey`、两个投影函数与两个 collector 的签名、`finalizeExperienceRecall` 的入参与既有输出字段（除新增的 `sources[].duplicates`、`sources[].dropped` 与 `counts.duplicates`）均未改，调用方仍只能收紧上限。
- **第二轮独立复核的五项修正**（`lib/experience-recall.js`）：① `orderingKey` 原先只编码 `key` / `source` / 六字段描述，共享这些字段、仅 `lastOutcome` / `regressionCount` 不同的两条事实会打平并退回来源顺序（本机探针：`{ maxEntries: 1 }` 下 `[A,B]` 返回 `failure/0`、`[B,A]` 返回 `regression/1`，`order independent: false`）；现在该键按固定顺序长度前缀编码全部报告字段（六字段、`source`、`key`、`state`、`lastOutcome`、`successCount`、`failureCount`、`successRate`、`fitnessMean`、`regressionCount`、`occurrences`、`firstSeen`、`lastSeen`、有界 `evidenceRefs`），探针两个方向都返回 `regression/1`。② `factIdentity` 补上 `successCount` / `failureCount` / `successRate` / `fitnessMean`：描述、`lastOutcome`、`occurrences`、`regressionCount` 全同但 `failureCount` 为 1 与 4 的两条记录，旧实现只留一条并报 `duplicates: 1`，现在两条都保留、`matched: 2` / `duplicates: 0`。③ `duplicateOf` 改为取同一 `knowledgeKey` 各快照的**最高** `occurrences` 而非求和（每条精确记录都是同一 key 的快照）：旧实现 `finalize([e])` 报 3、`finalize([e, e])` 报 6、快照 3 与 4 报 7，现在分别报 3 / 3 / 4。④ `match()` 统计并暴露被自身 `maxRecords` 丢掉的候选（`dropped = 去重后 − 保留`），`source()` 暴露 `dropped`，`finalize` 把 `integer(entry.dropped)` 与自身每来源丢弃相加进 `sources[].dropped`，任一来源有丢弃时 `truncated` 为真：13 条不同匹配、`maxRecords: 1, maxEntries: 1` 时旧实现 `truncated: false`、无 `sources[0].dropped`，现在 `truncated: true`、`sources[0].dropped: 12`。⑤ `scoredCandidate(record, query, limits)` 只从已知投影字段（`baseRecord` 形状 + `coverage` / `score` / `exact`）重建返回值，按 `limits` 夹六字段、`state` / `lastOutcome` 夹 40、计数经 `integer()`、日期经 `isoOrNull()`、`evidenceRefs` 去重并夹到 `maxEvidenceRefs` 条且每条不超过 `maxRefLength`，`finalize` 还对每个来源的集合排序、合并并按 `maxRecords` 截断（第三方 `domainStorage.recall()` 不受 collector 约束）：旧实现把默认 collector 输出用 `{ maxText: 4, maxEvidenceRefs: 1 }` finalize 仍返回长度 25 的 `problem` 与 2 条引用；一条 10,000 字符描述、100 条引用并带额外字段的记录返回 43,213 字符 JSON 且保留该字段；17 条不同记录的第三方来源 `matched: 17`；现在分别为长度 4 与 1 条引用、1,217 字符 JSON 且额外字段被丢弃、`matched: 12` 且 `sources[0].dropped: 5`。
- **第三轮独立复核的两项修正与两处文档校正、第四轮独立复核的扩展年份修正**（`lib/experience-recall.js`、`README.md`）：① `orderingKey` 声称编码全部报告字段，却漏了 `coverage`，而 `compareCandidates` 在读到排序键之前只按 `score` 平局——两条除显式 `coverage`（0.9001 / 0.9002，`scoreOf` 把两者都取整到 0.7434）外完全相同的第三方记录得到相等的排序键、比较结果为 0，稳定排序与去重存活者于是退回来源合并顺序：`finalize` 传 `[A, B]` 报 `coverage` 0.9001、传 `[B, A]` 报 0.9002（本机探针 `order independent: false`）。现在该键在固定位置（`record.key` 之后）长度前缀编码 `coverage`，模块头与该函数注释同步列出该字段；`score` 与 `exact` 不加，因为比较器在查到排序键之前就已用它们分出先后，两者永远不会以平局身份到达该键。② `collapseFacts` 保留 `{ ...group[0] }`（按比较器顺序第一条，通常是最新快照）并只合并 `evidenceRefs`，组内更早的 `firstSeen` 在 `duplicateOf` 看到它之前就丢了：同一 `knowledgeKey`、其余身份字段相同的两个快照 `firstSeen` / `lastSeen` 为 2020-01-01 / 2024-01-01 与 2022-01-01 / 2025-01-01 时，`duplicate.firstSeen` 报 2022，与“`firstSeen` 取最早快照”的文档契约相反；经真实 `collectKnowledgeExperience`（同一来源内合并）在两种行序下都复现。现在合并分支把存活者的 `firstSeen` 取组内最早的非空值（组内全无时保留存活者自己的值），`evidenceRefs` 并集、重复计数与存活者选择未改。③ **有意的行为变更**：`finite()` 现在对 `null` / `undefined` / `""` 返回 `null`（旧实现对 `null` 与 `""` 经 `Number(null)` / `Number("")` 得到 0，`undefined` 本来就是 `null`），因此 `successRate: null` 或 `effectStats.fitnessMean: null` 的 knowledge 行投影为 `null`（“未知”）而不是 0（“0% 成功”），其评分随之变化；这是预期语义，未把 `finite()` 改回。④ **措辞校正（非新缺陷）**：模块头原称重建意味着第三方 `domainStorage.recall()` “cannot widen the answer”，但 `scoredCandidate` 原样携带 `record.source` 与字符串 `record.key`，第三方给出的超长 `source` / `key` 仍会产生大 JSON（一条 20,000 字符的 `source` 与 `key` 约 40 KB）——该暴露在 `HEAD` 上同样存在。现在模块头（以及 `finalizeExperienceRecall` 的说明）改述为：六字段、`state`、`lastOutcome`、计数、日期与证据引用会被重建并夹到声明上限，`source` 与 `key` 原样传递，其大小由提供它们的来源而非本模块决定；不新增截断（朴素截断会重新引入 ① 类碰撞）。回归测试新增 2 个用例：coverage 打平对在两种来源顺序下返回同一 `coverage` 且完整序列化相同（复用 `serializeRecall`），以及同一 key 的两个快照经真实 collector 与两种来源顺序都报最早的 `firstSeen`。⑤ **扩展年份反例**（`lib/experience-recall.js`）：② 引入的 `collapseFacts` 选择，以及 `duplicateOf` 里早就存在的同样选择，都用 `Array.prototype.sort()` 的默认字符串序。`isoOrNull` 返回 `toISOString()`，扩展年份会把它变宽——`isoOrNull("+010000-01-01T00:00:00.000Z")` 是 27 个字符而普通值是 24 个，按码元序 `+`（0x2B）排在 `2`（0x32）之前，于是 +010000 那条被选成“最早”。最小复现：同一条事实的两个快照 `firstSeen` 为 `2020-01-01T00:00:00.000Z` 与 `+010000-01-01T00:00:00.000Z` 时，真实 `collectKnowledgeExperience` 的两种行序与跨来源的两种来源顺序都报 `firstSeen: "+010000-01-01T00:00:00.000Z"`，而契约是最早快照。现在两处都改按文件里已有的 `epoch()`（`Date.parse` 包装）取最早，不做字符串比较；到达这两处的非空值都已过 `isoOrNull`，因此 `epoch > 0`。`duplicateOf`（`exact.map((record) => record.firstSeen).filter(Boolean).sort()[0]`）早有同一假设，一并修正；存活者选择、`evidenceRefs` 并集、重复计数与 `lastSeen` / `state` / `outcome` / `occurrences` 取最新快照都未改，`collapseFacts` 在组内全无 `firstSeen` 时仍保留存活者自己的值、`duplicateOf` 在保留的精确记录都无 `firstSeen` 时仍报 `null`。同时把 `README.md` 里“排序键编码**全部报告字段**”的说法补上限定：`score` 与 `exact` 也是报告字段但不进该键，因为 `compareCandidates` 在查到排序键之前就已用它们分出先后。实测（当前 41 个用例文件）：修正后 41 pass / 0 fail；逐字节等同于当前 `HEAD` 的实现（`git show HEAD:lib/experience-recall.js` 覆盖 `lib/`）40 pass / 1 fail，唯一失败者就是 ⑤ 的扩展年份用例。上面记录的“38 pass / 2 fail”与“18 pass / 22 fail”对应的是当时的 40 用例文件与当时尚未包含第三轮修正的 `HEAD`，已被后续提交取代，不作为当前结果。
- **回归测试**：`test/experience-recall.test.mjs` 共 41 个用例，原有 17 个未改，第三轮累计新增或重写 23 个、第四轮新增 1 个：来源顺序无关与重复调用逐字节一致、单来源保留与最终排序共用同一评分（同一记录旁边出现更新的来源时评分与所选失败不变）、F1 反例（更旧的 B 被保留且排在所有 `occurrences` 1 的普通失败之前）、F2 反例（同事实重复不占 `maxRecords` 名额，存活者的引用并集）、F3 反例（歧义排序键在来源互换下仍确定）、F4 反例（二次 finalize 不改写已返回结果、冻结记录不抛错）、F5 反例（无 `coverage` 的记录按自身文本匹配计分、自带 `coverage` 的记录保留原值）、F6 反例（结果或证据量级不同的记录不被合并）、跨来源合并的引用并集、精确重放扛过扫描窗口与单来源上限、跨来源同内容每组只留一条、同文本不同分组不合并、两来源下各组不超过 `maxEntries` 且每来源不超过 `maxRecords` 并在 `maxRecords + 1` 边界上 `truncated` 正确、缺来源仍进 `unavailable`、空输入各组为空且 `counts` 自洽，以及第三轮五项修正各自的回归（仅 `lastOutcome` / `regressionCount` 不同的两条事实在 `maxEntries: 1` 下不随来源顺序翻转、计数不同的记录不合并、精确快照的 `occurrences` 取最高值、来源级保留丢弃计入 `truncated` / `sources[].dropped`、第三方记录被重建并夹到声明上限且输入不被改写）。第四轮又新增 1 个用例：扩展年份反例——同一条事实的 `2020-01-01T00:00:00.000Z` 与 `+010000-01-01T00:00:00.000Z` 两个快照，经真实 `collectKnowledgeExperience` 的两种行序与跨来源的两种来源顺序都必须报 `firstSeen: "2020-01-01T00:00:00.000Z"`，且 `lastSeen` / `state` / `occurrences` 仍取最新快照；把该用例分别只修 `collapseFacts` 或只修 `duplicateOf` 也各自失败，证明两处都被覆盖。实测（当前 41 个用例文件）：修正后 41 pass / 0 fail；逐字节等同于当前 `HEAD` 的未修正实现（`git show HEAD:lib/experience-recall.js` 覆盖 `lib/`）40 pass / 1 fail（唯一失败者即该扩展年份用例）。第三轮记录的“18 pass / 22 fail”对应的是当时的 40 用例文件与当时尚未包含第三轮修正的 `HEAD`，已被后续提交取代，不作为当前结果；第三轮上一版实现未提交、只存在于本地，其上的对照运行同样不作为可复现的验证结果记录；第三轮新增的 5 个回归用例各自对应的旧行为见上面五项修正中的探针输出。
- 文档（本轮）：`README.md` 的 2.3 节改为说明三组结果共用一个逐条记录的纯函数评分（四项权重，最高 0.95）、单来源保留与最终排序用同一个值、精确 `knowledgeKey` 重放优先占位但仍受 `maxRecords` 上限、完整排序键编码全部报告字段、合并只发生在描述与整组已记录结果/测量都相同时、`duplicate.occurrences` 取同一 key 的最高快照、`truncated` 也覆盖来源级丢弃（`sources[].dropped`），并说明来源交来的记录会按已知投影字段重建并夹到声明上限内；模块头同步更新触发入口（自主观察者经 `evolution_propose`）、`maxConsidered` 不是硬上界以及上述语义。
- **发布状态**：`release/` 里当前固定的 rc.12 产物，以及 `docs/evidence/` 里两个官方宿主的验收证据，针对的都是**本改动之前**的内容。因此 `npm run pack:check` 与 `test/release-pin.test.mjs` 现在必然失败，必须按 `RELEASE.md` 重新打包、重跑 `dsh-0.2.0-rc.2` 与 `dsh-0.2.1-alpha.1` 两个真实宿主验收并重新固定之后，本改动才算可发布；在此之前不得引用这两个验收数字，也不得手工改写固定点。
- 本候选的固定产物、两个官方宿主验收证据与校验和分别见 `release/manifest.json` 与 `docs/evidence/dsh-0.2.0-rc.2.json` / `docs/evidence/dsh-0.2.1-alpha.1.json`；`npm run pack:check` 与 `test/release-pin.test.mjs` 会核对“工作树内容 = 固定内容 = 两个宿主验收所针对的内容”。本轮未创建 tag、未进行外部发布；`0.2.0-rc.11` 及更早的 tag、发布附件与产物字节保持不变。

## 0.2.0-rc.11 — 写入路径与保留计划的重复工作（四轮，含撤回）

本候选在 `0.2.0-rc.10` 之上收束四轮“删除重复计算、重复复制与重复遍历”的改动。生产 delta 只涉及 `lib/dockyard-domain/memory.js`、`knowledge.js`、`observation.js` 与 `lib/domain-storage.js`；`orchestrator`、`guard`、`registration`、`promotion-include`、`archive-stage` 无源码改动，持久化格式、认证、fsync、事务与回滚、跨进程锁、promotion 门禁与授权边界一律未改。

- **冷档案记录路径**（`memory.js`、`knowledge.js`）：`#sourceMatches()` 以 `#mergeArchived(..., { copy: false })` 扫描来源集合的完整历史（先比存储 key，未命中才用新增的 `knowledgeKeyOf()` 重算身份），`#knowledgeEntryFor()` 只 clone 命中的那一行而不是为一次查找深拷贝整段冷 knowledge 档案，`#append()` 把已解析出的 `previousKnowledge` 直接交给 `#upsertKnowledgeUnlocked()`。10,000 行冷档案上 `recordObservation` 的 knowledge 路径按两半分别实测：265.656 → 133.932 ms（墙钟 −49.58%、CPU −52.23%），再 133.932 → 46.573 ms（边际 −65.23%），相对 rc.10 累计 −82.47%；双档案 `port.observe()` 累计 562.03 → 284.35 ms（−49.41%）。公开的 `history('knowledge')` 读取路径与 recall 未改动（对照组 +0.62% / −1.85%）。数据见 `docs/performance/experience-recall-archive.md` 与 `knowledge-lookup-copy.md`。
- **活动档案扫描与逐行身份**（`memory.js`、`knowledge.js`）：reconcile 对活动档案的扫描结果按 `collection + basename + dev + ino` 记入进程内备忘（命中还要求 size 与纳秒 mtime 相同，上限 32 条、LRU 淘汰），一次事务里对硬链接暂存镜像与提交后活树的两次扫描只在首次真正读盘（同一事务 reconcile 合计 123.399 → 1.805 ms，−98.54%）；`knowledge.js` 的两处十六进制折叠从 `giu` 改为显式 `a-fA-F` + `gu`，且只在没有任何维度信号时才做 explicit key 的完整文本规范化。相对 rc.10，双冷档案 `port.observe()` 573.434 → 136.830 ms（−76.14%）。数据见 `docs/performance/write-path-reconcile-and-identity.md`。
- **保留计划**（`memory.js`）：`#knowledgeRetentionPlan()` / `#retentionPlan()` 的每条来源记录只在累积遍规范化一次（无知识身份的行在同一次遍历写入 `retainedEntries`，折掉原来的第二次保留遍历），分类循环直接查同一个 Set；删除 knowledge 种子、knowledge 计划结果与出计划处的三处冗余深拷贝；删除只回答“累积遍已经回答过的布尔问题”的中间版本按行备忘。真实 `compact()` 链路 A/B/B/A（基线 `b7547f8`，2 000 / 10 000 / 40 000 冷行）：规划墙钟 −35.9% / −37.8% / −38.1%（CPU −30.1% / −37.3% / −36.3%），含档案重写 −27.1% / −24.1% / −22.9%。同一改动自身的边际（对比含备忘的上一版）是批间波动量级：规划阶段墙钟 −0.9% ~ −2.2%，写入阶段墙钟 −0.9% ~ +1.1%，CPU 为 −4.0% ~ +2.0%；删除备忘的依据是状态与内存（40 000 冷行下 Map 结构 0.91 MiB、含独占可保活对象图 9.32 MiB 的暂态），而不是这点时间。数据见 `docs/performance/retention-plan-cost.md`。
- **加载投影**（`memory.js`、`observation.js`、`domain-storage.js`）：两个加载器新增 `{ snapshot: false }`（默认行为不变），`createMemory()`、`hydrate()` 的观测 store 与 store 自己的 `record()` 四条“构建整份热投影后丢弃”的调用链不再付这次深拷贝；观测 store 改为按文档化的窄读从共享 Memory 取 `observations` 一列。整树 A/B（基线 `741b749`）：CPU 29 316.7 → 26 687.5 ms（−8.97%）、每写中位耗时 97.81 → 89.19 ms（−8.81%）、总墙钟 −7.02%，每写少构建 4 份 Memory 投影（可序列化体积 2 136 650 → 427 381 B）。数据见 `docs/performance/load-projection.md`。
- **独立对抗式复核发现并修正的真实分歧**：加载投影的第一版只在“真正执行了加载”的路径上做冷历史强转，而 `loaded` 在投影抛错前就已置位，于是 `load()` 失败后下一次 `record()` 会绕过冷历史检查成功落盘（基线两次 `TypeError`、落盘 0 条，缺陷版第二次成功落盘 1 条）——修正为 `#projection(snapshot)` 在每条返回路径上都执行该读取。活动扫描备忘的第一版让记录侧与备忘共享 `ActiveKeys` 的 `Set`，暂存追加会污染旧 inode 的备忘录（逻辑键计数少计）；逐行身份的字符串折叠只在 NFKC 管线内等价，差异码点恰为 `U+017F` / `U+212A`，生产锚与注入用例随之固定。保留计划的第一版折掉了分类循环中那次“值已不再使用”的时钟读取，删除它会把同一知识身份组内的保留行从 `dated` 翻成 `timeless` 并写出不同归档字节，因此该删除被撤回。
- **明确放弃的候选**：按维度提前短路身份比较（上界仅第 6 维约 7% 加 hash 6.9% ≈ 身份成本的 14%，且把行为换成“维度相等”）；跨调用缓存 `#readArchiveSync()` 的整段解析结果（每次写入约 56 ms 的机会，但要把 10,000 行对象长期留在进程内）；融合 `normalizeText()` 的顺序短语替换（`network error → network-error → network-failure`，一次替换会变值）；以及在“跳过投影”之外删除 `schema.parse` / `toJsonProjection` / `fsync` / 未接入实时循环的 `lineage.load()`。
- **等价性与历史锚点**：三处改动都以固定产物为基线做差分，`lib/` 是随包分发路径，因此差分基线只从 `release/` 中已提交的产物取。`test/domain-storage/load-projection-*.js` 新增整棵 `lib/` 树的 7 片段反转表（3 个文件）并覆盖持久化字节、失败路径与并发契约；`test/dockyard-domain/knowledge-identity-equivalence.test.js` 的基线由“当前固定点”改为显式锚定 `release/dsh-evolution-0.2.0-rc.10.tgz`，重新固定后不会再退化成自我比较；rc.7 与 rc.8 锚点（`housekeeping-baseline.js`、`archive-index-baseline.js`、`domain-storage-baseline.js`）仍逐字节成立。
- **收益边界与已记录的偏差**：备忘的收益与“一次事务里被重复扫描的活动档案字节数”成正比，跨进程重启后的首次 `load()` 仍完整扫描（恢复面本身）；它同时长期保留条目深拷贝（实测每 10,000 行活动键约 0.7 MiB，条目数上限 32）。身份改动的收益与每次写入被重算身份的冷行数成正比，无冷行时未证实可测收益。保留计划的等价性主张限于已测量语料与相同/冻结的起始时钟：被折叠的那次逐行时钟读取会让此后计划的时钟派生戳记前移已删除的读取次数（索引戳记，以及同一进程内后续计划的 `occurredAt` 排序输入），这一点由时钟契约用例钉住并作为已接受偏差记录。跳过整份投影会改变“不可投影值”的报错时机：纯领域调用晚到第一次真正投影时才报同一个 `RangeError`，而官方端口在 `openDomainStorage()` 之前就已用 schema 拒绝该文档。
- 文档：`docs/performance/` 新增 `knowledge-lookup-copy.md`、`experience-recall-archive.md`、`write-path-reconcile-and-identity.md`、`retention-plan-cost.md`、`load-projection.md` 与对应原始数据（含撤回记录、失败记录与复现命令）；同一轮校正了 rc.7 锚点产物 `lib/dockyard-domain/memory.js` 的字节数（`175,320`）、并发加载返回值的表述、以及若干把“未测得收益”写成“没有收益”的表述。
- 本候选的固定产物、两个官方宿主验收证据与校验和分别见 `release/manifest.json` 与 `docs/evidence/dsh-0.2.0-rc.2.json` / `docs/evidence/dsh-0.2.1-alpha.1.json`；`npm run pack:check` 与 `test/release-pin.test.mjs` 会核对“工作树内容 = 固定内容 = 两个宿主验收所针对的内容”。本轮未创建 tag、未进行外部发布；`0.2.0-rc.10` 及更早的 tag、发布附件与产物字节保持不变。

## 0.2.0-rc.10 — 按需经验检索（无模型、无轮询）

- **新增 `lib/experience-recall.js`**：显式进化动作触发、纯函数、全部上限制在模块内的只读经验检索。使用已有的 canonical knowledge（`state` / `lastOutcome` / `effectStats` / `trend` / evidence）与本地 durable failure memory，输出 `resolved` / `failures` / `candidates` 三组、`duplicate` 精确重放与 `advice`；默认每组最多 3 条、每来源最多 12 条、单字段 160 字符、2 条证据引用、扫描最近 2000 条，调用方只能收紧不能放宽。
- `evolution_propose` 在返回中附带 `experienceRecall`，`evolution_history` 新增可选 `query` / `target` / `impactScope` 返回同一结果；`inspect`、measurement、autonomous observer 与定时器不触发检索（单测断言 `recall` 调用次数）。`experienceRecall: false` 可整体关闭。
- 领域端口的 `recall` 是唯一新增读取方法；检索不写入、不改变数据格式、不改变 promotion 授权与门禁。domain 存储缺失或读取失败时降级为本地 failure memory，并在 `unavailable` 中显式报告，而不是当作“没有历史”。
- 负向证据现在带上它适用的 target（`#bridgeOutcome` 写入 `scope`），因此同一个 target 的历史失败可跨会话被检索；原始失败文本仍按既有边界在进入领域存储前脱敏。
- 因宿主的 `#bridgeOutcome` 与 `lib/domain-storage.js` 位于两个固定基线锚点之下，两处逆向重建各自新增了一条显式 reversal 记录（只读 `recall` 方法与被反向重建的同一段源码），锚点仍逐字节对应固定产物。
- 新增 `test/experience-recall.test.mjs`（17 个用例：分类、精确重放（含超出扫描窗口的旧记录）、上界、来源不可用时降级、`__proto__` 与损坏行、真实 `storageDomain` 端到端回读、未签名事件仍拒绝作答）。
- 文档：`README.md` 重写为面向用户的产品说明（定位、能力、场景、安装、配置、使用、限制），`AGENTS.md` 重写为与当前实现一致的开发约定。两者不改变任何运行时行为、API 或数据格式。

## 0.2.0-rc.9 — 默认写入路径的重复工作

- **恢复收尾的第二次文档校验**：`installPending()` 收尾写入的文档由上一步 `schema.parse(domain.global.get())` 的结果（已校验并投影的 `pending.aggregate` / `pending.applied`）与两个固定字面量（`schema: 1`、`pending: null`）组成，再解析一遍不可能拒绝第一个 parse 没有拒绝的文档，只是把整份 aggregate 又走一遍。必须在安装暂存文件之前完成的整份文档校验没有移动，仍由上面那次 parse 承担。
- **`stateStore.update` 的冗余深拷贝**：入参先被 `structuredClone` 克隆一遍，而 `aggregateSchema` 的 `toJsonProjection` 本身就产生全新深值；交给这个 store 的 updater 都是纯展开，从不改写参数。
- **`inlineSerialization`**：该 store 现声明 `inlineSerialization: true`，`EvolutionMemory.#save()` 不再先做一次 `snapshot()` 全量深拷贝。`PORTS.md` 要求的“transaction 在调用时同步捕获全部 payload 字节”由 `update` 内联的同步 JSON 投影满足，等价测试中有“已提交文档不被后续写入原地改写”的断言守护该契约。
- 三项合起来把一次保存的“浅视图/快照深拷贝 → 入参深拷贝 → JSON 投影深拷贝”减为“浅视图 → JSON 投影深拷贝”，落盘字节不变。可复现 3 对严格交替 A/B（CPU 中位数 35277.426 → 31743.330 ms，**−10.02%**，两侧范围不重叠；墙钟 −5.96%）、等价性依据、收益边界，以及两项**已被击穿并撤回**的方案（`catchall(z.json())` 的非遍历替换：16,411 个差分输入、441 个“旧拒绝/新接受”；删除 `hydrate()` 里“死”的 observation store：它读取的 `memory.hasColdHistory` 会强转 `coldArchives` 条目，删除后损坏状态之后的第一次提交会被静默接受）见 `docs/performance/domain-write-path.md`。
- 本候选已在本地固定（`release/dsh-evolution-0.2.0-rc.9.tgz`）并重跑两个官方宿主的完整验收；未创建 tag 或进行外部发布。`0.2.0-rc.8` 及更早的产物、校验和与固定点保持不变。

## 0.2.0-rc.8 — journal boundary、archive index 单次解析与 housekeeping 开销

- **Promotion journal 边界**：doctor 与恢复共用 `checkJournalBoundary`；仅接受 `file` / `path` 记录，目标限于 `pluginRoot` / `presetDir` / `archiveDir` 且不得指向 promotion 状态目录，不以 `dataRoot` 扩大范围。`symlink` 等不支持的记录形状现报 `blocked` / `state-unknown`、`recoverable=false`，不再提供恢复必然拒绝的 `promotion-journal-recover`；边界拒绝保留 journal，缺失 `stateDir` 或 `stageDir: 42` 等原先触发 `TypeError` 的非法值返回明确拒绝原因。修正 README / COMPATIBILITY 与 doctor 摘要的描述。

- **Archive index 单次解析**：reconcile 与 compact 重建共享一次 JSONL 分行/解析，保留索引字段、活动键、轮转字节与损坏行处理。等价测试使用固定产物中的完整旧实现，并以带形状断言的逆向重建证明字节一致；重新固定包含新实现的产物后仍保留基线，移除重复 vendored 源码。可复现性能数据与收益边界见 `docs/performance/archive-index-single-parse.md`。

- **Housekeeping 开销**：`#performHousekeeping()` 在每次保存时执行，此前为每条被退休记录线性扫描 tombstones，去重对每个被删条目各做一次 `indexOf`/`splice`，并在规则 4 与规则 5 中重复派生同一条目的指纹。现在每次 pass 只建一次 tombstone 索引（记录 id / fingerprint / candidate fingerprint，退休时增量维护），缺指纹的记录在同一次 pass 内只派生一次，去重改为一次性原地压缩。所有偏离常规形状的输入仍逐字节保留原语义：tombstones 出现假值或非对象元素时退回原来的线性扫描与真假判断，`fingerprint: null` 仍按 `candidateFingerprint ?? fingerprint ?? 派生` 继续派生，构造 tombstone 或转换字段抛错时保留中止前已完成的删除。两轮独立对抗式复核各自找到真实分歧（延迟删除、`null` 指纹短路、假值 tombstone、抛错时的部分删除），修复后都已固化为回归用例。多规模可复现 A/B、收益边界与默认配置未观察到收益的结论见 `docs/performance/housekeeping-save.md`。

- 本候选已在本地固定（`release/dsh-evolution-0.2.0-rc.8.tgz`）并重跑两个官方宿主的完整验收；未创建 tag 或进行外部发布。`0.2.0-rc.7` 的产物、校验和与固定点保持不变。

## 0.2.0-rc.7 — failure memory integrity

- 修复 file 后端失败记忆的损坏输入路径：`entries` 中出现非对象记录、或记录嵌套超过加载边界（64 层；`snapshot()` 克隆在这之前会因过深而栈溢出）时，插件不再在启动时崩溃，而是像解析失败 / 结构失效一样隔离原文件、以空 memory 继续并留下可查询 warning；doctor 与运行时使用同一个判定函数，不再出现“运行时拒绝、doctor 报 ok”。
- 从旧数据恢复、缺少 `signature` 的记录改为按整条内容派生身份（深度受限的稳定序列化）：不同记录不再因缺失键被静默合并（`compact()` 曾把合并结果写回磁盘），完全相同的记录仍会去重。
- 显式 `signature` 只接受非空字符串；其它值改按 `signature()` 计算，避免 `record()` 的保留键与实际存储键不一致。
- `record()` 的保留不再可能裁掉本次写入：时钟回拨或异常 `lastSeenAt` 使新记录排在满仓之后时，淘汰最旧记录而不是丢掉刚观察到的失败，返回值不再因自身的裁剪而缺失。
- 加载时拒绝 JSON 无法保真表示的值（±Infinity/NaN、-0）并按损坏状态隔离原文件；写入路径把非有限数规范化为字符串、-0 规范化为 0，避免插件自己写出下次启动会被拒绝或与其它记录共享身份的记录。
- 加载时检测 JSON 数字字面量的精度丢失（如 `9007199254740993`、`1.0000000000000001`、`1e-400`）：`JSON.parse` 之后原文差异已不可观察，因此对原文做精确十进制比较，命中即按损坏状态隔离原文件，doctor 同步报 `degraded`。
- 写入路径把 `undefined` 数组元素/空洞与 `undefined` 属性规范化为落盘后的形状（`null` / 删除），使身份在写入、重载、再写入之间保持一致。
- 解析前检查对象的重复键（含转义解码后的键名）：重复键在 `JSON.parse` 中后者覆盖前者，不同原文会得到相同记录；命中即隔离原文件。
- 严格 UTF-8 解码内存文件：非法字节不再被替换字符“修复”而与其它记录合并，命中即隔离并保留原字节。
- `compactValue` 改用 `Object.fromEntries` 写回对象属性，`__proto__` 自有属性不再被原型 setter 吞掉。
- 保持 BOM 文件的既有语义：UTF-8 BOM 不属于 JSON，严格解码保留它以便解析失败并按损坏状态隔离，运行时与 doctor 一致，不再出现“运行时接受、doctor 报 degraded、保存时静默去掉 BOM”的分歧。
- 保留 schema 1 格式、`record()` 的重复语义（`count` 递增、`firstSeenAt` 与模式身份不变）、`tmp`+`rename` 原子写入与隔离恢复语义。
- 本候选仅在本地固定与验收，未创建 tag 或进行外部发布。卸载/重装后 memory 文件哈希变化的调查结论（属预期的 `count`/`lastSeenAt` 更新，非持久化缺陷）见 `docs/evidence/memory-hash-investigation.md`。

## 0.2.0-rc.6 — redundant work removal

- 删除同一调用路径中重复执行的工作：语义 GC 不再为每条可退休记录线性扫描整张 canonical 表；失败记忆 `record()` 与加载不再为丢弃的返回值深拷贝整份记录；observation 过滤不再逐条规范化同一查询词；strategy 与 capability 快照不再为取计数重复生成整份列表。
- 保留持久化格式、认证、fsync、事务、恢复、回滚与跨进程锁语义，官方 DSH 零源码 patch；历史 tag 和发布附件不变。
- 事件同步路径的两项候选优化经三轮独立对抗式审查后**整体撤回**，生产代码恢复基线行为：标记表摘要复用被“端口存活期间经官方句柄回退标记”和“同一对象原地修改后写入失败”两处反例击穿；恢复安装的“只校验使用到的字段”被“被拒绝的提交已把暂存文件装进实时归档树”击穿。两项都在真实官方 JSON 后端复现，稳态与带新事件的 `flush()` 因此都没有收益。
- 可复现前后对比（3 轮交替、中位数）：canonical 3000 时语义 GC 94.475 → 67.519 ms（−28.53%）；`record()` 重复条目 1.1321 → 0.7594 ms（−32.92%）；带查询词的 observation 列表 1.3183 → 0.5106 ms（−61.27%）；`strategy.snapshot()` 3.0507 → 1.5348 ms（−49.69%）；`capability.snapshot()` 0.8837 → 0.4866 ms（−44.94%）。收益边界、撤回记录、反例与原始数据见 `docs/performance/redundant-work.md`。

## 0.2.0-rc.5 — reliability fixes

- 保留 proposal 快照，在 Trial 首次运行时修改前同步捕获恢复基线；正常 propose→trial 宿主加载不再误报恢复失败。基线不在后续 inspect、measure 或清理时重建，Trial 期间真实并发漂移仍拒绝恢复并保留目标锁。
- 服务清单读取异常标记为不可用，拒绝以两份空清单证明恢复；普通 service lookup 的容错行为与正常未绑定声明保持兼容。
- 保留 stop/undefine 回执、安全守卫、二次确认、Promotion、Canary、恢复和回滚语义；官方 DSH 零源码 patch，历史 tag 和发布附件不变。
- 七项边界回归及真实双宿主探针覆盖本次修复；发布链继续要求 Node 22/24、完整测试、固定产物、来源追溯、远端 CI、CodeQL 和发布后验收。结果与剩余风险见 `docs/evidence/rc5-release-audit.json` 与 `docs/core-reliability.md`。

## 0.2.0-rc.4 — final local performance candidate

- 收敛领域查询元数据投影、运行时检查投影、签名排序键复用、冷历史诊断、事件桥证据分块恢复五轮优化，保留全部历史基准、失败记录和差分回归。
- 统一源码、固定 tarball、校验和、manifest 与两个官方宿主的完整验收证据；未降低发布验证要求。
- 本候选仅在本地固定，未创建 tag 或进行外部发布。可复现结果与收益边界见 `docs/performance/final-candidate.md`。

## 0.2.0-rc.3 — performance candidate

- 官方领域查询保留完整历史读取、去重和计数，仅深拷贝最多 50 条返回记录；
  三轮同负载 CPU 减少 30–49%，数据和收益边界见 `docs/performance/domain-query.md`。

- 在每个 agent step / 工具结束的事件同步中，移除重复 JSON 解析，并仅为
  未提交事件构造 DTO；全部历史记录仍逐条验证 MAC、writer 和同 ID 冲突。
- 可复现多规模数据与适用范围见 `docs/performance/domain-replay.md`。
- Reuse archive directory lookups within one index load on the official domain
  observation path; retain fresh discovery on every subsequent load.
- Preserve archive reconciliation, checksums, MAC verification, fsync and
  pending/final transaction semantics; no official DSH source changes.
- On the reproducible 256-segment workload: median observation latency -42.61%,
  process CPU time -79.62%, directory enumeration calls -92.49%.
- 历史发布及发布后双宿主验收记录见 `docs/evidence/rc3-release-audit.json`；本轮不修改历史 tag 或公开资产。

## 0.2.0-rc.2 — release candidate

Supported hosts: DSH `0.2.0-rc.2` and `0.2.1-alpha.1` (exact alternatives),
Node `^22.19.0 || >=24.0.0`. Not published to npm.

本候选修复两条 CodeQL high：shell 守卫的多项式回溯，以及指标投影的弱随机兜底 ID。保持核心 Evolution 流程与显式指标身份，重新执行双宿主真实验收。发布链验证 sourceCommit 的实际包内容，确保 tag、源 commit、manifest 与产物内容一致。

### Added

- **A source-commit pin.** `npm run release:publish` now records `sourceCommit`
in `release/manifest.json`, and the release workflow requires it: a new release
cannot be published unless the pin names a commit in the tagged history. The
check is `scripts/release/verify-provenance.mjs`, covered by
`test/release-provenance.test.mjs`.
- **Code scanning.** `.github/workflows/codeql.yml` runs CodeQL for
`javascript-typescript` on `main`, on every pull request and weekly, and uploads
the SARIF results to GitHub code scanning.

### Changed

- **The release workflow can no longer overwrite a published asset.** It refuses
to touch a release that is already published or already has assets, uploads
without `--clobber`, and downloads the assets GitHub ends up serving to re-verify
them against the pin. `workflow_dispatch` gained a `dry_run` input that runs
every check and touches nothing.
- **The release workflow verifies tag, commit, manifest and checksums before
attaching anything.** It checks out full history (so the pinned source commit
can be walked) and fails when the tag does not match the version, the checked-out
commit, the pinned source commit or the pinned content.
- **GitHub Actions now run on Node 24.** `actions/checkout` and
`actions/setup-node` move to `v7`, `actions/upload-artifact` to `v7` and
`pnpm/action-setup` to `v6`, which removes the `Node.js 20 is deprecated`
runner warning the previous releases emitted.
- **`test/workflows.test.mjs`** now locks the release guarantees, the CodeQL job
and the action runtimes instead of only the job names.

### Notes

- `lib/guard.js` 使有序命令/写动词在互不重叠的候选区间内匹配，保留导出的 `RegExp` 接口并消除无界回溯，重定向去掉可重试的数字/空白前缀；保留 deny/allow 决策并增加带子进程硬期限的风险回归。
- 指标兜底身份使用 `crypto.randomUUID()`，同一投影的 `id` 与对应 `taskId` / `goalId` / `agentId` / `sessionId` 一致；调用方身份优先级不变。
- `sourceCommit` 必须来自已提交的包内容，且其 git 对象摘要等于 tag 树与 tarball，祖先关系不再是唯一来源校验。
- 原同名 rc.2 draft/tag 经维护者授权重建；旧记录保留，历史 rc.1 tag 和资产不变。
- The `v0.2.0-rc.1` tag points at a commit whose committed artifact differs from
the bytes that were published under that release. The hardened workflow now
fails on exactly that mismatch. It is recorded in `RELEASE.md` as a known risk of
the historical release; rewriting the tag or the release is out of scope.

## 0.2.0-rc.1 — release candidate

Supported hosts: DSH `0.2.0-rc.2` and `0.2.1-alpha.1` (exact alternatives),
Node `^22.19.0 || >=24.0.0`. Not published to npm.

This candidate contains **no runtime change**: the shipped `lib/` is exactly
`0.2.0-dev.6`, re-verified end to end on both hosts. It adds the release and
verification layer that turns that state into a reviewable artifact.

### Added

- **A release pin: `release/manifest.json` + the released tarball.** The bytes
  that get published are committed and verified rather than rebuilt. Packing is
  only byte-stable within one npm version (see *Fixed*), so one artifact is
  stored: `npm run release:publish` copies the build into `release/`, records
  its `sha256` and its environment-independent `contentSha256`, and
  `npm run release:verify [<tarball>]` checks either one. `--content-only`
  checks a locally rebuilt tarball, whose bytes may legitimately differ.
- **`npm run pack:check`** replaces the bare `npm pack --dry-run`: it fails on
  a pack that is not byte-stable in this environment, on an archive that is not
  exactly `package.json#files`, on a non-canonical file mode, on shipped text
  carrying a local home path or credential-shaped material, on
  `package-lock.json`/`package.json` drift, on a version that is not a
  pre-release, on a README that documents a superseded version, on a missing
  CHANGELOG entry, on missing install/doctor/upgrade/rollback/uninstall
  instructions — and on a `release/`, `docs/evidence/` or working tree that no
  longer describes the pinned artifact.
- **A content digest instead of a byte-only guarantee.** The archive is read
  with Node's `zlib` and a minimal ustar reader (no external `tar`), and
  `contentSha256` covers every entry's path, mode and content. This is what the
  acceptance evidence, the pin and the CI check across platforms.
- **A committed host-acceptance harness**
  (`scripts/acceptance/run-host-acceptance.mjs`). It installs the requested
  official DSH release into a throwaway runtime, installs the packed tarball
  through the official plugin CLI into a fresh `$DSH_HOME`, and drives the real
  host through the CLI doctor, the core
  `inspect→propose→trial→measure→revert` flow (requiring proven runtime
  recovery), the official pluginManager disable/enable semantics, CLI
  uninstall/reinstall with data retention, the README upgrade and rollback
  flows (a re-versioned build of the same tree, then the current tarball), real
  promotion with a second confirmation gate, startup-canary commit across a
  restart, and a canary rollback that removes only the new candidate. Its
  evidence records both the bytes it installed and the content digest, with
  local scratch paths redacted.
- **Committed acceptance evidence** for both supported hosts:
  `docs/evidence/dsh-0.2.0-rc.2.json` and
  `docs/evidence/dsh-0.2.1-alpha.1.json`.
- **GitHub CI** (`.github/workflows/ci.yml`): unit tests on Node `22.19.0` and
  `24.x`, a packaging job (byte stability, allow-list, canonical modes, the
  committed pin, a `--content-only` check of a locally rebuilt artifact, and a
  doctor start with no host packages present), and a per-host acceptance job
  that also asserts its evidence matches the pinned content.
  `test/workflows.test.mjs` parses both workflow files, pins the CI job set and
  the accepted host matrix to the declaration, and fails if the release
  workflow could publish anything other than a draft, rebuild the released
  bytes, or reach npm. `test/release-pin.test.mjs` checks the pin against the
  committed artifact and the working tree without running `npm pack`.
- **Tag-triggered release workflow** (`.github/workflows/release.yml`) that
  verifies the tag against the version, verifies the pinned artifact, and
  attaches exactly those bytes to a **draft** GitHub release. It deliberately
  does not rebuild: a rebuild on the runner would have different bytes from the
  artifact the acceptance ran against.
- **`RELEASE.md`** with the artifact list, the reproduction steps, what
  "reproducible" does and does not mean here, and the remaining release risks.

### Fixed

- **`npm test` did not run on Node 22 or 24.** `node --test test/` treats the
  argument as a module path on those versions and failed with
  `Cannot find module '.../test'`, so CI could never go green on the declared
  engine range. The suite now uses explicit globs
  (`node --test "test/**/*.test.mjs" "test/**/*.test.js"`), verified on Node
  `22.19.0` and `26.10.0`. As a side effect of the same fix,
  `test/full-cross-session.integration.mjs` — a real integration test that the
  old command silently never ran — is now discovered and passes (renamed to
  `*.integration.test.mjs`).
- **The tarball used to depend on the checkout's umask.** `npm pack` records the
  on-disk mode, so three files that happened to be `0600` in the development
  tree produced a different hash than the same commit in a fresh `git clone`
  (`0644`), while git tracked no such difference. Packaging now copies exactly
  the declared entries into a staging directory and normalises modes to
  `0644`/`0755`.
- **The "reproducible tarball" claim was wrong across npm versions.** The same
  tree packs to different bytes under npm 10 and npm 11 — the compression runs
  through the bundled zlib. Measured: `46f6e4a4…` with npm `10.9.3`, `040e0d9e…`
  with npm `11.19.1`, with byte-identical unpacked files and identical
  uncompressed tar size. The guarantee is now split honestly: byte identity
  within one environment, `contentSha256` everywhere, and one pinned artifact
  for what is actually published.
- **`lib/`-only runtime files no longer ship the release tooling.**
  `package.json#files` now names `scripts/doctor.mjs` and
  `scripts/import-evolution-data.mjs` instead of the whole `scripts/`
  directory, so the acceptance harness and release scripts stay out of the
  user-facing bundle (48 entries instead of 56).

### Notes

- The doctor still reports `degraded` immediately after a fresh install
  (`data.root` is created on first run); the post-boot diagnosis is `healthy`.
- Nothing was added to `peerDependencies`: `0.2.1-alpha.1` remains supported
  only because the full acceptance passes on it.

## 0.2.0-dev.6 — superseded by 0.2.0-rc.1

Supported hosts: DSH `0.2.0-rc.2` and `0.2.1-alpha.1` (exact alternatives),
Node `^22.19.0 || >=24.0.0`.

### Changed

- **The service inventory no longer depends on a private Cordis method.**
  `ctx.reflect._getImpl()` is replaced by the documented `ctx.reflect.store`
  ("service implementations, keyed by isolation label", with the exported `Impl`
  type) plus the documented `Context.isolate` key. The private method is kept
  only as a fallback for a host where `reflect.store` is unreachable, and the
  doctor records which path answered (`public: ctx.reflect.store +
  Context.isolate` on both verified hosts). Verified equivalent to
  `_getImpl(name, false)` for bound, unbound, isolated and disposed providers.
- **The promotion gate no longer trusts a numeric `FiberState`.** `FiberState`
  is a `const enum`, so it is erased from the published cordis runtime and
  `state !== 2` was an unverifiable literal. `fiberIsActive()` decides ACTIVE
  from the documented `uid`, `store` and `inertia` fields, asserted equal to
  `state === FiberState.ACTIVE` across every lifecycle transition
  (PENDING/LOADING/ACTIVE/FAILED/DISPOSED/UNLOADING) against the real package.
- **The mounted promoted row is resolved through the loader's public API.**
  `EntryTree.store[rowId]` is replaced by `EntryTree.resolve(rowId)`; the
  verify path awaits the row's fiber (`Fiber.await()`) so an in-flight
  transition is settled before the activity decision, and a failed activation is
  reported as inactive with its own cause.
- **`lib/cordis-compat.js` is the single source of truth for host-surface
  dependencies.** The runtime readers and the doctor consume the same classified
  table (public / undocumented / private, owning package, what is read, the
  public replacement, or the recorded reason why none exists).
- **`host.version` now reports whether the found host is one of the versions
  verified by a real acceptance run** (`verified`, `verifiedHosts`), derived from
  the declared alternatives so the answer cannot drift from the declaration.

### Added

- DSH `0.2.1-alpha.1` is a verified supported host. It was accepted only after
  the full acceptance run passed on it, against a fresh `$DSH_HOME`: install,
  boot, all 9 tool registrations, in-session and CLI doctor, core
  `inspect→propose→trial→measure→revert`, execution-bridge fault injection with
  an idempotent repair, restart recovery, promotion to `canary-observing`, stable
  commit, canary rollback, interrupted-promotion recovery, fail-safe on a
  `rollback-failed` journal, unsupported-host blocking, disable/enable,
  uninstall/reinstall with data retention, and a final doctor.
- `test/cordis-compat.test.mjs`: contract tests against the real installed
  cordis / loader / official Include packages — `serviceImpl` equivalence with
  `_getImpl`, the isolate-symbol identity assertion, `fiberIsActive`
  equivalence across all six lifecycle states, the recorded surface
  classification, a real promoted-Include mount with verify/health, and a torn
  composition failing closed.
- A regression test proving the doctor CLI starts with **no host package
  resolvable** (the bundle is copied without any `node_modules`), so a
  reintroduced host import in the doctor's import graph fails in CI instead of
  only in a real install.
- A regression test asserting no `lib/` file decides a fiber state from a
  numeric literal, and one asserting the declared support matrix equals the
  verified host list.

### Fixed

- **The service-inventory change must not put a host import into the doctor's
  import graph.** A first attempt imported `@deepseek-ai/cordis` inside
  `lib/cordis-compat.js`, which broke the doctor CLI in a real install
  (`ERR_MODULE_NOT_FOUND`) while the plugin itself still booted — the same
  constraint that makes `js-yaml` a bundle dependency. The module now imports
  nothing from the host: it takes the authoritative `Context.isolate` from the
  bundle entry at boot, falls back to the registered
  `Symbol.for('cordis.isolate')` key cordis itself builds, and the regression is
  pinned by a test that starts the doctor with no `node_modules` present.
- **`ctx.registry.values()`, `ctx.reflect.props`, `Fiber.getEffects()` and the
  `Fiber` lifecycle fields were misreported as non-public.** They are documented
  members of the exported cordis classes, so they are now classified as public
  and no longer counted as upgrade risk; only `ctx.events._hooks` and the
  `_getImpl` fallback remain private.

### Notes

- `scripts/import-evolution-data.mjs` is unchanged: staged, SHA256-verified,
  atomic, idempotent imports that refuse to merge differing source content.
- Known non-blocking limits are reported by every diagnostics run
  (`degradedCapabilities`): advisory domain evaluator, `continuous/` and
  `governance/` not wired into the live loop, host-only promotion through a
  cooperative (non-sandbox) gate, disabled legacy adapters, and the recorded
  private/undocumented surfaces listed in `COMPATIBILITY.md`.

## 0.2.0-dev.5 — unreleased

Supported host: DSH `0.2.0-rc.2` (exact), Node `^22.19.0 || >=24.0.0`.

### Added

- **Model-free diagnostics.** `lib/diagnostics.js` plus a
  `dsh-evolution-doctor` command (`scripts/doctor.mjs`, also runnable as
  `node <profile>/node_modules/dsh-evolution/scripts/doctor.mjs`). It reports
  `ok` / `degraded` / `blocked` / `not-evaluated` with per-check evidence over
  the installed package, the resolved DSH host and its module versions, the
  composed profile (official `dsh --dump-config`), live Cordis services, tool
  registration, internal-API probes, the Evolution data root, memory, cold
  archives, the signed execution event bridge, the domain aggregate and its
  archive lock, the legacy-import manifest, and promotion
  journal/composition/pointer. Exit codes: `0` healthy, `1` degraded,
  `2` blocked.
- **In-session diagnostics.** The `evolution_doctor` tool and
  `ctx.evolution.diagnose()` return the same report while checking the live
  registry (9 tools) and the mounted promotion Include adapter.
- **Safe, idempotent repairs** (`--repair`): boundary-valid interrupted promotion-journal
  rollback (backup + CAS), boundary-valid committed-journal cleanup, event-bridge
  partial-tail trimming, orphan domain staging removal, migration staging
  cleanup, and stale archive-lock removal. Every repair re-verifies and is a
  no-op on a second run. `rollback-failed`, unparsable or out-of-boundary
  journals (including unsupported record shapes under the shared rule in rc.8),
  unverifiable event MACs, records whose MAC verifies but whose writer is not
  this installation's trusted writer, conflicting event ids, missing pending
  archives and altered immutable migration evidence stay `blocked` with
  `recoverable=false` and are never modified.
- `CHANGELOG.md` and a `bin` entry so the doctor is discoverable by name.

### Fixed

- **Startup was permanently blocked by an interrupted archive-lock write.** An
  empty or unparsable `domain-archive.lock` used to throw
  `E_DOMAIN_ARCHIVE_LOCK` forever. A lock whose readable content names a live
  pid is now always refused, never stolen; a lock the runtime cannot read or
  parse is reclaimed only once the file has not been modified for 1s, retrying
  within a 5s budget and then throwing `E_DOMAIN_ARCHIVE_LOCK`.
- **The doctor CLI silently did nothing when its path contained a symlink**
  (for example macOS `/tmp` → `/private/tmp`). The entry-point check now
  compares real paths.
- **`js-yaml` was only a peer dependency**, so running the doctor from a
  plugin-only profile failed with `ERR_MODULE_NOT_FOUND`. It is now also a
  bundle dependency, and a missing parser degrades to an explicit
  `not-evaluated` YAML check instead of crashing.
- **In-session host detection could pick an unrelated global `dsh`** from
  `PATH`. The running process entry now wins, and conflicting host versions are
  recorded as evidence.
- **Migrated legacy durable pointers were misreported as stale.** A pointer
  that the migration manifest explicitly keeps inactive
  (`No legacy promoted code execution`) is now reported as intentionally
  unmounted.

### Notes

- `scripts/import-evolution-data.mjs` is unchanged: staged, SHA256-verified,
  atomic, idempotent imports that refuse to merge differing source content.
- Known non-blocking limits are reported by every diagnostics run
  (`degradedCapabilities`): advisory domain evaluator, `continuous/` and
  `governance/` not wired into the live loop, host-only promotion through a
  cooperative (non-sandbox) gate, disabled legacy adapters, and the internal
  Cordis surfaces listed in `COMPATIBILITY.md`.
