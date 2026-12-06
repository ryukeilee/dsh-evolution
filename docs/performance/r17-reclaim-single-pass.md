# DSH-EVOLUTION-PERF-R17-01：回收路径上待丢弃前缀的单次认证

受理标识：**DSH-EVOLUTION-PERF-R17-01**（R17 长期运行与规模增长）。
子系统：**领域存储 / 事件桥 / 容量回收**（`lib/domain-storage.js`、`lib/event-log-checkpoint.js`、`lib/orchestrator.js`）。

| 项 | 值 |
| --- | --- |
| 分支 | `t3/r17-reclaim-single-pass` |
| 基线 | `091e463a6704cf29660029b5f18a1adbd6cf7784`（`perf/r17-reclaim-single-pass` 的起点） |
| 环境 | Node `v26.14.0`、`darwin/arm64`、8 逻辑 CPU；每次运行前后 `load average` 约 1.9–2.0（同机另有轻量进程） |
| 夹具 | 全部由 `signEventBridgeEnvelope()` 在 `mkdtemp` 临时目录生成；未触碰正式 `DSH_HOME`、正式经验库、`event-bridge.key` 或用户数据；未改官方 DSH 源码 |
| 原始数值 | `docs/performance/r17-reclaim-single-pass.json`（逐轮/逐样本，衍生自本轮 6 个 `axis-steady-history` 输出与 `r13-log-prune` 输出） |

## 结论

**接受一项改动**：一次 `reclaim()` 原本对同一段「将被丢弃的前缀」做两遍工作——`planLogPrune()` 的认证循环已经逐行 `JSON.parse` + HMAC 验签，随后 `prefixEvidence()` 又把同一段字节 `toString('utf8')` + `split('\n')` + 逐行 `consume()`（再 parse、再验签一遍）。现在认证循环把已通过全部校验、且落在 floor 边界内的行交给调用方（`onVerified`），回收侧用这些行喂同一个证据索引（`consumeVerified`），同一字节只认证一次。

**每行仍然恰好验签一次**，验签算法、floor 提交、ledger 剪裁、证据 sidecar 字节与截断顺序均未改动。

端到端交替 A/B（20,000 条历史，四档 `retainRecords`）：`reclaim` CPU 中位数 **−26.2% 至 −34.4%**，墙钟 **−21.9% 至 −30.7%**；回收之后的稳态 flush 与回收之前 200/2000/20000/50000/100000 各档的稳态 flush 全部在噪声内（−1.0% 至 +0.2%）。函数级 A/B 确认 `planLogPrune()` 本身没有变贵（−0.3% 量级，噪声内）：省下的成本是**搬走**的，不是新增的。

## 1. 根因与源码位置

`reclaimLog()`（`lib/domain-storage.js`）在提交 floor 之前要拿到「这批即将被丢弃的行携带了什么证据」，以便写入 `externalizeEventEvidence()` 的持久 sidecar。基线在同一调用里做了两遍：

1. `planLogPrune()`（`lib/event-log-checkpoint.js:455`）的认证循环：对 `completeLineRanges()` 给出的每行 `buffer.subarray(...).toString('utf8')` → `JSON.parse()` → `verifyEventBridgeEnvelope()`（canonical JSON 序列化 + HMAC-SHA256 + `timingSafeEqual`），再检查 writer、`eventId` 在 `applied` 中、MAC 相等；全部通过才 `absorbed += 1`。
2. `prefixEvidence(prefix, writer)`（`lib/domain-storage.js:1079`）：对 `source.bytes.subarray(0, plan.prefixBytes)` 再做 `toString('utf8')` + `split('\n')` + 逐行 `index.consume(line)`；`consume()`（`lib/orchestrator.js:2274` 区块）内部又 `JSON.parse()` + `verifyEventBridgeEnvelope()`。

第二遍的字节范围完全由第一遍决定（`prefixBytes = ranges[boundary - 1].end`，`boundary = min(absorbed, maxBoundary)`），且推送顺序相同，所以第二遍只是在重复第一遍已经完成、且结论更强的认证（第一遍还多验了 ledger MAC）。

## 2. 改动

- `lib/event-log-checkpoint.js`：`planLogPrune({ ..., onVerified })`。认证循环里，行通过**全部**校验（parse、HMAC、writer、`eventId` 已吸收、MAC 相等）且 `index < maxBoundary` 时调用 `onVerified(verified)`，`verified` 就是 `verifyEventBridgeEnvelope()` 的返回记录（`{ event, writer, sequence }`）。回调集合恒等于被丢弃前缀：
  - `absorbed < maxBoundary`（认证在中途停下）：回调 `[0, absorbed)`，而 `boundary = absorbed`；
  - `absorbed >= maxBoundary`：回调 `[0, maxBoundary)`，而 `boundary = maxBoundary`；
  - 计划为空（`boundary <= 0`）只可能是 `maxBoundary === 0`，此时没有任何回调——空行只推进字节边界，不产生回调。
  `absorbedPairs` / `prunable` / `prior` / `tail` / `prefixBytes` / `boundaryRecords` 的产出与拒绝顺序一律未改；`onVerified` 无法影响计划（`pairs`、摘要与拒绝都由同一次循环里的同一批值派生）。
- `lib/orchestrator.js`：`createEventBridgeEvidenceIndex()` 新增 `consumeVerified(verified)`，承载 `consume()` 去掉 parse/验签之后的全部逻辑（writer 信任、每 writer 严格递增 sequence、`experimentId` / `eventType` 路由、状态投影）；`consume(line)` 变成「解析 + 验签 → `applyRow(verified)`」。**投影逻辑只有一份**（`applyRow`），两个入口共用。
- `lib/domain-storage.js`：`prefixEvidence(prefix, writer)` 换成 `prefixEvidenceFrom(writer)`，返回 `{ onVerified, entries }`：同一个索引、同一个 `mentioned` / `experimentIds` 判定、同一投影，只是输入从「重读的前缀字节」变成「认证循环交出的行」。两个调用点（真实回收与 `dryRun` 报告）都把 `onVerified` 交给 `planLogPrune()`，`entries()` 在计划成立之后取结果。

## 3. 「每行恰好验签一次」与不存在免验签入口

`consumeVerified()` **不能**接受任意对象。它要求实参是 `verifyEventBridgeEnvelope()` 为**本索引的 key** 铸出的记录：该函数在 HMAC 校验全部通过之后把返回记录写进模块私有的 `WeakMap`（记录 → 该次验签用的 key），`consumeVerified()` 先比对这份凭据（`AUTHENTICATED_BRIDGE_ROWS.get(verified) !== key` 即 `TypeError`）。因此：

- 手工拼一个 `{ event, writer, sequence }` 会被拒绝（有专门用例）；
- `structuredClone` / 展开复制的「已验签记录」也会被拒绝（凭据绑在对象身份上）；
- 用另一个 key 验签得到的记录会被拒绝（凭据同时绑定 key，避免「A key 验过、B key 消费」）；
- 令牌只能由真实验签生成，第三个参数只是「是否铸凭据」，铸不出凭据就进不了 `consumeVerified`，不构成免验签入口。

铸凭据是**选择性**的：`planLogPrune()` 只在调用方传了 `onVerified` 时才要求凭据（`const receipt = Boolean(onVerified)`），因为其余所有调用方读过记录就丢弃，没必要为一次哈希表写入付费。这也很关键：无条件铸凭据会让每个验签点（例如冷启动吸收、replay 认证）都多一次 `WeakMap.set`，函数级 A/B 实测为 100k 条时 +5.2%（见 §5 的对比），改成选择性之后回到噪声内。

## 4. 等价性证据

- `planLogPrune()` 计划本身：既有差分用例把当前认证循环还原成「released 双解析实现」（`PRE`）后逐字节比对 `prior`/`tail`/`prefixBytes`/`prunable`/`boundaryRecords`，含空行、`unabsorbed` 尾部、`keep` 多档与 torn-tail 拒绝。
- 回调集合：新增用例在三种形状下断言 `onVerified` 收到的记录与 `plan.prunable` 的 `eventId` 序列逐项相同——「`absorbed >= maxBoundary`」「带空行的 `absorbed >= maxBoundary`」「`absorbed < maxBoundary`（认证中途中止）」；并断言越过 `maxBoundary` 的行、未吸收的行、被拒行都不回调。
- 拒绝路径：writer 不匹配、首行 MAC 被改、首行不可解析、首行已验签但未吸收、torn tail —— 全部保持原拒绝码/顺序，且**零回调**（计划为 `null` 时报文为空）。中途中止的用例证明只有 `[0, 150)` 被交出。
- 投影等价：新增差分用例构造覆盖全部分支的签名日志（measurement / promotion-succeeded（含 gates、promotion、随行 measurement）/ canary-passed / 空 `experimentId` / 缺 `eventType` / 每 writer sequence 回退 / 边界外保留行），把「`consume()` 逐行读前缀」的 released 路径与「`onVerified` → `consumeVerified`」路径的结果做 `JSON.stringify` 逐字节比对（`entries`、`experimentIds()`、`mentioned`），并断言边界外保留行的 canary 观测没有泄漏进 sidecar 证据。
- 调用计数：同一个 2000 行夹具下，released 路径比候选路径多 `JSON.parse` **恰好 `prunable.length`** 次、多 `crypto.createHmac` **恰好 `prunable.length`** 次（`crypto.createHmac` 与 `JSON.parse` 在计时窗口内被计数）。
- floor / ledger / sidecar / 截断顺序：`lib/domain-storage.js` 的这些字节与顺序没有改动，`test/retention-log-floor.test.mjs`、`test/retention-process-boundaries.test.mjs`（含 SIGKILL 与跨进程锁用例）与 `test/domain-storage/` 全量（含 rc.8 反演差分与 `capacity-reclaim` 行为断言）全绿，`scripts/benchmarks/capacity-reclaim.mjs --all --json` exit 0。

## 5. 交替 A/B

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

## 6. 收益边界与剩余风险

- 收益是 **CPU**：每丢弃一条记录省一次 `JSON.parse` + 一次 HMAC-SHA256（约 1/3 的回收 CPU）。读字节数、`fs` 调用次数、四处 keyed 摘要（`prior`/`tail`/ambiguous 前缀/`digestApplied`）与磁盘写入次数完全不变，所以上限不会超过「一次整段验签」；实测 20,000 档约省 26%–34%，随前缀规模线性增长。
- 20,000 档 `retain=5000` 的收益最小（−21.9% / −26.2%），因为保留尾部更大、固定成本占比更高。
- 未被本轮覆盖：本轮没有测 `reclaim` 之外的验签路径（冷启动吸收、replay 认证）的耗时变化——改动只让它们少一次可选的哈希表写入，但**没有**实测；也没有测真实宿主上的端到端维护延迟。
- `consumeVerified()` 的可信度依赖「记录只能由 `verifyEventBridgeEnvelope()` 铸出」这一模块私有 `WeakMap` 事实。它是进程内结构约束，不是跨进程/跨信任边界的密码学证明：同进程内已能调用该函数的代码本来就能验签，因此没有放宽任何权限。
- `prefixEvidenceFrom()` 仍是 O(前缀条数) 的内存投影（每实验一份状态），与改前相同；本轮没有降低它的内存上界，只去掉了一次重复解析与验签。
- 中止边界：`planLogPrune()` 可能先在 `onVerified` 里喂了若干行、随后因为保留尾部超限（`E_DOMAIN_EVENT_LOG_RETAIN_UNBOUNDED`）抛错。此时调用方的索引被部分填充但没有写入任何持久副作用（sidecar 在计划成立之后才写），与改前「先抛错、证据根本没算」的可观察结果一致。

## 7. 复现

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

# 函数级 A/B（原始输出写临时路径；本仓库固定的 `r17-reclaim-single-pass.json` 是它的衍生汇总）
node --max-old-space-size=4096 scripts/benchmarks/r13-log-prune.mjs \
  --base 091e463 --sizes 2000,20000,100000 --rounds 3 --samples 3 \
  --out /tmp/r17-bench/r17-prune.json

# 行为断言
node --max-old-space-size=4096 scripts/benchmarks/capacity-reclaim.mjs --all --json
```

本轮实际执行范围：上面四条命令、`test/domain-storage/*.test.js`、`test/retention-log-floor.test.mjs`、`test/retention-process-boundaries.test.mjs` 与 `node --test` 全量（提交后复跑）。没有跑真实宿主验收，也没有改任何保留/归档策略、索引 schema 或验签算法。
