# 进化质量记分卡基线（G1–G6，M0）

- 当前可复现基线：包含本文档的当前提交（在 M3 统计强度、M4 evaluator 口径与第 2 轮 review 修复之后）；第 3 节数值由 2026-12-30 在该提交上重新执行下方命令得到。
- 历史初始观测：`1fc4afc`（M0 初始基线）。第 4 节保留其当时的数值与缺口清单，**仅作历史参考，不在当前提交复现**，不得当作当前代码的输出。
- 记分卡脚本：`scripts/benchmarks/evolution-quality-scorecard.mjs`（不进入 `package.json#files` 或不发布 tarball）。
- 证据边界：**静态/合成夹具基线**。脚本只使用固定内联夹具与生产纯函数导出（`planEvolutionCandidates`、`measuredEvidenceOf`、`promotionGates`、`classifyExperimentDecision`、`compareProbeRuns`、`validateTaskBenefit`、`classifyUsageProjection`、`reviewExperience`、`composeSelfEvolutionReview`），不读取正式 `DSH_HOME`、正式经验库、`event-bridge.key` 或用户数据，不访问网络，不创建临时目录，不运行真实宿主/真实模型，不增加定时器或后台行为。
- 本文记录的是离线合成观测，不是生产遥测，也不声称任何 10× 或验收目标已经达成；表中 `target` 只是 SPEC 目标值，当前值与目标值的差距保持原样记录。
- 固定时钟：所有场景使用显式 `now = 1700000000000`。脚本没有系统时钟回退；缺失或非有限 `now` 会以 `E_QUALITY_SCORECARD_NOW` 拒绝。

## 1. 复现方式

```sh
node scripts/benchmarks/evolution-quality-scorecard.mjs \
  --now 1700000000000 --out /tmp/evolution-quality-scorecard.json
```

同一 `now` 下重复运行结果为逐字节相同的 JSON（已连续运行两次并用 `cmp` 核对 `/tmp/evolution-quality-scorecard.json`）。脚本内固定语料分为 `development` 与 `holdout` 两个不相交集合（当前为 12 个开发场景、13 个留出场景），后续修复必须复用同一夹具与划分，不得按结果删例或改标签。

## 2. 指标定义与基线采集方法

每个指标暴露 `{ numerator, denominator, value, target?, reason? }`；`value` 是有限数或 `null`，为 `null` 时给出 `reason`。顶层 `metrics` 是六组指标的扁平投影，`groups.G1..G6.metrics` 保留分组归属。

### G1 发现命中与遮蔽

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `top1_precision` | top-1 选中目标等于标注目标数 / 带 top-1 标注场景数 | 固定 `now` 调用生产 `planEvolutionCandidates`，输入为固定合成 knowledge/failureMemory 行 |
| `loss_kind_mask_rate` | 仍有 qualifying 未解决 loss kind 却被判 `already-resolved`（或候选未展示）的 kind 数 / 此类未解决 kind 总数 | 两个 `read` 退化 kind（`line-truncated`、`output-capped`）分别配 unscoped adopted 与 scoped adopted 结论 |
| `recall_at_k` | 标注目标出现在候选列表（k ≤ 计划上限 5）中的次数 / 标注目标总数 | 复用 G1 固定夹具候选集合 |
| `wrong_block_rate` | 标注应允许的目标被拒绝次数 / 应允许目标总数 | 复用 G1 固定夹具 |

### G2 门禁判别质量

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `false_promotion_rate` | 标注不合格但 `promotionGates.eligible === true` 的证据数 / 标注不合格证据数 | 固定对抗语料：legacy 自报指标、裸 `benefitEvidence`、自报 taskBenefit、无变化噪声样本 |
| `legacy_false_promotion_rate` | legacy 自报语料中仍被判可晋升且无内核验证来源的证据数 / legacy 语料总数 | 上述 legacy 自报三例（指标对、自由文本、无变化样本） |
| `false_rejection_rate` | 标注合格但门禁不可晋升的证据数 / 标注合格证据数 | 生产 `compareProbeRuns` 构造的 probe 正例 + 通过 `validateTaskBenefit` 的 task-coupled 正例（正例观测按 `measure()` 输出携带 `taskBenefitVerified: true`） |
| `decision_replay_match_rate` | 相同输入两次分类/门禁结果完全一致数 / 重放总数 | 每个场景对同一 observation 用固定 `at` 调用两次并比较 JSON 字节 |

### G3 证据强度与可复现性

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `verified_evidence_ratio` | 当前可晋升证据中带内核可验证来源（probe 比较或经校验 task artifact）的数 / 当前可晋升证据数 | 以 G2 中实际 `eligible === true` 的观测为分母；每个夹具预先标注其构造来源 |
| `statistical_rigor_coverage` | 可晋升 task-coupled/workflow 决策中带有效效应量、不确定性与逐轮回归约束字段的数 / 此类决策数 | 检查实际通过的 taskBenefit 是否带 `statistics.metrics.*`（`deltas`、`medianDelta`、`signConsistency`、有限 `interval`、`roundRegression`）及顶层 `statistics.roundRegression`，或 workflow comparison 是否带 `statistics`（`pairs`、`medianDeltaMs`、`signConsistency`、`effectSize`、有限 `interval`） |
| `replay_determinism` | 所有计划/门禁/决策/usage 分类重放字节一致数 / 重放总数 | 每个使用生产纯函数的场景运行两次并比较 JSON 字节（固定 `now` / 固定 `at`） |
| `conclusion_durability_loss` | 未测（`null`） | 需要崩溃注入沙箱；纯离线记分卡不写盘、不杀进程 |

### G4 反馈闭环与无效消耗

| 指标 | 分子 / 分母 | 固定夹具方法 |
| --- | --- | --- |
| `avoidable_operator_steps` | 固定夹具中未被审查输出承载、需要人工补查/重跑的步骤数 / 1（计数值） | 基于四例 G4 合成反馈信号是否出现在 `composeSelfEvolutionReview` 实际输出的 `signals`（usage issues / consumer `apply-failed` / revalidation pending + 对应动作）中计算；真实确认/审批/授权步骤不计入 |
| `feedback_gap_rate` | 已识别但未进入审查动作或信号输出的反馈信号数 / 观测反馈信号数 | 合成 usage 投影 stale/incomplete、consumer 激活失败、pending-revalidation 四例；usage 状态由生产 `classifyUsageProjection` 判定，审查组合把对应 `usage`/`usageStatus` 与 stable consumer/revalidation 输入传给生产 `reviewExperience` + `composeSelfEvolutionReview` 并检查输出 `signals` |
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

## 3. 当前提交的基线结果（可复现，2026-12-30）

以下数字来自在包含本文档的当前提交上实际执行第 1 节命令得到的 `/tmp/evolution-quality-scorecard.json`，并再次运行到第二份文件后用 `cmp` 确认逐字节一致。当前提交包含 M1（taskBenefit 证据来源验证）、M2（最新有效结论与实质判决时间）、M3（统计强度门槛与不足证据中性分类）、M4（advisory evaluator 证据口径）以及第 2 轮 review 的记分卡夹具接线修复。

### 3.1 指标结果

| 组 | 指标 | 分子 | 分母 | 当前基线值 | 目标 |
| --- | --- | ---: | ---: | ---: | ---: |
| G1 | `top1_precision` | 4 | 4 | 1 | ≥ 0.90 |
| G1 | `loss_kind_mask_rate` | 0 | 3 | 0 | 0 |
| G1 | `recall_at_k` | 6 | 6 | 1 | ≥ 0.90 |
| G1 | `wrong_block_rate` | 0 | 6 | 0 | 0 |
| G2 | `false_promotion_rate` | 0 | 4 | 0 | 0 |
| G2 | `legacy_false_promotion_rate` | 0 | 3 | 0 | 0 |
| G2 | `false_rejection_rate` | 0 | 2 | 0 | 0 |
| G2 | `decision_replay_match_rate` | 6 | 6 | 1 | 1 |
| G3 | `verified_evidence_ratio` | 2 | 2 | 1 | 1.00 |
| G3 | `statistical_rigor_coverage` | 1 | 1 | 1 | 1.00 |
| G3 | `replay_determinism` | 23 | 23 | 1 | 1.00 |
| G3 | `conclusion_durability_loss` | — | — | `null`（未测） | 0 |
| G4 | `avoidable_operator_steps` | 0 | 1 | 0 | 0 |
| G4 | `feedback_gap_rate` | 0 | 4 | 0 | 0 |
| G4 | `invalid_trial_rate` | — | — | `null`（未测） | ≤ 1/10 基线 |
| G5 | `usage_evidence_coverage` | 2 | 6 | 0.333333 | 1.00（缺证据仍 unknown） |
| G5 | `production_benefit_rate` | — | — | `null`（未测） | ≥ 10× 基线/锁定阈值 |
| G5 | `rollback_or_disable_rate` | — | — | `null`（未测） | ≤ 1/10 基线 |
| G6 | `loss_kind_coverage` | 2 | 2 | 1 | ≥ 0.90 |
| G6 | `false_recovery_mask_rate` | 0 | 3 | 0 | 0 |
| G6 | `degradation_detection_coverage` | — | — | `null`（未测） | 100% 支持范围 |

说明：`usage_evidence_coverage` 仍含故意注入的负例夹具（legacy-coverage、stale、incomplete、absent），用于量化脚本对缺陷的识别能力，不是生产覆盖率统计；因此它保持 `2/6 = 0.333333`，并不表示当前审查没有消费可用的 usage 信号。`production_benefit_rate` 与 `rollback_or_disable_rate` 在未获得授权数据前保持 `null`，不以 0 或猜测填充。`statistical_rigor_coverage` 的分母为 1（只有经校验的 task-coupled 正例可晋升），该正例现在由 `validateTaskBenefit` 生成完整的逐轮统计；`verified_evidence_ratio` 的分母为 2（probe 正例与 task-coupled 正例）。

### 3.2 当前观察到的缺口（`gaps`）

本次运行输出 0 个已观测缺口（`gaps: []`）。

上一版基线记录的 2 个缺口本次已消失：`G3_TASK_BENEFIT_LACKS_STATISTICAL_RIGOR` 因 task-coupled 证据带真实逐轮统计且 `statistical_rigor_coverage = 1` 而移除；`G4_FEEDBACK_SIGNAL_NOT_SURFACED_IN_REVIEW` 因 G4 夹具通过生产 `composeSelfEvolutionReview` 输入 `usage`/`usageStatus` 与 stable consumer/revalidation 并输出 `signals` 而移除。`G2_FORGED_TASK_BENEFIT_ACCEPTED_WITHOUT_VALIDATED_ARTIFACT` 与 `G3_UNVERIFIED_EVIDENCE_COUNTED_AS_PRODUCTION_ELIGIBLE` 也保持不在 `gaps` 中：未带 `taskBenefitVerified` 内核标记的自报 taskBenefit 不满足 gate/measured evidence/classification，当前 `false_promotion_rate = 0`、`verified_evidence_ratio = 1`。缺口 id 由对应生产行为动态产生，不写死在结果中；后续修复若改变行为，本表必须重新运行并据实更新。

### 3.3 场景与划分

- 场景总数：25（development 12 / holdout 13），id 互不重复并覆盖 G1–G6。
- 固定 `now` 下两次运行完整结果逐字节相同（本次用 `cmp` 核对两份输出）；`g3-dev-deterministic-replay` 报告 23/23 次生产调用重放一致。

## 4. 历史参考：`1fc4afc` 初始观测记录（不在当前提交复现）

以下为 M0 初始基线在 `1fc4afc` 上的历史观测，仅用于对照修复前后；当前提交的代码与该历史运行时不同，因此这里的数值和缺口清单**不应也不能**在当前提交上复现。原始 8 个历史缺口为：

1. `G1_UNSCOPED_ADOPTED_MASKS_QUALIFYING_LOSS_KINDS`
2. `G2_LEGACY_CALLER_MEASUREMENT_ACCEPTED_BY_GATES`
3. `G2_BARE_BENEFIT_EVIDENCE_SATISFIES_REAL_BENEFIT`
4. `G2_FORGED_TASK_BENEFIT_ACCEPTED_WITHOUT_VALIDATED_ARTIFACT`
5. `G3_UNVERIFIED_EVIDENCE_COUNTED_AS_PRODUCTION_ELIGIBLE`
6. `G3_TASK_BENEFIT_LACKS_STATISTICAL_RIGOR`
7. `G4_FEEDBACK_SIGNAL_NOT_SURFACED_IN_REVIEW`
8. `G6_UNSCOPED_ADOPTED_FALSE_RECOVERY`

历史数值（`1fc4afc`，历史参考，不在当前提交复现）：

| 组 | 指标 | 历史分子 | 历史分母 | 历史值 | 目标 |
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
| G4 | `avoidable_operator_steps` | 3 | 1 | 3 | 0 |
| G4 | `feedback_gap_rate` | 3 | 4 | 0.75 | 0 |
| G5 | `usage_evidence_coverage` | 2 | 6 | 0.333333 | 1.00 |
| G6 | `loss_kind_coverage` | 2 | 2 | 1 | ≥ 0.90 |
| G6 | `false_recovery_mask_rate` | 2 | 3 | 0.666667 | 0 |

历史观测中的未测指标（`conclusion_durability_loss`、`invalid_trial_rate`、`production_benefit_rate`、`rollback_or_disable_rate`、`degradation_detection_coverage`）在当前提交仍保持 `null`。

## 5. 与后续修复的对照边界

- 历史 `1fc4afc` 数值只作参考；任何“达到 10×”或“验收通过”的结论都必须由当前提交上的同一脚本、同一夹具与划分重新运行并附改前/改后数据。
- 当前本次运行 `gaps` 为空；指标层面剩余差距是 `usage_evidence_coverage = 0.333333`（固定夹具中 4 个负例仍按设计计为未覆盖）以及 5 个未测指标保持 `null`。`statistical_rigor_coverage` 与 `feedback_gap_rate` 已分别达到 1 与 0，但它们是离线合成夹具结果，不声称生产遥测达成目标。
- 基线错误数已经为 0 的错误类指标（如 `false_rejection_rate`、重放不一致数）后续必须以同一固定语料和留出集保持 0 错误，不能以“10 × 0”空称达成；基线非 0 的指标则需按 SPEC 的 10× 或绝对阈值比较改前/改后结果。
