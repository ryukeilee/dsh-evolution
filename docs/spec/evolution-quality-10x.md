# 进化质量提升一个数量级：研究结论、方案设计与实施优先级（SPEC）

- 文档状态：设计契约（只读研究阶段）；本文件是后续 M 级实施任务的持久依据，不表示任何代码已经实现。
- 仓库基线：工作树 `/home/ryukeili/.t3/worktrees/dsh-evolution/t3-9c7e3d16-94bb137dd269c9b3`，版本 `0.5.1`，HEAD `ab5e7e2`。
- 证据边界：三路 research 均为静态阅读；本 SPEC 编写时只复核 `file:line` 与文档路径，未运行测试、未运行真实宿主验收、未读取正式数据根、`event-bridge.key` 或用户数据。下文行号均指向上述 HEAD；后续改动若移动行号，以同一符号/语义定位为准。

## 1. 目标

### 1.1 一句话目标

在不降低八项无条件门禁、显式 `confirmation`、安全边界与只读边界的前提下，用可复现的度量记分卡把 `dsh-evolution` 从“发现问题 → 形成证据 → 门禁决策 → 生产反馈”的质量提升一个数量级，并给出可独立验收的实施优先级。

本轮只做研究与方案设计：交付本 SPEC，不实施代码、测试、配置、发布或对外写入。

### 1.2 “一个数量级”的操作化定义

本 SPEC 不使用“整体性能节省 10×”或任一单一路径的指标代替“质量提升 10×”。将质量拆成六个可测指标族（G1–G6），每个方向必须落到其中之一；每个指标都必须同时定义分子、分母、数据来源、基线测量方法、目标值和反刷分约束。

对错误率类指标，“提升一个数量级”定义为错误率降到基线的 ≤1/10（例如误晋升率、错误阻断率、结论丢失率、未闭环失败类比例）；对正确率/覆盖率类指标，按错误补数换算（`1 - 正确率` 或 `1 - 覆盖率` 降到 ≤1/10），并同时给出绝对下限/上限；若基线错误率为 0，则目标必须是固定语料上的 0 错误并保留留出集，不能以“10 × 0”空称达成。对耗时/步骤类指标，目标定义为可避免步骤或无效试验量降到 ≤1/10；涉及真实模型、真实宿主或人工授权的安全步骤不得计入可压减量。

| ID | 指标族 | 可度量定义（分子 / 分母） | 基线测量方法（M0） | 目标 |
| --- | --- | --- | --- | --- |
| G1 | 发现命中与遮蔽 | `top1_precision`：固定标注语料中被选中的 top-1 候选确实对应未解决、可执行问题的比例；`loss_kind_mask_rate`：仍有 qualifying 未解决 loss kind 却被判 `already-resolved` 的 kind 数 / 此类 kind 总数；`recall@k`：预置已知问题进入前 k 个候选的比例；`wrong_block_rate`：因陈旧/不同身份结论被错误拒绝的提案数 / 应允许提案数 | 用临时目录 + 固定 `now` 驱动 `planEvolutionCandidates`/`evolution_plan`，语料来自脱敏合成历史和既有测试夹具；当前 HEAD 先采基线 JSONL；留出集占固定比例，改代码前后不许换标签 | 错误类降至 ≤1/10 基线且绝对 `top1_precision ≥ 0.90`、`loss_kind_mask_rate = 0`、`wrong_block_rate` 降至 ≤1/10；召回按绝对目标 ≥0.90 或 10× 基线二者更严格者 |
| G2 | 门禁判别质量 | `false_promotion_rate`：标注为不合格却被门禁判可晋升的证据数 / 不合格证据数；`false_rejection_rate`：标注为合格却被判不可晋升 / 合格证据数；`decision_replay_match_rate`：相同输入两次隔离重放得到相同门禁/结论分类的比例 | 既有任务收益对照集 + 新增对抗证据语料（调用方自报、`benefitEvidence` 文本、探针/任务混合、缺失机制、噪声样本、错误绑定宿主）；分别报告固定对照集与留出集；`docs/performance/task-benefit-validation.md:3,70-83,104-111` 只作为其中一个验证子集的基线，不外推为生产误判率 | 错误率降至 ≤1/10 基线；legacy 自报语料上的 `false_promotion_rate = 0`；重放一致率 100%；不得以降低召回换取精确率，`false_rejection_rate` 不得高于基线 |
| G3 | 证据强度与可复现性 | `verified_evidence_ratio`：生产可晋升证据中由内核从 probe/taskBenefit 独立派生并验证的比例；`statistical_rigor_coverage`：通过资格判定的 task-coupled/workflow 决策中带有效效应量、逐轮/逐重复不确定性与逐轮回归约束的比例；`conclusion_durability_loss`：注入崩溃窗口后 adopted/regression 结论仍缺失的比例；`replay_determinism`：同一证据字节重放门禁、结论分类、计划评分的一致性 | 固定证据夹具 + 故障注入测试（临时目录、SIGKILL/中断协议，已有 `test/chain-gap-01-rollback-recovery.test.mjs` 模式）；对同一输入连续重放两次比对字节化结果；不使用正式数据 | `verified_evidence_ratio = 1.00`（就绪后可晋升路径）；统计严谨覆盖率 100%（新建或重新测量的实验）；`conclusion_durability_loss = 0`；重放确定性 100% |
| G4 | 反馈闭环与无效消耗 | `avoidable_operator_steps`：固定隔离脚本中从计划到可决策结果需要的人工补数据/重跑/未知查询步数（不含必须的确认、审批与授权步骤）；`invalid_trial_rate`：因契约错误、重复已证伪、已解决或不可归因原因失败的 Trial / 全部 Trial；`feedback_gap_rate`：已能观测到的 usage/consumer/revalidation 失败类中未进入审查动作或候选拒绝理由的比例 | 隔离脚本化工作流 + 合成产物（usage 投影缺/旧/不完整、consumer 失败状态、revalidation 待定）；已有闭环成本文档 `docs/audit/2026-11-24-evolution-loop-cost-research.md:26-39` 只说明开发 harness 成本，不当作生产耗时 | 上述错误/无效量降至 ≤1/10 基线；`feedback_gap_rate = 0`；安全必需的人工确认不压缩，且与“可避免步骤”分开统计 |
| G5 | 生产存活与真实收益 | `rollback_or_disable_rate`：晋升后固定观察窗口内被回滚/禁用/失效的记录数 / 晋升记录数；`production_benefit_rate`：同时有已证明工作流收益和有效使用证据的晋升记录数 / 晋升记录数；`usage_evidence_coverage`：显式审计时被有效 usage 投影覆盖的发布记录数 / 在范围记录数 | 隔离宿主验收/固定回放产生晋升与消费记录；生产数据只在获得明确授权后经既有显式 CLI 产生投影，本 SPEC 不读取正式数据；报告样本量和观察窗口 | `rollback_or_disable_rate` 降至 ≤1/10 基线；`production_benefit_rate` 达到 ≥10× 基线（若基线为 0，则用预先锁定的绝对阈值与置信区间）；显式审计覆盖率在有记录时为 100%，缺证据仍报 unknown 而非 0 |
| G6 | 覆盖与恢复真实性 | `loss_kind_coverage`：预置且属于已支持结构化信号范围的损失类型中，能被采集、形成候选并最终得到验证/拒绝结论的比例；`false_recovery/mask_rate`：未恢复却被判 resolved 或未解决的 loss kind 被遮住的比例；`degradation_detection_coverage`：已声明支持的结构化退化样本中被识别的比例 | 合成事件流覆盖多工具/多 loss kind（`read` 的两种已知退化与其他经官方结构化结果确认的退化）；使用固定夹具与明确口径，不复制工具正文 | 支持范围内 `loss_kind_coverage ≥ 0.90` 或 10× 基线；`false_recovery/mask_rate = 0`；扩展检测面不得通过读取原始正文或猜测文本实现 |

基线采集总则（M0 必须执行并留存）：

1. 所有基线在修改任何运行时行为之前，由固定脚本在临时目录、隔离数据根、固定时钟/固定 `now` 下运行；不使用正式 `DSH_HOME`、正式经验库或真实密钥。
2. 报告同时给出分子、分母、样本量、置信区间（适用时）与原始 JSONL/摘要；固定语料、留出集、标签和权重在看到结果前锁定，后续不得删例、改标签或只挑成功样本。
3. 开发 harness 时间、真实模型 Provider 延迟/token、隔离回放与真实生产数据分别列出，不能混写；`docs/performance/task-benefit-validation.md:3,83,145` 已记录的固定混合负载加权节省 20.6667%、90% 目标未达成，以及固定对照集 precision 0.75→1.00，均只能描述该验证路径，不能外推为整个模块的 10×。
4. 基线为 0 时记录绝对阈值和留出集结果；后续声称“达到数量级”必须附同一脚本的改前/改后数据，未达到就如实报告差距。

## 2. 不做什么

- 不实施任何代码、测试、配置、脚本或文档改动（本任务唯一写入 `docs/spec/evolution-quality-10x.md`）；不提交、不推送、不建 tag、不创建/公开 Release、不运行 `npm run release:publish`、不发布 npm 包、不改写 `release/` 固定点。
- 不 patch DSH 官方源码，不向宿主 `node_modules` 复制实现，不在 profile 上合成 loader entry；不新增宿主接口依赖，不改变官方 Cordis/Include 生命周期归属。
- 不新增定时器、轮询、后台扫描、watcher、后台模型回合或后台 probe；不把 usage 扫描、会话日志读取、反馈归纳变成隐式运行时行为。
- 不建第二套运行时、registry、resolver、生命周期管理器、经验库、晋升引擎、规划器或 evaluator；所有能力复用现有模块与官方 API。
- 不降低八项无条件门禁、条件门禁、Host-only 晋升、显式 `confirmation`、owner 授权、canary、rollback 或信任根边界；不新增自动批准、自动晋升或让观察者自行批准生产的路径；不放宽 guard。
- 不把 caller 自报证据、自由文本说明、未知值或缺失证据当作已验证收益；不以“通过率”为名降低证据标准或跳过反例。
- 不访问正式数据根、`event-bridge.key`、密钥、正式 session/日志或旧迁移目录；不把正式数据中的标识、路径、会话正文或凭据写入 SPEC、测试、证据或产物；不运行 `--repair`、导入、启停、升级、卸载或任何正式 profile 写操作。
- 不静默迁移旧存储、不自动补建索引、不猜测损坏状态、不删除历史数据、不新增后台 retention；不改变 schema 1/2 的既有语义或旧 artifact 的可读性。
- 不增加新的公共工具面（当前 12 个工具，`lib/registration.js:49-62`）；若后续确需新增工具或参数，必须作为独立 H 级评审项，不在本轮默认范围内。
- 不把单一验证路径的收益、局部夹具节省或隔离宿主结果宣称为整体质量提升或生产结论；无测量不宣称 10×。

## 3. 现状与证据

### 3.1 方法与证据边界

三路 research 均来自静态代码/文档阅读；Lead 已复核关键路径；本 SPEC 编写时再次用 `grep`/`sed` 复核了下列 `file:line`。本轮**没有运行任何测试或验收**，因此以下除标注“已有审计已复现/已修复”外，均属于静态确认、未在本轮复现；实施任务开始时应先用失败测试复现。已有审计记录单独标注，不用本 SPEC 的静态结论替代历史执行证据。

### 3.2 A：经验发现、排序与结论复用

| 编号 | 结构性缺口 | 证据 | 属性 |
| --- | --- | --- | --- |
| A1 | 候选只按 canonical scope 整组；同一 target 下的不同 failure mode、rootCause、loss kind 被折叠成一个候选；`lossBreakdown` 已存在但只作为附件投影，候选仍是整 scope | `lib/experience-plan.js:807-825`（`groupFor`/canonical target 分组）、`:575-605` 与 `:1367-1381`（loss breakdown）、`:1288-1326`（按整组判 resolved） | 本轮静态审查 |
| A1b | `acceptanceFor` 把拼接后的模式/根因文本交给正则，先命中哪个关键词就决定指标；多因共存的 target 会得到单一、顺序敏感的验收指标 | `lib/experience-plan.js:611-631`、调用处 `:1455-1473` | 本轮静态审查 |
| A2 | 两套身份不一致：`strategyFingerprint` 只绑定 problemKey + strategy；canonical knowledge 身份却包含 rootCause/failureMode 等维度；`findConclusions`/`priorIneffectiveConclusion` 按 scope+fingerprint 找出任意历史无效结论，不按最新有效判决消解；旧的 `no-benefit` 与较新的 `adopted` 若因 rootCause/failureMode 落入不同 canonical key，会并存并让旧结论继续阻断 | `lib/experience-plan.js:158-164`；`lib/dockyard-domain/knowledge.js:415-432`；`lib/shared-experience.js:801-873`、`:886-995`；`lib/orchestrator.js:7368-7392`、`:7744-7755` | 本轮静态审查 |
| A3 | 未显式传递 `proposal.lossKinds` 时，unscoped adopted 结论可把整个 target 判成 `already-resolved`，遮蔽仍存在且达到门槛的其他 loss kind | `lib/experience-plan.js:1288-1296`、`:1308-1326`；`lib/orchestrator.js:7454-7467` | 本轮静态审查 |
| A4 | 评分证据项只有 0.5/1 二值，频率项在 `2×minOccurrences` 饱和；结论真实 metrics/delta、既有尝试结果和效果量不参与排序；历史失败候选评分被既有测试/文档要求逐字节保持 | `lib/experience-plan.js:41-48`、`:77-84`、`:695-725`、`:732-755`、`:1509-1540` | 本轮静态审查 |
| A4b | 尝试/成功分母和 256 项 LRU 只在进程内；失败行只记录失败时的窗口计数，失败后的成功在达到 5 次干净成功并写 recovery 之前不落盘；低于阈值即重启会丢失已成功次数 | `lib/experience-collector.js:99-101`、`:146-147`、`:200-275`、`:332-356`；既有审计边界见 `docs/audit/2026-11-25-r11-open-research.md:40-100,319-324` | 本轮静态审查 + 已有审计（恢复现状需按 3.5 修正） |
| A4c | 退化检测只覆盖 `read` 的 `line-truncated` 与 `output-capped` 两种结构化尾部/行尾；其他工具/损失没有同等采集中性事实 | `lib/experience-collector.js:20-24`、`:45-59` | 本轮静态审查 |
| A5 | 发现窗口有界但会遗漏旧目标：计划只读全局最新 500 行，focus 扫描最多 2000 行并按行截断投影；共享经验库没有 retention/裁剪入口；窗口只报告 truncated，不保证旧未解决目标可达 | `lib/experience-plan.js:41-48`、`lib/orchestrator.js:7197-7200`、`lib/shared-experience.js:106-113`、`:1022-1120`、`:1150-1170` | 本轮静态审查 |
| A6 | 评审组合层只把 `selected` 一个候选放进动作；stable 动作（含 `restart-consumer`、`review-retirement`）全部排在 `experience-candidate` 前，且动作有上限，稳定项可造成新候选饥饿 | `lib/self-evolution-review.js:86-121`、`:1531-1598`、`:1590-1610` | 本轮静态审查 |
| A7 | 已有审计记录的结论恢复边界：stable 侧曾存在 sidecar 后、结论写回前的崩溃窗口，r10 已加入 bounded 恢复；canary 回滚结论窗口在 r10/r11 记录为残余。**但当前 0.5.1 已实现回滚 terminal receipt + 启动 `reconcileRollbackConclusions` 及多轮游标，并有故障注入测试，详见 3.5。** 另：旧库无结论部分索引时 `findConclusions` 仍需全表 `instr` 扫描，索引只在新 schema 2 库或显式离线安装产生 | `docs/audit/2026-11-25-r10-open-research.md:111-135,213`；`docs/audit/2026-11-25-r11-open-research.md:268`；`lib/orchestrator.js:7495-7705`；`lib/index.js:183-200`；`test/chain-gap-01-rollback-recovery.test.mjs:1-9,1860-1960`；`lib/shared-experience.js:120-122,339-340,906-950`；`scripts/migrate-experience-store.mjs:21,54,75-84` | 已有审计 + 本轮静态复核（r10/r11 残余项已过时，见 3.5） |

### 3.3 B：证据强度、门禁、决策与 canary

| 编号 | 结构性缺口 | 证据 | 属性 |
| --- | --- | --- | --- |
| B1 | **legacy 自报测量旁路**：无 probe 且无 taskBenefit 时，`measure()` 直接接收调用方 metrics/beforeMetrics/afterMetrics/observationWindow/sampleCount/repeatable/regressionPassed；`measuredEvidenceOf` 只要有非空 before/after、窗口、`sampleCount ≥ 1` 且 `measuredMetricBenefit` 成立即真；`promotionGates.realBenefit` 还接受任意非空 `benefitEvidence` 字符串（或任意非空 metrics / 非中性 change）。该路径可满足八项门禁的可测项 | `lib/orchestrator.js:8203-8345`（measure 采集）、`:3190-3208`（measuredEvidenceOf）、`:3653-3666`（realBenefit）；evaluator 规则 `lib/dockyard-domain/evaluator.js:3-20,25-40` | 本轮静态审查 |
| B2 | taskBenefit 统计/契约偏弱：minSessions=3、maxSessions=10；efficiency 要求两侧全对，repair 要求 baseline 全错、部分正确直接成为契约错误；逐轮归因只对同指标有效轮差值求和，没有逐轮回归约束，也没有差值分布/区间/最小效应量；一次小的 no-benefit 经 `priorIneffectiveConclusion` 永久阻断同指纹 | `lib/orchestrator.js:3231`、`:3368-3445`、`:3458-3535`、`:3560-3570`、`:7744-7755`；`lib/experience-plan.js:158-164` | 本轮静态审查 |
| B3 | workflow probe 以 5 次重复、4/5 加速对与中位数阈值判定；quality 是 `before.errors > 0 && allCorrect` 的二值；probe 安全边界只接受官方 `isConcurrencySafe(args) === true` 的步骤，会拒绝 write/shell/未知/`run_code`/`evolution_*`，因此真实回退路径（如 read → run_code → shell）只能依赖 taskBenefit，无法由确定性 probe 覆盖 | `lib/orchestrator.js:3777-3790`、`:4513-4535`、`:7990-8055`、`:3668-3699`；`lib/registration.js:405` | 本轮静态审查 |
| B4 | canary 证据偏弱：默认健康观察窗口 2；context-policy 必须声明功能检查，但 tool 形态在未声明义务时仅凭健康观察即可进入 `stable-committed`；`metricRegression` 由宿主/调用方传入断言；功能检查工具只允许 `read`/`glob`/`grep` | `lib/orchestrator.js:6832`、`:8665-8670`、`:8702`、`:9428-9450`、`:9535-9552`；`lib/canary-verification.js:8,89` | 本轮静态审查 |
| B5 | advisory evaluator 口径不一致：`METRIC_RULES` 不含 task-coupled 的 turns/toolCalls/failures/sessions/correct；`domainEvaluationEvidence` 不传 `testResult`，evaluator 的 `promote` 决策不可达；budgeted 时剥离 `durationMs`/`tokens`，非 budgeted 仍零容忍，和门禁预算口径不一致；不过生产门禁仍是权威，evaluator 只在 `rollback` 时硬否决 | `lib/dockyard-domain/evaluator.js:3-20,132-160`；`lib/orchestrator.js:3722-3765`、`:8712-8760` | 本轮静态审查 |
| B6 | 自主观察者不调用 `plan()`、不生成 probe 场景，证据完全来自 `config.autonomousStrategies` 回调的返回对象；若无 probe/taskBenefit，会直接走 legacy 自报路径；一次噪声 no-benefit 也可永久阻断相同声明指纹 | `lib/orchestrator.js:6845`、`:10198-10250`、`:10528-10529`、`:7744-7755` | 本轮静态审查 |

### 3.4 C：生产反馈、跨入口存活与工具面

| 编号 | 结构性缺口 | 证据 | 属性 |
| --- | --- | --- | --- |
| C1 | 用量投影 `usage.json` 只由显式离线 CLI 生成；运行时只在显式审查/审计时读取，`plan()` 不读取、不评分、不进入候选拒绝理由；重新扫描不带 `--assessments` 会把已审核记录的 `capabilityAssessment` 回落为 `unknown` | `lib/capability-usage.js:16-19`、`:1203-1219`、`:1050-1056`、`:282-310`；`docs/audit/replay/capability-usage.mjs:40-69,139-177`；`lib/orchestrator.js:7186-7220`、`:7304`；`README.md:201` | 本轮静态审查 |
| C2 | consumer 挂载失败、重验证失败只写入 `shared-plugins/consumers/<profile>.json`；`promoted-consumer.js`/`promoted-sharing.js` 不导入共享经验，失败不成为共享经验事实，也不进入后续候选的失败学习；审查只能读该状态生成动作 | `lib/promoted-consumer.js:600-622`、`:783-807`、`:1074-1095`、`:1158-1182`、`:1230-1248`；`lib/promoted-sharing.js:1457-1532`、`:1574-1639`；`lib/self-evolution-review.js:872-930` | 本轮静态审查 |
| C3 | 宿主精确版本升级会使记录进入 `pending-revalidation`；恢复需要逐 profile 隔离取证、人工审阅证据与撤销快照、禁写窗口、采纳、重启；consumer 只在启动时读索引，无 watcher/定时器（这是安全设计，不改）。`run-revalidation.mjs` 与 task-benefit 生产器不在 `package.json#files`/0.5.1 分发包，但 README 与 docs/revalidation 指引使用仓库内路径 | `lib/promoted-sharing.js:577-650,109`；`docs/revalidation.md:1-35,161-175`；`README.md:69,176,666`；`package.json:18-35`；`docs/audit/2026-11-24-evolution-closed-loop-review.md:60-74` | 本轮静态审查 + 已有审计 |
| C4 | 工具面固定为 12 个，不含 usage 扫描、revalidate、disable/enable/approve/supersede/reset 等写动作；这些动作属于独立 operator CLI/授权流程；审查只输出命令文本，不执行 | `lib/registration.js:49-62`；`lib/self-evolution-review.js:492-525`；`scripts/shared-plugins.mjs` | 本轮静态审查 |
| C5 | 审查动作上限、stable 动作优先于 experience 候选、只展示一个 `selected`，可能长期只呈现 stable 待办而看不到新候选；usage 投影/重验证缺失会以 operator notice 呈现，但不进入候选评分 | `lib/self-evolution-review.js:86-121`、`:842-862`、`:1531-1598`；`lib/orchestrator.js:7304-7325` | 本轮静态审查 |

### 3.5 与 research 摘要不一致/已过时之处

1. **canary 回滚结论崩溃窗口不是当前未解决缺口。** 三路 research 引用的 `docs/audit/2026-11-25-r10-open-research.md:213` 与 `docs/audit/2026-11-25-r11-open-research.md:268` 写于 `0.2.20`/2026-11-25 时期，早于当前 `0.5.1`；当前 `0.5.1` 已包含 `b81f4cd`（2026-11-27）及其后继：回滚前写 rollback intent，回滚成功后、删除 journal 前先把有界 terminal receipt 持久化到 evidence sidecar；启动调用 `reconcileStableConclusions()` 与 `reconcileRollbackConclusions()`，并有带游标的多轮有界扫描、失败重试队列、幂等结论 event id，以及 SIGKILL/多轮迟到 receipt 回归测试。证据：`lib/orchestrator.js:5307-5380`（receipt）、`:5382-5512`（rollback receipt 先于清理）、`:7495-7705`（两类恢复）、`lib/index.js:183-200`、`test/chain-gap-01-rollback-recovery.test.mjs:1-9,1860-1960`。因此本 SPEC 不把它列为 P0 未解决缺陷，也不编造对应红灯测试；仅在 G3/M0 中保留故障注入度量，并在文档状态同步时澄清旧审计残余描述。
2. **r11 的“恢复必须同进程连续 5 次成功”边界需按当前代码细化。** 当前冷计数器/LRU 淘汰后，代码在观察到 5 次干净成功时通过 store change token 查询最新失败并绑定 recovery（`lib/experience-collector.js:216-275`；`test/review-fix-tool-recovery.test.mjs:819-899` 覆盖 remount/cache eviction），不再绝对要求最初失败与成功都在同一进程；真正的残余是**低于 5 次干净成功的成功次数不落盘**、失败后的已发生成功在重启后丢失，以及 recovery 仍需 5 次连续干净成功才写入。该残余仍作为 P2/M10 方向，但不能照抄旧的“必须同进程”表述。
3. **about task-benefit 生产器与 run-revalidation 未分发**：这是当前 `package.json#files` 的静态事实（`package.json:18-35`），`README.md:69` 已写“仓库内”，`docs/revalidation.md` 指向仓库路径；是否属于应修复的分发缺口取决于产品是否要求安装包用户运行这些操作者流程，须按 5.2 由 Lead/H 决策，本 SPEC 不默认打包验收 harness。
4. **文档中的旧行号不可作为当前引用**：research 摘要的若干行号略有偏移（例如 `experience-plan.js` 的评分、`orchestrator.js` 的门禁段落），本 SPEC 已按 HEAD 复核后修正；后续任务以符号定位和本 SPEC 的语义为准。

## 4. 方案及理由

总原则：先让“什么算证据、证据如何与结论绑定”可信（P0），再用统计与生产反馈把闭环质量做稳（P1），最后扩大发现粒度、评分与容量能力（P2）。任何方向都不得修改八项门禁的必需性、显式确认、Host-only、授权与只读边界；改动公共输出/工具参数/持久化格式/并发协议的方向必须单列 H 评估。

### P0：止血与证据权威

#### P0-A（前置）质量记分卡、可复现基线与红灯复现夹具

- **问题**：当前没有覆盖“发现→证据→决策→生产反馈”的统一质量基线；已知数字只有单一验证路径的 20.6667% 加权节省与固定对照集 precision 0.75→1.00（`docs/performance/task-benefit-validation.md:3,70-83,104-111`），无法判断任何改动是否提升整体质量，更无法防止用易样本或单一指标刷分。
- **机制/改法**：在修改运行时之前建立 G1–G6 的纯离线记分卡脚本与固定语料；语料分为开发集/留出集，覆盖：多 loss kind 混合目标、scoped/unscoped adopted 与失败并存、行/输出截断与恢复、legacy 自报/字符串 `benefitEvidence`、probe/taskBenefit/混合证据、噪声样本、usage 投影缺/旧/不完整、consumer 失败与 pending-revalidation、review 动作上限；另把 P0-B/P0-C 的反例作为预期失败断言（红灯测试）固定下来。基线脚本和夹具不进入 tarball，不连接正式数据。
- **改动面与代码落点**：新增基准脚本（预计 `scripts/benchmarks/`，不进入 `package.json#files`）；新增跨模块质量夹具与测试（需要独立 fixture/进程，属于 AGENTS.md 要求的新增独立测试正当理由，预计 `test/evolution-quality-scorecard.test.mjs` 与 `test/fixtures/evolution-quality/`）；基线记录预计写入 `docs/performance/evolution-quality-baseline.md`（实施阶段才创建）。运行时代码零改动。
- **预期收益**：所有后续方向有同一把尺子；能区分“证据更严导致少晋升”和“真实质量提升”；能发现精确率换召回率的作弊。
- **验收指标与测量方法**：G1–G6 均有分子/分母/基线值/目标值；脚本在 HEAD 上重复运行产生相同摘要（除显式关闭的时间字段，时钟由输入固定）；开发集与留出集结果分开输出；红灯用例在当前 HEAD 确实失败，在对应 P0 修复后转绿；不采样正式数据。
- **风险与不变量约束**：基准语料可能过拟合；必须含大量反例、留出集与固定权重，禁止按结果挑样本。不改变运行时、不引入依赖、不新增后台。遵守不变量 1、7、8、10。
- **公共接口/权限/迁移/并发/H 评估**：无公共接口、无权限/迁移/并发改动；不需要 H 批准，但基线定义和留出集划分需 Lead 确认后锁定（写入 SPEC/任务卡）。

#### P0-B 证据权威：封堵 legacy 自报旁路并统一证据来源分类

- **问题**：`measure()` 在没有 probe/taskBenefit 时原样采信调用方指标/窗口/样本/重复性/回归布尔值；`measuredEvidenceOf` 与 `promotionGates.realBenefit` 还接受自由文本 `benefitEvidence` 或任意指标变化；自主观察者回调也会落入同一路径（B1、B6）。这让“可晋升证据”与“调用方自述”无法区分，直接破坏 G2/G3，也是整个质量记分卡最大的假阳性来源。
- **机制/改法**：
  1. 在 observation 上引入由内核独立派生、调用方不可伪造的封闭来源分类（例如 `verified-probe` / `verified-task-coupled` / `caller-measurement` / `none`），只由 `measure()` 根据已记录的 probe 配对与通过 `validateTaskBenefit` 的产物生成，不采信调用方自报的 `evidenceKind`。
  2. 收严 `measuredEvidenceOf`：只有带完整 probe 配对（含 workload 或已证明 benefit）的派生观测，或通过绑定/完整性校验的 task-coupled 证据才为真；仅有非空 before/after、窗口、`sampleCount ≥ 1` 与数值变化不再足以满足门禁。
  3. 收严 `promotionGates.realBenefit`：移除 `benefitEvidence` 字符串、原始 `metrics` 与自由文本 `performanceChange/errorChange` 的兜底；保留 `solvesProblem` 与 `measuredEvidence` 等既有门名，不减少门数；`benefitEvidence` 仅作为人类可读诊断/归档字段。
  4. `measure()` 继续为归档/诊断保存调用方字段并显式标记 `caller-measurement`，但门禁拒绝；`classifyExperimentDecision` 对未验证证据给出 `insufficient-evidence`，不写成 `regression`/`no-benefit`，避免污染永久失败学习。`promote()` 的 `confirmation:true` 路径仍按门禁拒绝并给可操作提示。
  5. 自主观察者：回调返回的观测走完全相同的来源判定；没有任务产物或经绑定验证的 taskBenefit 时，不得产生可晋升证据，且不写入持久负面结论；不新增自动 probe、后台模型或自动批准。需要声明可验证证据来源的策略应由配置显式提供，否则候选停在可解释的 `insufficient-evidence`。
  6. 旧数据兼容：已存在的稳定记录不受影响；旧 evidence sidecar/归档仍可读、不自动改写 schema；旧观测在门禁读取时按 `legacy-caller` 处理，不允许在升级后“复活”为可晋升证据；在途 legacy 实验需由 owner 走显式恢复流程重新测量（probe/taskBenefit），并记录在新文档中。
- **改动面与代码落点**：`lib/orchestrator.js`（`measure`、`measuredEvidenceOf`、`promotionGates`、`classifyExperimentDecision`/`publishConclusion` 的结论种类、自主观察者返回路径）、`lib/registration.js`（工具描述/结果提示，若需要）、`README.md`/`CHANGELOG.md`/`COMPATIBILITY.md`（实施阶段文档）；回归并入既有 `test/benefit-provenance.test.mjs`、`test/promotion-gate-regression.test.mjs`、`test/task-benefit.test.mjs`、`test/experience-evolution-lifecycle.test.mjs` 与自主观察者既有测试，不新增无理由独立文件。
- **预期收益**：G2 的 legacy 自报假晋升归零；G3 的可晋升证据全部来自内核验证来源；G1 不再因自由文本证据制造候选；G4 的无效 Trial 减少。
- **验收指标与测量方法**：M0 语料上 `false_promotion_rate` 对 legacy 语料为 0；probe/taskBenefit 正例仍通过；字符串 `benefitEvidence` 单独不再满足 `realBenefit`/`measuredEvidence`；旧归档可读且不自动晋升；自主回调无验证证据不会写持久 `no-benefit`。命令示例：`node --max-old-space-size=4096 --test test/benefit-provenance.test.mjs test/promotion-gate-regression.test.mjs test/task-benefit.test.mjs test/experience-evolution-lifecycle.test.mjs`；全量回归按 AGENTS.md 用 `NODE_OPTIONS=--max-old-space-size=4096 ... npm test`，分发文件改动后先本地提交再 `pack:check`。
- **风险与不变量约束**：这是对公共工具可观察行为的高风险收紧；必须保留八项门禁、`confirmation`、只读预览、Host-only、运行时恢复和现有归档语义；不改持久化 schema；不开启新后台。遵守不变量 1、2、4、5、6、8、9、11、12。
- **公共接口/权限/迁移/并发/H 评估**：**需要 H 评估与明确批准**：旧证据兼容策略、`evolution_measure`/`evolution_promote` 行为与文档、既有测试中依赖 legacy 路径的语义更新；无 schema 迁移、无新并发协议。默认采用上述 fail-closed 策略；若 H 选择保留旧证据过渡期，也必须保证过渡期不能用于新的生产晋升。

#### P0-C 结论身份与 loss-kind 作用域一致性

- **问题**：`strategyFingerprint` 与 canonical knowledge key 是两套身份（A2）；`priorIneffectiveConclusion` 只找任意历史无效结论，不看最新有效判决；unscoped adopted 结论可把整目标判 `already-resolved`，遮住并存的 qualifying loss kind（A3）。结果是同一策略的旧负面与较新正面可能互相矛盾，正确提案被错挡，未解决的损失被错误隐藏。
- **机制/改法**：
  1. 明确并实现**单一阻断身份**（建议 `hypothesisIdentity = canonical problem + normalized strategy + applicability triple`）：阻断/放行按该身份下的“最新有效判决”判定，而不是“历史上出现过任意无效判决”。rootCause/failureMode 继续保存为诊断与 canonical 知识维度，但不再单独制造一个新的阻断身份，也不因写入不同 canonical key 而让旧 `no-benefit` 永久压过更新的 `adopted`。
  2. 兼容旧记录：从现有 canonical body 的 `scope`/`strategy`/`strategyFingerprint`/适用版本三元组在读取时重建身份，无需 schema 迁移；缺 rootCause/failureMode 的旧结论仍可参与最新判决，不能猜测新字段。若同一身份存在时间戳/提交顺序冲突，沿用既有确定性排序与 event id/order，不静默合并不同 applicability。
  3. 收严 loss-kind 作用域：只有带 `verifiedLossKinds` 且覆盖当前全部 qualifying 未解决 loss kind 的 adopted/成功结论才能把目标视为全量已解决；没有 scope 的 adopted 结论只能在不存在达到门槛的未解决 loss 时 resolve 整个 target；部分 kind 解决时保留剩余 kind 的证据与候选。`proposal.lossKinds` 存在时，`publishConclusion` 必须继续绑定并写入该作用域；计划/评审提供的机器可读 `loss.kinds` 应由调用方显式传入 `propose`（工具已有参数），不由自由文本自动推断；未声明时结论保持 unscoped，且不能遮蔽 qualifying loss。
  4. `priorIneffectiveConclusion` 返回最新有效判决及依据（必要时附加有界字段说明），使 proposal 的拒绝理由可解释；不把新的中性/不足证据覆盖成永久负面。
- **改动面与代码落点**：`lib/experience-plan.js`（`strategyFingerprint` 保留兼容值、新增/使用统一身份与 adopted/resolution 过滤）、`lib/shared-experience.js`（`findConclusions` 的匹配/排序/最新判决读取，必要时新增读取投影但不动 schema）、`lib/orchestrator.js`（`priorIneffectiveConclusion`、`propose`、`publishConclusion` 的 lossKinds 透传与最新判决使用）；测试并入 `test/experience-plan.test.mjs`、`test/shared-experience-conclusion.test.mjs`、`test/review-fix-conclusion-applicability-identity.test.mjs`、`test/review-fix-rollback-resolution.test.mjs`。
- **预期收益**：G1 的 `loss_kind_mask_rate = 0`、`wrong_block_rate` 显著降到目标；G2 减少错误阻断；G3 结论作用域与证据一致；G6 不再把部分解决当作全部解决。
- **验收指标与测量方法**：M0 联合语料上：unscoped adopted + 仍有 qualifying loss kind 不得出现 `already-resolved`；旧 `no-benefit` 后同身份出现较新 `adopted` 时按最新有效判决放行（同时保留历史记录）；同身份最新为无效时继续阻断；缺 rootCause/failureMode 的旧库读取结果与既有语义兼容；部分 loss kind 已 scoped resolve 时剩余 kind 仍生成候选/拒绝理由；重放两次结果一致。命令示例：`node --max-old-space-size=4096 --test test/experience-plan.test.mjs test/shared-experience-conclusion.test.mjs test/review-fix-conclusion-applicability-identity.test.mjs test/review-fix-rollback-resolution.test.mjs`。
- **风险与不变量约束**：身份语义改变可能影响历史结论阻断行为；不得猜测损坏/未知版本、不得改写旧 schema、不得放宽门禁；共享库读取仍在既有事务内，新增查询不得变成无界扫描。遵守不变量 2、4、7、8、12、17。`findConclusions` 的旧库全表扫描边界保留，索引治理放 P2-C。
- **公共接口/权限/迁移/并发/H 评估**：**需要 H 评估**：`hypothesisIdentity` 的阻断语义、`priorIneffectiveConclusion` 输出字段（若新增）与任何公共 `evolution_plan`/`propose` 行为变化；无持久化 schema 迁移，无新写入并发协议。默认按上述“最新有效判决 + scoped loss”执行。

### P1：反馈闭环与统计强度

#### P1-A 统计强度、逐轮约束与“不足证据”分层

- **问题**：taskBenefit 以 3–10 个配对 session 做小样本判定，缺少效应量/不确定性/逐轮回归约束；repair 的中间态被判契约错误；一次小样本 no-benefit 就永久阻断（B2）。workflow probe 以 4/5 与二值 quality 判定，缺少效应量表达（B3）。这会把噪声变成永久错误学习，或把不确定结果误当结论。
- **机制/改法**：
  1. 在 taskBenefit 校验器中对已提供的 per-round 数据计算确定性统计量：同指标每轮配对差值、最小效应阈值、逐轮是否出现超预算回归、以及确定性的区间/符号检验（使用 Node 内置能力，不新增依赖）；把派生统计写入 artifact 的有界字段（加法字段，保持旧字段字节兼容）。efficiency 新证据仍要求完整 per-round 行；repair 新证据要求能判定每个配对轮的正确性变化，部分 baseline 正确不再抛“契约非法”，而是形成合法但 `benefit=false` 的测量结果，由决策层归为 `insufficient-evidence`，不写永久负面结论。
  2. 只有当效应方向、最小效应量、逐轮非回归与区间下界都成立时 `benefit=true`；样本不足或区间跨零但无回归时输出可重试的 `insufficient-evidence`（而不是 `no-benefit`）。只有满足最低统计门槛的明确无效/回归才允许 `publishConclusion` 写 `no-benefit`/`regression` 并触发 `priorIneffectiveConclusion` 永久阻断。
  3. workflow probe 保留 5 次重复与安全边界，但在比较结果中增加效应量/逐重复一致性/区间口径；quality/efficiency 的通过条件不得只看单一中位数或二值，并保持 `measurementInvalid` 的中性分类。不得放宽 probe 的安全步骤白名单。
  4. 兼容旧 artifact：旧字段仍可读可重放；新晋升对 task-coupled/workflow 证据要求统计字段齐全（缺少则按 legacy/insufficient-evidence 处理并明确报告），不伪造旧字段；任何新增字段或判定阈值在实施前需 H 确认并记录到兼容文档。
- **改动面与代码落点**：`lib/orchestrator.js`（`validateTaskBenefit`、`parseTaskBenefitRounds`/归因、`compareWorkflowProbeRuns`、`classifyExperimentDecision`、`publishConclusion`/`priorIneffectiveConclusion` 门槛）、可能涉及 `lib/experience-recall.js` 对结论指标的有界投影；测试并入 `test/task-benefit.test.mjs`、`test/task-benefit-repair-loop.test.mjs`、`test/task-benefit-producer.test.mjs`、`test/promotion-gate-regression.test.mjs` 及 workflow/probe 既有测试。
- **预期收益**：G2 错误结论与误阻断下降；G3 统计严谨覆盖率 100%；G4 不再因一次噪声 Trial 永久放弃有效策略；G5 减少后期回滚。
- **验收指标与测量方法**：固定对照集与留出集上 `false_rejection_rate` 不高于基线、错误永久阻断率降到 ≤1/10；构造 3 对一致有效/一致无效/混合/部分 repair/超预算逐轮/不一致重复的夹具，核对分类为 `adopted`/`insufficient-evidence`/`no-benefit`/`regression` 与预期一致；重放一致率 100%；旧 artifact 仍可读取。命令示例：`node --max-old-space-size=4096 --test test/task-benefit.test.mjs test/task-benefit-repair-loop.test.mjs test/promotion-gate-regression.test.mjs test/benefit-provenance.test.mjs`；实施阶段补跑 workflow/probe 相关既有文件和全量回归。
- **风险与不变量约束**：提高统计门槛可能减少通过数，必须用 G2 召回指标监控；不能降低八项门禁、不能用更多重复/放大样本刷过；不新增后台或模型调用；artifact 加法字段与旧记录兼容；结论仍必须明确版本适用性。遵守不变量 4、6、7、8、17。
- **公共接口/权限/迁移/并发/H 评估**：**需要 H 评估**：taskBenefit artifact 新字段/最低统计门槛、旧 artifact 过渡策略、决策/结论映射变化；无 schema 迁移（共享库仍存现有结论决策词与 body），无新并发协议。

#### P1-B Canary 与 advisory evaluator 的证据口径对齐

- **问题**：tool 形态 canary 在未声明功能检查时可仅凭健康窗口进入 stable（B4）；`metricRegression` 是宿主断言而非内核测量；advisory evaluator 不识别 task-coupled 指标、`testResult` 缺失导致 promote 决策不可达，且 budgeted 与非 budgeted 的零容忍口径不一致（B5）。
- **机制/改法**：
  1. Canary：不改变默认健康窗口值和既有宿主契约；为观测记录显式证据来源（健康/宿主断言/功能检查/workload/samples）与“是否仅健康检查”标记；在计划/评审/归档中明确暴露 `health-only-canary` 的限制，不把它写成强行为验证。对声明了功能检查/workload/samples 的候选继续在 `promote` 强制义务；工具形态若后续要默认要求功能检查，需 H 批准并评估宿主兼容，不擅自加强未声明义务。`metricRegression` 保留为宿主断言字段，但在观测/结论中标明断言来源，不作为内核测量的 metric delta 混算。
  2. Advisory evaluator：只做 advisory 对齐，不接管生产门禁——补齐 task-coupled 指标规则（turns、toolCalls、failures、sessions、correct 等）或显式投影到已有规则；`domainEvaluationEvidence` 传入由已验证证据派生的 goal/regression/test 结果；budgeted 与非 budgeted 使用同一预算口径；保持 evaluator 仅在明确测得回归时 veto，不合成“失败”结论。任何 domain evaluator 规则变化需兼容现有 dockyard-domain 测试与其他调用方。
- **改动面与代码落点**：`lib/orchestrator.js`（`observeCanary`/`promote` 证据来源字段、`domainEvaluationEvidence`）、`lib/canary-verification.js`（若增加有界描述符字段）、`lib/dockyard-domain/evaluator.js`（`METRIC_RULES`/原因与预算对齐）、测试 `test/domain-evaluator-promotion.test.mjs`、`test/promotion-metric-consistency.test.mjs`、`test/review-fix-round4-canary-obligation.test.mjs`、`test/review-fix-canary-conclusion-metrics.test.mjs`、`test/orchestrator-integrity-canary-owner.test.mjs`、`test/orchestrator-integrity-startup-canary.test.mjs`。
- **预期收益**：G3 证据来源可解释；G2 减少 advisory 误 veto/口径不一致；G5 预期回滚更少；不改变八项门禁权威。
- **验收指标与测量方法**：evaluator 对合格 probe/task 证据能给出 `promote` 建议、对真实回归仍 `rollback`；budgeted 允许的 duration/token 不被 evaluator 再次零容忍否决；canary 观测在归档/工具结果中能区分 health-only 与行为检查；八项门禁结果逐项不变（除证据来源字段的加法展示）。命令示例：`node --max-old-space-size=4096 --test test/domain-evaluator-promotion.test.mjs test/promotion-metric-consistency.test.mjs test/review-fix-round4-canary-obligation.test.mjs test/review-fix-canary-conclusion-metrics.test.mjs`。
- **风险与不变量约束**：`METRIC_RULES` 被 domain 层共享，新增规则可能改变其他 evaluator 测试/调用；canary 加强不能破坏旧宿主/旧 promotion journal 读取与恢复，不能将缺失义务判通过。遵守不变量 2、4、5、6、8、9、14。
- **公共接口/权限/迁移/并发/H 评估**：**需要 H 评估**（尤其若改变工具形态 canary 默认义务或 evaluator 输出）；默认只做证据来源可见与口径对齐，不新增强制义务。无迁移/并发新协议。

#### P1-C 生产反馈闭环：只读信号进入审查与显式操作者反馈

- **问题**：usage 投影只由离线 CLI 写入、`plan()` 完全不读，重扫还可能把已审核 assessment 重置为 unknown（C1）；consumer/重验证失败只写 consumer 状态，不进共享经验、也不形成候选拒绝理由（C2）；revalidation runner 与 task-benefit 生产器不在安装包（C3）；审查只给命令文本（C4）。
- **机制/改法**：
  1. **只读信号层**（不改评分、不写任何文件）：让 `reviewSelfEvolution()`/`reviewExperience()` 的输出增加有界、封闭词表的 `signals` 摘要：usage 投影状态（absent/invalid/legacy/stale/incomplete/complete）、在范围记录的 value tier/可信任零值/评估状态、consumer 各 profile 的状态与失败原因、pending-revalidation/host 不一致状态。信号只解释“为什么没有生产收益证据/为什么动作是 revalidate/restart”，不得把 unknown 当 0，不触发扫描，不读取会话正文，不写入共享经验。所有字段是可加的有界投影。
  2. **显式反馈入口**：在只读信号稳定后，设计一个仅由操作者显式调用的入口（优先扩展现有 `dsh-evolution-shared` CLI 或独立显式命令，不新增生命周期工具），把经脱敏、绑定记录 id/sourceSha256/宿主身份/证据来源的 consumer 失败、重验证失败或 usage 评估结论写成有界中性事实；写入前要求显式确认/权限，保留既有撤销/审批边界，不自动把失败变成“已证伪策略”永久阻断。该入口默认不运行，不建立新定时器或后台扫描。是否实施需要 H 批准；未批准前只做只读信号与文档澄清。
  3. **usage assessment 保值**：重新扫描未传 `--assessments` 时，不得静默把已有非 `unknown` 的 `capabilityAssessment` 无条件覆盖成 `unknown`；应按记录 id + 源摘要/索引边界判断：同一记录源未变则保留并可追溯标记为沿用，源变更/缺失则重置为 unknown 并给操作者明确提示；所有未知仍不能触发 retirement。CLI 行为与投影字段需有界、可测试。
  4. **分发边界澄清**：确认 `run-revalidation.mjs`/task-benefit 生产器的定位；默认不把验收 harness（含模型桥、凭据环境、宿主启动）打入 tarball，先在 README/docs/revalidation 明确安装包用户需从源码检出运行的条件与限制；若要求安装包内可运行，另开 H 评估的最小显式子命令，不整包搬运验收脚本。
- **改动面与代码落点**：`lib/orchestrator.js`（`plan`/`reviewSelfEvolution` 只读信号投影）、`lib/self-evolution-review.js`（信号与动作/拒绝理由合并，保持只读）、`lib/capability-usage.js` 与 `docs/audit/replay/capability-usage.mjs`（assessment 保留）、`README.md`/`docs/revalidation.md`/`docs/shared-plugins.md`（分发与显式操作说明）；若 H 批准显式反馈写入，再触及 `scripts/shared-plugins.mjs` 与共享经验写入边界。测试并入 `test/self-evolution-review.test.mjs`、`test/capability-usage-scan.test.mjs`、`test/chain-gap-03-usage-projection-visibility.test.mjs`、`test/promoted-consumer.test.mjs`、`test/promoted-sharing.test.mjs`、`test/shared-plugins-cli.test.mjs`。
- **预期收益**：G4 `feedback_gap_rate → 0`；G5 生产存活与真实收益有可审计依据；减少因未知 usage 被误读为 0/被遗忘的 operator 步骤；不改变无后台、无自动扫描的安全设计。
- **验收指标与测量方法**：固定夹具中 usage absent/stale/incomplete/complete、consumer failed/pending-revalidation/restart-required 均以正确状态出现在审查输出且有界；未知不产生退休推荐/不降级为 0；`plan()`/review 调用不新增文件扫描或写操作（用 fs/strace 或测试桩断言）；重扫未带 assessments 的同源记录保留评估并留痕，异源重置 unknown 并提示；显式反馈（若批准）不读取正式数据且含来源摘要。命令示例：`node --max-old-space-size=4096 --test test/self-evolution-review.test.mjs test/capability-usage-scan.test.mjs test/chain-gap-03-usage-projection-visibility.test.mjs test/promoted-consumer.test.mjs`。
- **风险与不变量约束**：审查输出可能被 Desktop/ACP 消费者依赖，新增字段必须加法、有界、封闭词表；不能把只读审查变成隐式写操作；不能从 consumer 记录或 usage 中复制会话正文/参数；不能以 usage 未知推断未使用；不能新增后台 watcher。遵守不变量 1、5、6、7、8、10、17。
- **公共接口/权限/迁移/并发/H 评估**：**需要 H 评估**：审查输出新字段的消费者兼容、显式反馈写入口的权限/审计/脱敏边界、是否分发 runner；usage.json 若增加 additive 字段需说明旧投影兼容；无数据库 schema 自动迁移。

#### P1-D 审查动作编排与候选可见性

- **问题**：组合层只把 `selected` 一个经验候选放进动作；stable 动作（包括重验证、修复、重启、退役审查）全部先于 `experience-candidate`，动作上限会截断新候选；这可能让系统长期只处理旧 stable 问题，看不到新的高价值发现（A6/C5）。
- **机制/改法**：保留“阻塞性 stable 动作（operator/verify-host/revalidate/repair/restart 等）优先、不阻塞时再呈现新工作”的安全顺序，不改变阻塞动作的上限保护；在无阻塞或可容纳时，给 experience 候选保留有界可见位置，并允许在有界上限内返回多于一个候选（建议最多 2–3 个，具体由 H 锁），每个候选携带 `blockedBy`、lossKinds/形态/验证契约（沿用现有字段）。`review-retirement` 仍排在“完成 stable 修复”之后；是否允许新候选在纯退役建议之前显示需 Lead/H 决定，默认不改变退役排位，只解决“动作上限只剩 stable 而后无候选”的饥饿。
- **改动面与代码落点**：`lib/self-evolution-review.js`（`composeSelfEvolutionReview`、`boundedReviewActions`、`STABLE_PRIORITY` 周边、输出结构）、`lib/orchestrator.js`（组装 review 的透传）；测试 `test/self-evolution-review.test.mjs`、`test/orchestrator-review-home.test.mjs`、既有评审/ACP 审计相关测试。
- **预期收益**：G1/G4 候选可见性与闭环效率提升；减少“没有可执行动作”的假象；保持阻塞安全优先级。
- **验收指标与测量方法**：构造 >动作上限的 stable notice/动作与经验候选并存夹具：阻塞动作一个不丢、顺序与原协议不变；无阻塞时经验候选按上限可见且带 `blockedBy`；输出保持有界、确定性与只读；`selfEvolution.nextActionsDropped` 仍准确；Desktop/ACP 消费者兼容测试通过。命令示例：`node --max-old-space-size=4096 --test test/self-evolution-review.test.mjs test/orchestrator-review-home.test.mjs`。
- **风险与不变量约束**：改变公共 review 输出容量/顺序可能影响调用方；不得降低阻塞优先级、不得让审查产生写操作或自动启动实验；不变量 1、5、6、7、8。无迁移/并发新协议。
- **公共接口/权限/迁移/并发/H 评估**：**需要 H 评估**：`nextActions` 形状/上限/多候选投影及 `evolution_plan` 输出消费者兼容；默认加法、保守上限。

### P2：发现质量与容量/自动化边界

#### P2-A 候选按 loss kind 分解与结构化验收指标

- **问题**：整 scope 分组把同一工具的不同 loss kind/failure mode/rootCause 合并（A1）；acceptance 用拼接文本正则先命中（A1b）；lossBreakdown 只展示不驱动候选/验收。结果是一个已经解决一种 loss 的 target 仍被当作整体问题，或者验收指标与真实损失不匹配。
- **机制/改法**：保留 scope 级聚合作为总览，但对存在多个 qualifying loss kind 的退化目标生成按 `(canonical scope, kind)` 的可区分候选/子目标（或至少让候选明确绑定 kind 集合并阻止“已解决一个 kind 即全解决”）；无退化历史候选保持既有输出/评分/顺序逐字节不变（遵守既有字节等价测试，若无法保持则采用版本化新字段并需 H 批准）。`acceptanceFor` 优先使用结构化来源（loss kind、origin、观测指标、proposal/plan 声明的指标），不再用拼接自由文本的先后正则决定唯一指标；只有在无结构化信号时才保留确定性文本回退，并把不同来源指标分开记录。计划/评审的机器可读 `loss.kinds` 与 `improvement`/验证契约保持一致。
- **改动面与代码落点**：`lib/experience-plan.js`（分组、loss 投影、acceptanceFor、候选输出）、`lib/self-evolution-review.js`（透传）/`lib/orchestrator.js`（plan 输入/输出兼容）；测试 `test/experience-plan.test.mjs`、`test/experience-degradation.test.mjs`、`test/experience-plan-real-capture.test.mjs`、`test/experience-attribution.test.mjs`，并增加差分基线。
- **预期收益**：G1 `top1_precision`、`recall@k` 提升，G6 `loss_kind_coverage` 提升；避免用错误指标验证候选。
- **验收指标与测量方法**：固定多 loss kind 语料上，每个未解决 kind 可被规划/拒绝理由区分；已 scoped 解决一个 kind 后剩余 kind 仍出现；acceptance 指标与 kind 一一对应或有明确组合规则；无退化历史输出/评分与 HEAD 逐字节相同（差分测试），`now` 缺失仍报 `E_EXPERIENCE_PLAN_NOW`；两次重放一致。命令示例：`node --max-old-space-size=4096 --test test/experience-plan.test.mjs test/experience-degradation.test.mjs test/experience-plan-real-capture.test.mjs test/experience-attribution.test.mjs`。
- **风险与不变量约束**：改变候选数/排序可能影响已有计划消费者与 pinned 回归；必须保留纯函数、无 I/O、无时钟依赖；不得把 caller-input 或不可归因失败升级为候选；不变量 7、8、12、17；性能保持在有界窗口内。
- **公共接口/权限/迁移/并发/H 评估**：`evolution_plan` 输出形状可能加法变化，**需要 H/消费者兼容评估**；无持久化迁移/权限/并发。

#### P2-B 持久化分母、恢复事实与退化检测覆盖

- **问题**：分母和 LRU 只在进程内，低于 5 次干净成功的成功会丢失，重启后继续显示 100% 失败率（A4b）；退化检测只覆盖 `read` 两种模式（A4c），无法支撑“多损失类型”的质量目标。
- **机制/改法**：
  1. 在既有采集/共享经验边界内设计事件驱动的有界 outcome checkpoint：在失败事件（已有）、达到恢复阈值的干净成功（已有）以及选定的几何里程碑（例如每 5/20/100 次干净成功的有界写预算）写入紧凑的尝试/成功/恢复计数或中性 outcome 事实；不增加定时器、不每成功写一行、不复制工具正文；写预算、行长、去重与崩溃语义需测试并计入性能基准。规划器读取最新有效窗口计数，使恢复/失败率不依赖进程存活；冲突时按既有 change token/严格时间规则保守处理，不猜测。
  2. 恢复判定保持保守：只有没有 qualifying loss、干净成功严格晚于最新失败且达到阈值才解析；保留跨实例/同毫秒/并发测试。进程重启后已有 5 次干净成功路径继续可用；低于阈值的成功通过 checkpoint 可见，但不得伪造 recovery。
  3. 退化检测扩展必须有官方结构化结果契约依据（如工具返回的明确结尾标记/结构化字段），逐工具评审，不使用原始正文关键词猜测；只记录中性元数据（target/kind/path 可选但有界、恢复调用数/工具），脱敏与容量上限沿用 `error-boundary`/`experience-collector` 规则；未确认契约的工具不加入。
- **改动面与代码落点**：`lib/experience-collector.js`、`lib/shared-experience.js`（中性 outcome 事实/查询，不改既有 schema 或只使用已有事件/knowledge 形状）、`lib/experience-plan.js`（读取窗口计数）、测试 `test/review-fix-tool-recovery.test.mjs`、`test/experience-degradation.test.mjs`、`test/experience-plan.test.mjs`、`test/shared-experience.test.mjs`；基准数据写入 `docs/performance/`（实施阶段）。
- **预期收益**：G6 `loss_kind_coverage`/`degradation_detection_coverage` 提升，G1 陈旧 100% 失败率消除，G2/G4 减少重复无效试验。
- **验收指标与测量方法**：跨重启/淘汰夹具中，失败后成功次数达到/未达到阈值分别正确决定 resolved/仍候选；不出现每成功写盘（写次数有上限）；新退化样本检测准确且无正文泄漏；索引/查询有界；与既有 recovery 回归 100% 通过。命令示例：`node --max-old-space-size=4096 --test test/review-fix-tool-recovery.test.mjs test/experience-degradation.test.mjs test/experience-plan.test.mjs test/shared-experience.test.mjs`。
- **风险与不变量约束**：新增写入会增加共享库体积/并发；必须限制写预算、保持事件去重与幂等、崩溃安全，不新增 schema 自动迁移或第二存储；不得改变 failure memory/结论身份；不记录原始文本；遵守不变量 3、7、8、11、13、17；性能需交替 A/B 数据与收益边界。
- **公共接口/权限/迁移/并发/H 评估**：**需要 H 评估**：共享事件/knowledge 新事实形状、写放大/容量、与 schema 1/2 兼容、跨进程并发；默认复用现有读写接口与 schema，不自动迁移；若需要新索引须走显式离线安装，另按 P2-C。

#### P2-C 有界发现、结论查询与容量治理

- **问题**：全局最新 500 行/focus 2000 行窗口会挤出旧未解决目标；共享库没有 retention；旧库没有结论部分索引时 `findConclusions` 全表扫描（A5/A7）。窗口只报 truncated，不提供有界可达性。
- **机制/改法**：
  1. 先做可行性/性能研究再选型：优先通过已有 JSON/SQLite 能力或显式离线索引/汇总视图让“仍有 qualifying 失败且未解决”的目标能被有界查询命中（只读、无后台、结果可重放、截断明确）；不得为绕过窗口而静默扩大全表扫描或无限内存。若需要新索引/汇总表，遵循 schema 2 既有模式：新库可创建、旧库只有显式离线安装、普通打开永不迁移/不建索引（`lib/shared-experience.js:120-164,339-340`；`lib/shared-experience-migration.js` 的显式离线安装器）。
  2. 容量治理不默认删除历史：在 doctor/review 提供只读统计与明确的显式操作建议；任何裁剪/归档/retention 必须另行 H 评审并具备确认、备份、可恢复证明，不作为本方向的默认实现。不得把窗口截断当无失败信号；`discovery-window-truncated` 与 `findConclusions.truncated` 语义保持。
  3. `findConclusions` 旧无索引库继续全表扫描但结果一致；在 doctor/review/文档中给出已有显式 `--install-conclusion-index` 的可选建议与收益边界，不自动执行写操作。
- **改动面与代码落点**：`lib/shared-experience.js`、`lib/experience-plan.js`/`lib/orchestrator.js`（有界发现读取与截断报告）、`lib/diagnostics.js`/`scripts/doctor.mjs`（只读诊断建议）、`scripts/migrate-experience-store.mjs`（仅在新增显式离线索引时复用现有安装器）、`docs/performance/`（基准）；测试 `test/shared-experience-conclusion.test.mjs`、`test/shared-experience-migration.test.mjs`、`test/review-fix-recall-window-signal.test.mjs`、`test/diagnostics.test.mjs` 及索引等价性测试。
- **预期收益**：G1/G6 旧目标召回提升，G3/G4 降低被窗口挤出的重复/漏判；G5 长期存储可诊断；性能可解释。
- **验收指标与测量方法**：固定历史超过窗口边界时，旧未解决目标在声明范围内可被找到或有明确截断原因；索引存在/缺失结果逐字段一致；普通打开不修改数据库（既有 schema/索引测试）；性能数据用交替 A/B、堆上限下测量并写入 `docs/performance/`；不新增后台任务；删除操作若未来出现必须有显式确认。命令示例：`node --max-old-space-size=4096 --test test/shared-experience-conclusion.test.mjs test/shared-experience-migration.test.mjs test/review-fix-recall-window-signal.test.mjs`。
- **风险与不变量约束**：索引/查询变更可能改变性能/数据库写入；不得自动迁移、猜测损坏、删除历史、改变 schema 1/2 语义；所有普通打开/读路径不写库（除既有事件提交）；遵守不变量 1、7、8、11、12、13、16、17。
- **公共接口/权限/迁移/并发/H 评估**：**需要 H 评估**：任何新索引/汇总表/离线命令、doctor 建议、容量策略；默认无 schema 变更，只做有界只读查询与现有显式索引提示。

#### P2-D 评分证据强度与结论结果复用

- **问题**：评分仍以二值证据引用、频率项饱和和固定权重为主；已记录的结论 metrics/delta、既有尝试结果、效应量与失败后的恢复成本没有成为排序证据（A4）。这使排序难以区分“有已验证收益的候选”和“仅有失败计数的候选”，也让 P1 的统计产出无法回流到下一轮发现。
- **机制/改法**：在保持纯函数、显式 `now`、无 I/O 与有界输出的前提下，为候选增加有界的证据强度投影（区分已验证 probe/task 证据、结构化参考、只有裸计数等层级），并把结论中的有界指标/效果量、既有尝试结果、上次拒绝/采用判决与适用版本纳入排序解释；先以加法字段输出并记录新旧排序差异，再决定是否切换主排序。对无退化历史保持既有评分/顺序逐字节兼容；若无法兼容，采用显式评分版本字段与 H 批准，不静默改变历史输出。不得把未验证的调用方自报指标或自由文本当作强证据。
- **改动面与代码落点**：`lib/experience-plan.js`（证据强度/排序输入、差分兼容）、`lib/shared-experience.js`（只读结论指标投影，若需要）、`lib/orchestrator.js`（把已验证候选的机器可读信息传入计划/评审）、`lib/self-evolution-review.js`（透传 reason）；测试 `test/experience-plan.test.mjs`、`test/experience-recall.test.mjs`、`test/experience-attribution.test.mjs` 及差分基线。
- **预期收益**：G1 候选排序更贴近已验证收益，G3 证据强度可解释，G4 减少重复无效 Trial；让 P1 的统计质量真正进入下一轮发现闭环。
- **验收指标与测量方法**：固定语料与留出集上 `top1_precision`/`recall@k` 达到目标；有强证据的候选相对纯计数候选的排序可解释；无退化历史输出与 HEAD 逐字节相等（差分）；同一历史两次评分一致且不读取系统时钟；`now` 缺失仍以 `E_EXPERIENCE_PLAN_NOW` 拒绝。命令示例：`node --max-old-space-size=4096 --test test/experience-plan.test.mjs test/experience-recall.test.mjs test/experience-attribution.test.mjs`。
- **风险与不变量约束**：排序改变会影响所有消费者与既有 pinned 输出，必须版本化/差分并先获得数据；不能引入自由文本/未验证指标刷分；保持纯函数、有界、无新存储调用；遵守不变量 7、8、12、17。
- **公共接口/权限/迁移/并发/H 评估**：**需要 H 评估**：`evolution_plan` 输出加法/排序变化与评分版本策略；无 schema 迁移、无权限/并发新协议。

### P2 自动化边界说明

本方案不新增自动执行候选、自动 probe、自动反馈扫描或自动生产批准。自主观察者仅保留既有配置驱动、低风险、停在 `candidate-awaiting-confirmation` 的边界；其质量改进在 P0-B 中通过“没有已验证证据就不能形成可晋升证据”落实。若未来需要提高自主观察者的候选生成能力，必须另立 H 级设计，复用现有 plan/probe 但不新增后台定时器/模型调用，不在本 SPEC 默认范围。

## 5. 默认假设与待确认项

### 5.1 低风险默认假设（可直接推进）

| 编号 | 默认假设 | 理由 |
| --- | --- | --- |
| D1 | 阻断身份按 `canonical problem + normalized strategy + applicability`，rootCause/failureMode 保留为诊断/知识维度；最新有效判决覆盖旧判决；旧行无字段时按现有值兼容 | 复用现有存储字段，无迁移；消除同一策略因诊断字段落入不同 canonical key 导致旧负面永久阻断 |
| D2 | legacy 自报证据保留在归档/诊断中，但不再满足新晋升门禁；已有 stable 记录原样可读 | 不改历史字节，不降低门禁，避免给旧证据“复活”开后门 |
| D3 | 不新增公共工具；优先加法字段、封闭词表、有界输出；需要改工具参数/输出契约时单独 H 评审 | 维护 12 工具面与跨入口消费者兼容 |
| D4 | 不新增第三方依赖；统计用 Node 内置确定性实现；基准/测试只使用脱敏夹具，不读正式数据 | 减少供应链与隐私风险，符合现有工程约定 |
| D5 | 不自动迁移、不自动建索引、不自动删除共享经验；所有容量/索引动作显式离线 | 遵守不变量 16/17 与旧库兼容 |
| D6 | 所有新评分/排序必须先在 M0 固定语料上验证且保持无退化历史输出逐字节兼容；做不到时版本化并获 H 批准 | 避免无意破坏既有字节等价与排序契约 |
| D7 | 不把验收 harness（task-benefit 生产器、run-revalidation、host acceptance）默认打入 tarball；先澄清文档边界 | 避免凭据/模型桥/体积/权限边界扩张 |
| D8 | 所有 P0 修复先用红灯复现测试证明当前缺陷，再实现；无复现不改行为 | 防止“修了但没证伪”与测试假绿 |

### 5.2 高风险歧义（由 Lead 处理/发起 H 评估）

| 编号 | 歧义/决策点 | 本 SPEC 的建议默认 | 需要谁决定 |
| --- | --- | --- | --- |
| H1 | P0-B 封堵 legacy 路径后，在途/既有实验如何过渡：强制重测还是提供限时兼容/升级提示？ | 新晋升一律 fail-closed；已有 stable 不变；在途 legacy 需重新测量（probe/taskBenefit）；更新 README/COMPATIBILITY/CHANGELOG 并给操作提示 | Lead + H 评审（公共工具行为/兼容） |
| H2 | P1-A 提高 taskBenefit/workflow 统计门槛可能减少通过率；是否引入新字段/最低样本/效应量阈值，旧 artifact 如何过渡？ | 加法字段；旧 artifact 仍可读但不满足新晋升统计要求；仅在充分证据下写永久 `no-benefit`；用 G2 召回监控 | Lead + H 评审（门禁阈值与 artifact 契约） |
| H3 | P0-C 的阻断身份新语义（最新有效判决、rootCause/failureMode 不单独构成新假设）是否符合所有消费者预期？ | 按 D1 执行；旧记录按当前字段重建；输出保留旧字段 | Lead + H 评审（结论语义） |
| H4 | P1-C 是否允许把 consumer/revalidation/usage 失败写成共享经验事实？由哪个显式命令执行、权限与撤销如何处理？ | 先只读信号；写入仅在单独 H 批准后以显式 operator 命令实现，绑定来源摘要、脱敏、可撤销，不自动写 | Lead + H 评审（新权限/写入面） |
| H5 | P1-C runner 分发：安装包用户是否需要运行 run-revalidation/task-benefit 生产器？ | 默认不分发验收 harness，只在文档澄清源码检出要求；如确有产品需求，另评估最小显式 CLI | Lead + H 评审（发布内容/凭据边界） |
| H6 | P1-B 是否要求 tool 形态默认声明 canary 功能检查/行为复验？会不会破坏现有宿主与旧 promotion 流程？ | 默认只增加来源可见与限制提示，不新增隐藏义务；强制扩展需 H 批准并覆盖旧宿主/旧 journal 恢复 | Lead + H 评审（canary 契约） |
| H7 | P1-D 是否允许非阻塞 experience 候选与退役建议并列/预留上限？ | 保留阻塞动作顺序；仅在无阻塞或上限可容纳时增加有界候选；不改变 retire 排位，先做加法输出 | Lead + H 评审（公共 review 输出） |
| H8 | P2-C 是否新增显式离线索引/汇总视图？是否会改变普通打开/发布字节？ | 先做只读可行性与性能研究；仅在现有显式离线安装框架内实施，普通打开不迁移；不默认新增删除/retention | Lead + H 评审（schema/发布/性能） |
| H9 | “10×”的最终数值目标如何在 M0 基线后锁定（尤其基线为 0 或不可测的指标）？ | 基线前锁定公式与绝对阈值；基线后用同一语料/留出集确认目标；不得事后改目标或换样本 | Lead 确认并记录（SPEC 变更或任务卡） |

### 5.3 H 批准记录（纠偏段，2026-12-30）

- 批准角色：本任务 Lead（按 TEAM.md 纠偏段与用户授权记录为 H 级决定）；依据：用户在本任务线程明确授权“按建议默认在仓库内补可核验的 H 批准记录”，并提供纠偏 requestKey `dsh-evolution-quality-100x-20261230`。
- 批准日期：2026-12-30。
- 批准范围：M8/M9 无法保持无退化历史输出逐字节兼容时，采用显式 `scoringVersion: 2` / `legacyScore` / `score = legacyScore + scoreBonus` 主排序切换，以及新增 `acceptance` / `structuredAcceptance` / `evidenceStrength` / `scoringVersion` / `legacyScore` 字段。
- 条件与证据：版本字段出现在全部计划返回路径；固定夹具的实际新旧排序差异记录于 `docs/performance/evolution-quality-scoring-v2.md` §4；八项门禁、显式确认、Host-only 与安全边界不变。
- 未批准项：不改变工具面、不降低门禁、不新增后台/自动批准；其他 H 项（如显式反馈写入口、验收 harness 打包）仍按 5.2 保持默认不实施。

## 6. 备选方案与取舍

| 备选方案 | 为何不首选/拒绝 | 本 SPEC 选择 |
| --- | --- | --- |
| 增加定时器/后台扫描 usage、会话或 consumer 状态，自动生成反馈候选 | 违反不变量 7（发现/检索只在显式动作或事件路径触发）与“无后台扫描/模型调用”；会话日志大、隐私与性能风险高；难以证明停止/取消边界 | 只读显式审查 + 显式 operator 入口（P1-C），不新增后台 |
| 为了让更多候选通过而放宽/删除八项门禁、自动确认或让自主观察者自批 | 违反不变量 4/5/6 与安全边界；会提高假阳性而非质量 | 保持门禁；收严 legacy 自报、增加统计与证据可解释性（P0-B/P1-A） |
| 新建第二套经验库/晋升引擎/规划器来“清洗”旧数据 | 违反不变量 1；造成双写、身份漂移与迁移风险 | 复用现有统一经验库、纯规划器与晋升状态机；通过身份/作用域/索引修正 |
| 直接把 `strategyFingerprint` 改成包含 rootCause/failureMode，并把旧记录丢掉或重写 | 破坏已存储字段与既有结论匹配/测试；改变公共身份字节；旧记录无法安全判断 | 保留 fingerprint 兼容值，另建显式 hypothesis 身份与最新有效判决读取（P0-C） |
| 只把 minSessions 调高到更大样本/放大轮次来提升统计可信度 | 增加真实模型成本与失败率，仍无法防止小样本噪声永久阻断；易被“多跑直到通过”刷分 | 保持 minSessions 下限，增加效应量/区间/逐轮约束与 underpowered→insufficient-evidence（P1-A） |
| 用调用方自报证据但加警告/日志 | 仍可满足门禁并产生生产晋升；警告不是证据边界 | 门禁 fail-closed，自报只留归档诊断（P0-B） |
| 自动删除/裁剪共享经验历史或引入后台 retention | 共享经验跨入口且历史是学习依据；删除不可逆，违反不变量 16/17 的显式确认与容量回收边界 | 先做有界查询/显式离线索引与只读统计；删除/裁剪另需 H 与显式确认（P2-C） |
| 把 task-benefit/run-revalidation/验收 harness 全部打进 tarball | 引入模型桥、凭据环境、宿主启动与体积/攻击面；分发边界未评估 | 默认保持仓库内工具，先澄清文档；如产品确需再设计最小显式 CLI（P1-C） |
| 在自主观察者里自动调用 plan/probe 或自动继续重试新假设 | 违反不变量 6（默认不会自己上生产）与无后台；改变自主边界 | 保持配置驱动；没有已验证证据时停在 insufficient-evidence，不新增自动路径（P0-B/P2 自动化边界） |
| 只改 review 展示而不修底层证据/反馈 | 展示更多候选但证据仍不可信、身份仍错误，会造成更大噪声 | 先 P0/P1 证据与身份，再 P1-D/P2 展示与发现优化 |

## 7. 风险与合规

### 7.1 必须保留的不变量（1–17）对照

| 不变量 | 本方案的约束/验证点 |
| --- | --- |
| 1 不建第二套运行时 | 所有方向只改既有模块/纯函数；基准与测试不引入第二 registry/resolver/planner；M5/M7 只读复用现有审查 |
| 2 先恢复、后加载；状态不猜测 | 结论恢复/回滚 receipt 复用既有 `reconcileStableConclusions`/`reconcileRollbackConclusions` 与共享分类器；若改 journal 分类，必须同步 doctor、启动恢复、canary 读取；本 SPEC 默认不改 journal 状态机；P0-C 只读重建身份不猜测损坏 |
| 3 Trial 基线只捕获一次/单 Trial/清理证明 | P1-A/P1-B 不改变 Trial 生命周期、baseline claim、清理证明或可重试状态；新增统计字段不得影响 runtimeRecovered 证明；P2-B 不改变 disposal 语义 |
| 4 晋升门禁是生产权威 | P0-B 只收严证据来源，不减少门名/条件；P1-A 统计只在既有门禁内提高证据质量；evaluator 仍 advisory，不替代门禁 |
| 5 生产晋升必须显式确认 | 所有方向保留 `confirmation:true`；不新增自动确认；显式反馈入口不是晋升确认 |
| 6 默认不会自己上生产 | 自主观察者仍仅 config 驱动、低风险、停在 awaiting-confirmation；移除 legacy 自报制造可晋升证据的路径；不新增自动 probe/后台 |
| 7 经验检索/发现只读且显式触发 | P1-C 只读信号无扫描/无写（除显式 CLI/授权入口）；P2-A/B/C 不新增定时器/轮询；`plan` 无时钟依赖（`now` 必填） |
| 8 脱敏边界 | 所有新增证据/信号/反馈字段走既有 safeErrorDto/warnRedacted/compactValue/有界文本；不复制原始工具正文、会话、参数或用户数据；日志失败不改变生命周期结果 |
| 9 晋升 Host-only、不是安全沙箱 | 不变；P0-B/P1-A 不改变 Host-only 校验；新反馈命令不执行插件代码 |
| 10 发布字节固定 | 本轮不发布；若后续 M 任务修改 `package.json#files` 覆盖的分发内容，先提交后跑 `pack:check`/发布流程；不手改 release/ |
| 11 崩溃残件处理边界 | 复用既有锁/reclaim/key 规则；P1-C 不自动清理 claim/key；P0-C/P2-B 不新增旁路状态解释；测试使用临时目录 |
| 12 `__proto__` 身份与证据投影 | 新增身份/评分/信号/统计字段必须用 Object.fromEntries/defineProperty 保留自有键；不改既有 knowledge 序列化；差分测试覆盖特殊键；不折叠旧记录 |
| 13 事件桥追加互斥/尾字节 | 若 P2-B 增加事件写入，复用既有 append lock/token/尾字节校验；不写不完整行；不改变事件身份去重 |
| 14 晋升 journal 变更计划自证 | 本方案不改变 journal 变更计划/边界；P0/P1 收集/分析不写目标；若后续修复恢复相关路径，必须保留边界校验与备份协议 |
| 15 脱敏投影有界线性扫描 | 新增错误文本处理复用既有游标/有界规则；不引入回溯正则；`REDACTION_TEXT_BOUND` 保持唯一开关 |
| 16 容量回收只走显式 reclaim | 本方案不新增自动回收/删除；P2-C 只做只读统计/显式离线建议；保留 floor/日志/归档协议 |
| 17 共享经验 schema 2 仅显式离线迁移 | 所有新查询/字段不改变 schema 1/2 协议；普通打开不迁移/不建索引；新增索引（若 P2-C 批准）严格走显式离线安装与既有等价性/事务测试；去重/同 id 冲突语义不变 |

### 7.2 其他合规与工程风险

- **发布边界**：本任务只写 SPEC；后续实施不得自行 push/tag/Release/publish/升级正式 profile，外部写入必须明确授权。实施后的发布按 AGENTS.md §7.1 固定序列，更新 README/COMPATIBILITY 后必须 `npm run pack:check`，发布前做隐私检查。
- **隐私**：所有语料/夹具为合成或既有脱敏 fixture；不读取正式 `DSH_HOME`、正式经验库、session 日志、`event-bridge.key` 或旧迁移目录；不将标识、路径、工具正文、参数写进测试/证据/文档；新增统计/信号只保留计数、状态、摘要/有界词表。
- **无后台触发**：不新增 timer、interval、watcher、lazy background promise；显式 review/plan/CLI 才读取；消费者启动逻辑不扩大扫描范围；测试断言无新增文件读取/写入。
- **兼容旧存储/旧 artifact**：旧 schema 1/2、旧结论缺 rootCause/failureMode、旧 taskBenefit artifact、旧 evidence sidecar、旧 usage 投影 legacy coverage 与旧 consumer 状态继续可读；行为变更必须 fail-closed 且给操作提示；不做静默数据改写。
- **性能回归风险**：P2-A/B/C 之前必须有固定基准；共享库扫描/索引、采集写放大、review 输出大小、plan 候选数均需有界并交替 A/B 记录于 `docs/performance/`；全量测试必须带堆上限；不引入无界循环/正则回溯/RSS 增长；发现异常立即二分停止重试。
- **并发与崩溃**：复用 SQLite 事务、event append lock、promotion lock、CAS、journal 协议；P0-C 读取保持有界事务；P1-C 显式写入若批准需锁/幂等/失败边界；P2-B 事件写入需去重/幂等/崩溃安全；不得新建锁旁路或第二套状态机。
- **验证边界**：本轮未运行任何测试/验收；实施阶段按任务卡先红灯测试，再聚焦测试，提交后全量 `NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test`（仅在需要/发布阶段按流程执行；不要裸跑或覆盖堆上限）；真实宿主验收仅使用隔离 runtime/home 并获授权。

## 8. 任务清单（M 级，可独立验收）

说明：每个任务独立形成可验收交付；P0 任务必须先添加失败复现/红灯测试并证明修复前失败，再实现转绿。新增独立测试文件须满足 AGENTS.md 的“跨模块、独立 fixture 或独立进程”理由；否则并入既有模块测试。以下改动文件为预估，不含本 SPEC 之外的文档同步细节；不生成实际代码。

| 任务 | 优先级/顺序 | 依赖 | 预估改动文件 | 风险 | 验收命令（示例，均在仓库根、带堆上限） |
| --- | --- | --- | --- | --- | --- |
| M0 质量记分卡、基线与红灯复现夹具 | P0 / 1 | 无 | 新增 `scripts/benchmarks/evolution-quality-scorecard.mjs`（不入包）、`test/evolution-quality-scorecard.test.mjs` + `test/fixtures/evolution-quality/`（跨模块独立语料理由）、`docs/performance/evolution-quality-baseline.md`（实施阶段） | 低 | `node --max-old-space-size=4096 --test test/evolution-quality-scorecard.test.mjs`；`node scripts/benchmarks/evolution-quality-scorecard.mjs --out <isolated>`；记录当前红灯失败清单 |
| M1 封堵 legacy 自报证据旁路 | P0 / 2 | M0 | `lib/orchestrator.js`、`lib/registration.js`（描述/提示）、既有 `test/benefit-provenance.test.mjs`、`test/promotion-gate-regression.test.mjs`、`test/task-benefit.test.mjs`、`test/experience-evolution-lifecycle.test.mjs`、`test/autonomous-*`；实施阶段 README/COMPATIBILITY/CHANGELOG | 高（公共门禁行为） | `node --max-old-space-size=4096 --test test/benefit-provenance.test.mjs test/promotion-gate-regression.test.mjs test/task-benefit.test.mjs test/experience-evolution-lifecycle.test.mjs`；M0 对应红灯转绿；全量回归在本地提交后按 AGENTS.md 执行 |
| M2 统一结论/假设身份与 loss-kind 作用域 | P0 / 2（可与 M1 并行） | M0 | `lib/experience-plan.js`、`lib/shared-experience.js`、`lib/orchestrator.js`、既有 `test/experience-plan.test.mjs`、`test/shared-experience-conclusion.test.mjs`、`test/review-fix-conclusion-applicability-identity.test.mjs`、`test/review-fix-rollback-resolution.test.mjs` | 高（身份语义） | `node --max-old-space-size=4096 --test test/experience-plan.test.mjs test/shared-experience-conclusion.test.mjs test/review-fix-conclusion-applicability-identity.test.mjs test/review-fix-rollback-resolution.test.mjs`；M0 对应红灯转绿 |
| M3 taskBenefit/workflow 统计强度与 underpowered 分层 | P1 / 4 | M0、M1、M2 | `lib/orchestrator.js`（校验/比较/分类/发布）、可能 `lib/experience-recall.js` 结论指标投影；既有 `test/task-benefit.test.mjs`、`test/task-benefit-repair-loop.test.mjs`、`test/task-benefit-producer.test.mjs`、`test/promotion-gate-regression.test.mjs` 及 workflow/probe 既有测试 | 高（门槛/artifact，需 H） | `node --max-old-space-size=4096 --test test/task-benefit.test.mjs test/task-benefit-repair-loop.test.mjs test/promotion-gate-regression.test.mjs test/benefit-provenance.test.mjs`；新增统计夹具 + 全量回归 |
| M4 Canary 与 advisory evaluator 口径对齐 | P1 / 4–5（可与 M3 并行） | M0、M1 | `lib/orchestrator.js`、`lib/canary-verification.js`（若加法字段）、`lib/dockyard-domain/evaluator.js`；既有 `test/domain-evaluator-promotion.test.mjs`、`test/promotion-metric-consistency.test.mjs`、`test/review-fix-round4-canary-obligation.test.mjs`、`test/review-fix-canary-conclusion-metrics.test.mjs`、`test/orchestrator-integrity-canary-owner.test.mjs`、`test/orchestrator-integrity-startup-canary.test.mjs` | 中–高（共享 evaluator/canary 语义） | `node --max-old-space-size=4096 --test test/domain-evaluator-promotion.test.mjs test/promotion-metric-consistency.test.mjs test/review-fix-round4-canary-obligation.test.mjs test/review-fix-canary-conclusion-metrics.test.mjs` |
| M5 只读生产信号进入 `plan`/`review` | P1 / 4 | M0 | `lib/orchestrator.js`、`lib/self-evolution-review.js`、可能只读使用 `lib/capability-usage.js`；既有 `test/self-evolution-review.test.mjs`、`test/chain-gap-03-usage-projection-visibility.test.mjs`、`test/promoted-consumer.test.mjs`、`test/promoted-sharing.test.mjs` | 中（输出加法/消费者兼容） | `node --max-old-space-size=4096 --test test/self-evolution-review.test.mjs test/chain-gap-03-usage-projection-visibility.test.mjs test/promoted-consumer.test.mjs test/promoted-sharing.test.mjs` |
| M6 usage assessment 保值、显式反馈入口评估与分发文档边界 | P1 / 5 | M0、M5 | `lib/capability-usage.js`、`docs/audit/replay/capability-usage.mjs`、`README.md`、`docs/revalidation.md`、`docs/shared-plugins.md`；若 H 批准显式反馈才触及 `scripts/shared-plugins.mjs`/共享经验写入；既有 `test/capability-usage-scan.test.mjs`、`test/shared-plugins-cli.test.mjs`、`test/shared-experience.test.mjs` | 中（CLI/文档；写入入口需 H，高） | `node --max-old-space-size=4096 --test test/capability-usage-scan.test.mjs test/shared-plugins-cli.test.mjs test/shared-experience.test.mjs`；若改分发清单，本地提交后 `npm run pack:check` |
| M7 审查动作编排与多候选可见性 | P1 / 5 | M0、M2（候选正确）、M5（信号） | `lib/self-evolution-review.js`、`lib/orchestrator.js`；既有 `test/self-evolution-review.test.mjs`、`test/orchestrator-review-home.test.mjs`、`test/acceptance-cross-entry.test.mjs`（若输出契约） | 中（公共 review 输出） | `node --max-old-space-size=4096 --test test/self-evolution-review.test.mjs test/orchestrator-review-home.test.mjs` |
| M8 候选 loss-kind 粒度与结构化 acceptance | P2 / 6 | M0、M2 | `lib/experience-plan.js`、`lib/self-evolution-review.js`、`lib/orchestrator.js`；既有 `test/experience-plan.test.mjs`、`test/experience-degradation.test.mjs`、`test/experience-plan-real-capture.test.mjs`、`test/experience-attribution.test.mjs`；差分基线 | 中（排序/字节兼容） | `node --max-old-space-size=4096 --test test/experience-plan.test.mjs test/experience-degradation.test.mjs test/experience-plan-real-capture.test.mjs test/experience-attribution.test.mjs` |
| M9 评分证据强度与结论结果复用 | P2 / 7（依赖 M3 统计字段） | M0、M2、M3 | `lib/experience-plan.js`、`lib/shared-experience.js`（只读投影）、`lib/orchestrator.js`（若传递）；既有计划/检索测试与差分基线 | 中–高（排序变化，需版本化/H） | `node --max-old-space-size=4096 --test test/experience-plan.test.mjs test/experience-recall.test.mjs test/experience-attribution.test.mjs`；新增留出集对比 |
| M10 持久分母、恢复事实与退化检测覆盖 | P2 / 6（可与 M8 并行） | M0、M2（读取 identity） | `lib/experience-collector.js`、`lib/shared-experience.js`、`lib/experience-plan.js`；既有 `test/review-fix-tool-recovery.test.mjs`、`test/experience-degradation.test.mjs`、`test/experience-plan.test.mjs`、`test/shared-experience.test.mjs`；性能数据入 `docs/performance/` | 中–高（写放大/兼容/并发） | `node --max-old-space-size=4096 --test test/review-fix-tool-recovery.test.mjs test/experience-degradation.test.mjs test/experience-plan.test.mjs test/shared-experience.test.mjs`；交替 A/B 基准 |
| M11 有界发现、结论索引可诊断与容量治理 | P2 / 6–7 | M0 | `lib/shared-experience.js`、`lib/experience-plan.js`/`lib/orchestrator.js`、`lib/diagnostics.js`、`scripts/doctor.mjs`、`scripts/migrate-experience-store.mjs`（仅显式离线索引时）；既有 `test/shared-experience-conclusion.test.mjs`、`test/shared-experience-migration.test.mjs`、`test/review-fix-recall-window-signal.test.mjs`、索引等价性测试 | 中–高（性能/schema 需 H） | `node --max-old-space-size=4096 --test test/shared-experience-conclusion.test.mjs test/shared-experience-migration.test.mjs test/review-fix-recall-window-signal.test.mjs`；基准与索引等价性 |

关键任务的人工检查与红线：

- **M0**：人工审阅语料标签、留出集、权重与 G1–G6 公式；确认没有任何正式数据路径；确认基线脚本在未修改代码上可重复；记录 P0-B/P0-C 红灯失败输出。不要在此任务修改运行时代码。
- **M1**：H 评审公共工具行为与兼容文档；人工核对 `confirmation:true` 仍唯一生产晋升条件、八项门禁名称不变、旧归档可读且不能自动晋升；确认自主观察者无验证证据不产生永久负面结论；测试不得通过注入测试专用后门绕过生产门禁。
- **M2**：H/Lead 确认阻断身份语义；人工核对旧库缺字段记录、最新判决排序、跨 applicability 隔离、loss kind 部分解决与全部解决；确认不重建/不删除旧知识行；差分验证旧结果。
- **M3**：人工审阅统计公式与阈值（2 的幂/符号检验/效应量边界要可解释且确定性）；核对旧 artifact 可读、部分 repair 不挂起 Trial、噪声 no-benefit 不永久阻断、真实回归仍阻断；不增加样本刷分。
- **M4**：H 评审 canary 义务是否变化；人工确认 evaluator 仍 advisory、仅明确回归 veto、未降低八项门禁；核对 task-coupled 指标方向与预算一致；旧 canary 归档/恢复兼容。
- **M5/M6**：人工核对无新增扫描/定时器/后台写入；usage unknown 不变 0；输出有界且脱敏；显式写入口若实施须有明确授权、来源摘要与失败边界；文档明确源码检出与安装包差异。
- **M7**：人工核对阻塞 stable 动作不丢、动作上限/截断计数准确、多候选有界且 `blockedBy` 明确、不改变只读契约。
- **M8/M9**：人工做旧输出逐字节差分与固定语料排序对比；确认无退化历史的既有评分/顺序保持不变；任何排序变化有版本化/H 批准。
- **M10/M11**：人工审阅写放大、并发去重、幂等/崩溃路径、索引安装的显式离线属性与普通打开不写库；性能数据交替 A/B 并记录边界；不新增自动删除/retention。

## 9. 依赖关系图

```text
M0（P0 前置：基线 + 红灯夹具）
 ├─> M1（P0：legacy 自报封堵）──> M3（P1：统计强度）──> M9（P2：评分复用）
 ├─> M2（P0：身份 + loss 作用域）──> M8（P2：loss-kind 粒度/结构化验收）
 │                                 └─> M7（P1：审查可见性，需 M5 信号）
 ├─> M5（P1：只读生产信号）──> M6（P1：usage/反馈/分发边界）
 │        └─> M7（P1：审查动作编排）
 ├─> M4（P1：canary/advisory 口径，需 M1）
 ├─> M10（P2：持久分母/恢复/检测，需 M2 的读取口径）
 └─> M11（P2：有界发现/索引/容量）
```

顺序与并行建议：

- 第一批：M0 →（M1 与 M2 可并行；M1/M2 各自先红灯后修复）。M0 是唯一无依赖前置。
- 第二批：M3、M4、M5 可在 P0 后并行；M6 依赖 M5；M7 依赖 M5 + M2（若候选展示需 loss 信息则同时等 M8，不阻塞基本动作编排）。M3/M4 涉及高/中高风险 H 评审，不能因并行跳过评审。
- 第三批：M8、M10、M11 可在 M0/M2 后并行；M9 等 M3 的统计字段与 M2 的身份/作用域；M11 的索引/性能方案需先完成可行性研究再决定是否改 schema。跨任务共享文件（`orchestrator.js`、`experience-plan.js`、`self-evolution-review.js`）必须按顺序合入，避免并发改同一函数造成语义分叉。

## 10. 验收条件

### 10.1 SPEC 级验收

- **调研证据充分**：第 3 节每条 A/B/C 缺口均附当前 HEAD 的 `file:line` 或文档路径；区分“已有审计”“本轮静态审查”“已修复/过时”；第 3.5 节明确 canary 回滚恢复已由当前代码与测试覆盖、r10/r11 旧残余描述不代表当前状态；未验证或仅推断项明确标注；本 SPEC 未编造行号或测试结果。
- **指标可测**：G1–G6 均给出分子/分母、基线测量方法、目标换算、反刷分约束；M0 任务可在不改运行时的情况下产出基线；明确 `docs/performance/task-benefit-validation.md` 的 20.6667% 与 precision 0.75→1.00 仅属该验证路径，不作为整体 10× 结论。
- **任务可独立验收**：每个方向有 P0/P1/P2 优先级、改动落点、预期收益、验收指标、风险/不变量约束、公共接口/权限/迁移/并发/H 评估标记；第 8 节每个 M 任务有依赖、顺序、改动文件、风险、验收命令与人工检查；每个 P0 任务明确先红灯测试。
- **本轮边界合规**：只创建/写入 `docs/spec/evolution-quality-10x.md`；未修改任何代码、测试、配置、其他文档；未派单、未对话；未访问正式数据、密钥、正式 profile；未发布、未推送、未执行外部写入。
- **方案可执行且不空称**：每个方向对应到现有模块/文件，不提出第二套运行时或自动后台；不降低门禁/确认/授权；遇到高风险歧义在 5.2 列明由 Lead/H 处理；路线按“止血/证据权威 → 反馈闭环与统计强度 → 发现质量与自动化”排序并说明理由。

### 10.2 方向/任务验收口径

- **P0-A/M0**：固定语料与基线脚本可重复、留出集锁定、G1–G6 分子分母齐全；红灯失败清单存在且未假装通过。
- **P0-B/M1**：legacy 自报/自由文本证据无法满足门禁；probe/taskBenefit 正例通过；旧记录兼容且不自动晋升；自主观察者无验证证据不产生永久负面；八项门禁/确认不变；H 记录批准。
- **P0-C/M2**：最新有效判决语义与 `hypothesisIdentity` 在联合语料上符合预期；unscoped 不遮 qualifying loss；部分 loss 解决不误判全解决；旧库无字段兼容；重放确定；H 记录批准。
- **P1-A/M3**：统计字段/效应量/逐轮约束生效且确定性；不足证据归中性而非永久阻断；部分 repair 不挂起；真实回归仍阻断；固定对照召回不下降。
- **P1-B/M4**：canary 来源可区分且不破坏旧恢复/义务；evaluator 对合格/回归证据建议正确且不替代门禁；预算口径一致；H 对义务变更（若有）批准。
- **P1-C/M5/M6**：只读信号覆盖 usage/consumer/revalidation 的未知/旧/不完整状态且不改写、不扫描；usage assessment 保值/重置规则正确；显式反馈入口（若批准）脱敏、授权、有界、可撤销；分发边界文档准确。
- **P1-D/M7**：阻塞动作优先不丢；无阻塞时多候选在保守上限内可见且带 `blockedBy`；输出有界只读；消费者兼容测试通过。
- **P2-A/M8**：多 loss kind 可区分、结构化验收、无退化历史逐字节等价；重放/无时钟依赖；留出集提升。
- **P2-D/M9**：结论 metrics/delta/先验尝试进入评分且用版本化/兼容约束；确定性；不破坏历史 pinned 输出；留出集/收益边界有数据。
- **P2-B/M10**：跨重启/淘汰的计数、恢复与检测覆盖满足 G6；写预算/并发/幂等/脱敏通过；无定时器/无后台；性能 A/B 记录。
- **P2-C/M11**：有界窗口/索引/诊断/容量治理符合显式离线、旧库兼容与结果等价；普通打开不写库；无自动删除；性能与截断语义有证据。

## 11. 实施优先级与路线

### 第一批：止血与证据权威（P0：M0 → M1/M2）

**为什么先做**：当前最大风险不是“候选不够多”，而是 caller 自报就能满足门禁、两套身份让结论错挡/遮蔽、以及没有可信基线。若先优化发现或排序，会放大假阳性、永久阻断和不可解释的结果；若先改统计门槛，仍会被 legacy 自报旁路绕过。M0 先冻结度量与红灯复现，M1 封堵假证据，M2 修正假设/结论身份与 loss 作用域；三个任务完成后，G2 的假晋升与 G1 的错误阻断才有可信基线。M1/M2 触及公共门禁/身份语义，必须在第一批内完成 H 批准并更新兼容说明，不得在未批准前实施。

### 第二批：反馈闭环与统计强度（P1：M3/M4/M5/M6/M7）

**为什么第二**：证据可信后，影响质量的主因变成“小样本噪声被当作永久结论”“生产反馈没有进入闭环”“canary/advisory 与门禁口径不一致”“审查只呈现稳定代办导致新候选饥饿”。先做 M3/M4 让统计与验证口径一致、避免永久误学；同时 M5/M6 把 usage/consumer/revalidation 的已存在事实只读接入审查并提供显式操作反馈边界；M7 在不破坏阻塞优先级前提下解决候选可见性。它们共同改善 G2–G5，并为第三批发现优化提供真实反馈信号；这一批不改变无后台/无自动审批的边界。

### 第三批：发现质量与容量能力（P2：M8/M9/M10/M11）

**为什么最后**：候选 loss-kind 粒度、结构化验收、评分复用与持久化分母/窗口/索引都需要在身份稳定（M2）、统计字段（M3）和反馈记录（M5/M6）可测之后评估；否则无法判断排序变化是有益还是刷分。P2 的风险主要在执行成本、写放大、旧字节等价和数据库性能，必须先用 M0 基线与留出集证明收益；任何索引/schema/容量动作按显式离线与 H 评审推进，不自动删除历史。

### 批次门禁与发布关系

- 每个批次结束后用同一 M0 脚本报告 G1–G6 改前/改后值；若未达 10×/绝对阈值，记录差距、样本量与原因，不修改目标或筛选样本。跨批次禁止回退已通过的不变量/回归。
- 本轮（设计与 SPEC）不实施、不发布；后续实施按 AGENTS.md 的验证顺序（聚焦测试 → 需要时分发文件本地提交 → 全量测试带堆上限 → `npm run pack:check`/`--release` 按发布阶段），真实宿主验收只使用隔离 runtime/home；任何 push/tag/Release/publish/正式 profile 写操作都另行获得明确授权并遵循 §7.1/§7.2 发布与升级序列及隐私检查。
