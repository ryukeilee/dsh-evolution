# 主链路读取分配与 previous rows 索引实测（2027-01-01）

- 基线 commit：`c389f91b014767018b2b3d1698190905dacb79f8`（`0.6.0` 之后的 main 基线）
- 候选代码 commit：`6ac204196b4debd787a55fa621574676c775e728`（`lib/promoted-sharing.js`、`lib/promoted-consumer.js` 实现与相关测试、CI/版本/验收提交均在其父链中）
- 本文档与 `docs/performance/main-chain-read-buffer-and-row-index-20270101.samples.jsonl` 是候选代码之上的非分发文档提交；本提交不修改 `lib/`、测试、脚本或 `package.json#files`，所有实测数字对应的生产代码就是上述候选代码 SHA。
- 实测脚本：`scripts/benchmarks/perf-size-speed-20261230.mjs`（`sharingDiagnostics,consumerStartup` 两个负载）
- 原始数据：本机运行输出的完整 JSON 由仓库 `.gitignore` 忽略（可按下方命令复现），逐样本数据提交为仓库内 `docs/performance/main-chain-read-buffer-and-row-index-20270101.samples.jsonl`（36 行）。
- 范围：只改 `lib/promoted-sharing.js`（promoted 源码 / 共享文档读取的分配，以及 `evaluateSharedRecord()` 的可选 `previousRowsById`）与 `lib/promoted-consumer.js`（`mountOnce()` 每次启动只投影一次 previous activation rows 的 first-wins Map 并传入主循环与两处 fallback）；不改变 schema、协议、工具面、授权、门禁、信任根或分发文件清单。

## 1. 环境与夹具

- Node：`v26.15.1`
- 平台：`darwin/arm64`，macOS `27.3.0`
- 机器：Apple M2，8 逻辑 CPU，16 GiB 内存（`17179869184` bytes）
- 夹具：全部为临时目录中的合成数据；未读取正式 `DSH_HOME`、`event-bridge.key` 或用户数据
  - `sharingDiagnostics`：800 条发布记录（`sharingRecords: 800`）、2 个 consumer profile（`acp` / `web`，`sharingProfiles: 2`）、2 条重复 consumer 行（`sharingDuplicateRows: 2`，覆盖 first-wins 查找），包含 host mismatch 与每条记录对应的 inactive 行
  - `consumerStartup`：1200 条可挂载记录（`consumerRecords: 1200`，host 与假 ctx 一致、`approvedProfiles: ["acp"]`），使用假 Include `mountInclude` 接缝与假 ctx，不执行真实插件源码

## 2. 复现命令

在仓库根执行（基线树与候选树通过 `git archive` 解出，共享当前已安装的 `node_modules`，不重新 `npm ci`）：

```sh
BASE=$(mktemp -d)
git archive c389f91b014767018b2b3d1698190905dacb79f8 | tar -x -C "$BASE"
ln -s "$PWD/node_modules" "$BASE/node_modules"

CAND=$(mktemp -d)
git archive 6ac204196b4debd787a55fa621574676c775e728 | tar -x -C "$CAND"
ln -s "$PWD/node_modules" "$CAND/node_modules"

FIXTURE=$(mktemp -d)/fixture
node scripts/benchmarks/perf-size-speed-20261230.mjs build --fixture "$FIXTURE"

NODE_OPTIONS=--max-old-space-size=4096 node --expose-gc \
  scripts/benchmarks/perf-size-speed-20261230.mjs run \
  --baseline "$BASE" --candidate "$CAND" --fixture "$FIXTURE" \
  --rounds 3 --samples 3 --warmup 2 \
  --workloads sharingDiagnostics,consumerStartup \
  --out docs/performance/main-chain-read-buffer-and-row-index-20270101.json
```

从本机输出的 JSON 提取逐样本 JSONL（`rounds[].{baseline,candidate}.workloads.<workload>.samples[]`，字段 `round,side,workload,sample,cpuMs,wallMs,heapDeltaBytes,heapUsedBytes,rssBytes,fingerprint`）即可得到提交的 `.samples.jsonl`；本次共有 3 轮 × 2 侧 × 2 负载 × 3 样本 = 36 行。

脚本行为：每个（轮 × 侧）启动独立子进程（`--max-old-space-size=4096 --expose-gc`），逐轮交替 `baseline → candidate` / `candidate → baseline` / `baseline → candidate`；每侧先 2 次 warmup，再 3 次采样，记录 `process.cpuUsage()`（user+system）与墙钟为主、堆增量 / 堆使用 / RSS 为辅，并比较每次采样输出的确定性 SHA-256 指纹。本次运行退出码 `0`，`fingerprintsEqual: true`，全部轮次 / 侧 / 采样指纹一致。

## 3. 3 轮交替结果

以下为每轮 3 次采样的中位数（ms），中位数差为 `median(candidate) − median(baseline)`；全体中位数为每侧 9 个合并样本的中位数。

### 3.1 sharingDiagnostics（`collectDiagnostics()` 的 `promotion.sharing`）

| 轮 | 顺序 | 基线 CPU | 基线 wall | 候选 CPU | 候选 wall | 中位数差 CPU | 中位数差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline → candidate | 460.859 | 219.334625 | 175.578 | 154.904583 | -285.281 | -64.430 |
| 1 | candidate → baseline | 467.670 | 220.378750 | 171.776 | 152.173250 | -295.894 | -68.205 |
| 2 | baseline → candidate | 456.872 | 218.610084 | 169.499 | 153.367291 | -287.373 | -65.243 |

- 全体样本中位数：基线 CPU `460.859` / wall `219.334625`；候选 CPU `171.776` / wall `153.473458`
- 全体中位数配对差：CPU `-289.083 ms`，wall `-65.861 ms`
- 倍数（基线 / 候选）：CPU `2.68×`，wall `1.43×`
- 指纹（全部轮次 / 侧 / 样本一致）：`7ce06305b49596a2a13ddb2a1069b3784bee9899bdf588a628c3dc4ec2913516`
- 结论：读取不再按 1 MiB / 4 MiB 上限预分配，使该负载在 800 条记录 × 2 profile 的夹具上 CPU 与 wall 都稳定下降；仍包含必须的逐记录 `readPromotedPlugin()` 读取与摘要校验，不能外推为 doctor 全量耗时下降。

### 3.2 consumerStartup（`createConsumerSession().mount()`，假 Include 接缝 / 假 ctx）

| 轮 | 顺序 | 基线 CPU | 基线 wall | 候选 CPU | 候选 wall | 中位数差 CPU | 中位数差 wall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | baseline → candidate | 841.063 | 396.612541 | 276.288 | 275.229333 | -564.775 | -121.383 |
| 1 | candidate → baseline | 896.911 | 393.516959 | 277.265 | 274.990000 | -619.646 | -118.527 |
| 2 | baseline → candidate | 858.359 | 392.365750 | 275.409 | 277.752959 | -582.950 | -114.613 |

- 全体样本中位数：基线 CPU `858.359` / wall `393.516959`；候选 CPU `276.288` / wall `275.229333`
- 全体中位数配对差：CPU `-582.071 ms`，wall `-118.288 ms`
- 倍数（基线 / 候选）：CPU `3.11×`，wall `1.43×`
- 指纹（全部轮次 / 侧 / 样本一致）：`2ecad1470ff6ecfecbc6c02ad46080a8c9312e03cc95a06e68217111d63595ad`
- 结论：每次启动只投影一次 previous activation rows 的 first-wins Map 并传入主循环与两处 fallback，消除了每条记录对 previous rows 的 O(R×A) 重扫；重复行 first-wins、sticky 判定、挂载顺序与写盘输出不变（由指纹与回归测试共同证明）。

## 4. 堆与 RSS 辅助指标（负项如实记录）

| 工作负载 | 基线堆增量中位数 (B) | 候选堆增量中位数 (B) | 基线 heapUsed 中位数 (B) | 候选 heapUsed 中位数 (B) | 基线 RSS 中位数 (B) | 候选 RSS 中位数 (B) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `sharingDiagnostics` | 10,851,328 | 12,143,272 | 31,969,920 | 34,609,856 | 100,425,936 | 104,179,096 |
| `consumerStartup` | 11,535,912 | 23,078,944 | 33,198,544 | 46,416,608 | 113,632,640 | 146,078,528 |

堆增量、heapUsed 与 RSS 的候选中位数都更高（heapUsed / RSS 受 V8 GC 时机与进程保留内存影响），本轮**不主张内存下降**；这些指标只作辅助记录，收益主张只在 CPU 与 wall。

## 5. 噪声边界与 A/A 说明

- 未单独执行 A/A（baseline 对 baseline）运行；噪声边界按 3 轮配对差离散度估计：
  - `sharingDiagnostics`：3 轮 CPU 配对差 `-295.894 ~ -285.281 ms`、wall `-68.205 ~ -64.430 ms`，方向一致且远大于轮间波动；全体样本中位数倍数为 CPU `2.68×` / wall `1.43×`。
  - `consumerStartup`：3 轮 CPU 配对差 `-619.646 ~ -564.775 ms`、wall `-121.383 ~ -114.613 ms`，方向一致且幅度稳定；全体样本中位数倍数为 CPU `3.11×` / wall `1.43×`。
- 所有样本均在独立子进程中运行并带 `--max-old-space-size=4096 --expose-gc`；未使用后台定时器、跨调用缓存或额外依赖。

## 6. 边界与不主张项

- 数字来自单机（Apple M2）、单 Node 版本（`v26.15.1`）、热页缓存的合成夹具；不可直接外推到其他机器、文件系统或真实数据规模。
- `consumerStartup` 使用假 Include `mountInclude` 接缝与假 ctx，不执行真实插件；指纹只覆盖规范化后的行、挂载 id、composition 与持久状态插件行。
- `sharingDiagnostics` 仍包含必要的逐记录 `readPromotedPlugin()` 成本；本轮只消除按上限预分配与 previous rows 的重复重扫。
- 不主张任何内存下降或分发体积下降；未改 `package.json#files`、依赖、随包文档结构、`release/`、schema/协议、工具面、授权边界、晋升门禁或信任根判定。
- 本次只运行了 `sharingDiagnostics` 与 `consumerStartup` 两个负载；`desktopRescan` 与 `guardInterpreter` 不属于本轮改动范围，未在本轮重新测量。
