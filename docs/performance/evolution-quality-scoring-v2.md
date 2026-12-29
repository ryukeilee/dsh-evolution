# 进化质量评分版本 2（scoringVersion 2）

- 日期：2026-12-30
- 适用范围：`lib/experience-plan.js` 的计划输出与候选排序；离线固定夹具数据，不读取系统时钟、不写盘、不访问网络。
- 授权记录（H 批准，纠偏段）：本文件记录的 `scoringVersion: 2` 输出/排序例外依据 SPEC `docs/spec/evolution-quality-10x.md` P2-A / P2-D 例外条款，由本任务 Lead 于 2026-12-30 在用户纠偏授权下作出并留痕（requestKey `dsh-evolution-quality-100x-20261230`；用户明确指示“按建议默认在仓库内补可核验的 H 批准记录”，并授权过程内 push/PR/合并/发布/安装）。批准范围：M8/M9 无法保持无退化历史逐字节兼容时采用显式 `scoringVersion: 2`、`legacyScore`、`score = legacyScore + scoreBonus` 主排序切换及新增 `acceptance` / `structuredAcceptance` / `evidenceStrength` / `scoringVersion` / `legacyScore` 字段；批准条件：版本字段在所有输出路径出现、固定夹具排序差异记录于第 4 节、八项门禁/确认/安全边界不变。详见 SPEC §5.3。

## 1. 显式输出与排序版本

所有 `planEvolutionCandidates()` 结果都显式携带 `scoringVersion: 2`：

- 顶层计划对象（含 `ok: false` 的 `store-unavailable` 空计划返回路径）都有 `scoringVersion: 2`；
- 每个候选都有 `scoringVersion: 2` 与 `legacyScore`；
- 排序规则未新增隐藏分支：仍按 `score` 降序、`occurrences` 降序、`lastSeen` 降序、`problemKey` 升序确定顺序。版本号只声明评分契约，不改变输出容量或上限。

## 2. `legacyScore` 与 `score` / `scoreBonus` 的关系

- `legacyScore` 是历史公式的原始分：非退化候选由 `scoreOf()`（frequency / recency / breadth / regression / evidence 五项固定权重）计算，退化候选由 `degradationScoreOf()`（frequency / recency / cost / recoverability / evidence）计算，均保留四位小数。
- `evidenceStrength` 是一个有界加法投影：`{ level, references, verifiedBenefit, scoreBonus }`。`level` 为 `count-only` / `structured` / `verified`；`references` 上限 64。
- 只有同适用版本、判决为 `adopted` 且结论记录带有限、非零、方向正确（如 `turns`/`toolCalls` 下降，`correct`/`successRate` 上升）的实测 delta 时，`verifiedBenefit` 才为 `true`，并计算 `scoreBonus = 0.01 + min(1, magnitude / 20) * (0.1 - 0.01)`，四舍五入到四位小数；`magnitude` 为各有效指标绝对 delta 之和。未验证或零/非有限/未知指标 delta 的 `scoreBonus = 0`。
- 新排序分为 `score = round(clamp01(legacyScore + scoreBonus) * 10000) / 10000`。`scoreBonus = 0` 时 `score === legacyScore`（纯计数候选的固定值 `0.6683` 保持不变）；有已验证收益时 `score > legacyScore`，且奖励上限为 0.1。

## 3. 为何无法保持无退化历史逐字节兼容

即使某些候选的 `score` 数值与历史公式相同，当前输出也无法与旧版本逐字节相同，因为候选对象新增/改写了以下可序列化字段：

- `acceptance`：现在写入所有候选（旧输出只有 `acceptanceMetrics`，没有 `acceptance` 对象）；
- `structuredAcceptance`：存在结构化 loss kind 的退化候选新增按 kind 的验收投影；
- `evidenceStrength`：所有候选新增证据强度、引用数与 `scoreBonus` 投影；
- `scoringVersion`：计划与所有候选新增显式版本 2；
- `legacyScore`：所有候选新增原始分字段；未带 bonus 的候选也会多出该字段，并且 `score` 现在统一经过四舍五入表达式。

因此，P2-A/P2-D 要求的“无退化历史输出逐字节不变”在当前字段集合下无法成立；按 SPEC 的例外条款采用显式 `scoringVersion: 2` 版本化，保留 `legacyScore` 作为历史分对照，并由本任务范围内的用户整体授权、Lead 验收。

## 4. 固定夹具上的实际新旧排序差异

以下数据来自实际运行生产 `planEvolutionCandidates()` 的固定夹具（同一脚本连续运行两次用 `cmp` 确认输出逐字节相同，输出时间戳为显式 `now = 1704931200000`，即 `Date.UTC(2024, 0, 1) + 10 天`）。夹具版本为 `{ dsh: "0.2.2-rc.3", cordis: "4.1.0", evolution: "0.5.1" }`，包含两个普通失败候选：

- `tool legacy`（纯计数）：`scope: "tool:legacy"`，`failureMode: "timeout"`，`occurrences: 6`，`failureCount: 6`，`lastSeen = BASE + 9 天`，无结论；
- `tool verified`（已验证收益）：`scope: "tool:verified"`，`failureMode: "timeout"`，`occurrences: 6`，`failureCount: 6`，`lastSeen = BASE + 8 天`；另有一条同作用域、同版本的 `adopted` 结论，`strategy` 为 `kind: "cordis-plugin"` 的 JSON，`lastSeen = BASE + 2 天`，带 `metrics: { turns: { sum: -2, count: 1, last: -2 }, toolcalls: { sum: -3, count: 1, last: -3 } }`。

实际输出（`rejected = []`）：

| 候选 | `evidenceStrength.level` | `references` | `verifiedBenefit` | `scoreBonus` | `legacyScore` | `score` |
| --- | --- | ---: | --- | ---: | ---: | ---: |
| `tool legacy` | `count-only` | 0 | `false` | 0 | 0.6683 | 0.6683 |
| `tool verified` | `verified` | 1 | `true` | 0.0325 | 0.6617 | 0.6942 |

- 旧排序（按 `legacyScore`，等价于版本 1 的基础分）：`["tool legacy", "tool verified"]`，选中 `tool legacy`（`tool legacy 0.6683 > tool verified 0.6617`）。
- 新排序（按 `score`）：`["tool verified", "tool legacy"]`，选中 `tool verified`（`tool verified 0.6942 > tool legacy 0.6683`）。
- 变化原因：`tool verified` 的 `turns: -2` 与 `toolcalls: -3` 形成 `magnitude = 5`，对应有界加成 `0.01 + (5 / 20) * 0.09 = 0.0325`，从 `legacyScore 0.6617` 提升到 `score 0.6942`，越过 `tool legacy` 的 `0.6683`。这是在同一固定夹具与固定 `now` 下实际执行得到的数值，不是估算。

另一个固定参照是 `test/evolution-quality-scoring-evidence.test.mjs` 中的纯计数夹具：`tool legacy` 的 `legacyScore = score = 0.6683`、`scoreBonus = 0`，以及带 `turns: -2 / toolcalls: -3` 结论的夹具：`legacyScore + scoreBonus = score` 且 `score > legacyScore`。这些测试与上面的双候选夹具共同固定了版本 2 的确定性、奖励上限和排序解释。
