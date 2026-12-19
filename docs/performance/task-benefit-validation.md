# Task Benefit 验证效率、归因准确率与提前终止差分

**结论：候选实现通过固定夹具的准确率与提前终止差分验证；真实模型的 line 与 capped 第二次运行通过。10×（90% 减少）目标未达成。** 固定混合负载中，sessions、model calls、tool calls 与 tokens 的加权节省均为 **20.6667%**。这些结果只适用于本文列出的任务收益验证路径，不能外推为整个 Evolution 模块的收益。

真实模型首次 capped 配对因 baseline-1 连续出现 `decision-shape-invalid`，合法重试后仍得到不合规结果而提前终止；该失败保留为真实行为证据。第二次 capped 配对完整通过，但不能覆盖首次失败。

本文记录本机固定夹具与真实隔离宿主运行。合成回放的延迟、调用数与 tokens 来自夹具，不能当作真实 Provider 的测量。未访问正式数据，也未推送或发布。

## 1. 基线与变更范围

- 比较基线：`1e1f33d0486d18e6639ab46d4bedba059d7ee863`。
- 候选实现关键提交：`aec062db`（同指标归因）、`ae890d46`（提前终止与 Desktop 拒绝不完整结果）、`f6504bf6` / `70436f31`（真实夹具 runner）、`8e369d63` / `4fc0a9d4`（基准、对照集与逐样本/重试口径）。基准记录的候选 head 为 `4fc0a9d49d5e6476e5bdde1089f593102614dd80`，运行时工作树干净；生产代码文件自 `ae890d46` 后未变。
- 验证范围：固定效率/repair 夹具的完整样本执行、任务收益归因、候选提前终止、完整准入校验，以及隔离 ACP 宿主中的真实模型 fixture。没有改动本文验证之外的 Evolution 路径。
- 环境：Node `v26.15.0`、`darwin-arm64`、单机。合成基准为 15 个固定 case、5 轮 A/B 交替；奇数轮 baseline→candidate，偶数轮 candidate→baseline；输入与并发配置相同。样本检查结果确定性一致。

## 2. 复现方法与数据口径

合成基准与差分：

```sh
node scripts/benchmarks/task-benefit-validation.mjs \
  --baseline 1e1f33d0486d18e6639ab46d4bedba059d7ee863 \
  --out docs/performance/task-benefit-validation-20261220.json \
  --samples docs/performance/task-benefit-validation-20261220.samples.jsonl \
  --real-line docs/performance/task-benefit-validation-real-20261220.json \
  --real-capped docs/performance/task-benefit-validation-real-capped-20261220-run2.json
```

独立真实夹具运行：

```sh
node scripts/acceptance/run-task-benefit-fixtures.mjs \
  --scenario all --runs 3 \
  --out docs/performance/task-benefit-validation-real-20261220.json

node scripts/acceptance/run-task-benefit-fixtures.mjs \
  --scenario capped --runs 3 \
  --out docs/performance/task-benefit-validation-real-capped-20261220-run2.json
```

首条命令得到 line 通过及 capped 首次失败；第二条是 capped 的完整成功重跑。真实样本由隔离 ACP host、`opencode-go` / `deepseek-v4.1-flash` 与真实模型桥接产生。真实口径按所有 attempts 汇总，包含合法重试与作废尝试；保留 session 的时延另行统计。合成回放的 `durationMs` 是 fixture 值，scheduler harness elapsed 也只是本机合成调度耗时；真实 Provider 延迟与 tokens 只见下节真实模型数据。

逐样本数据已跟踪：

- [合成、准确率、差分与真实汇总样本](task-benefit-validation-20261220.samples.jsonl)：233 行（150 replay、80 accuracy、1 mixed workload、1 differential、1 real summary）。
- [真实运行样本](task-benefit-validation-real-20261220.samples.jsonl)：3 行，分别保留 line、capped 首次失败、capped 第二次通过。

汇总 `.json` 文件由脚本本机生成，但 `docs/performance/*.json` 被 `.gitignore` 忽略；可按上述命令重建。可复核数字时应以受跟踪 JSONL 和脚本为准。

## 3. 合成效率结果

15 个固定 case 覆盖 runs=3/5、串行/双并发、全成功、首/中/末批失败、合法重试与 repair。下表列出代表性结果；执行数为 baseline→candidate，候选跳过数写在括号中。调用、工具与 tokens 随必要样本数同比变化。

| 场景 | 执行样本 | model calls | tool calls | tokens | 结果 |
| --- | ---: | ---: | ---: | ---: | --- |
| 全成功，r3/r5，串行/双并发 | 6→6 或 10→10 | 24/40→不变 | 12/20→不变 | 7,200/12,000→不变 | 0% 节省，保留全部必要样本 |
| r3 双并发首批失败（首批失败夹具） | 6→2（跳过4） | 24→8 | 12→4 | 7,200→2,400 | 66.7% 节省 |
| r5 双并发首批失败 | 10→2（跳过8） | 40→8 | 20→4 | 12,000→2,400 | 80% 节省 |
| r3 串行首样本失败 | 6→1（跳过5） | 同比例 | 同比例 | 同比例 | 83.3%；单小批结果不能外推 |
| r5 双并发中批失败 | 10→4（跳过6） | 同比例 | 同比例 | 同比例 | 60% 节省；已启动批次收尾 |
| r3 串行中途失败 | 6→3（跳过3） | 同比例 | 同比例 | 同比例 | 50% 节省 |
| r3 双并发末批失败 | 6→6 | 不变 | 不变 | 不变 | 0%；全部必要样本已执行，准入仍拒绝 |
| 合法 transport retry，r3 串行 | 6→6 | 24→24 | 同必要样本 | 7,200→7,200 | 准入通过，合法重试不提前截断 |
| 合法 unread retry，r3 双并发 | 6→6 | 26→26 | 同必要样本 | 7,600→7,600 | baseline unread=1、candidate=0，准入通过 |
| repair baseline-recovered，r5 双并发 | 10→10 | 40→40 | 20→20 | 12,000→12,000 | 准入通过，basis=`baseline-recovered` |
| repair paired-repair，r3 串行 | 6→6 | 保留完整执行 | 保留完整执行 | 保留完整执行 | 准入 basis=`paired-repair` |

“同必要样本”代表逐样本值见 JSONL；合成值不是 Provider 实测。失败若发生在双并发批次中，已启动批次会完成，后续批次才可跳过。末批失败虽无节省，失败/不完整证据仍不能进入准入结果。

### 固定混合负载与 10× 目标

预先固定的权重合计 100%，没有按结果挑样本：

| 类别 | 权重 |
| --- | ---: |
| 全成功 | 40% |
| 双并发首批失败，r3 / r5 | 各 10% |
| 中批失败 | 10% |
| 末批失败 | 10% |
| 合法 transport / unread retry | 各 5% |
| repair baseline-recovered | 10% |

加权 sessions、model calls、tool calls 与 tokens 节省均为 **20.6667%**，距离 90% 目标 **69.3333 个百分点**；10× 未达成。全成功占 40%，节省为零；双并发 r3/r5 首批失败的理论 session 节省上限分别为 66.7%（2/6）和 80%（2/10）；中批为 60%，末批为 0%。串行首样本失败的 83.3% 是小批次条件结果，不能代表固定混合负载。不得通过放大轮数、只选首批失败或重复计数宣称整体 10× 收益。

## 4. 真实模型结果

每个成功场景 baseline 与 candidate 各保留 3 个正确 session，双并发。下表调用与 tokens 为 attempt-inclusive，包含 retry；median/P95 的“保留 session”仅按最终保留 session 计算，“attempt”包含重试尝试。调用/工具/tokens 的节省率按 baseline 总量计算。

| 场景 | 一侧 | 保留 sessions / 正确 | attempts（retry） | model calls | tool calls | tokens | 保留 session median / P95 | attempt median / P95 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| line | baseline | 3 / 3 | 4（1） | 21 | 17 | 187,422 | 51,578 / 56,721 ms | 54,150 / 65,139 ms |
| line | candidate | 3 / 3 | 4（1） | 16 | 12 | 153,046 | 46,129 / 48,061 ms | 47,095 / 58,222 ms |
| capped 第二次（成功） | baseline | 3 / 3 | 4（1） | 28 | 24 | 1,362,412 | 71,988 / 224,280 ms | 93,411 / 224,280 ms |
| capped 第二次（成功） | candidate | 3 / 3 | 5（2） | 20 | 15 | 918,653 | 38,466 / 57,707 ms | 57,707 / 69,085 ms |

line 的 candidate 少 5 model calls、5 tool calls、34,376 tokens（约 18.3%）；保留 session median/P95 分别少 5,449 / 8,660 ms。capped 第二次 candidate 少 8 model calls、9 tool calls、443,759 tokens（约 32.6%）；保留 session median/P95 分别少 33,522 / 166,573 ms。真实运行样本很小，这些差值只描述本次隔离运行。

**capped 首次运行失败，保留在数据中：** baseline-1 的真实模型桥接连续两次返回 `decision-shape-invalid`。合法 transport retry 后 retained result 仍 `ok=false`，候选提前终止；执行 4/6，跳过 2，原因 `efficiency-session-not-compliant`。这不是成功配对，不能与 capped 第二次通过合并成一次成功，也不能用合成结果替代。该重跑体现真实模型/桥接结果可能变化。

## 5. 归因准确率与拒绝错误证据

对照集按独立预期标签建立，tool 与 context-policy 各 20 例：6 个合法正例、6 个非法样例、2 个跨指标样例及其余负例。TP/FP/TN/FN 为准入归因分类结果。

| 形态 | 实现 | TP | FP | TN | FN | Precision | Recall | 跨指标 FP | 非法证据检出 | 合法正例漏判 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| tool | baseline | 6 | 2 | 12 | 0 | 0.75 | 1.00 | 2 | 6/6 | 0/6 |
| tool | candidate | 6 | 0 | 14 | 0 | 1.00 | 1.00 | 0 | 6/6 | 0/6 |
| context-policy | baseline | 6 | 2 | 12 | 0 | 0.75 | 1.00 | 2 | 6/6 | 0/6 |
| context-policy | candidate | 6 | 0 | 14 | 0 | 1.00 | 1.00 | 0 | 6/6 | 0/6 |
| 合计 | baseline | 12 | 4 | 24 | 0 | 0.75 | 1.00 | 4 | 12/12 | 0/12 |
| 合计 | candidate | 12 | 0 | 28 | 0 | 1.00 | 1.00 | 0 | 12/12 | 0/12 |

候选在此固定对照集中消除了 4 个跨指标误判，没有增加合法正例漏判；12/12 非法证据均检出。四个被复现的五轮夹具样本符合预期。该小型固定对照集不估计生产误判率。

### 提前终止的完整执行差分

对 runs=3 的效率与 repair 结果序列，在串行及双并发配置下穷举候选执行，并将提前终止结果与基线对同一完整序列的准入结果比较：

- 检查 **11,648** 个序列：efficiency 8,192，repair 3,456。
- **11,626** 个序列提前终止；22 个完整执行。
- 完整可准入序列 6 个（efficiency 2、repair 4）；其中提前终止 **0** 个。
- 所有提前终止序列的完整序列准入结果均为拒绝；11,626 个 incomplete artifact 全部被 `validateTaskBenefit` 拒绝。
- repair 中 baseline-recovered 可准入序列 2 个，提前终止 0 个；总差分违规 **0**。

## 6. 质量、绑定、负向控制与兼容性

真实 fixture runner 覆盖 strict answers、任务机制生效、绑定负向与负向对照。line、capped 第二次成功运行中，每个场景的断言均为 **29/29**；真实样本行保留 assertions、artifact、validation 与 negative controls。首次 capped 的结果仍按上述失败单独报告。

实际执行的回归检查：

- 集中回归：9 个任务收益、Desktop task、生命周期与 provenance 相关测试文件，**369 pass / 0 fail**。
- 恢复、回滚与门禁：7 个相关测试文件，**94 pass / 0 fail**。
- 基准脚本退出码 0；回放、混合负载、准确率、差分及真实证据检查通过；233 行合成样本均可 JSON 解析。
- `npm run pack:check`：全部 package checks 通过。检查时开发树是固定发布提交 `d3ebf560` 的已提交后继；相对固定产物只有 `lib/desktop-task-host.js` 与 `lib/orchestrator.js` 有差异；`release/` 未改，12 个 host 声明保持。

以上是仓库回归与 package 检查，不是 12 个宿主版本的真实安装验收。没有在真实模型下跑 repair-line、Desktop 全链路所有者确认或 Canary；这些路径由现有回归测试覆盖，而非本次真实运行证明。

## 7. 未验证边界与剩余风险

- 未重跑 12 个宿主版本的真实安装验收矩阵。
- 真实模型每个成功场景只有 3 对、单机单次环境；不能据此估算实际误判率、生产晋升率或普遍延迟收益。
- 真实模型下的 repair-line、Desktop 所有者确认与 Canary 闭环未执行。
- 合成 replay 的延迟、tokens 与调用数来自固定 fixture，真实 Provider latency/tokens 未在合成部分验证。
- 首次 capped 的真实失败与第二次成功同时保留；重跑通过不消除模型桥接结果变化的风险。
- 固定混合负载节省为 20.6667%，10× 目标未达成；不应把首批失败局部节省外推到所有任务或整个 Evolution 模块。

