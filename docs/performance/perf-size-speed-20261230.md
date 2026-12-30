# 性能 / 体积 / 速度优化实测记录（2026-12-30）

- SPEC：`docs/spec/perf-size-speed-20261230.md`
- 基线提交：`7c03bac3299539c0cd706d2909372ed99367b0cd`
- 候选提交（代码 + 基准脚本）：`7960a922f0643068858dd7008919acd45a13cc8f`
- 实测命令与原始数据：`docs/performance/perf-size-speed-20261230.json`（由基准脚本生成；仓库 `.gitignore` 忽略 `docs/performance/*.json`，可按下方命令复现）
- 范围：F1–F4 四处等价修复；不改变 schema、协议、工具面、授权、门禁、信任根判定或分发文件清单。

## 1. 环境与夹具

- Node：`v26.15.1`
- 平台：`darwin/arm64`，macOS `27.3.0`
- 机器：Apple M2，8 逻辑 CPU，16 GiB 内存
- 夹具：全部为临时目录中的合成数据；未读取正式 `DSH_HOME`、`event-bridge.key` 或用户数据
  - `desktopRescan`：1200 个已完成任务（请求 + 真实 `createTaskState()` 形状 state）与 24 个无 state 的 pending 请求，共 1224 个 inbox 请求文件
  - `sharingDiagnostics`：800 条发布记录、2 个 consumer profile（`acp`/`web`）、host mismatch、每条记录对应 inactive 行，并额外包含一条重复 consumer 行以覆盖 first-wins 查找；两个 Map 查找点均被触发
  - `consumerStartup`：1200 条可挂载记录（host 与假 ctx 一致、`approvedProfiles: ["acp"]`），使用假 Include `mountInclude` 接缝与假 ctx，不执行真实插件源码
  - `guardInterpreter`：两条长内联解释器命令（`python3 -c`，1500 次重复 `open("a.txt","r");` 约 27 KiB，一条良性、一条带 trust-root 写入目标）

## 2. 复现命令

```sh
BASE=$(mktemp -d)
git archive 7c03bac3299539c0cd706d2909372ed99367b0cd | tar -x -C "$BASE"
ln -s "$PWD/node_modules" "$BASE/node_modules"

CAND=$(mktemp -d)
git archive 7960a922f0643068858dd7008919acd45a13cc8f | tar -x -C "$CAND"
ln -s "$PWD/node_modules" "$CAND/node_modules"

FIXTURE=$(mktemp -d)/fixture
node scripts/benchmarks/perf-size-speed-20261230.mjs build --fixture "$FIXTURE"

NODE_OPTIONS=--max-old-space-size=4096 node --expose-gc \
  scripts/benchmarks/perf-size-speed-20261230.mjs run \
  --baseline "$BASE" --candidate "$CAND" --fixture "$FIXTURE" \
  --rounds 3 --samples 5 --warmup 2 \
  --workloads desktopRescan,sharingDiagnostics,consumerStartup,guardInterpreter \
  --out docs/performance/perf-size-speed-20261230.json
```

脚本行为：每个（轮 × 侧）启动独立子进程（`--max-old-space-size=4096 --expose-gc`），逐轮交替 `baseline → candidate` / `candidate → baseline` / `baseline → candidate`；每侧先 2 次 warmup，再 5 次采样，记录 `process.cpuUsage()`（user+system）为主、墙钟/堆/RSS 为辅，并比较每次采样输出的确定性 SHA-256 指纹。本次运行退出码 `0`，全部轮次/侧/采样指纹一致。

## 3. 3 轮交替结果

以下为每轮 5 次采样的中位数（ms）与候选 − 基线配对差；每轮每侧的 5 个原始样本完整保存在 JSON 中。

### 3.1 desktopRescan（`createDesktopTaskHost().internals.pendingRequests()`）

| 轮 | 顺序 | baseline CPU | baseline wall | candidate CPU | candidate wall | ΔCPU | Δwall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | baseline → candidate | 45.324 | 40.256 | 5.457 | 4.129 | -39.867 | -36.127 |
| 2 | candidate → baseline | 44.951 | 40.200 | 5.334 | 4.125 | -39.617 | -36.075 |
| 3 | baseline → candidate | 45.128 | 39.985 | 5.374 | 4.113 | -39.754 | -35.872 |

- 全体样本中位数：baseline CPU `45.128` / wall `40.250`；candidate CPU `5.374` / wall `4.125`
- 中位数配对差：CPU `-39.754 ms`，wall `-36.126 ms`
- 指纹（全部轮次/侧一致）：`9bfc0d7f405d7ec87c91c56b9506eee06df6877385574d61b2759d991167e7fe`
- 结论：F1 消除了每次重扫读取并解析 1200 份 state 的成本；3 轮配对差稳定。

### 3.2 sharingDiagnostics（`collectDiagnostics()` 的 `promotion.sharing`）

| 轮 | 顺序 | baseline CPU | baseline wall | candidate CPU | candidate wall | ΔCPU | Δwall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | baseline → candidate | 507.635 | 254.128 | 485.315 | 235.250 | -22.320 | -18.878 |
| 2 | candidate → baseline | 499.595 | 250.020 | 488.440 | 235.067 | -11.155 | -14.952 |
| 3 | baseline → candidate | 501.951 | 250.138 | 489.387 | 234.965 | -12.564 | -15.173 |

- 全体样本中位数：baseline CPU `502.277` / wall `250.138`；candidate CPU `488.440` / wall `235.067`
- 中位数配对差：CPU `-13.837 ms`，wall `-15.071 ms`（wall 约 `-6%`）
- 指纹（全部轮次/侧一致）：`2059e5826b8cfd84b9384a4db792f3d6ff15d64a8373e2b3a069455a42345d03`
- 结论：F2 在 800 条记录 × 2 profile 的夹具上让两个查找点从线性扫描变为 Map 查找；但 `collectDiagnostics` 仍包含必须的逐记录 `readPromotedPlugin()` 读取与摘要校验（约 500 ms CPU 中的绝大部分），所以整体收益是有限的几个百分点，不能外推为 doctor 全量耗时下降。
- 额外字节差分（`scripts/benchmarks/r12-sharing-diff.mjs --baseline "$BASE" --candidate "$CAND" --fixture "$FIXTURE/sharing"`）：`promotion.sharing` 为 `byteEqual: true`（SHA-256 `2059e5826b8cfd84b9384a4db792f3d6ff15d64a8373e2b3a069455a42345d03`）；`self-evolution-review` 的唯一差异是两棵物化树的绝对路径出现在 revalidate 命令字符串中（基线/候选树路径不同），不是本次代码输出差异。

### 3.3 consumerStartup（`createConsumerSession().mount()`，假 Include 接缝/假 ctx）

| 轮 | 顺序 | baseline CPU | baseline wall | candidate CPU | candidate wall | ΔCPU | Δwall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | baseline → candidate | 918.751 | 415.332 | 916.177 | 412.354 | -2.574 | -2.978 |
| 2 | candidate → baseline | 907.016 | 412.854 | 947.154 | 416.469 | +40.138 | +3.615 |
| 3 | baseline → candidate | 910.970 | 412.390 | 931.725 | 419.700 | +20.755 | +7.310 |

- 全体样本中位数：baseline CPU `910.970` / wall `412.936`；candidate CPU `928.556` / wall `416.394`
- 中位数配对差：CPU `+17.586 ms`，wall `+3.458 ms`
- 指纹（全部轮次/侧一致）：`b68ac649b18f9cff6a26452cc5682e8a2f70104e67b89c17eb69c923a76c8935`
- 结论：F3 在 1200 条记录的**正常启动**路径跳过了 `originalById` 构建，但该路径的主要成本是逐记录 `evaluateSharedRecord()` 的文件读取/摘要校验与 1200 行挂载验证；省下的 `decisions.find` 扫描与 Map 分配低于本次运行噪声边界。3 轮配对差方向不一致（CPU `-2.6 / +40.1 / +20.8 ms`），样本范围约 `877–987 ms` CPU、`407–431 ms` wall。**不主张 consumerStartup 有可测速度或内存收益**；失败回退路径的等价性由测试覆盖（该路径仍构建一次对象身份 Map，不再逐条 `find`）。

### 3.4 guardInterpreter（导出 `commandMutatesComposition()` 对长内联代码）

| 轮 | 顺序 | baseline CPU | baseline wall | candidate CPU | candidate wall | ΔCPU | Δwall |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | baseline → candidate | 178.954 | 172.142 | 3.491 | 1.771 | -175.463 | -170.371 |
| 2 | candidate → baseline | 177.590 | 171.038 | 3.385 | 1.638 | -174.205 | -169.401 |
| 3 | baseline → candidate | 172.608 | 171.241 | 3.261 | 1.666 | -169.347 | -169.575 |

- 全体样本中位数：baseline CPU `177.590` / wall `171.584`；candidate CPU `3.385` / wall `1.666`
- 中位数配对差：CPU `-174.205 ms`，wall `-169.918 ms`
- 指纹（全部轮次/侧一致）：`254fb6cc7a70b1c99b231b970960cf4717c1290937e5c11ed97b4e2401cc50ce`
- 结论：F4 的候选位置缓存在 27 KiB 长内联代码上把扫描从近似平方降为线性；良性/写入两条命令判定与基线一致。

## 4. 堆与 RSS 辅助指标

| 工作负载 | baseline 堆增量中位数 (B) | candidate 堆增量中位数 (B) | baseline RSS 中位数 (B) | candidate RSS 中位数 (B) |
| --- | ---: | ---: | ---: | ---: |
| desktopRescan | 3,409,864 | 3,230,296 | 45,176,304 | 36,639,184 |
| sharingDiagnostics | 10,968,944 | 7,391,928 | 104,899,224 | 98,329,024 |
| consumerStartup | 12,063,728 | 12,664,520 | 133,703,400 | 119,350,560 |
| guardInterpreter | 3,816,704 | 3,935,320 | 140,175,440 | 130,017,840 |

堆增量与 RSS 受 V8 GC 时机和进程启动状态影响，轮间波动明显（例如 sharingDiagnostics 堆增量样本范围 baseline `7.2–11.8 MB`、candidate `7.2–11.6 MB`）；这里只作辅助记录，**不主张内存或分发体积下降**。

## 5. 噪声边界与 A/A 说明

- 未单独执行 A/A（baseline 对 baseline）运行；噪声边界按 3 轮配对差离散度与同侧 5 样本范围估计：
  - `desktopRescan`：配对差极差约 `0.25 ms` CPU / `0.26 ms` wall，远小于约 `40 ms` 的信号。
  - `sharingDiagnostics`：配对差约 `-22.3 ~ -11.2 ms` CPU、`-18.9 ~ -15.0 ms` wall；同侧样本范围约 `-100 ms` CPU、`-38 ms` wall，信号方向一致但幅度受文件读取与 GC 噪声影响。
  - `consumerStartup`：配对差 `-2.6 ~ +40.1 ms` CPU、`-3.0 ~ +7.3 ms` wall；信号落在噪声内。
  - `guardInterpreter`：配对差极差约 `6 ms` CPU / `1 ms` wall，远小于约 `170 ms` 的信号。
- 所有样本均在独立子进程中运行并带 `--max-old-space-size=4096 --expose-gc`；未使用后台定时器、跨调用缓存或额外依赖。

## 6. 边界与不主张项

- 数字来自单机（Apple M2）、单 Node 版本（`v26.15.1`）、热页缓存的合成夹具；不可直接外推到其他机器、文件系统或真实数据规模。
- `consumerStartup` 使用假 Include `mountInclude` 接缝与假 ctx，不执行真实插件；指纹只覆盖规范化后的行、挂载 id、composition 与持久状态插件行。
- `sharingDiagnostics` 仍包含必要的逐记录 `readPromotedPlugin()` 成本；F2 只消除 `diagnoseSharing()` 内剩余的两处 O(N²) 查找。
- 不主张任何分发体积下降或稳定的内存下降；未改 `package.json#files`、依赖、随包文档结构、`release/`、schema/协议、工具面、授权边界、晋升门禁或信任根判定。
- SPEC 中上一轮预研数字（1000/5000 任务约 31–33/184 ms；30 KB 解释器代码约 109 ms → 1 ms）只是定位线索，**不是本次实测结论**；本记录的数字均来自上面的候选提交与复现命令。
