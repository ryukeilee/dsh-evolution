# `evolution_propose` 已证无效策略检查（`findConclusions()`）长期规模基准

受理目标：降低长期积累经验后 `evolution_propose` 检查策略是否已被证明无效的等待时间。
基线：`main` 的 `e021cc4180f8c64997e9d6e3229b425550ec3bdc`（本机 `origin/main`）。
**结论：NO CHANGE（未改动 `lib/`、schema 或任何生产路径）。**

本文只记录本机开发阶段实测数据，不是发布产物或宿主验收声明。没有改持久化格式、
schema 1/2、索引、窗口上限、排序、计数、授权/证据边界；没有引入缓存、后台扫描或启动
重建；没有访问正式 `DSH_HOME`、正式经验库、`event-bridge.key` 或用户数据。所有合成
夹具都在 `os.tmpdir()` 下由基准脚本自行创建并删除。

## 1. 结论摘要

- 复现了基线：`findConclusions()` 的无匹配查询随 canonical `knowledge` 行数近似线性增长
  （1k / 10k / 100k 行 P50 墙钟 **2.71 / 27.98 / 282.38 ms**，CPU 中位数
  2.74 / 28.02 / 282.37 ms）。完整 `evolution_propose` 同规模 P50 为
  **10.29 / 43.17 / 297.86 ms**。
- 找到的两个候选都**不满足约束或性能门槛**，已撤回：
  1. 把 `instr()` 换成等价外观的 `GLOB` / `LIKE`：100k 未命中查询只快约 **38%**
     （274.16 → 170.18 / 170.42 ms），未达到 ≥50% 的门槛；且在畸形记录上与 `instr()` 不
     逐字节等价（内嵌 NUL 的行会被跳过，把“拒绝损坏记录”变成“完整的空答案”）。
  2. 部分索引 `ON knowledge(revision) WHERE instr(body, '"issueType":"experiment-conclusion"') > 0`：
     查询收益很大，但属于 schema 变更；历史库没有该索引时没有任何收益，懒建/启动补建在
     100k 库上首次耗时约 **269 ms**（是打开耗时中位数 1.79 ms 的约 150 倍 / +15,057%）
     且是 DDL/write-lock 风险；违反“不改 schema、不强制迁移、不启动全库重建”的约束。
- 因此没有可安全采用的等价改写，按任务约定以 NO CHANGE 结案。A/B 对照两侧实际为同一份
  代码（A/A），结果作为“无稳定退化”与基线复现数据保留，不主张任何性能收益。

## 2. 复跑方法与口径

基准脚本：

- [evolution-propose-conclusion-latency.mjs](../../scripts/benchmarks/evolution-propose-conclusion-latency.mjs)
  - `run`：A = `git archive e021cc4...` 解出的基线副本，B = 当前工作树 `lib/`；每个
    `(round, side, workload)` 一个**独立 Node 子进程**（`--max-old-space-size=4096`），
    每侧预热 **3** 次、采样 **9** 次；**7** 轮，顺序交替 `A,B` / `B,A`。
    夹具由基线实现构建（每次读到的都是既有数据库），A/B 共享同一份只读夹具字节，
    每轮断言两侧完整返回值指纹、`stats()` 与数据库大小完全相等。
  - `differential`：基线 vs 候选完整返回值/错误深比较（schema 1/2、畸形记录、窗口边界、
    propose 门禁、确定性写入）。
  - `fixture` / `worker` 是内部子命令。
- [evolution-propose-conclusion-candidates.mjs](../../scripts/benchmarks/evolution-propose-conclusion-candidates.mjs)
  - SQL 改写候选（GLOB / LIKE / 单 `instr` 下界）、语义反例、部分索引的创建/查询/写入/
    存储/历史库兼容与懒建成本。
- [evolution-propose-conclusion-latency-1k-10k.samples.jsonl](evolution-propose-conclusion-latency-1k-10k.samples.jsonl)
  （原始逐样本，1,000 + 10,000 行，4,032 行）
- [evolution-propose-conclusion-latency-100k.samples.jsonl](evolution-propose-conclusion-latency-100k.samples.jsonl)
  （原始逐样本，100,000 行，2,016 行）
- 汇总/差分/候选 JSON：`evolution-propose-conclusion-latency-1k-10k.json`、
  `evolution-propose-conclusion-latency-100k.json`、`evolution-propose-conclusion-differential.json`、
  `evolution-propose-conclusion-candidates.json`（由脚本同目录产出；仓库 `.gitignore` 忽略
  `docs/performance/*.json`，本机留存，逐样本原始数据已同时写入上面的 JSONL）

合成夹具完全按 SPEC：`recordFailure({ id, type:'tool/error', code:'ENOENT', target:'tool:noise_<i>' })`，
固定 seed 1，`knowledge` 恰好为 1,000 / 10,000 / 100,000 行；查询 target `tool:read`、
`strategyFingerprint: 'aaaaaaaaaaaaaaaa'`、applicability
`{ dsh: '0.3.0-rc.1', cordis: '1.0.0', evolution: '1.0.0' }`、默认窗口 500。工作负载：

| 工作负载 | 夹具 | 预期 / 说明 |
| --- | --- | --- |
| `query-miss` | N 行 noise | 未命中，全表扫 body |
| `query-recent-hit` | N-1 noise + 最新 1 条 no-benefit 结论 | 命中但不足 window，仍扫到表尾 |
| `query-deep-hit` | 最旧 1 条 no-benefit 结论 + N-1 noise | 历史深处命中 |
| `query-different-strategy` | 最新 1 条同 target 不同指纹结论 + N-1 noise | 同目标不同策略 |
| `query-full-window` | N-500 noise + 500 条匹配结论 | `considered=500`、`scoped=500`、`truncated=false` |
| `query-over-window` | N-600 noise + 600 条匹配结论 | `considered=500`、`scoped=600`、`truncated=true` |
| `discover` | 同 noise | 对照：`discover({window:500})` |
| `recall` | 同 noise | 对照：`recall({problem:'read'})` |
| `startup` | 同 noise | `openSharedExperience()` + `stats()` + `close()` |
| `propose-miss` | 同 noise | 完整 `EvolutionOrchestrator.propose()`，返回 proposed |
| `propose-recent-hit` / `propose-deep-hit` | 对应结论指纹为 propose 策略指纹 | 必须返回 `strategy-already-proven-ineffective` |
| `propose-different-strategy` | 同 target 其他策略 | 必须仍允许 proposed |
| `propose-full-window` / `propose-over-window` | 500 / 600 条匹配结论 | 同上并触发精确计数路径 |
| `write` | 每次独立临时库，预置 200 行 | 每次计时样本写 100 条新 `recordFailure` |

完整 `propose` 使用隔离临时 promotion 根与合成经验库，最小 `ctx` 驱动真实
`EvolutionOrchestrator.propose()`；不含随机/时间字段归一化后逐轮对比两侧完整返回值。
主指标为调用本身的墙钟与 `process.cpuUsage()`，另记每进程峰值 RSS（`maxRSS`）、
SQLite 主库字节与 `stats()`。

环境：Node `v26.15.0`、`darwin-arm64`、apfs、热页缓存；`run` 期间没有并行基准/验收。

## 3. 基线复现与 A/B（A/A）数据

原始逐轮逐样本数据见两个 latency JSON；下表为 7 轮 × 每侧 9 样本的汇总（墙钟 P50 / P95，
CPU 中位数，峰值 RSS）。A = 基线 `e021cc4`，B = 当前工作树（与 A 源码相同）。

### 3.1 100,000 行（主规模）

| 工作负载 | A P50 ms | B P50 ms | P50 变化 | A P95 ms | B P95 ms | P95 变化 | A/B RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `query-miss` | 282.377 | 282.186 | −0.07% | 284.794 | 284.504 | −0.10% | 52.0 / 52.0 |
| `query-recent-hit` | 282.960 | 282.708 | −0.09% | 284.078 | 283.801 | −0.10% | 52.2 / 52.2 |
| `query-deep-hit` | 282.518 | 282.514 | 0.00% | 285.031 | 283.517 | −0.53% | 52.2 / 52.1 |
| `query-different-strategy` | 282.217 | 282.291 | +0.03% | 282.913 | 283.447 | +0.19% | 52.0 / 51.9 |
| `query-full-window` | 274.684 | 274.273 | −0.15% | 276.811 | 276.136 | −0.24% | 72.5 / 72.4 |
| `query-over-window` | 274.795 | 274.974 | +0.06% | 276.373 | 275.877 | −0.18% | 72.5 / 72.4 |
| `discover` | 3.339 | 3.332 | −0.22% | 3.703 | 3.721 | +0.48% | 75.8 / 75.8 |
| `recall` | 14.782 | 14.837 | +0.37% | 17.630 | 17.717 | +0.49% | 142.1 / 142.0 |
| `startup` | 1.943 | 1.948 | +0.22% | 2.124 | 2.120 | −0.16% | 50.6 / 50.6 |
| `propose-miss` | 297.856 | 297.887 | +0.01% | 300.614 | 301.014 | +0.13% | 148.3 / 148.5 |
| `propose-recent-hit` | 298.268 | 298.161 | −0.04% | 300.188 | 300.230 | +0.01% | 146.9 / 146.9 |
| `propose-deep-hit` | 298.254 | 298.588 | +0.11% | 301.153 | 302.203 | +0.35% | 148.2 / 147.9 |
| `propose-different-strategy` | 298.476 | 298.603 | +0.04% | 301.072 | 302.191 | +0.37% | 148.7 / 148.7 |
| `propose-full-window` | 296.177 | 296.458 | +0.09% | 299.016 | 298.945 | −0.02% | 155.1 / 155.0 |
| `propose-over-window` | 297.434 | 297.524 | +0.03% | 299.742 | 301.808 | +0.69% | 154.7 / 154.7 |
| `write`（100 条/样本） | 10.444 | 10.421 | −0.22% | 10.960 | 10.912 | −0.43% | 62.1 / 62.2 |

100k 夹具大小：100k 行库约 **220.3 MB**（`query` 夹具）到 **219.1 MB**
（`full/over-window`）；`full-window`/`over-window` 均为 `knowledge=100,000` 行
（500/600 条结论 + 99,500/99,400 条 noise）。

### 3.2 1,000 / 10,000 行趋势（A 侧 P50 ms）

| 工作负载 | 1k | 10k | 100k |
| --- | ---: | ---: | ---: |
| `query-miss` | 2.712 | 27.976 | 282.377 |
| `query-recent-hit` | 2.739 | 27.956 | 282.960 |
| `query-deep-hit` | 2.734 | 27.884 | 282.518 |
| `query-different-strategy` | 2.730 | 27.907 | 282.217 |
| `query-full-window` | 6.490 | 30.751 | 274.684 |
| `query-over-window` | 6.738 | 30.900 | 274.795 |
| `discover` | 2.874 | 2.909 | 3.339 |
| `recall` | 7.222 | 14.739 | 14.782 |
| `startup` | 0.564 | 0.682 | 1.943 |
| `propose-miss` | 10.286 | 43.173 | 297.856 |
| `propose-full-window` | 20.024 | 51.895 | 296.177 |
| `write`（100 条/样本） | 10.647 | 10.607 | 10.444 |

- `query-miss`/`recent-hit`/`deep-hit`/`different-strategy` 在 100k 都约 282 ms：查询计划是
  `SCAN knowledge USING INDEX knowledge_recent` 按 `revision DESC` 逐行读 `body` 并做
  `instr()`；命中不足 500 行时仍必须扫到表尾，未命中则扫完整表。
- `full/over-window` 在 100k 约 275 ms：窗口填满后还要执行一次相同谓词的
  `SELECT count(*)` 取得精确 `scoped`；1k 时多出的解析/排序/计数成本占比更高，因此
  1k/10k/100k 曲线不是线性同斜率。
- `propose` 比单独查询多约 `15 ms`（10k）/ `15 ms`（100k），来自 `recallExperience()`
  的有界 2000 行窗口与 `inspect()`；整个 propose 的时间主要由 `findConclusions()` 主导。
- A/B 两侧源码一致（A/A），100k 最大 |P50 变化| 0.37%、最大 |P95 变化| 0.69%，处于
  测量噪声内；没有可报告的代码收益。

### 3.3 正确性差分

`evolution-propose-conclusion-differential.json`：**55 / 55 项完全相等**，覆盖：

- schema 1（`user_version=1`）与 schema 2（`user_version=2`）同一逻辑数据的完整
  `findConclusions` 返回值深比较（`scanned/considered/scoped/truncated/matches/best/source`）；
- 未知版本、不同版本、同目标不同策略、归一化 target、历史负结论（adopted→no-benefit→
  neutral 覆盖后仍按 `effectiveConclusionDecision` 还原）、`window` 取 1/2/500/0/负数/
  非数字/5000 截断、`discover`、`recall`、非法 target/fingerprint 错误；
- 畸形记录：无效 JSON（两侧都 `E_EXPERIENCE_CORRUPT_RECORD`）、非 cordis 策略、转义 marker、
  乱序 marker、内嵌 NUL、BLOB body；`find`/`discover` 两侧结果或错误完全一致；
- 完整 `propose` 门禁：同版本同策略必须返回 `strategy-already-proven-ineffective`，
  不同策略仍 `ok: true`；schema 1/2 一致；
- 确定性写入（fake clock）后的事件账本与 canonical `knowledge` 行逐字节相等；
- 读取前后 `sqlite_master`、`user_version` 与行数不变（读路径不写 schema/数据）。

定向回归（实跑）：

```text
node --max-old-space-size=4096 --test \
  test/shared-experience-conclusion.test.mjs \
  test/experience-evolution-lifecycle.test.mjs \
  test/autonomous-continuity.test.mjs \
  test/shared-experience-schema-v2.test.mjs
=> tests 115, pass 115, fail 0, skipped 0
```

## 4. 候选分析与反证

原始数据见 `evolution-propose-conclusion-candidates.json`（同一连接、交替顺序、5 轮 × 3 样本）。

### 4.1 SQL 谓词改写：GLOB / LIKE

100k 未命中查询中位数（含一次 `BEGIN`/`COMMIT` 与 `count(*)`）：

| 变体 | ms | 相对 `instr` | 查询计划 |
| --- | ---: | ---: | --- |
| `instr` 3 谓词（现状） | 274.16 | — | `SCAN knowledge USING INDEX knowledge_recent` |
| `instr` 常量字面量 + 2 参数 | 272.78 | −0.50% | 同上 |
| `GLOB` 3 谓词 | 170.18 | **−37.93%** | 同上 |
| `LIKE`（`case_sensitive_like=ON` + `ESCAPE`） | 170.42 | **−37.84%** | 同上 |
| 单 `instr` 谓词（不可等价，仅作下界） | 277.03 | +1.05% | 同上 |
| 单 `GLOB` 谓词（不可等价，仅作下界） | 164.27 | −40.08% | 同上 |

- 即使只保留一个谓词、甚至改用 GLOB 的单个下界，也最多约 −40%，**达不到 ≥50% 门槛**；
  因为成本在逐行读取并扫描完整 `body`，不是多谓词数量。
- **语义不等价反例**（脚本在 `:memory:` 与真实 store 上验证）：
  - 在合法结论 JSON 前加一个原始 NUL（`\u0000`）的畸形行：`instr(body, marker)` 返回 1，
    `GLOB` 与大小写敏感 `LIKE` 均返回 0；生产 `findConclusions` 对前者按损坏记录抛出
    `E_EXPERIENCE_CORRUPT_RECORD`，而 GLOB/LIKE 会静默跳过并给出“完整的空答案”
    （`matches: []`），违反“未知/损坏持久状态不得静默当作不存在”的不变量。
  - 默认 SQLite `LIKE` 对 ASCII 大小写不敏感：把 marker 写成大写的畸形行会被默认 `LIKE`
    选中（匹配数 1），`instr` 选中 0；即使打开 `case_sensitive_like`，NUL 反例仍存在。
- 结论：**撤回**；性能门槛与逐字节等价性都不满足。

### 4.2 部分索引候选

索引 SQL：`CREATE INDEX knowledge_conclusions_recent ON knowledge(revision)
WHERE instr(body, '"issueType":"experiment-conclusion"') > 0`
（查询需把固定 marker 写成 SQL 常量字面量、不能用绑定参数，现有参数化查询计划不会使用该索引）。

实测（100k 基线构建库，原本无索引）：

| 项 | 数据 |
| --- | --- |
| 未命中查询（无索引，即使 predicate 用字面量） | 272.78 ms（计划仍为 `knowledge_recent` 全扫） |
| 建索引耗时（100k 行、0 条结论） | **269.01 ms** |
| 建索引后文件/`dbstat` 增量 | +4096 B（空索引）；10k 库 600 条结论时索引 **12,288 B** |
| 建索引后未命中查询 | **0.029 ms**（计划改用 `knowledge_conclusions_recent`） |
| 10k 库 600 条结论：索引前 / 后 | 26.74 ms → **1.73 ms**（`considered=500, scoped=600, truncated=true` 不变） |
| 1000 次 `recordFailure` + 300 次 `recordConclusion` 写入 | 无索引 140.49 ms / 有索引 143.95 ms（**+2.46%** 墙钟；结论单次中位 +3.85%） |
| 新库写入后主文件大小 | 无索引 3,502,080 B / 有索引 3,362,816 B（page 布局差异，索引自身 dbstat 增量见上） |
| 基线代码打开带索引库 | 可打开、读、写；`user_version=2` 不变（旧代码不检查 knowledge 上的额外索引） |
| 100k 库普通打开（中位数） | **1.79 ms**；首次补建索引 **269.76 ms**（约 **+15,057%**） |

为什么仍然撤回：

1. **修改 schema**：向 `knowledge` 新增索引对象（`sqlite_master` index 数 2 → 3），任务明确
   要求不改 schema 1/2 与既有数据库兼容；既有 schema 形状/迁移记录都建立在“不新增对象”上。
2. **历史库没有收益**：真实长期积累的库在升级时并没有该索引；不建索引时查询仍约 273 ms，
   与基线无差别。只有“新建库时建”或“迁移时补建”能帮到新库，帮不到本来最需要优化的历史库。
3. **懒建/启动补建不可接受**：在只读查询路径或 `openSharedExperience()` 懒建会改 schema，
   首次全表构建在 100k 库上约 269 ms（启动中位数的 150 倍），且 DDL 需要写锁、存在并发
   打开/写入阻塞与失败现场；这与“不强制迁移、不启动全库重建、无后台扫描”直接冲突。
4. 写成本虽仅约 +2.5%，但无法抵消上面三项硬约束；因此不进入候选实现。

### 4.3 其余方向

- 预编译/缓存读语句句柄、复用 `count(*)`、合并事务：绝对开销远小于 100k 的主体（约 282 ms
  中约 270 ms 是逐行 `body` 扫描），无法达到 ≥50% 或 propose −100 ms 门槛。
- 缩小窗口、只读最新 N 行、跳过旧结论、跨调用缓存结果：违反硬约束，且现有回归测试
  （如 `still found after unrelated knowledge exceeds the global scan window`）钉住了必须在
  旧历史中继续找到已证无效结论。
- 启动重建内存索引/后台扫描/新表：同样违反“不改 schema、不启动全库重建、无后台扫描”。

## 5. 收益边界与剩余风险

- 本轮没有修改生产代码，因此没有新增收益，也没有新增行为/存储/并发风险；既有路径仍是
  O(canonical knowledge) 的显式读取成本：`findConclusions()` 在每次带策略的 `propose`
  按 `revision DESC` 扫描 `knowledge.body`（无结论索引），100k 行约 282 ms；完整
  `propose` 约 298 ms。这是长期经验规模在现有 schema 下的固有成本。
- 若未来允许 schema 变更/显式离线迁移，部分索引是唯一被数据证明可达标的等价方向；但必须
  单独解决历史库回填、启动延迟、并发 DDL 与 schema 版本/兼容声明，不在本轮范围内。
- 本机测量只覆盖 Node 26 / darwin-arm64 / 热页缓存 / 合成均匀分布（每个 noise 事件一个
  独立 target）；未测冷盘、低内存设备、并发写者、真实用户数据分布或 >100k 行。RSS 是
  整进程高水位，不主张内存下降。

## 6. 复现命令

```sh
# 基线复现 + A/B（A=HEAD 基线副本，B=当前工作树；7 轮 × 每侧 3 预热 + 9 样本）
NODE_OPTIONS=--max-old-space-size=4096 node scripts/benchmarks/evolution-propose-conclusion-latency.mjs run \
  --scales 1000,10000 --rounds 7 --warmup 3 --samples 9 \
  --out docs/performance/evolution-propose-conclusion-latency-1k-10k.json
NODE_OPTIONS=--max-old-space-size=4096 node scripts/benchmarks/evolution-propose-conclusion-latency.mjs run \
  --scales 100000 --rounds 7 --warmup 3 --samples 9 \
  --out docs/performance/evolution-propose-conclusion-latency-100k.json

# 完整差分（schema 1/2、畸形记录、窗口边界、propose 门禁、写入等价）
NODE_OPTIONS=--max-old-space-size=4096 node scripts/benchmarks/evolution-propose-conclusion-latency.mjs differential \
  --out docs/performance/evolution-propose-conclusion-differential.json

# 候选分析/反证（GLOB/LIKE、部分索引成本与兼容性）
NODE_OPTIONS=--max-old-space-size=4096 node scripts/benchmarks/evolution-propose-conclusion-candidates.mjs \
  --out docs/performance/evolution-propose-conclusion-candidates.json

# 定向回归
NODE_OPTIONS=--max-old-space-size=4096 node --test \
  test/shared-experience-conclusion.test.mjs test/experience-evolution-lifecycle.test.mjs \
  test/autonomous-continuity.test.mjs test/shared-experience-schema-v2.test.mjs
```

基准脚本只清理自己创建的临时根（`--base-tree` 与夹具路径由调用方拥有时从不删除），
不访问正式 `DSH_HOME`、正式经验库或 `event-bridge.key`。
