# DSH-EVOLUTION-PERF-R17-01：回收路径上待丢弃前缀的单次认证

受理标识：**DSH-EVOLUTION-PERF-R17-01**（R17 长期运行与规模增长）。
子系统：**领域存储 / 事件桥 / 容量回收**（`lib/domain-storage.js`、`lib/event-log-checkpoint.js`、`lib/orchestrator.js`）。

| 项 | 值 |
| --- | --- |
| 分支 | `t3/r17-reclaim-single-pass` |
| 基线 | `091e463a6704cf29660029b5f18a1adbd6cf7784`（`perf/r17-reclaim-single-pass` 的起点） |
| 环境 | Node `v26.14.0`、`darwin/arm64`、8 逻辑 CPU；每次运行前后 `load average` 约 1.9–2.0（同机另有轻量进程） |
| 夹具 | 全部由 `signEventBridgeEnvelope()` 在 `mkdtemp` 临时目录生成；未触碰正式 `DSH_HOME`、正式经验库、`event-bridge.key` 或用户数据；未改官方 DSH 源码 |
| 原始数值 | 基准脚本自己输出的 JSON（`docs/performance/**.json` 按仓库约定不入库）；本文表格是本轮 6 个 `axis-steady-history` 输出与 `r13-log-prune` 输出的逐轮汇总 |

## 结论

**接受一项改动**：一次 `reclaim()` 原本对同一段「将被丢弃的前缀」做两遍工作——`planLogPrune()` 的认证循环已经逐行 `JSON.parse` + HMAC 验签，随后 `prefixEvidence()` 又把同一段字节 `toString('utf8')` + `split('\n')` + 逐行 `consume()`（再 parse、再验签一遍）。现在认证循环把已通过全部校验、且落在 floor 边界内的行交给调用方（`onVerified`），回收侧用这些行喂同一个证据索引（`consumeVerified`），同一字节只认证一次。

**每行仍然恰好验签一次**，验签算法、floor 提交、ledger 剪裁、证据 sidecar 字节与截断顺序均未改动。

历史候选 `17bceac` / `336a9a6` 的端到端交替 A/B（20,000 条历史，四档 `retainRecords`，见 §5 与 §6.1）中，`reclaim` CPU 中位数为 **−26.2% 至 −34.4%**，墙钟为 **−21.9% 至 −30.7%**。最终树 `ae544bd` 在 20k / retain=2000 主档的实测为 wall p50 **−23.13%** / CPU p50 **−26.59%**（见 §6.2）。回收之后的稳态 flush 与回收之前 200/2000/20000/50000/100000 各档的稳态 flush 全部在噪声内（−1.0% 至 +0.2%）。函数级 A/B 确认 `planLogPrune()` 本身没有变贵（−0.3% 量级，噪声内）：省下的成本是**搬走**的，不是新增的。

最终契约保持公开验签函数为两参数且不产生可信凭据；凭据只由内部 `authenticateEventBridgeLine()` 在自己解析的日志文本产物上铸出并冻结（详见 §2 / §3）。

## 1. 根因与源码位置

`reclaimLog()`（`lib/domain-storage.js`）在提交 floor 之前要拿到「这批即将被丢弃的行携带了什么证据」，以便写入 `externalizeEventEvidence()` 的持久 sidecar。基线在同一调用里做了两遍：

1. `planLogPrune()`（`lib/event-log-checkpoint.js:455`）的认证循环：对 `completeLineRanges()` 给出的每行 `buffer.subarray(...).toString('utf8')` → `JSON.parse()` → `verifyEventBridgeEnvelope()`（canonical JSON 序列化 + HMAC-SHA256 + `timingSafeEqual`），再检查 writer、`eventId` 在 `applied` 中、MAC 相等；全部通过才 `absorbed += 1`。
2. `prefixEvidence(prefix, writer)`（`lib/domain-storage.js:1079`）：对 `source.bytes.subarray(0, plan.prefixBytes)` 再做 `toString('utf8')` + `split('\n')` + 逐行 `index.consume(line)`；`consume()`（`lib/orchestrator.js:2274` 区块）内部又 `JSON.parse()` + `verifyEventBridgeEnvelope()`。

第二遍的字节范围完全由第一遍决定（`prefixBytes = ranges[boundary - 1].end`，`boundary = min(absorbed, maxBoundary)`），且推送顺序相同，所以第二遍只是在重复第一遍已经完成、且结论更强的认证（第一遍还多验了 ledger MAC）。

## 2. 改动（最终契约）

- `lib/event-log-checkpoint.js`：`planLogPrune({ ..., onVerified })`。认证循环对每行调用一次 `authenticateEventBridgeLine(line, key, { receipt })`（`receipt = Boolean(onVerified)`），拿到 `{ verified, mac }` 后继续原有的 writer / `eventId` 已吸收 / MAC 相等判定；行通过**全部**校验且 `index < maxBoundary` 时调用 `onVerified(verified)`。回调集合恒等于被丢弃前缀：
  - `absorbed < maxBoundary`（认证在中途停下）：回调 `[0, absorbed)`，而 `boundary = absorbed`；
  - `absorbed >= maxBoundary`：回调 `[0, maxBoundary)`，而 `boundary = maxBoundary`；
  - 计划为空（`boundary <= 0`）只可能是 `maxBoundary === 0`，此时没有任何回调——空行只推进字节边界，不产生回调。
  `absorbedPairs` / `prunable` / `prior` / `tail` / `prefixBytes` / `boundaryRecords` 的产出与拒绝顺序一律未改；`onVerified` 无法影响计划（`pairs`、摘要与拒绝都由同一次循环里的同一批值派生）。每行仍然恰好 `JSON.parse` 一次、`verifyEventBridgeEnvelope` 一次，`receipt` 只决定这次认证是否额外冻结记录并铸凭据。
- `lib/orchestrator.js`：
  - `verifyEventBridgeEnvelope(envelope, key)` **回到两参数语义**：只验签，不冻结、不铸凭据，返回覆盖调用方自己 `event` 对象的可写记录。
  - 新增唯一可信入口 `authenticateEventBridgeLine(line, key, { receipt = false })`：`JSON.parse(line)`（失败 → `null`）→ `verifyEventBridgeEnvelope(envelope, key)`（`null` → `null`）→ `receipt` 为真时先 `freezeAuthenticatedRow(verified)`（失败 → `null`，不留凭据）再 `AUTHENTICATED_BRIDGE_ROWS.set(verified, key)` → 返回 `{ verified, mac }`（`mac` 来自同一次解析）。它只接受日志**文本**，所以凭据覆盖的内容恒为该函数自己解析出来的对象图：调用方无法交给它一个与 MAC 覆盖内容不同的对象。
  - `consumeVerified(verified)` 保留两道检查：`AUTHENTICATED_BRIDGE_ROWS.get(verified) === key`（凭据 + key 绑定）与 `Object.isFrozen(verified) && Object.isFrozen(verified.event)`；错误信息指向 `authenticateEventBridgeLine()`。`applyRow` / `consume()` / `project()` 未改，投影逻辑仍只有一份。
  - `freezeAuthenticatedRow()` 保留：迭代式深度冻结，只接受普通对象与数组。它的唯一调用点是 `authenticateEventBridgeLine()`，输入永远是 `JSON.parse` 的产物（普通对象/数组、无环），因此冻结失败分支在回收路径上不可达；保留它是因为它是「凭据先于不可变内容不存在」这条不变量的执行点。
- `lib/domain-storage.js`：`prefixEvidence(prefix, writer)` 换成 `prefixEvidenceFrom(writer)`，返回 `{ onVerified, entries }`：同一个索引、同一个 `mentioned` / `experimentIds` 判定、同一投影，只是输入从「重读的前缀字节」变成「认证循环交出的行」。两个调用点（真实回收与 `dryRun` 报告）都把 `onVerified` 交给 `planLogPrune()`，`entries()` 在计划成立之后取结果。

## 3. 认证覆盖的内容与投影读取的内容是同一份

公开验签函数已经回到两参数：`verifyEventBridgeEnvelope(envelope, key)` 不冻结任何东西、不产生凭据，返回的记录覆盖调用方传进来的对象。凭据只由内部入口 `authenticateEventBridgeLine()` 在自己那次 `JSON.parse` 的产物上铸出，并在凭据存在之前冻结**该产物**的整棵 `event` 子树；因此 `consumeVerified()` 投影到的对象就是 MAC 覆盖的那份内容，且不可写。`consumeVerified()` 的准入仍然只有两道：`AUTHENTICATED_BRIDGE_ROWS.get(verified) === key`（对象身份 + key）与 `Object.isFrozen(verified) && Object.isFrozen(verified.event)`（结构复核）。

- 手工拼一个 `{ event, writer, sequence }`、`structuredClone` / 展开复制的「已验签记录」、`Object.create()` 派生对象都会被拒绝（凭据绑在对象身份上）。
- 用另一个 key 验签得到的记录会被同一索引拒绝（凭据同时绑定 key，避免「A key 验过、B key 消费」）。
- 两参数 `verifyEventBridgeEnvelope()` 的记录不进 `consumeVerified()`：公开路径不再产生可信凭据。
- 入口只收文本：把 envelope 对象本身交给 `authenticateEventBridgeLine()` 会得到 `null`，因为它的第一次动作就是解析自己拿到的字节。

铸凭据在**内部入口里**是选择性的：`planLogPrune()` 只在调用方传了 `onVerified` 时才要求凭据（`const receipt = Boolean(onVerified)`），其余所有调用方读过记录就丢弃，既不冻结也不写表。这也很关键：无条件铸凭据会让每个验签点（例如冷启动吸收、replay 认证）都多一次 `WeakMap.set`，函数级 A/B 实测为 100k 条时 +5.2%（见 §5 的对比），改成选择性之后回到噪声内。

## 4. 等价性证据

- `planLogPrune()` 计划本身：既有差分用例把当前认证循环还原成「released 双解析实现」（`PRE`）后逐字节比对 `prior`/`tail`/`prefixBytes`/`prunable`/`boundaryRecords`，含空行、`unabsorbed` 尾部、`keep` 多档与 torn-tail 拒绝。
- 计划与回调互不影响：同一 buffer 上带 `onVerified` 与不带的两份计划 `JSON.stringify` 逐字节相同，且两侧的 `JSON.parse` 与 `crypto.createHmac` 计数**相等**（五种形状）；提交行的 `mac` 仍来自同一次解析。
- 两参数契约：`verifyEventBridgeEnvelope(envelope, key)` 验签成功但返回可写记录，而该记录喂给 `consumeVerified()` 一律 `TypeError`；`authenticateEventBridgeLine()` 的 `receipt: false` 分支同样既不冻结也无凭据，只有 `receipt: true` 的记录能被投影。
- 回调集合：新增用例在三种形状下断言 `onVerified` 收到的记录与 `plan.prunable` 的 `eventId` 序列逐项相同——「`absorbed >= maxBoundary`」「带空行的 `absorbed >= maxBoundary`」「`absorbed < maxBoundary`（认证中途中止）」；并断言越过 `maxBoundary` 的行、未吸收的行、被拒行都不回调。
- 拒绝路径：writer 不匹配、首行 MAC 被改、首行不可解析、首行已验签但未吸收、torn tail —— 全部保持原拒绝码/顺序，且**零回调**（计划为 `null` 时报文为空）。中途中止的用例证明只有 `[0, 150)` 被交出。
- 投影等价：新增差分用例构造覆盖全部分支的签名日志（measurement / promotion-succeeded（含 gates、promotion、随行 measurement）/ canary-passed / 空 `experimentId` / 缺 `eventType` / 每 writer sequence 回退 / 边界外保留行），把「`consume()` 逐行读前缀」的 released 路径与「`onVerified` → `consumeVerified`」路径的结果做 `JSON.stringify` 逐字节比对（`entries`、`experimentIds()`、`mentioned`），并断言边界外保留行的 canary 观测没有泄漏进 sidecar 证据。
- 调用计数：同一个 2000 行夹具下，released 路径比候选路径多 `JSON.parse` **恰好 `prunable.length`** 次、多 `crypto.createHmac` **恰好 `prunable.length`** 次（`crypto.createHmac` 与 `JSON.parse` 在计时窗口内被计数）。
- floor / ledger / sidecar / 截断顺序：`lib/domain-storage.js` 的这些字节与顺序没有改动，`test/retention-log-floor.test.mjs`、`test/retention-process-boundaries.test.mjs`（含 SIGKILL 与跨进程锁用例）与 `test/domain-storage/` 全量（含 rc.8 反演差分与 `capacity-reclaim` 行为断言）全绿，`scripts/benchmarks/capacity-reclaim.mjs --all --json` exit 0。

## 5. 交替 A/B

本节的候选数字属于修复前的 `17bceac` 树；历史冻结候选 `336a9a6` 与最终树 `ae544bd` 的数据见 §6。以下表格与数字保留为 `17bceac` 的真实记录。

### 5.1 端到端 `reclaim`（`axis-steady-history.mjs`，20,000 条历史）

**A** = `git archive 091e463` 解出的独立基线树；**B** = 本工作树。两棵树各自 3 轮，顺序 `A→B` / `B→A` / `A→B` 交替；每轮每侧 6 个 `reclaim` 样本（3 个内部轮次 × 2 个 side），即每棵树每档 **18 个样本**。`reclaim` 之后同一进程测 15 次稳态 `flush`。

| `retainRecords` | `reclaim` wall p50 A→B (ms) | Δ | wall p95 A→B | `reclaim` CPU p50 A→B (ms) | Δ | CPU p95 A→B |
| --- | --- | ---: | --- | --- | ---: | --- |
| 0 → 1024 | 323.34 → 229.08 | **−29.1%** | 337.8 → 234.4 | 341.86 → 231.01 | **−32.4%** | 356.7 → 236.0 |
| 200 → 200 | 321.68 → 222.96 | **−30.7%** | 328.0 → 229.8 | 339.62 → 222.76 | **−34.4%** | 346.5 → 230.8 |
| 2000 → 2000 | 325.34 → 238.34 | **−26.7%** | 338.8 → 246.7 | 347.64 → 241.41 | **−30.6%** | 362.5 → 249.9 |
| 5000 → 5000 | 336.18 → 262.53 | **−21.9%** | 350.5 → 268.3 | 358.23 → 264.40 | **−26.2%** | 371.0 → 270.0 |

回收之后的稳态 flush（同一档内 18×15 样本的中位数之中位数）：

| `retainRecords` | flush wall A→B (ms) | Δ | flush CPU Δ |
| --- | --- | ---: | ---: |
| 0 | 0.835 → 0.833 | −0.2% | −0.2% |
| 200 | 0.224 → 0.223 | −0.4% | −0.4% |
| 2000 | 1.627 → 1.611 | **−1.0%** | −0.8% |
| 5000 | 4.008 → 4.014 | +0.2% | 0.0% |

稳态锚点口径说明：本机今日基线在 `retain=2000` 档就是 **1.627 ms**（本仓库既有文档记录的 2.0 ms 锚点来自另一台机器/另一轮夹具，因此不能当作同机参照）；候选 1.611 ms 与今日基线相差 −1.0%，远在 3% 容差内。没有任何一档的稳态 flush 变慢超过噪声。

### 5.2 小档 `reclaim`（同一脚本的 `--child --n 200|2000 --retain 1`）

每棵树 3 个样本、交替起跑；`retain=1` 使 `boundary = n − 1`。

| 历史 | 丢弃条数 | wall A→B (ms) | Δ | CPU A→B (ms) | Δ | 回收后 flush A→B |
| ---: | ---: | --- | ---: | --- | ---: | --- |
| 200 | 199 | 29.66 → 29.62 | −0.1% | 21.63 → 18.36 | −15.1% | 0.075 → 0.076 ms |
| 2000 | 1999 | 59.62 → 46.43 | **−22.1%** | 53.10 → 42.01 | **−20.9%** | 0.071 → 0.070 ms |

小档没有退化；200 档墙钟基本不动（该档总量只有约 30 ms，其中固定成本占比高），CPU 仍在下降。

### 5.3 稳态 `flush`（无 `reclaim`，各历史档）

| 历史 | flush wall A→B (ms) | Δ | flush CPU Δ |
| ---: | --- | ---: | ---: |
| 200 | 0.166 → 0.166 | 0.0% | +0.6% |
| 2,000 | 1.058 → 1.059 | +0.1% | +0.5% |
| 20,000 | 10.992 → 10.981 | −0.1% | −0.2% |
| 50,000 | 27.988 → 28.015 | +0.1% | +0.1% |
| 100,000 | 62.379 → 62.342 | −0.1% | 0.0% |

稳态 flush 不认证新记录（checkpoint 覆盖已消费前缀），所以这项改动对它没有影响；这里的作用是证明**没有**把成本搬到稳态。

### 5.4 函数级（`r13-log-prune.mjs`，只测 `planLogPrune()`）

A = `git archive 091e463`，B = 本工作树，A/B/A2 交替、每（轮×侧）独立进程，3 轮 × 3 样本，每样本 10–30 次调用，指纹全部一致（`allFingerprintsEqual: true`）。

| 事件数 | A CPU (ms) | B CPU (ms) | B−A | A/A 噪声 |
| ---: | ---: | ---: | ---: | ---: |
| 2,000 | 243.8 | 243.0 | −0.35% | +0.22% |
| 20,000 | 722.2 | 720.2 | −0.28% | +0.06% |
| 100,000 | 1,461.0 | 1,456.3 | −0.32% | −0.67% |

即：`prunable` 一侧没有变贵（回调在被省略时只剩一次 `null` 判断），成本是搬走的。作为对照，本轮曾评估过「在 `verifyEventBridgeEnvelope()` 里无条件铸凭据」的写法，同一夹具下 100,000 档 **+5.2%**（A/A 噪声 0.46%），因此改为选择性铸凭据。

### 5.5 行为断言

`node --max-old-space-size=4096 scripts/benchmarks/capacity-reclaim.mjs --all --json` exit 0，全部断言通过（回收前后字节分类、删除段文件、dry-run 不写盘、重开后 marker 数、sidecar 与 `readEventBridgeEvidence` 一致等）。它的 `reclaim` 耗时（200/2000/20000 各一次，含档案压缩）：66.5 / 120.1 / 688.3 ms——单次测量、且混合了档案侧成本，不作为 A/B 结论。

## 6. A/B 数据：历史候选 `336a9a6` 与最终树 `ae544bd`

本节数据都是实测记录，基线都是 `091e463`；标题与每小节首句标明该批数字对应的树。§6.1 是历史候选 `336a9a6`（当时凭据由公开验签函数的第三参数铸出）的记录，保留原文；§6.2 是本轮对最终树 `ae544bd`（公开验签函数回到两参数，凭据只由内部 `authenticateEventBridgeLine()` 在自己的解析结果上铸出并冻结）按同一口径重新测出的数字。两节互不推断，也不合并平均数。

### 6.1 历史候选 `336a9a6`（保留为历史记录）

**口径**：A = `091e463` 基线树，B = 历史候选 `336a9a6`；同机同夹具、交替 A/B、串行、一次一个进程，Node `v26.14.0` / `darwin-arm64` / 8 逻辑 CPU。

主档 `--n 20000 --retain 2000`（每侧 6 样本）：

| 指标 | A → B | 变化 |
| --- | --- | ---: |
| `reclaim` wall p50 | 323.96 → 248.29 ms | −23.36% |
| `reclaim` wall p95 | 324.36 → 249.21 ms | −23.17% |
| `reclaim` CPU p50 | 344.65 → 254.35 ms | −26.20% |
| `reclaim` CPU p95 | 346.27 → 255.86 ms | −26.11% |
| 回收前稳态 flush wall p50 | 10.849 → 10.890 ms | +0.38% |
| 回收后稳态 flush wall p50 | 1.599 → 1.610 ms | +0.70%（CPU +0.69%） |
| maxRSS | 247 → 242 MiB | — |

短档（每侧 4 样本）：

| 历史 | wall A → B | 变化 | CPU A → B | 变化 |
| --- | --- | ---: | --- | ---: |
| `--n 200 --retain 1` | 33.03 → 30.29 ms | −8.28% | 21.71 → 19.02 ms | −12.40% |
| `--n 2000 --retain 1` | 62.00 → 53.02 ms | −14.50% | 52.74 → 46.46 ms | −11.92% |

A/A 噪声（同一 harness，B 指向 A 树）：主档 wall −0.38% / CPU −0.41%；`200` 档 wall +1.97% / CPU +0.10%；`2000` 档 wall −0.83% / CPU −0.13%。

冻结本身的成本（A = `17bceac`，B = `336a9a6`，主档每侧 6 样本）：wall p50 236.06 → 254.38 ms（+7.76%），CPU p50 240.65 → 261.69 ms（+8.74%），回收后 flush +0.78%。因此净收益从 −30.2% 降到 −26.2% CPU，仍为门槛（−10%）的 2.6 倍。

**Lead 独立复核**（同一台机器、同一 harness、同样交替与串行，每侧 4 样本，本机 Node `v26.14.0`）：

| 指标 | A → B | 变化 |
| --- | --- | ---: |
| 主档 wall p50 | 320.6 → 246.4 ms | −23.1% |
| 主档 CPU p50 | 341.9 → 255.9 ms | −25.2% |
| 回收前 flush | 10.69 → 10.70 ms | — |
| 回收后 flush | 1.584 → 1.581 ms | — |
| 短档 `--n 2000 --retain 1` wall | 63.9 → 54.7 ms | −14.4% |
| 短档 `--n 2000 --retain 1` CPU | 52.7 → 47.1 ms | −10.6% |
| 短档 `--n 200 --retain 1` wall | 33.6 → 31.5 ms | −6.2% |
| 短档 `--n 200 --retain 1` CPU | 21.5 → 18.8 ms | −12.6% |

判定：CPU p50 −25.2%（≤ −10%），wall 同向，小档无退化。

边界：冻结带来的成本是真实的（+8.7% reclaim CPU），净收益仍为门槛的 2.6 倍。`consumeVerified()` 的 `isFrozen` 复核是**不可达的兜底**（不可冻结的内容不会铸凭据）；测试钉住的可达事实是：所有冻结层冻结、写尝试被拒、投影仍等于认证内容、不可冻结内容无凭据、非冻结记录一律 `TypeError`。

### 6.2 最终树 `ae544bd`（本轮实测）

**口径**：A = `091e463` 基线树（`git archive 091e463 | tar -x -C /tmp/r17-final-base`，软链本工作树 `node_modules`），B = 最终树 `ae544bd` 的内容（测量时该树还是工作树，两侧 `lib/` 三个文件的 SHA-256 与提交后逐字节相同）；同机同夹具、每个样本一个独立子进程、**交替顺序**（第偶数对 A→B，第奇数对 B→A）、串行、一次只跑一个进程。机器：Apple M2 / 8 逻辑 CPU / 16 GiB / `darwin-arm64`，Node `v26.14.0`；`load average` 起 `1.41 / 1.44 / 1.56`、止 `1.50 / 1.46 / 1.56`。每档每侧 5 个样本（5 对，共 10 次运行），百分位用线性插值（type 7）。

主档 `--n 20000 --retain 2000`（每侧 5 样本）：

| 指标 | A → B | 变化 |
| --- | --- | ---: |
| `reclaim` wall p50 | 318.73 → 245.02 ms | **−23.13%** |
| `reclaim` wall p95 | 321.31 → 252.51 ms | −21.41% |
| `reclaim` CPU p50 | 342.11 → 251.15 ms | **−26.59%** |
| `reclaim` CPU p95 | 344.55 → 257.00 ms | −25.41% |
| 对内配对比值（wall / CPU 的中位数） | 0.7703 / 0.7317 | −22.97% / −26.83% |
| 回收前稳态 flush wall p50 | 10.721 → 10.725 ms | +0.03%（p95 +0.20%） |
| 回收后稳态 flush wall p50 | 1.579 → 1.580 ms | +0.03%（CPU 0.00%） |
| maxRSS | 253200 → 248192 KiB | — |

小档（每侧 5 样本）：

| 历史 | wall p50 A → B | 变化 | wall p95 变化 | CPU p50 A → B | 变化 | CPU p95 变化 | 回收后 flush wall 变化 |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: |
| `--n 2000 --retain 1` | 61.14 → 52.11 ms | **−14.77%** | −15.47% | 53.79 → 46.27 ms | **−13.98%** | −14.10% | −3.83%（0.073 → 0.070 ms） |
| `--n 200 --retain 1` | 32.78 → 31.80 ms | −2.99% | −0.81% | 21.69 → 19.12 ms | **−11.86%** | −11.65% | −0.60%（0.076 → 0.075 ms） |

小档没有退化：`200` 档墙钟只差 −2.99%（p95 −0.81%），与同档 A/A 墙钟漂移（−2.70%）同一量级，而同档 CPU −11.86% 远越噪声（A/A +0.23%）；`2000` 档两个量都越过噪声。`2000` 与 `200` 档回收**前**的稳态 flush 为 1.043 → 1.044 ms（+0.11%）与 0.161 → 0.165 ms（+2.22%，p95 +3.24%）；绝对差 0.004 ms，且这个指标与本次改动无关（它是回收前的同一条稳态路径）。

每档 10 次运行的字节与状态不变量全部相同：`reclaim` 状态 `discarded`；`discardedRecords / prunedMarkers / evidenceEntries` = `18000 / 18000 / 1`（20k 档）、`1999 / 1999 / 1`（2k 档）、`199 / 199 / 1`（200 档）。

A/A 噪声参考（同一 harness、同一交替协议，两侧都是 `091e463` 基线树，每档每侧 3 样本）：

| 档 | wall p50 漂移 | CPU p50 漂移 |
| --- | ---: | ---: |
| `--n 20000 --retain 2000` | +1.08% | +0.001% |
| `--n 2000 --retain 1` | −5.59% | +0.07% |
| `--n 200 --retain 1` | −2.70% | +0.23% |

即小档的墙钟噪声为 2.7%–5.6%（它由 sidecar 写盘与 fsync 主导），CPU 噪声 ≤ 0.23%。本轮的 `2000` 档 wall −14.77% / CPU −13.98%、`200` 档 CPU −11.86% 都远越过噪声；`200` 档 wall −2.99% 与噪声同量级，判为无变化，也没有回退到基线以上。

判定：主档 CPU p50 **−26.59%**（≤ −10% 门槛），wall 同向 **−23.13%**；小档无超噪声退化；回收前后稳态 flush 全部在 3% 容差内（+0.03% / +0.03% / −3.83% / −0.60%）。

契约边界：`consumeVerified()` 的 `isFrozen` 复核仍是不可达的兜底（`authenticateEventBridgeLine()` 的输入永远是 `JSON.parse` 的普通对象/数组，冻结不会失败）；测试钉住的可达事实是：公开两参数验签产生的记录**不能**被 `consumeVerified()` 接受、`authenticateEventBridgeLine()` 的凭据记录整棵 `event` 树冻结且写尝试被拒、投影等于认证内容、`receipt: false` 不冻结也无凭据、`planLogPrune()` 带与不带 `onVerified` 的计划逐字节相同且解析/验签次数相同。

#### Lead 独立复核（最终树 `ae544bd`）

**口径**：同一台机器、同一 harness、每样本独立子进程、交替起跑（奇偶对方向相反）、串行；Node `v26.14.0` / `darwin-arm64`。基线同为 `091e463`，比较对象为最终树 `ae544bd`；每侧 4 个样本，短档每侧 3 个样本。

| 档 | `reclaim` wall p50 A → B | wall 变化 | `reclaim` CPU p50 A → B | CPU 变化 |
| --- | --- | ---: | --- | ---: |
| `--n 20000 --retain 2000` | 327.6 → 248.4 ms | −24.2% | 349.4 → 256.1 ms | −26.7% |
| `--n 2000 --retain 1` | 62.3 → 55.1 ms | −11.6% | 52.8 → 46.5 ms | −11.9% |
| `--n 200 --retain 1` | 32.5 → 31.7 ms | −2.5% | 21.5 → 19.1 ms | −11.2% |

主档回收前稳态 flush 为 10.74–11.03 vs 10.72–11.00 ms，回收后为 1.577–1.624 vs 1.591–1.629 ms。

判定：主档 CPU p50 −26.7%（≤ −10%），wall 同向；短档无超噪声退化，`200` 档 wall 变化与墙钟噪声同量级。

## 7. 收益边界与剩余风险

- 收益是 **CPU**：每丢弃一条记录省一次 `JSON.parse` + 一次 HMAC-SHA256（约 1/3 的回收 CPU）。读字节数、`fs` 调用次数、四处 keyed 摘要（`prior`/`tail`/ambiguous 前缀/`digestApplied`）与磁盘写入次数完全不变，所以上限不会超过「一次整段验签」；实测 20,000 档约省 26%–34%，随前缀规模线性增长。
- 20,000 档 `retain=5000` 的收益最小（−21.9% / −26.2%），因为保留尾部更大、固定成本占比更高。
- 未被本轮覆盖：本轮没有测 `reclaim` 之外的验签路径（冷启动吸收、replay 认证）的耗时变化——改动只让它们少一次可选的哈希表写入，但**没有**实测；也没有测真实宿主上的端到端维护延迟。
- `consumeVerified()` 的可信度依赖「记录只能由内部入口 `authenticateEventBridgeLine()` 在它自己解析的那一行上铸出」这一模块私有 `WeakMap` 事实。它是进程内结构约束，不是跨进程/跨信任边界的密码学证明：同进程内已能调用该函数的代码本来就能验签（铸凭据仍然要求完整验签通过），因此没有放宽任何权限。新增的入口是 `lib/orchestrator.js` 的具名导出，只被 `planLogPrune()` 使用，评论与本文都把它当作内部接口；它不构成免验签入口。
- `prefixEvidenceFrom()` 仍是 O(前缀条数) 的内存投影（每实验一份状态），与改前相同；本轮没有降低它的内存上界，只去掉了一次重复解析与验签。
- 中止边界：`planLogPrune()` 可能先在 `onVerified` 里喂了若干行、随后因为保留尾部超限（`E_DOMAIN_EVENT_LOG_RETAIN_UNBOUNDED`）抛错。此时调用方的索引被部分填充但没有写入任何持久副作用（sidecar 在计划成立之后才写），与改前「先抛错、证据根本没算」的可观察结果一致。

## 8. 复现

```sh
# 基线树（一次）
rm -rf /tmp/r17-base && mkdir -p /tmp/r17-base
git archive 091e463 | tar -x -C /tmp/r17-base
ln -s "$PWD/node_modules" /tmp/r17-base/node_modules

# 端到端 A/B（每棵树 3 轮，交替起跑）
node --max-old-space-size=4096 scripts/benchmarks/axis-steady-history.mjs --out /tmp/r17-bench/cand-rN.json
(cd /tmp/r17-base && node --max-old-space-size=4096 scripts/benchmarks/axis-steady-history.mjs --out /tmp/r17-bench/base-rN.json)

# 小档 reclaim
node --max-old-space-size=4096 scripts/benchmarks/axis-steady-history.mjs --child --n 2000 --retain 1

# 函数级 A/B（脚本的 `--out` JSON 按仓库约定不入库，写到仓库外）
node --max-old-space-size=4096 scripts/benchmarks/r13-log-prune.mjs \
  --base 091e463 --sizes 2000,20000,100000 --rounds 3 --samples 3 \
  --out /tmp/r17-bench/r17-prune.json

# 行为断言
node --max-old-space-size=4096 scripts/benchmarks/capacity-reclaim.mjs --all --json
```

本轮实际执行范围：上面四条命令、`test/domain-storage/*.test.js`、`test/retention-log-floor.test.mjs`、`test/retention-process-boundaries.test.mjs` 与 `node --test` 全量（提交后复跑）。没有跑真实宿主验收，也没有改任何保留/归档策略、索引 schema 或验签算法。

## 独立复核（角色 B）

本节复核对象是 `17bceac`；其后候选的演进是 `336a9a6`（冻结修正，见 §6.1）与最终树 `ae544bd`（凭据只由内部文本入口铸出，见 §6.2）。本节的数字只描述 `17bceac`。本节由独立验收方（角色 B）追加，**不改动上文任何表格与结论**。角色 B 不实现功能，只从零复核实现并自行产生测量数据；下面每个数字都是本轮独立执行的结果，不是对 §5 表格的转抄。

- 工作树：`/Users/ryukeili/.t3/worktrees/dsh-evolution/t3-bbecd14e-725b60258624ba70`
- 分支：`t3/r17-reclaim-single-pass-verify`（`git merge --ff-only 1d24c78` 自基线 `091e463a6704cf29660029b5f18a1adbd6cf7784` 快进而来）
- HEAD：`1d24c78e6c544116dc6e7027f368933d5e30b090`

### B.1 只读核对的五个问题

**(1) 每行是否仍恰好验签一次？有没有路径跳过验签喂给 `consumeVerified`？**

是，恰好一次；没有跳过验签的路径。`consumeVerified()` 的唯一准入条件是模块私有的 `AUTHENTICATED_BRIDGE_ROWS.get(verified) === key`，而该表只有一处写入点——`lib/orchestrator.js:153`，位于 `verifyEventBridgeEnvelope()` 的 HMAC 与 `timingSafeEqual` 校验**之后**。`consumeVerified()` 仅在 `lib/domain-storage.js:1089` 被调用；`verifyEventBridgeEnvelope()` 的第三参数只有在 `lib/event-log-checkpoint.js:503` 传入。B 用临时脚本（`/tmp`，未提交）给 `globalThis.JSON.parse` 装了计数器，直接量出**同一段被丢弃前缀中每一行**的解析次数：候选路径 1 次，released 路径 2 次（7 种形状全部成立）。验签紧跟在每次解析之后，因此解析次数即验签次数。

**(2) `onVerified` 回调集合是否恰好等于被丢弃前缀？**

是。B 不看注释，用独立算术求期望集合（“被丢弃前缀的非空行，按文件顺序”）并与实际回调逐项比对，覆盖：

| 形状 | 结果 |
| --- | --- |
| `absorbed >= maxBoundary`（400 条 / retain 150） | 回调 250 条，`prefixBytes` 覆盖的正是这 250 行 |
| `absorbed >= maxBoundary` + 前缀内含空行与纯空白行（14 行 / retain 4） | 回调 7 条 = `plan.prunable.length`（`boundary = 10` 行中 7 行为非空行）；空行推进字节边界但零回调 |
| `absorbed < maxBoundary`（300 条，第 120 行未吸收，retain 1） | 回调 `[0,120)`，`boundary = absorbed = 120` |
| `absorbed < maxBoundary`（MAC 冲突停在第 80 行） | 回调 `[0,80)`，第 80 行不回调 |
| 外地 writer 停在第 40 行 | 回调 `[0,40)` |
| 第 33 行不可解析 | 回调 `[0,33)` |
| 被投影层拒绝但已吸收的行（空 `experimentId` / 非字符串 `eventType` / sequence 回退） | 全部回调（floor 丢弃它们），但对证据贡献为 0 |

每档另有两个断言：回调集合与 `plan.prunable` 的 `eventId` 序列逐项相同；越过 `maxBoundary` 的保留尾部行**从不出现在**回调中（B 用字节偏移独立划分前缀/尾部并交叉检查）。计划为空（`null`）时回调数为 0（torn tail、首行被拒、首行未吸收三种拒绝路径）。

**(3) 凭据机制是否真的拒绝了手工构造、复制、异 key？**

是，全部拒绝。B 独立验证：手工拼 `{ event, writer, sequence }`、`{ ...genuine }` 展开复制、`structuredClone(genuine)`、`JSON.parse(JSON.stringify(genuine))`、`Object.create(genuine)` 一律 `TypeError`；用另一个 key 验签得到的记录也被同一索引拒绝（凭据绑定 key，不只绑定对象身份）。关键的一条：**默认的两参数** `verifyEventBridgeEnvelope(envelope, key)` 验签成功但**不铸凭据**，其返回值喂 `consumeVerified()` 同样被拒绝——这证明凭据不是“验签的副产物”，而是显式可选的能力。

**(4) `consume()` 对外形状与 floor / ledger / sidecar / 截断顺序是否一行未改？**

未改，用 diff 而非印象证明：

- `consume()` 仍返回 `{ experimentId, eventType }`（B 用 `Object.keys` 与 `deepEqual` 逐字断言），仍拒绝被篡改的 MAC，空行仍返回 `null`；索引对外键仍恰好是 `consume` / `consumeVerified` / `project` / `experimentIds`。
- `applyRow()` 的函数体是原 `consume()` 函数体的**逐字节搬移**：`git diff -U0` 显示 `lib/orchestrator.js` 只有 5 处 hunk，其中 `-2313,0 +2326,25` 是新增的 `consumeVerified` 与还原的 `consume`，`applyRow` 的函数体区间落在上下文里，未列为增删。
- `reclaimLog()` 的完整函数体 diff 只有 4 行变化：新增 `evidenceIndex` 一行、`planLogPrune()` 多传 `onVerified`、`evidence` 的取值从 `prefixEvidence(bytes)` 换成 `evidenceIndex.entries()`。语句顺序 `finishReclaimTruncation → readEventLogBytes → requireReclaimContinuation → stat → plan(+onVerified) → entries → externalizeEventEvidence → ledger 剪裁 → decision.retention` 与基线完全相同。
- `reclaimInternal()` 的截断/覆盖/checkpoint 区块与基线**逐字节相同**（B 用 `diff` 对整函数比对，唯一差异是 `dryRun` 分支里的 `evidence` 长度取法）。
- 证据等价：B 用 7 种形状把候选投影与 released 的 `prefixEvidence(prefixBytes)` 做 `JSON.stringify` 逐字节比对，全部相同。

**(5) 是否存在通用免验签入口？`receipt` 是否被其他生产代码使用？**

没有。`grep` 全部生产调用点：`lib/diagnostics.js:3452`、`lib/domain-storage.js:976`、`lib/event-log-checkpoint.js:466` 与 `:936`、`lib/orchestrator.js:2347`、`:5864`、`:6019` 全部只传两个参数，因此都不铸凭据。只有 `lib/event-log-checkpoint.js:503` 传第三参数，且其值为 `Boolean(onVerified)`。

两条**观察**（不是缺陷，B 未修改）：

- 一旦存在消费者，凭据会对认证循环里**每一次**成功验签铸造，包括 `index >= maxBoundary` 那些随后不会被交出的保留行，以及验签通过但 writer / eventId / MAC 检查失败的边界行。这些 `WeakMap` 条目随对象一起被回收，且唯一的逃逸通道 `onVerified` 只收到 `index < maxBoundary` 的行，所以不构成能力泄漏。代价上界是每次回收 `retainRecords` 次 `WeakMap.set`（`retain=5000`、20,000 条日志时约 0.2%，不可测）。
- `verifyEventBridgeEnvelope()` 是导出函数，第三参数扩大了它的公开签名。它不构成免验签入口（铸造发生在全部校验之后），但属于接口面变化，已记录在此。

### B.2 独立执行的检查

| 命令 | 结果 |
| --- | --- |
| `node --test test/domain-storage/log-prune-pair-reuse.test.js test/retention-log-floor.test.mjs test/retention-process-boundaries.test.mjs` | tests 34 / pass 34 / fail 0 |
| `node --test test/domain-storage/*.test.js` | tests 184 / pass 184 / fail 0 |
| `NODE_OPTIONS=--max-old-space-size=4096 npm test` | tests 2704 / pass 2702 / fail 0 / skip 2（跳过项为未安装真实 Cordis 4.1 模块，与本次改动无关） |
| `npm run pack:check` | exit 0，17 项全部 ok；结论为“固定点的已提交后继”，`lib/` 三个文件与固定产物不同属预期 |
| `node scripts/benchmarks/capacity-reclaim.mjs --all --json` | exit 0，stderr 为空；断言含 sidecar 带 `gateEvidence.runtimeRecovered === true` 与 `durable.pluginName`、被截断的桥不再带这两项、marker floor 等于报告、重开 flush 为 `{applied:0, duplicates:retainedMarkers}`、dry run 零写入 |
| `node scripts/benchmarks/axis-steady-history.mjs --child --n N --retain R` | 见 B.3 |
| `node scripts/benchmarks/r13-log-prune.mjs --base 091e463 --sizes 2000,20000,100000 --rounds 3 --samples 1` | `allFingerprintsEqual: true`；CPU A→B：241.6→239.5（−0.88%，A/A 噪声 +0.60%）、717.1→717.6（+0.07%，噪声 −0.22%）、1447.6→1457.9（+0.71%，噪声 −0.05%）。该 harness 不传 `onVerified`，因此量的是 `planLogPrune()` 本身——结论与 §5.4 同向：计划侧没有变贵。 |

### B.3 独立交替 A/B（自行产生数据）

**口径**：A = `git archive 091e463` 解出的独立树 `/tmp/r17-verify-base`；B = 本工作树 HEAD `1d24c78`。两棵树使用**同一个** harness 副本（`diff -q` 确认相同）与同一份 `node_modules`（软链，未 `npm ci`），只有 `lib/` 的三个文件不同。一次只跑一个子进程，每一对样本的**起跑侧交替**（AB / BA / AB …），主指标档（20,000 / retain 2000）在第二轮驱动里独立复跑 8 对，合计**每侧 16 个样本**；其余档每侧 5–6 个。`reclaim` 为子进程内单次 `port.reclaim({confirmation:true, archives:false, retainRecords:R})` 计时；稳态 flush 为回收后 15 次 `flush()` 的中位数。百分位用线性插值（type 7）。

环境：Node `v26.14.0`、`darwin/arm64`、macOS 27.2（26B123）、Apple M2、8 逻辑 CPU、16 GiB；`load average` 第一轮 1.65→1.62，第二轮 1.62→1.71。

| 档 | 每侧样本 | `reclaim` wall p50 A→B (ms) | Δ | wall p95 | Δ | `reclaim` CPU p50 A→B (ms) | Δ | CPU p95 | Δ | 回收后稳态 flush p50 Δ |
| --- | ---: | --- | ---: | --- | ---: | --- | ---: | --- | ---: | ---: |
| 20k / retain 2000 | 16 | 328.15 → 237.84 | **−27.5%** | 339.35 → 239.47 | −29.4% | 347.82 → 241.40 | **−30.6%** | 361.79 → 245.05 | −32.3% | −1.26% |
| 20k / retain 5000 | 5 | 333.25 → 261.54 | **−21.5%** | 335.52 → 269.16 | −19.8% | 356.27 → 263.80 | **−26.0%** | 360.18 → 273.57 | −24.0% | +0.28% |
| 20k / retain 200 | 5 | 320.70 → 227.90 | **−28.9%** | 322.77 → 229.42 | −28.9% | 336.88 → 228.76 | **−32.1%** | 339.23 → 230.86 | −31.9% | +1.26% |
| 200 / retain 1 | 6 | 34.09 → 31.54 | −7.5% | 34.71 → 32.61 | −6.1% | 21.68 → 18.43 | **−15.0%** | 21.89 → 18.50 | −15.5% | −1.37% |
| 2000 / retain 1 | 6 | 63.71 → 51.18 | −19.7% | 65.51 → 51.76 | −21.0% | 53.12 → 42.09 | **−20.8%** | 54.11 → 42.38 | −21.7% | −1.48% |

同批样本的对内配对比值（同一对内 B/A 的中位数，抵消机器漂移）：

| 档 | wall 比值（Δ） | CPU 比值（Δ） |
| --- | --- | --- |
| 20k / retain 2000（16 对） | 0.7202（−28.0%） | 0.6916（−30.8%） |
| 20k / retain 5000（5 对） | 0.7896（−21.0%） | 0.7419（−25.8%） |
| 20k / retain 200（5 对） | 0.7120（−28.8%） | 0.6791（−32.1%） |
| 200 / retain 1（6 对） | 0.9313（−6.9%） | 0.8484（−15.2%） |
| 2000 / retain 1（6 对） | 0.8067（−19.3%） | 0.7895（−21.0%） |

**A/A 噪声参考**（两棵“树”都是 `091e463`，同一驱动、同一交替协议）：

| 档 | wall p50 | Δ | CPU p50 | Δ | 配对 wall / CPU |
| --- | --- | ---: | --- | ---: | --- |
| 20k / retain 2000（5 对） | 327.27 → 328.10 | +0.3% | 348.03 → 346.85 | −0.3% | +0.3% / −0.2% |
| 200 / retain 1（6 对） | 31.51 → 31.06 | −1.4% | 21.66 → 21.65 | −0.0% | −0.6% / −0.3% |

即同机同协议的噪声在 **±1.4%（wall）与 ±0.3%（CPU）**量级；主指标档的 −27.5% / −30.6% 是噪声的约 20 倍以上。主指标档 16 个样本的完整区间：wall A `321.9–341.0` vs B `231.2–239.7`，CPU A `344.2–362.1` vs B `239.2–246.9`——两侧区间**完全不重叠**。

### B.4 判定

| 判据 | 要求 | 实测 | 结论 |
| --- | --- | --- | --- |
| 20k / retain 2000 的 `reclaim` CPU p50 | ≤ −10% | **−30.6%**（配对 −30.8%） | 达标 |
| 同档 wall 同向 | 与 CPU 同号 | **−27.5%**（p95 −29.4%） | 达标 |
| 小档不超噪声退化 | 不比 A/A 噪声更差 | 200 档 CPU **−15.0%**、2000 档 CPU **−20.8%**，wall 同为负 | 达标（无退化，反而更快） |
| 回收后稳态 flush 与基线一致 | 容差 3% | 五档分别为 −1.26% / +0.28% / +1.26% / −1.37% / −1.48% | 达标 |
| 实现与等价性 | 每行一次验签、无免验签入口、顺序与形状不变 | B.1 五问全部确认；55 项独立断言全通过 | 达标 |

**判定：达标，可交付。** 未发现需要交回的实现问题。

### B.5 与 §5 表格不一致之处（不抹掉原文）

结论方向与量级可复现，但有四处数值差异，如实记录：

1. **`retain=2000` 与 `retain=5000` 基本重合。** §5.1 记 `325.34 → 238.34`（−26.7% wall）/ `347.64 → 241.41`（−30.6% CPU）；B 记 `328.15 → 237.84`（−27.5%）/ `347.82 → 241.40`（−30.6%）。CPU p50 相差 0.01 ms。`retain=5000`：§5.1 为 −21.9% / −26.2%，B 为 −21.5% / −26.0%。
2. **`retain=200` 的候选侧略高。** §5.1 记 `321.68 → 222.96`（−30.7%）/ `339.62 → 222.76`（−34.4%）；B 记 `320.70 → 227.90`（−28.9%）/ `336.88 → 228.76`（−32.1%），候选侧 p50 比 §5.1 高 2.2%（wall）/ 2.7%（CPU）。B 的候选样本区间为 221.9–229.5（wall）/ 222.1–231.2（CPU），§5.1 的 222.96 / 222.76 落在区间**内**，判为取样差异而非行为差异（该档 B 只有 5 对，§5.1 为 18 个样本）。
3. **小档 wall 的绝对值与 Δ 不一致，CPU 一致。** `n=200`：§5.2 记 wall `29.66 → 29.62`（−0.1%），B 记 `34.09 → 31.54`（−7.5%）——B 的基线侧高 15%、候选侧高 6.5%；而 CPU 几乎相同（§5.2 `21.63 → 18.36`，−15.1%；B `21.68 → 18.43`，−15.0%）。`n=2000`：§5.2 记 −22.1% / −20.9%，B 记 −19.7% / −20.8%（CPU 相差 0.05%），B 两侧 wall 均高 7–10%。B 自己的 A/A 在这一档把**同一棵基线树**测成 p50 `31.51`（区间 28.6–32.7），而 A/B 阶段把同一棵树测成 `34.09`，即同树跨阶段漂移已达 8%：这一档的 wall 由 sidecar 写盘与 fsync 主导，跨会话不可直接比较。两处读数在**方向上一致（都没有退化）**，B 以 CPU 为可复现信号。
4. **函数级 `100k` 档。** §5.4 记 −0.32%（A/A 噪声 −0.67%）；B 记 +0.71%（`1447.6 → 1457.9` ms，A/A 噪声 −0.05%，且 B 每侧只有 1 个样本）。绝对差 10.4 ms，两侧指纹一致（脚本在指纹不等时以非零退出，本轮 exit 0）。B 未复现 §5.4 的具体数值，但也没有测出能越过噪声的退化。

### B.6 本地产物说明

`docs/performance/r17-reclaim-single-pass.json` 是本轮结构化原始记录（样本、汇总、环境、B.1 的断言清单）。仓库 `.gitignore` 第 14 行 `docs/performance/**/*.json` 按约定排除该文件，因此它**保持未跟踪**（未使用 `git add -f`，也未改 `.gitignore`）；可复现的命令已在 §7 与 B.3 中给出，本节表格与提交的 markdown 已承载全部结论数字。
