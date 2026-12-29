# 进化质量纠偏段记录（requestKey dsh-evolution-quality-100x-20261230）

- 纠偏依据：用户在第 3 轮审查阻塞报告后回复“允许！再次三轮上限”，授权在 TEAM.md 纠偏段内最多再进行 3 轮独立审查（第 4–6 轮），并按原授权继续 push / PR / 合并 / 发布 / 本机安装。
- 记录规则：每轮先记录本轮具体纠偏改变项与绑定 HEAD，再送独立审查；审查只针对该 HEAD。

## 第 4 轮（送审前纠偏）

- 送审 HEAD：见包含本记录后的提交（`git log -1 --format=%H`）。
- 本轮改变项：
  1. `c4f5ab9`（test）：新增 3 条 M3 回归测试——统计不足正例 revert 不写失败学习；无统计 repair artifact 分类为 `insufficient-evidence`；单个有效配对轮不得绕过统计门槛。
  2. `7ef880e`（docs）：在 `docs/spec/evolution-quality-10x.md` §5.3 与 `docs/performance/evolution-quality-scoring-v2.md` 增加可核验的 H 批准记录（角色、日期、范围、例外内容、依据），关闭第 3 轮阻断项 4。
  3. `7cd12ed`（lib/orchestrator.js）：`taskBenefitVerdictUnproven()` 纳入统计不确定与缺统计 repair；`taskBenefitStatisticalUncertainty()` 对缺统计的 repair qualityBenefit 返回 insufficient 原因；`statistics.effectivePairs` 加法字段并要求效率统计支持至少 2 个有效配对轮。关闭第 3 轮阻断项 1–3。
- 本地验证：`node --max-old-space-size=4096 --test test/evolution-quality-*.test.mjs` 84/84 通过；全量 `NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test` 3268 通过 / 0 失败 / 2 跳过。
