# 进化质量记分卡基线（G1–G6，M0）

- 基线运行时 HEAD：`1fc4afc`（运行时 `lib/` 未改动；本任务只新增记分卡脚本与本文档）。
- 记分卡脚本：`scripts/benchmarks/evolution-quality-scorecard.mjs`（不进入 `package.json#files` 或不发布 tarball）。
- 证据边界：**静态/合成夹具基线**。脚本只使用固定内联夹具与生产纯函数导出（`planEvolutionCandidates`、`measuredEvidenceOf`、`promotionGates`、`classifyExperimentDecision`、`compareProbeRuns`、`validateTaskBenefit`、`classifyUsageProjection`、`reviewExperience`、`composeSelfEvolutionReview`），不读取正式 `DSH_HOME`、正式经验库、`event-bridge.key` 或用户数据，不访问网络，不创建临时目录，不运行真实宿主/真实模型，不增加定时器或后台行为。
- 本文是 M0 的初始观察结果，不是生产遥测，也不声称任何 10× 或验收目标已经达成；表中 `target` 只是 SPEC 目标值，基线值与目标值的差距保持原样记录。
- 固定时钟：所有场景使用显式 `now = 1700000000000`。脚本没有系统时钟回退；缺失或非有限 `now` 会以 `E_QUALITY_SCORECARD_NOW` 拒绝。

## 1. 复现方式

```sh
node scripts/benchmarks/evolution-quality-scorecard.mjs \
  --now 1700000000000 --out /tmp/evolution-quality-scorecard.json
```

同一 `now` 下重复运行结果为逐字节相同的 JSON。脚本内固定语料分为 `development` 与 `holdout` 两个不相交集合（本基线为 12 个开发场景、13 个留出场景），后续修复必须复用同一夹具与划分，不得按结果删例或改标签。

## 2. 指标定义与基线采集方法

每个指标暴露 `{ numerator, denominator, value, target?, reason? }`；`value` 是有限数或 `null`，为 `null` 时给出 `reason`。顶层 `metrics` 是六组指标的扁平投影，`groups.G1..G6.metrics` 保留分组归属。

### G1 发现命中与遮蔽

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `top1_precision` | top-1 选中目标等于标注目标数 / 带 top-1 标注场景数 | 固定 `now` 调用生产 `planEvolutionCandidates`，输入为固定合成 knowledge/failureMemory 行 |
| `loss_kind_mask_rate` | 仍有 qualifying 未解决 loss kind 却被判 `already-resolved`（或候选未展示）的 kind 数 / 此类未解决 kind 总数 | 两个 `read` 退化 kind（`line-truncated`、`output-capped`）分别配 unscoped adopted 与 scoped adopted 结论 |
| `recall_at_k` | 标注目标出现在候选列表（k ≤ 计划上限 5）中的次数 / 标注目标总数 | 复用 G1 固定夹具候选集合 |
| `wrong_block_rate` | 标注应允许的目标被拒绝次数 / 应允许目标总数 | 复用 G1 固定夹具；当前含 unscoped adopted 遮蔽造成的拒绝 |

### G2 门禁判别质量

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `false_promotion_rate` | 标注不合格但 `promotionGates.eligible === true` 的证据数 / 标注不合格证据数 | 固定对抗语料：legacy 自报指标、裸 `benefitEvidence`、自报 taskBenefit、无变化噪声样本 |
| `legacy_false_promotion_rate` | legacy 自报语料中仍被判可晋升且无内核验证来源的证据数 / legacy 语料总数 | 上述 legacy 自报三例（指标对、自由文本、无变化样本） |
| `false_rejection_rate` | 标注合格但门禁不可晋升的证据数 / 标注合格证据数 | 生产 `compareProbeRuns` 构造的 probe 正例 + 通过 `validateTaskBenefit` 的 task-coupled 正例 |
| `decision_replay_match_rate` | 相同输入两次分类/门禁结果完全一致数 / 重放总数 | 每个场景对同一 observation 用固定 `at` 调用两次并比较 JSON 字节 |

### G3 证据强度与可复现性

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `verified_evidence_ratio` | 当前可晋升证据中带内核可验证来源（probe 比较或经校验 task artifact）的数 / 当前可晋升证据数 | 以 G2 中实际 `eligible === true` 的观测为分母；每个夹具预先标注其构造来源 |
| `statistical_rigor_coverage` | 可晋升 task-coupled/workflow 决策中带有效效应量、不确定性与逐轮回归约束字段的数 / 此类决策数 | 检查实际通过的 taskBenefit 或 workflow comparison 是否带统计结构字段 |
| `replay_determinism` | 所有计划/门禁/决策/usage 分类重放字节一致数 / 重放总数 | 每个使用生产纯函数的场景运行两次并比较 JSON 字节（固定 `now` / 固定 `at`） |
| `conclusion_durability_loss` | 未测（`null`） | 需要崩溃注入沙箱；纯离线记分卡不写盘、不杀进程 |

### G4 反馈闭环与无效消耗

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `avoidable_operator_steps` | 固定夹具中未被审查输出承载、需要人工补查/重跑的步骤数 / 1（计数值） | 基于 G4 合成反馈信号与 `composeSelfEvolutionReview` 输出是否承载该信号计算；真实确认/审批/授权步骤不计入 |
| `feedback_gap_rate` | 已识别但未进入审查动作或信号输出（或候选拒绝理由）的反馈信号数 / 观测反馈信号数 | 合成 usage 投影 stale/incomplete、consumer 激活失败、pending-revalidation 四例；usage 状态由生产 `classifyUsageProjection` 判定，审查组合调用生产 `reviewExperience` + `composeSelfEvolutionReview` |
| `invalid_trial_rate` | 未测（`null`） | 需要会话内 Trial 生命周期夹具；静态离线基线不运行生命周期 |

### G5 生产存活与真实收益

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `usage_evidence_coverage` | 生产 `classifyUsageProjection` 判为 `ok` 的投影覆盖的在范围记录数 / 在范围记录总数 | 固定合成 usage 投影：complete、legacy-coverage、stale、incomplete、absent |
| `production_benefit_rate` | 未测（`null`） | 需要经授权的生产或隔离宿主观察窗口数据；本基线不读取正式数据 |
| `rollback_or_disable_rate` | 未测（`null`） | 同上；本基线不声称生产回滚率 |

### G6 覆盖与恢复真实性

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `loss_kind_coverage` | 已支持结构化退化 kind 中形成候选或结论的 kind 数 / 固定声明 kind 总数 | 固定合成退化事实分别驱动生产 `planEvolutionCandidates`，检查候选 `loss.kinds` |
| `false_recovery_mask_rate` | 未恢复/未解决却被判 resolved 或遮住的 kind 数 / 受测未解决 kind 总数 | 复用 unscoped adopted 与 scoped adopted 两个回归场景 |
| `degradation_detection_coverage` | 未测（`null`） | 生产检测器位于依赖 Cordis 的采集模块；纯离线记分卡不导入它 |

## 3. 当前 HEAD（`1fc4afc`）初始观察结果

以下数字来自本次实际执行上述命令得到的 `/tmp/evolution-quality-scorecard.json`。

### 3.1 指标结果

| 组 | 指标 | 分子 | 分母 | 基线值 | 目标 |
| --- | --- | ---: | ---: | ---: | ---: |
| G1 | `top1_precision` | 3 | 4 | 0.75 | ≥ 0.90 |
| G1 | `loss_kind_mask_rate` | 2 | 3 | 0.666667 | 0 |
| G1 | `recall_at_k` | 5 | 6 | 0.833333 | ≥ 0.90 |
| G1 | `wrong_block_rate` | 1 | 6 | 0.166667 | 0 |
| G2 | `false_promotion_rate` | 2 | 4 | 0.5 | 0 |
| G2 | `legacy_false_promotion_rate` | 1 | 3 | 0.333333 | 0 |
| G2 | `false_rejection_rate` | 0 | 2 | 0 | 0 |
| G2 | `decision_replay_match_rate` | 6 | 6 | 1 | 1 |
| G3 | `verified_evidence_ratio` | 2 | 4 | 0.5 | 1.00 |
| G3 | `statistical_rigor_coverage` | 0 | 2 | 0 | 1.00 |
| G3 | `replay_determinism` | 23 | 23 | 1 | 1.00 |
| G3 | `conclusion_durability_loss` | — | — | `null`（未测） | 0 |
| G4 | `avoidable_operator_steps` | 3 | 1 | 3 | 0 |
| G4 | `feedback_gap_rate` | 3 | 4 | 0.75 | 0 |
| G4 | `invalid_trial_rate` | — | — | `null`（未测） | ≤ 1/10 基线 |
| G5 | `usage_evidence_coverage` | 2 | 6 | 0.333333 | 1.00（缺证据仍 unknown） |
| G5 | `production_benefit_rate` | — | — | `null`（未测） | ≥ 10× 基线/锁定阈值 |
| G5 | `rollback_or_disable_rate` | — | — | `null`（未测） | ≤ 1/10 基线 |
| G6 | `loss_kind_coverage` | 2 | 2 | 1 | ≥ 0.90 |
| G6 | `false_recovery_mask_rate` | 2 | 3 | 0.666667 | 0 |
| G6 | `degradation_detection_coverage` | — | — | `null`（未测） | 100% 支持范围 |

说明：`usage_evidence_coverage`、`feedback_gap_rate` 等含故意注入的负例夹具（缺失/过期/不完整投影、未接线的反馈信号），用于量化脚本对缺陷的识别能力，不是生产覆盖率统计。`production_benefit_rate` 与 `rollback_or_disable_rate` 在未获得授权数据前保持 `null`，不以 0 或猜测填充。

### 3.2 当前观察到的缺口（`gaps`）

本次运行输出 8 个已观测缺口 id：

1. `G1_UNSCOPED_ADOPTED_MASKS_QUALIFYING_LOSS_KINDS`：unscoped adopted 结论与两个 qualifying 未解决 loss kind 并存时，计划仍判 `tool read` 为 `already-resolved`，两个 kind 均被遮蔽。
2. `G2_LEGACY_CALLER_MEASUREMENT_ACCEPTED_BY_GATES`：legacy 调用方自报 before/after 指标通过 `measuredEvidenceOf` 与全部晋升门禁（`eligible: true`）。
3. `G2_BARE_BENEFIT_EVIDENCE_SATISFIES_REAL_BENEFIT`：只有自由文本 `benefitEvidence`、无测量指标时，`promotionGates.realBenefit` 仍为真（整体 `eligible` 因 `measuredEvidence` 为假）。
4. `G2_FORGED_TASK_BENEFIT_ACCEPTED_WITHOUT_VALIDATED_ARTIFACT`：只带 `taskBenefit: { benefit: true, ... }`、无 `validateTaskBenefit` 来回 artifact 字段的观测也能通过 task-coupled 门禁。
5. `G3_UNVERIFIED_EVIDENCE_COUNTED_AS_PRODUCTION_ELIGIBLE`：当前 4 个可晋升证据中只有 2 个有内核可验证来源，`verified_evidence_ratio = 0.5`。
6. `G3_TASK_BENEFIT_LACKS_STATISTICAL_RIGOR`：通过门禁的 task-coupled/workflow 证据不含效应量、不确定性与逐轮回归约束字段，`statistical_rigor_coverage = 0`。
7. `G4_FEEDBACK_SIGNAL_NOT_SURFACED_IN_REVIEW`：固定合成反馈信号中 stale/incomplete usage 与 consumer 激活失败 3 项未被当前审查组合输出承载。
8. `G6_UNSCOPED_ADOPTED_FALSE_RECOVERY`：unscoped adopted 结论使两个未解决退化 kind 被当作已恢复，`false_recovery_mask_rate = 2/3`。

这些缺口 id 由对应生产行为动态产生，不写死在结果中：对应 M1/M2（P0-B/P0-C）修复落地后，G1/G2/G3/G6 中相应缺口会随观测消失；G4 缺口需要 P1-C 级反馈信号接线才会消失。未修复前脚本如实报告缺口，不伪造通过。

### 3.3 场景与划分

- 场景总数：25（development 12 / holdout 13），id 互不重复并覆盖 G1–G6。
- 开发集包含：G1 固定 top-1 与 unscoped 遮蔽夹具；G2 probe 正例、legacy 自报指标、自报 taskBenefit；G3 确定性重放汇总；G4 stale usage、pending revalidation；G5 complete 与 legacy 投影；G6 line 退化覆盖与 unscoped false-recovery。
- 留出集包含：G1 输入顺序不变性与 scoped 剩余 kind；G2 task-coupled 正例、裸 `benefitEvidence`、无变化噪声样本；G3 可晋升证据来源汇总；G4 incomplete usage 与 consumer 激活失败；G5 stale/incomplete/absent 投影；G6 output-capped 覆盖与 scoped false-recovery。
- 固定 `now` 下两次运行完整结果 `deepEqual`；`g3-dev-deterministic-replay` 报告 23/23 次生产调用重放一致。

## 4. 与后续修复的对照边界

- 本基线只记录静态/合成结果；任何“达到 10×”或“验收通过”的结论都必须由修复后的同一脚本、同一夹具与划分重新运行并附改前/改后数据。
- 当前 `top1_precision`、`loss_kind_mask_rate`、`false_promotion_rate`、`verified_evidence_ratio`、`feedback_gap_rate` 等均未达到目标值；`planEvolutionCandidates` 的候选排序与结论作用域、门禁证据来源、task 统计强度和反馈信号接线仍是后续里程碑的工作项。
- 基线错误数已经为 0 的错误类指标（如 `false_rejection_rate`、重放不一致数）后续必须以同一固定语料和留出集保持 0 错误，不能以“10 × 0”空称达成；基线非 0 的指标则需按 SPEC 的 10× 或绝对阈值比较改前/改后结果。
