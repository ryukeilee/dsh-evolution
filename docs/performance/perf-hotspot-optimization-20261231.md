# 性能热点优化实测（F1–F4，2026-12-31）

- 设计契约：`docs/spec/perf-hotspot-optimization-20261231.md`
- 基线 commit：`91f044973d09965ffdec5f1af9711c928f13428a`（`origin/main`，版本 `0.6.0`）
- 候选代码 commit：`6f6ce75e17c325a4c0dc76eaef3b962c16f8d5a4`（B1 修复后的最终候选；仅含 `lib/` 实现修复、测试 T2 之后的 `lib/` 修正与基准脚本注释，其父链已包含测试提交 T1/T2 与首版文档提交 `8d03109d5c4f656b39f96b413cbb16a23e2dec90`）
- 本文档更新与 `docs/performance/perf-hotspot-optimization-20261231.samples.jsonl`、`docs/performance/perf-hotspot-optimization-20261231-aa.samples.jsonl` 作为候选代码之上的非分发 M2 文档提交；M2 不修改 `lib/`、测试或 `package.json#files`，因此所有实测数字对应的生产代码就是上述候选代码 SHA。
- 所有数字均来自 2026-12-31 在本机执行的本次运行；未引用历史验收数字或 Lead 预研数字作为结果（预研数字只在 §9 单独对照）。

## 1. 结论摘要（3 轮 × 每侧 5 样本，CPU 主指标）

| 负载 | 基线 CPU 中位数 ms | 候选 CPU 中位数 ms | CPU 倍数（基线/候选） | 基线 wall ms | 候选 wall ms | wall 倍数 | A/A CPU 比值 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pendingRestart` | 428.202 | 4.824 | **88.76×** | 425.036 | 2.139 | **198.71×** | 1.007 |
| `archiveRetention` | 35.203 | 11.807 | **2.98×** | 27.036 | 6.707 | **4.03×** | 0.991 |
| `archiveRetentionBelowCap` | 8.499 | 2.398 | **3.54×** | 6.023 | 0.874 | **6.89×** | 1.000 |
| `diagnoseArchiveHeaders` | 26.719 | 22.450 | **1.19×** | 24.532 | 17.832 | **1.38×** | 0.992 |
| `capabilityUsageSources` | 214.327 | 135.069 | **1.59×** | 129.629 | 78.160 | **1.66×** | 1.055 |

- 倍数公式：`baseline 全体样本中位数 / candidate 全体样本中位数`；每侧 15 个样本（3 轮 × 5 样本）取自 `process.cpuUsage()`（user+system）与墙钟 `performance.now()`。
- 各负载 3 轮交替执行，每轮每侧独立子进程（参数含 `--max-old-space-size=4096 --expose-gc`），轮内顺序交替 baseline→candidate / candidate→baseline。
- 5 个负载全部 150 个 A/B 与 150 个 A/A 原始样本的确定性指纹在各自负载内完全一致（每负载 1 个唯一指纹），A/B 与 A/A 运行退出码均为 0；脚本在全部轮次结束汇总指纹后写入完整输出 JSON，若有不一致仍先写 JSON 再非零退出。
- `pendingRestart` 单点 CPU 达到 88.76×，接近但未达到 100×；wall 倍数 198.71× 因候选绝对耗时仅约 2 ms 而放大，不作为通用倍数主张。其余热点为 1.19×–3.54× CPU；不要把任一单点倍数外推为整条工作流或 100×。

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
CAND=6f6ce75e17c325a4c0dc76eaef3b962c16f8d5a4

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
  --out docs/performance/perf-hotspot-optimization-20261231-aa.json \
  --samples-out docs/performance/perf-hotspot-optimization-20261231-aa.samples.jsonl
```

- 原始 JSON：`docs/performance/perf-hotspot-optimization-20261231.json` 与 `docs/performance/perf-hotspot-optimization-20261231-aa.json`（按仓库 `.gitignore` 规则被忽略，不进入提交；内容为本次运行原始输出）。
- 可审计逐样本 JSONL：`docs/performance/perf-hotspot-optimization-20261231.samples.jsonl`（A/B，150 行）与 `docs/performance/perf-hotspot-optimization-20261231-aa.samples.jsonl`（A/A，150 行），均含 `round`、`side`、`workload`、`sample`、`cpuUserMs`、`cpuSystemMs`、`cpuMs`、`wallMs`、`heapDeltaBytes`、`heapUsedBytes`、`rssBytes`、`fingerprint`。
- 每个 `(round × side)` 为独立子进程；`prepare()`（夹具复制/临时目录重置/构造对象）在计时区域外执行，计时只覆盖生产入口调用与返回值的整理。

## 5. 每负载实测结果（A/B）

每轮每侧 5 个样本的中位数，以及**中位数差（`median(candidate) − median(baseline)`，非逐样本匹配差）**；全体中位数为每侧 15 个样本的合并中位数。单位均为 ms。

### 5.1 `pendingRestart`

- 指纹：`d963a154348a9028ca529b3ad00846f22e0ca261b177d80fe88b3ecb581e3f83`（A/B 两侧三轮 30 个样本全部一致；A/A 同样一致）。
- 负载调用生产 `pendingRestartDetails` 一次 + `pendingRestartProfiles` 一次（后者内部再调用一次 `pendingRestartDetails`，共两次 details 遍历）。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 中位数差 CPU | 基线 wall | 候选 wall | 中位数差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 430.222 | 4.824 | -425.398 | 426.977 | 2.306 | -424.672 |
| 1 | candidate→baseline | 426.074 | 4.603 | -421.471 | 423.077 | 2.039 | -421.038 |
| 2 | baseline→candidate | 428.202 | 5.129 | -423.073 | 424.525 | 2.139 | -422.386 |
| 全体中位数 | — | 428.202 | 4.824 | -423.378 | 425.036 | 2.139 | -422.897 |

- 倍数：CPU `428.202 / 4.824 = 88.76×`；wall `425.036 / 2.139 = 198.71×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `3704232` / `2141968`，`heapUsedBytes` = `14616040` / `13065008`，`rssBytes` = `80785408` / `79470592`。

### 5.2 `archiveRetention`（1000 归档，`maxEntries=1000`，含 4 类保护样本）

- 指纹：`7c14b0a59d0f4e809417c8938d4d13e5bef04950f0205a9ed6ee86ae65b49605`（A/B 30 个样本全部一致；A/A 同样一致）。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 中位数差 CPU | 基线 wall | 候选 wall | 中位数差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 36.292 | 11.742 | -24.550 | 27.036 | 6.604 | -20.432 |
| 1 | candidate→baseline | 34.186 | 11.667 | -22.519 | 26.878 | 6.707 | -20.171 |
| 2 | baseline→candidate | 35.203 | 12.718 | -22.485 | 27.719 | 6.823 | -20.895 |
| 全体中位数 | — | 35.203 | 11.807 | -23.396 | 27.036 | 6.707 | -20.329 |

- 倍数：CPU `35.203 / 11.807 = 2.98×`；wall `27.036 / 6.707 = 4.03×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `2640304` / `4771344`，`heapUsedBytes` = `12988328` / `15073928`，`rssBytes` = `95207424` / `93511680`。此处堆增量受对象存活/GC 相位影响，未主张内存收益。

### 5.3 `archiveRetentionBelowCap`（200 归档，`maxEntries=1000`）

- 指纹：`2fd2e5f7a0b98a16489bd47060e8688b311516892c783fbd0eccb3dabab645ea`（A/B 30 个样本全部一致；A/A 同样一致）。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 中位数差 CPU | 基线 wall | 候选 wall | 中位数差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 8.368 | 2.413 | -5.955 | 5.983 | 0.874 | -5.109 |
| 1 | candidate→baseline | 9.805 | 2.398 | -7.407 | 6.260 | 0.909 | -5.351 |
| 2 | baseline→candidate | 8.310 | 2.343 | -5.967 | 5.903 | 0.808 | -5.095 |
| 全体中位数 | — | 8.499 | 2.398 | -6.101 | 6.023 | 0.874 | -5.149 |

- 倍数：CPU `8.499 / 2.398 = 3.54×`；wall `6.023 / 0.874 = 6.89×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `1840432` / `314096`，`heapUsedBytes` = `12264672` / `10722080`，`rssBytes` = `100290560` / `93646848`。

### 5.4 `diagnoseArchiveHeaders`（406 个 `.md`，完整文件总计 105,906,176 bytes）

- 指纹：`490f4ef31641eebe1e079464ab8929c7d3cddd92ca3ac55e914b05a6b064764f`（A/B 30 个样本全部一致；A/A 同样一致）。
- 负载实际调用生产 `collectDiagnostics`，指标包含其他诊断检查的固定开销，不是仅 `state.archives` 单独计时。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 中位数差 CPU | 基线 wall | 候选 wall | 中位数差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 26.191 | 22.450 | -3.741 | 24.222 | 17.832 | -6.390 |
| 1 | candidate→baseline | 26.719 | 22.199 | -4.520 | 24.532 | 17.582 | -6.950 |
| 2 | baseline→candidate | 27.121 | 22.504 | -4.617 | 24.792 | 17.982 | -6.810 |
| 全体中位数 | — | 26.719 | 22.450 | -4.269 | 24.532 | 17.832 | -6.700 |

- 倍数：CPU `26.719 / 22.450 = 1.19×`；wall `24.532 / 17.832 = 1.38×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `7338960` / `4669920`，`heapUsedBytes` = `23304344` / `20675520`，`rssBytes` = `142868480` / `153608192`。`state.archives` 相关差值体现为整体耗时下降约 4.3 ms CPU / 6.7 ms wall；固定开销占候选总耗时较大部分，因此总入口倍数低于仅头部读取部分的理论倍数。

### 5.5 `capabilityUsageSources`（200 条记录，约 14.26 MiB 源码）

- 指纹：`591662dea2d124fd7753d35d41d028013afddc3dbbfeef7050d6fc3e1ab98146`（A/B 30 个样本全部一致；A/A 同样一致）。

| 轮次 | 顺序 | 基线 CPU | 候选 CPU | 中位数差 CPU | 基线 wall | 候选 wall | 中位数差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline→candidate | 183.990 | 126.060 | -57.930 | 102.090 | 73.592 | -28.499 |
| 1 | candidate→baseline | 221.031 | 127.698 | -93.333 | 129.629 | 67.126 | -62.503 |
| 2 | baseline→candidate | 205.593 | 150.812 | -54.781 | 153.830 | 101.881 | -51.949 |
| 全体中位数 | — | 214.327 | 135.069 | -79.258 | 129.629 | 78.160 | -51.469 |

- 倍数：CPU `214.327 / 135.069 = 1.59×`；wall `129.629 / 78.160 = 1.66×`。
- 辅助指标（全体中位数）：基线/候选 `heapDeltaBytes` = `3261728` / `2073104`，`heapUsedBytes` = `18370504` / `17166488`，`rssBytes` = `147636224` / `150847488`。
- 本轮实现同时消除了 `readSourceBounded` 二次打开，并让 opt-in 源码收集从已知常规文件大小直接读入一个缓冲，避免每次摘要再分配/复制共享块缓冲；单元测试计数断言每条记录源码只打开一次。

## 6. A/A 噪声对照

同参数、同夹具、基线代码与自身对比（`--baseline BASE --candidate BASE`），退出码 0，指纹一致；A/A 逐样本保存在 `docs/performance/perf-hotspot-optimization-20261231-aa.samples.jsonl`（150 行）。

| 负载 | A/A 基线 CPU 中位数 | A/A “候选” CPU 中位数 | A/A CPU 比值 | 每轮中位数差 CPU ms | A/A wall 比值 |
| --- | ---: | ---: | ---: | --- | ---: |
| `pendingRestart` | 431.824 | 428.782 | 1.007 | -2.095, -5.586, -1.980 | 1.007 |
| `archiveRetention` | 34.993 | 35.296 | 0.991 | -0.580, -0.454, +0.303 | 1.006 |
| `archiveRetentionBelowCap` | 8.410 | 8.412 | 1.000 | -0.003, +0.082, -0.060 | 0.995 |
| `diagnoseArchiveHeaders` | 26.332 | 26.557 | 0.992 | -0.926, +1.262, +0.831 | 0.981 |
| `capabilityUsageSources` | 189.590 | 179.789 | 1.055 | +21.037, +4.148, -11.234 | 0.991 |

- 噪声边界来自本次 A/A 运行：除 `capabilityUsageSources` 单轮中位数差可达 +21.0 ms CPU / +15.6 ms wall 外，其余负载 A/A 单轮中位数差绝对值 CPU ≤ 5.6 ms、wall ≤ 5.5 ms（或相对约 1–3%）。
- 所有 A/B 改善都超出对应 A/A 的观测范围：`pendingRestart` 每轮约 -421 至 -425 ms；`archiveRetention` 约 -22.5 至 -24.6 ms；`archiveRetentionBelowCap` 约 -5.96 至 -7.41 ms；`diagnoseArchiveHeaders` 约 -3.74 至 -4.62 ms；`capabilityUsageSources` 三轮均为负且 -54.8 至 -93.3 ms，虽该负载 A/A 噪声最大（单轮可达 +21 ms），A/B 的合并中位数比值 1.59× 仍明显高于 A/A 的 1.055×。
- `capabilityUsageSources` 的 A/A 噪声较大，单轮数字不宜单独解读；结论以其三轮同向下降、堆分配下降与单次打开测试为准。

## 7. 与 100× 目标的差距、根因与下一步建议

- 用户期望量级为 100×。本次四处是**局部成本消除**，不是整条工作流重写：
  - `pendingRestart` 实测 CPU 88.76×（wall 198.71×，但候选绝对耗时 ~2 ms），这是唯一接近 100× 的热点；剩余约 1.13× 差距来自基准中 `pendingRestartDetails` 与 `pendingRestartProfiles` 的双重遍历、固定对象遍历/分配与测量噪声。
  - `archiveRetention` 2.98× CPU / 4.03× wall：旧实现每条归档串行 `access(sidecar)` + 全量 `stat`；新实现仅对未静态保护候选并行 `stat`、惰性检查 sidecar、早停于 `excess`。仍保留 O(候选数) 的 `stat` 与目录 `readdir`，这是超过上限时定位最早的未保护归档所必需的。
  - `archiveRetentionBelowCap` 3.54× CPU / 6.89× wall：早返回消除了全部清理探测，但 `archive()` 自身的 Markdown 写入、记忆记录与 readdir 仍在。
  - `diagnoseArchiveHeaders` 1.19× CPU / 1.38× wall：`state.archives` 的 `.md` 头部检查从整份读取改为 64 KiB 分块早停，但 `collectDiagnostics` 还有 Package/host/domain/event bridge/migration 等固定检查成本；该 fixture 下固定开销占比较大。后续若继续优化，可评估 `inspectArchiveIntegrity` 的流式化（本轮明确不做）以及只对 `.md` 的头部检查采用更小首块。
  - `capabilityUsageSources` 1.59× CPU / 1.66× wall：消除了每条发布记录对同一源码的第二次打开/读取，并避免摘要路径额外分配共享块；仍必须对每条源码做完整 SHA-256 校验与首次读取，这是 digest 绑定的安全语义。
- 整条工作流/doctor 仍存在大量无法由本轮消除的固定成本（逐记录摘要校验、宿主发现与诊断、归档完整性 `inspectArchiveIntegrity`、JSONL/事件桥扫描等），因此不宣称整条工作流达到 100×。
- 下一步建议（仅建议，未在本轮实现/测量）：`canonicalProblemKey` 单次调用缓存、`inspectArchiveIntegrity` 流式化、对 doctor 做 workload 级 profile 定位后再选点。

## 8. 边界与不主张项

- 合成夹具、单机、热页缓存与临时文件系统结果；绝对毫秒数不跨机器/不跨文件系统外推；以同机交替 A/B 与 A/A 噪声为判据。
- `pendingRestart` 基准在 `prepare` 之外调用 `pendingRestartDetails` 一次 + `pendingRestartProfiles` 一次（后者内部再调用一次 `pendingRestartDetails`，共两次 details 遍历），结果包含两者成本。
- `archiveRetention` 基准在计时区域外重建临时归档目录；计时包含一次 `archive()` 调用及调用后目录枚举整理指纹；`maxEntries=1000` 为显式配置，不假设默认值为 1000（`EvolutionMemory` 默认 200）。F4 的错误探测面按设计窄化：受静态保护的归档与达到 `excess` 后的后续候选不再被探测，因此这些未探测路径上的 I/O 错误不再中止本轮清理；常规与受保护/错误路径的行为与既有 S6 回归一致。F4 无跨调用缓存/索引。
- `diagnoseArchiveHeaders` 仅优化 `diagnoseArchives()` 对实验归档 `.md` 的头部检查（64 KiB 分块、流式 UTF-8 解码 `ignoreBOM: true`、首行匹配即停、无头文件读到 EOF）；POSIX 短读下累计文件开头前缀直到匹配完整头部或证明不匹配，尾部 `decoder.decode()` flush 走同一判定，短读不会漏判首行头部；不改变 dockyard JSONL 既有流式语义，不改变 `inspectArchiveIntegrity`，也不改变其他诊断项。整体入口时间包含其他检查的固定成本。
- `capabilityUsageSources` 只对 opt-in 的 `includeSource: true` 调用返回源码；默认 `readPromotedPlugin` 行为、返回字段与内存语义不变。`publishedToolMap` 将摘要与工具名绑定到同一份读取字节，文件在两次旧读取之间被替换的竞态语义因此收紧为一致快照；不改变 `sourceSha256` 与记录匹配规则。70 KiB 源码低于 `maxSourceBytes`/摘要块，本基准不覆盖跨块字节边界（由单元测试覆盖）。不主张分发体积下降；内存/堆数字仅作为辅助观测，受 GC/进程相位影响。
- `pendingRestart` 新实现每次调用从入参重新构建 `Set`，无跨调用缓存；`disableEntries`/`disableStatus`/details 顺序等边界由聚焦回归覆盖。
- 所有夹具与原始数据只含合成标识与临时目录相对/占位路径；文档、JSON 与 JSONL 不含正式 `DSH_HOME`、用户目录、凭据、会话正文或机器标识。

## 9. 预研数字与本次实测严格区分

- Lead 预研仅作为热点线索（未作为验收证据）：`pendingRestart` 4000/8000 record 约 196/503 ms、`capability-usage` 200×70 KiB 约 48→83 ms、1000 归档保留扫描约 18 ms。
- 本次实际测量（上述命令、夹具与机器）：`pendingRestart` 基线 428.202 ms CPU（两次 details 遍历）→ 候选 4.824 ms CPU；`archiveRetention` 基线 35.203 ms → 11.807 ms；`diagnoseArchiveHeaders` 基线 26.719 ms → 22.450 ms；`capabilityUsageSources` 基线 214.327 ms → 135.069 ms。两套数字来自不同夹具/调用方式/时间点，不互相替代，也不据此修改或夸大本次结果。
