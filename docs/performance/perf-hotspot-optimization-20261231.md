# 性能热点优化实测（F1–F4，2026-12-31）

- 设计契约：`docs/spec/perf-hotspot-optimization-20261231.md`
- 基线 commit：`91f044973d09965ffdec5f1af9711c928f13428a`（`origin/main`，版本 `0.6.0`）
- 候选代码 commit：`9dc5145ab505af71573166ec3a80c8d0cf88214c`（仅包含 `lib/` 四处实现与 `scripts/benchmarks/perf-hotspot-optimization-20261231.mjs`；测试提交 `347a7a1` 为其父提交中的既有测试基线）
- 本文档与 `docs/performance/perf-hotspot-optimization-20261231.samples.jsonl` 是候选代码提交之上的非分发文档提交（M2）；M2 不修改 `lib/`、测试或 `package.json#files`，因此实测数字对应的生产代码就是上述候选 SHA。
- 所有数字均来自 2026-12-31 在本机执行的本次运行；未引用历史验收数字或 Lead 预研数字作为结果（预研数字只在 §9 单独对照）。

## 1. 结论摘要（3 轮 × 每侧 5 样本，CPU 主指标）

| 负载 | 基线 CPU 中位数 ms | 候选 CPU 中位数 ms | CPU 倍数（基线/候选） | 基线 wall ms | 候选 wall ms | wall 倍数 | A/A CPU 比值 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pendingRestart` | 449.950 | 5.161 | **87.18×** | 444.835 | 2.134 | **208.48×** | 1.005 |
| `archiveRetention` | 34.771 | 11.517 | **3.02×** | 27.308 | 6.319 | **4.32×** | 1.000 |
| `archiveRetentionBelowCap` | 8.350 | 2.390 | **3.49×** | 5.893 | 0.894 | **6.60×** | 0.987 |
| `diagnoseArchiveHeaders` | 25.275 | 19.208 | **1.32×** | 23.021 | 14.014 | **1.64×** | 1.000 |
| `capabilityUsageSources` | 171.745 | 119.843 | **1.43×** | 91.484 | 64.353 | **1.42×** | 0.963 |

- 倍数公式：`baseline 全体样本中位数 / candidate 全体样本中位数`；每侧 15 个样本（3 轮 × 5 样本）取自 `process.cpuUsage()`（user+system）与墙钟 `performance.now()`。
- 各负载 3 轮交替执行，每轮每侧独立子进程（参数含 `--max-old-space-size=4096 --expose-gc`），轮内顺序交替 baseline→candidate / candidate→baseline。
- 5 个负载全部 150 个原始样本（含两侧与三轮）的确定性指纹在各自负载内完全一致（每负载 1 个唯一指纹），A/B 与 A/A 运行退出码均为 0。
- `pendingRestart` 单点 CPU 达到 87.18×，接近但未达到 100×；wall 倍数 208.48× 因候选绝对耗时仅约 2 ms 而放大，不作为通用倍数主张。其余三个热点为 1.32×–3.49× CPU；不要把任一单点倍数外推为整条工作流或 100×。

## 2. 运行环境（实际采集）

- Node：`v26.13.1`
- 平台/架构：`linux` / `x64`，内核 `7.3.11-1-omarchy`
- CPU：`12th Gen Intel(R) Core(TM) i5-12450H`，12 个逻辑 CPU
- 总内存：`16463888384` bytes（约 15.3 GiB）
- 机器：单机运行，临时夹具位于系统 `mkdtemp` 临时目录，未访问正式 `DSH_HOME`、用户数据、密钥或旧迁移目录。

## 3. 夹具规模（全部为合成数据）

`build` 命令把夹具写入调用方提供的空临时目录并写 `fixture-manifest.json`：

1. `pendingRestart`
   - 4000 条记录（`record-0000`…`record-3999`，均批准 `acp`、`web` 两个 profile）。
   - 每个 profile 4020 条激活行：4000 条 active、10 条重复 active、3 条 operator-disabled（1 条对应两个 profile 都已被 `disableEntries` 撤销的记录 `record-0002`，2 条为无记录 id）、7 条畸形/边界行（`null`、字符串、数字、空对象、空 id、数字 id、大小写不匹配的 reason）。
   - `disableEntries` 2 条（`record-0002` 分别在 `acp` 与 `web` 撤销），`disableStatus: 'ok'`；`acp` 的 `observedIndexUpdatedAt` 等于索引时间，`web` 为陈旧时间以产生一个 `index-stale` 详情。
   - 该夹具保持“无 restorable eligibility 的稳态最坏路径”：旧实现每个 eligible 记录都会扫完整个激活行列表；新实现按 profile 一次构建 operator-disabled id `Set`。

2. `archiveRetention`
   - 1000 个 `exp-retention-0000.md`…`exp-retention-0999.md`，`memoryMaxEntries` 显式设为 `1000`。
   - 保护样本 4 类：`exp-retention-0000`（`revert-failed` retryable 记录）、`exp-retention-0001`（live `promotion/journal.json` 的 `experimentId`）、`exp-retention-0002`（存在 `.failure.json` sidecar）、`exp-retention-0003`（live record 的 `archivePath`）。
   - 每个样本在计时区域外从夹具硬链接重建临时目录并构造真实 `EvolutionOrchestrator`，然后计时调用一次生产 `archive(freshRecord, 'trial-failed')`；`freshRecord` 每次 sample 唯一 id，指纹中把它规范化为 `exp-bench-fresh`，避免 id 差异破坏跨侧指纹一致性。
   - 调用前 1000 个归档，写入新归档后 1001 个，`excess = 1`；按 mtime 升序跳过受保护项，删除最旧的未受保护归档，最终保留 1000 个 `.md` 与 1 个受保护 sidecar。

3. `archiveRetentionBelowCap`
   - 200 个 `exp-below-0000.md`…`exp-below-0199.md`，`memoryMaxEntries = 1000`；写入 fresh 后 201 ≤ 1000，验证早返回分支（旧实现仍会对 201 个归档执行 access/stat）。

4. `diagnoseArchiveHeaders`
   - 隔离 home 下的 `storages/evolution/archive/experiments` 目录共 406 个 `.md`：400 个首行 `# Evolution experiment bench` 的 256 KiB 文件、4 个 256 KiB 无头部 malformed 文件、2 个空文件；完整文件总字节 `105906176` bytes（约 101 MiB）。
   - 调用生产 `collectDiagnostics({ dshHome, home: true, probe: { skipComposition: true } })`，指纹取其中的 `state.archives` 检查对象并把夹具根路径规范化为 `<FIXTURE>`；`generatedAt` 等非该检查字段未纳入。整体耗时包含其它诊断检查的固定开销（见 §8）。

5. `capabilityUsageSources`
   - 200 条发布记录（`CAPABILITY_USAGE_LIMITS.maxRecords`），198 条注册工具（其中 1 条发布记录的 `sourceSha256` 被改为不匹配以覆盖 digest 不匹配边界）、1 条无工具 context-policy 源码、1 条缺失源码文件；每个正常源码约 70 KiB（目标 `71680` bytes，写入总计 `14264320` bytes），源码均在 `maxSourceBytes = 1 MiB` 与摘要块 `1 MiB` 以内，因此本负载不跨摘要块边界（多块/跨块字节正确性由 `test/promoted-sharing.test.mjs` 的 opt-in 用例覆盖）。
   - sessions 目录存在但为空；`now` 固定为 `2026-03-01T00:00:00.000Z`；指纹覆盖生产 `summarizeCapabilityUsage` 返回的 projection 与 `metadata.records`，并把夹具根路径规范化为 `<FIXTURE>`。

## 4. 复现命令

在仓库根执行（基线树与候选树通过 `git archive` 解出，共享当前已安装的 `node_modules`，不重新 `npm ci`）：

```sh
CAND=9dc5145ab505af71573166ec3a80c8d0cf88214c

BASE=$(mktemp -d)
git archive 91f044973d09965ffdec5f1af9711c928f13428a | tar -x -C "$BASE"
ln -s "$PWD/node_modules" "$BASE/node_modules"

CAND_TREE=$(mktemp -d)
git archive "$CAND" | tar -x -C "$CAND_TREE"
ln -s "$PWD/node_modules" "$CAND_TREE/node_modules"

FIXTURE=$(mktemp -d)/fixture
node scripts/benchmarks/perf-hotspot-optimization-20261231.mjs build --fixture "$FIXTURE"

# A/B（3 轮交替，每侧 5 样本，warmup 2）
NODE_OPTIONS=--max-old-space-size=4096 node --expose-gc \
  scripts/benchmarks/perf-hotspot-optimization-20261231.mjs run \
  --baseline "$BASE" --candidate "$CAND_TREE" --fixture "$FIXTURE" \
  --rounds 3 --samples 5 --warmup 2 \
  --workloads pendingRestart,archiveRetention,archiveRetentionBelowCap,diagnoseArchiveHeaders,capabilityUsageSources \
  --out docs/performance/perf-hotspot-optimization-20261231.json \
  --samples-out docs/performance/perf-hotspot-optimization-20261231.samples.jsonl

# A/A 噪声对照（同一 BASE 树双跑；与 A/B 同参数、同夹具）
NODE_OPTIONS=--max-old-space-size=4096 node --expose-gc \
  scripts/benchmarks/perf-hotspot-optimization-20261231.mjs run \
  --baseline "$BASE" --candidate "$BASE" --fixture "$FIXTURE" \
  --rounds 3 --samples 5 --warmup 2 \
  --workloads pendingRestart,archiveRetention,archiveRetentionBelowCap,diagnoseArchiveHeaders,capabilityUsageSources \
  --out docs/performance/perf-hotspot-optimization-20261231-aa.json
```

- 原始 JSON：`docs/performance/perf-hotspot-optimization-20261231.json` 与 `docs/performance/perf-hotspot-optimization-20261231-aa.json`（按仓库 `.gitignore` 规则被忽略，不进入提交；内容为本次运行原始输出）。
- 可审计逐样本 JSONL：`docs/performance/perf-hotspot-optimization-20261231.samples.jsonl`（150 行，含 `round`、`side`、`workload`、`sample`、`cpuUserMs`、`cpuSystemMs`、`cpuMs`、`wallMs`、`heapDeltaBytes`、`heapUsedBytes`、`rssBytes`、`fingerprint`）。
- 每个 `(round × side)` 为独立子进程；`prepare()`（夹具复制/临时目录重置/构造对象）在计时区域外执行，计时只覆盖生产入口调用与返回值的整理。

## 5. 每负载实测结果（A/B）

每轮每侧 5 个样本的中位数，以及轮内配对差 `candidate - baseline`；全体中位数为每侧 15 个样本的合并中位数。单位均为 ms。

### 5.1 `pendingRestart`

- 指纹：`d963a154348a9028ca529b3ad00846f22e0ca261b177d80fe88b3ecb581e3f83`（两侧三轮 30 个样本全部一致）。
- 负载实际调用生产 `pendingRestartDetails` 与 `pendingRestartProfiles` 各一次。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 配对差 CPU | 基线 wall | 候选 wall | 配对差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 433.682 | 5.161 | -428.521 | 428.909 | 1.986 | -426.923 |
| 1 | candidate→baseline | 471.279 | 4.953 | -466.326 | 468.593 | 2.055 | -466.538 |
| 2 | baseline→candidate | 431.864 | 5.328 | -426.536 | 429.233 | 2.381 | -426.852 |
| 全体中位数 | — | 449.950 | 5.161 | -444.789 | 444.835 | 2.134 | -442.701 |

- 倍数：CPU `449.950 / 5.161 = 87.18×`；wall `444.835 / 2.134 = 208.48×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `3704232` / `2142264`，`heapUsedBytes` = `14615744` / `13064008`，`rssBytes` = `81260544` / `79294464`。

### 5.2 `archiveRetention`（1000 归档，`maxEntries=1000`，含 4 类保护样本）

- 指纹：`7c14b0a59d0f4e809417c8938d4d13e5bef04950f0205a9ed6ee86ae65b49605`（30 个样本全部一致）。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 配对差 CPU | 基线 wall | 候选 wall | 配对差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 34.722 | 11.479 | -23.243 | 26.992 | 6.255 | -20.738 |
| 1 | candidate→baseline | 35.037 | 11.589 | -23.448 | 27.133 | 6.330 | -20.803 |
| 2 | baseline→candidate | 34.771 | 11.616 | -23.155 | 27.829 | 6.329 | -21.500 |
| 全体中位数 | — | 34.771 | 11.517 | -23.254 | 27.308 | 6.319 | -20.989 |

- 倍数：CPU `34.771 / 11.517 = 3.02×`；wall `27.308 / 6.319 = 4.32×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `2618256` / `4771344`，`heapUsedBytes` = `12961928` / `15072824`，`rssBytes` = `95457280` / `92422144`。此处堆增量受对象存活/GC 相位影响，未主张内存收益。

### 5.3 `archiveRetentionBelowCap`（200 归档，`maxEntries=1000`）

- 指纹：`2fd2e5f7a0b98a16489bd47060e8688b311516892c783fbd0eccb3dabab645ea`（30 个样本全部一致）。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 配对差 CPU | 基线 wall | 候选 wall | 配对差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 8.249 | 2.401 | -5.848 | 5.831 | 0.894 | -4.937 |
| 1 | candidate→baseline | 8.252 | 2.390 | -5.862 | 5.750 | 0.943 | -4.807 |
| 2 | baseline→candidate | 9.626 | 2.380 | -7.246 | 6.403 | 0.861 | -5.542 |
| 全体中位数 | — | 8.350 | 2.390 | -5.960 | 5.893 | 0.894 | -4.999 |

- 倍数：CPU `8.350 / 2.390 = 3.49×`；wall `5.893 / 0.894 = 6.60×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `1843592` / `314096`，`heapUsedBytes` = `12267448` / `10720976`，`rssBytes` = `99520512` / `92815360`。

### 5.4 `diagnoseArchiveHeaders`（406 个 `.md`，完整文件总计 105,906,176 bytes）

- 指纹：`490f4ef31641eebe1e079464ab8929c7d3cddd92ca3ac55e914b05a6b064764f`（30 个样本全部一致）。
- 负载实际调用生产 `collectDiagnostics`，指标包含其他诊断检查的固定开销，不是仅 `state.archives` 单独计时。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 配对差 CPU | 基线 wall | 候选 wall | 配对差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 25.205 | 19.097 | -6.108 | 23.021 | 14.413 | -8.608 |
| 1 | candidate→baseline | 25.067 | 19.208 | -5.859 | 22.881 | 13.824 | -9.057 |
| 2 | baseline→candidate | 25.658 | 19.256 | -6.402 | 23.482 | 14.617 | -8.865 |
| 全体中位数 | — | 25.275 | 19.208 | -6.067 | 23.021 | 14.014 | -9.007 |

- 倍数：CPU `25.275 / 19.208 = 1.32×`；wall `23.021 / 14.014 = 1.64×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `7338960` / `4729824`，`heapUsedBytes` = `23304336` / `20731584`，`rssBytes` = `143339520` / `129011712`。`state.archives` 相关差值体现为整体耗时下降约 6.1 ms CPU / 9.0 ms wall；固定开销约占候选总耗时的较大部分，因此总入口倍数低于仅头部读取部分的理论倍数。

### 5.5 `capabilityUsageSources`（200 条记录，约 14.26 MiB 源码）

- 指纹：`591662dea2d124fd7753d35d41d028013afddc3dbbfeef7050d6fc3e1ab98146`（30 个样本全部一致）。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 配对差 CPU | 基线 wall | 候选 wall | 配对差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 157.902 | 122.544 | -35.358 | 82.923 | 67.266 | -15.658 |
| 1 | candidate→baseline | 171.745 | 117.355 | -54.390 | 91.484 | 63.862 | -27.623 |
| 2 | baseline→candidate | 198.039 | 121.617 | -76.422 | 104.583 | 64.526 | -40.057 |
| 全体中位数 | — | 171.745 | 119.843 | -51.902 | 91.484 | 64.353 | -27.131 |

- 倍数：CPU `171.745 / 119.843 = 1.43×`；wall `91.484 / 64.353 = 1.42×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `3186712` / `2073416`，`heapUsedBytes` = `18335992` / `17179712`，`rssBytes` = `148652032` / `125259776`。
- 本轮实现同时消除了 `readSourceBounded` 二次打开，并让 opt-in 源码收集从已知常规文件大小直接读入一个缓冲，避免每次摘要再分配/复制共享块缓冲；单元测试计数断言每条记录源码只打开一次。

## 6. A/A 噪声对照

同参数、同夹具、基线代码与自身对比（`--baseline BASE --candidate BASE`），退出码 0，指纹一致。

| 负载 | A/A 基线 CPU 中位数 | A/A “候选” CPU 中位数 | A/A CPU 比值 | 每轮配对差 CPU ms | A/A wall 比值 |
| --- | ---: | ---: | ---: | --- | ---: |
| `pendingRestart` | 431.658 | 429.683 | 1.005 | -5.371, +1.737, -2.214 | 1.003 |
| `archiveRetention` | 34.194 | 34.191 | 1.000 | +0.807, +0.098, -1.030 | 0.990 |
| `archiveRetentionBelowCap` | 8.362 | 8.469 | 0.987 | +0.133, +0.251, -0.140 | 0.974 |
| `diagnoseArchiveHeaders` | 26.263 | 26.269 | 1.000 | -0.722, +0.172, +0.718 | 0.997 |
| `capabilityUsageSources` | 157.044 | 163.071 | 0.963 | +23.001, -1.865, -5.776 | 0.927 |

- 噪声边界：除 `capabilityUsageSources` 单轮波动可达约 +23 ms / +14 ms wall 外，其余负载 A/A 配对差绝对值约在 0–5.4 ms 或相对约 3–4% 以内。
- 所有 A/B 改善都超出对应 A/A 的观测范围：`pendingRestart` 每轮约 -427 至 -466 ms；`archiveRetention` 约 -23 ms；`archiveRetentionBelowCap` 约 -5.8 至 -7.2 ms；`diagnoseArchiveHeaders` 约 -5.9 至 -6.4 ms；`capabilityUsageSources` 三轮均为负且 -35 至 -76 ms，虽该负载 A/A 噪声最大，但 A/B 的合并中位数比值 1.43× 仍明显高于 A/A 的 0.963× 与逐轮波动。
- `capabilityUsageSources` 的 A/A 噪声较大，单轮数字不宜单独解读；结论以其三轮同向下降、堆分配下降与单次打开测试为准。

## 7. 与 100× 目标的差距、根因与下一步建议

- 用户期望量级为 100×。本次四处是**局部成本消除**，不是整条工作流重写：
  - `pendingRestart` 实测 CPU 87.18×（wall 208.48×，但候选绝对耗时 ~2 ms），这是唯一接近 100× 的热点；剩余约 1.15× 差距来自测试/基准本身的双入口调用与固定对象遍历成本。
  - `archiveRetention` 3.02× CPU / 4.32× wall：旧实现每条归档串行 `access(sidecar)` + 全量 `stat`；新实现仅对未静态保护候选并行 `stat`、惰性检查 sidecar、早停于 `excess`。仍保留 O(候选数) 的 `stat` 与目录 `readdir`，这是超过上限时定位最早的未保护归档所必需的。
  - `archiveRetentionBelowCap` 3.49× CPU / 6.60× wall：早返回消除了全部清理探测，但 `archive()` 自身的 Markdown 写入、记忆记录与 readdir 仍在。
  - `diagnoseArchiveHeaders` 1.32× CPU / 1.64× wall：`state.archives` 的 `.md` 头部检查从整份读取改为 64 KiB 分块早停，但 `collectDiagnostics` 还有 Package/host/domain/event bridge/migration 等固定检查成本；该 fixture 下固定开销占比较大。后续若继续优化，可评估 `inspectArchiveIntegrity` 的流式化（本轮明确不做）以及只对 `.md` 的头部检查采用更小首块。
  - `capabilityUsageSources` 1.43× CPU / 1.42× wall：消除了每条发布记录对同一源码的第二次打开/读取，并避免摘要路径额外分配共享块；仍必须对每条源码做完整 SHA-256 校验与首次读取，这是 digest 绑定的安全语义。
- 整条工作流/doctor 仍存在大量无法由本轮消除的固定成本（逐记录摘要校验、宿主发现与诊断、归档完整性 `inspectArchiveIntegrity`、JSONL/事件桥扫描等），因此不宣称整条工作流达到 100×。
- 下一步建议（仅建议，未在本轮实现/测量）：`canonicalProblemKey` 单次调用缓存、`inspectArchiveIntegrity` 流式化、对 doctor 做 workload 级 profile 定位后再选点。

## 8. 边界与不主张项

- 合成夹具、单机、热页缓存与临时文件系统结果；绝对毫秒数不跨机器/不跨文件系统外推；以同机交替 A/B 与 A/A 噪声为判据。
- `pendingRestart` 基准在 `prepare` 之外重复调用 `pendingRestartDetails` 与 `pendingRestartProfiles` 两个生产导出，结果包含两者成本。
- `archiveRetention` 基准在计时区域外重建临时归档目录；计时包含一次 `archive()` 调用及调用后目录枚举整理指纹；`maxEntries=1000` 为显式配置，不假设默认值为 1000（`EvolutionMemory` 源码默认 200）。F4 的错误探测面按设计窄化：受静态保护的归档与达到 `excess` 后的后续候选不再被探测，因此这些未探测路径上的 I/O 错误不再中止本轮清理；常规与受保护/错误路径的行为与既有 S6 回归一致。F4 无跨调用缓存/索引。
- `diagnoseArchiveHeaders` 仅优化 `diagnoseArchives()` 对实验归档 `.md` 的头部检查（64 KiB 分块、流式 UTF-8 解码 `ignoreBOM: true`、首行匹配即停、无头文件读到 EOF）；不改变 dockyard JSONL 既有流式语义，不改变 `inspectArchiveIntegrity`，也不改变其他诊断项。整体入口时间包含其他检查的固定成本。
- `capabilityUsageSources` 只对 opt-in 的 `includeSource: true` 调用返回源码；默认 `readPromotedPlugin` 行为、返回字段与内存语义不变。`publishedToolMap` 将摘要与工具名绑定到同一份读取字节，文件在两次旧读取之间被替换的竞态语义因此收紧为一致快照；不改变 `sourceSha256` 与记录匹配规则。70 KiB 源码低于 `maxSourceBytes`/摘要块，本基准不覆盖跨块字节边界（由单元测试覆盖）。不主张分发体积下降；内存/堆数字仅作为辅助观测，受 GC/进程相位影响。
- `pendingRestart` 新实现每次调用从入参重新构建 `Set`，无跨调用缓存；`disableEntries`/`disableStatus`/details 顺序等边界由聚焦回归覆盖。
- 所有夹具与原始数据只含合成标识与临时目录相对/占位路径；文档、JSON 与 JSONL 不含正式 `DSH_HOME`、用户目录、凭据、会话正文或机器标识。

## 9. 预研数字与本次实测严格区分

- Lead 预研仅作为热点线索（未作为验收证据）：`pendingRestart` 4000/8000 record 约 196/503 ms、`capability-usage` 200×70 KiB 约 48→83 ms、1000 归档保留扫描约 18 ms。
- 本次实际测量（上述命令、夹具与机器）：`pendingRestart` 基线 449.950 ms CPU（同时调用两个导出）→ 候选 5.161 ms CPU；`archiveRetention` 基线 34.771 ms → 11.517 ms；`diagnoseArchiveHeaders` 基线 25.275 ms → 19.208 ms；`capabilityUsageSources` 基线 171.745 ms → 119.843 ms。两套数字来自不同夹具/调用方式/时间点，不互相替代，也不据此修改或夸大本次结果。
