# 完整 Web 回合基准（Evolution 开 / 关）

本基准测量 0.2.2-rc.5 宿主 Web profile 中一个**完整回合**的成本：用户 prompt 进入宿主 → 三轮模型往返 → 一次成功的真实 `read` → 一次失败的真实 `read`（错误路径）→ 最终 assistant 文本 → agent 回到 `idle`。模型由确定性 loopback SSE stub 提供，宿主真正执行工具，插件版本为 `0.2.25`（发布产物 `release/dsh-evolution-0.2.25.tgz`）。

只测 Web profile。该 profile 的 `cordis.patch.yml` 启用 `evolution-experience`、`evolution-experience-history`、`evolution-promoted-consumer` 与 `evolution-trust-root-guard`，**禁用 kernel**（`evolution-orchestrator`），因此下面的数字描述的是「轻量经验入口 + 消费者 + guard 已加载」的 Web 组合，不是 Desktop/A promoter 循环。

## 结论摘要

在同机交替 A/B、每侧 144 个 warm 回合、3 次独立复跑的条件下，0.2.25 对完整 Web 回合的可归因成本是：

| 指标 | Evolution 开 | Evolution 关 | A/B 差 | 占关闭侧 | A/A 噪声 |
| --- | --- | --- | --- | --- | --- |
| warm 回合 CPU p50 | 92.62 ms | 86.27 ms | **+6.36 ms** | **7.4 %** | −0.03 ms |
| warm 回合 CPU p95 | 98.62 ms | 94.92 ms | +3.70 ms | 3.9 % | — |
| warm 回合墙钟 p50 | 95.16 ms | 92.59 ms | +2.57 ms | 2.8 % | +0.34 ms |
| warm 回合墙钟 p95 | 100.52 ms | 96.46 ms | +4.06 ms | 4.2 % | — |
| 常驻 RSS p50 | 233 MiB | 230 MiB | +3 MiB | 1.3 % | 0 |
| heap used p50 | 110 MiB | 104 MiB | +6 MiB | 5.8 % | 0 |

**CPU 差是可分辨的**：三次独立复跑的 A/B CPU 估计分别是 +6.37 / +6.78 / +5.79 ms，落点稳定；同一批运行的 A/A CPU 噪声是 +0.09 / +0.81 / −1.25 ms。效应约为噪声带的 4–5 倍。

**墙钟差处在噪声边缘**：三次复跑的 A/B 墙钟估计是 +1.19 / +2.09 / +3.43 ms，A/A 墙钟是 −0.72 / −0.76 / +1.40 ms。低端与 A/A 上界重叠，所以可辩护的信号是 CPU 差；墙钟差只应表述为「约 +2.6 ms，部分与噪声带重叠」。

**成分无法进一步可靠归因**（详见下文「归因」）：一个回合里约 +2.6 ms CPU 是与工具调用无关的固定开销，其余约 +3.8 ms 随「带工具的模型轮次」增长，但单项增量（+0.4 … +1.9 ms）落在 A/A 噪声带内，不能拆开声称。

这不是优化报告。本组只建立基准，未改任何生产代码。

## 通路与被测入口

采用可行性阶梯的第 1 条：**Web profile 内的 overlay probe**。

`scripts/benchmarks/probes/web-turn-probe.mjs` 作为额外 loader 条目经 `--patch` 的 `- insert:` 注入宿主进程，`inject: ['sessionController', 'agents', 'sessions', 'tools']` 使其在宿主服务就绪后才构造。它调用的是 Web UI 自己走的官方入口：

- `ctx.sessionController.create({ cwd })` 建立会话；
- `ctx.sessionController.selectModel({ sessionId, provider, model })` 选择 `deepseek-official` / `deepseek-flash`；
- `ctx.sessionController.prompt(request, signal)` 投递 prompt —— 这是 `@Remote('prompt')` 声明的同一个方法，官方 Web UI 经 `/api/remote.mux` 调用的就是它；
- 回合边界取自官方 `agent/status` 的 `running → idle` 转换；
- 工具耗时取自 `session/event` 的 `tool/call` / `tool/result` 配对。

因此被测链路包含真实 Web profile composition、真实 agent 循环、真实工具执行、真实会话持久化与真实经验写入。**不含**浏览器渲染与 `/api/remote.mux` WebSocket 承载层。

模型由宿主进程外的 loopback SSE server 提供（`llm-deepseek` 经 overlay 把 `baseURL` 指向它、`apiKeyEnv` 指向一个仅本次运行存在的变量），事件流是 Anthropic Messages 形态。stub 只输出确定性内容，不调真实模型、不调 `opencode run`，其自身耗时由 runner 在**请求到达 → 响应 flush** 之间单独记录。

一个回合固定为三轮：

1. 第 1 轮：`read` 读一个真实存在的合成文件（成功路径）；
2. 第 2 轮：`read` 读一个不存在的文件（错误路径，触发经验采集的失败分支）；
3. 第 3 轮：纯文本 `end_turn`。

轮次身份由宿主已经发来的内容推导（最后一条消息是新 user 回合 → 第 1 轮；否则由被回答的 `tool_use` id 后缀决定），stub 侧不保存跨请求状态，因此跨回合、跨重启都可复现。

### 三个变体

| 变体 | home | 差异 |
| --- | --- | --- |
| `evolution` | 副本 1 | 原样 |
| `host-only` | 副本 2 | 从 `profiles/web/package.json` 的 `dsh.profile.bundles` 移除 `dsh-evolution`（包仍安装，只去掉 bundle 自身工作） |
| `evolution-repeat` | 副本 3 | 与原样的独立副本，用于 A/A |

三个变体都从同一份准备好的 home 复制，仅 bundle 选择不同；三者的 overlay 都带 `- id: hmr` + `disabled: true`，并把 `llm-deepseek` 指向同一个 stub。

**每侧 12 轮，每轮三个变体按轮次交换先后顺序**，每次 boot 跑 1 个 cold 回合 + 4 个 warm 回合（同一会话、同一宿主进程）。三次独立复跑，共 36 次 boot／变体、每侧 36 cold + 144 warm 回合。

### A/B 确实生效的证明

runner 不是假设而是**读取**每个已启动宿主的实时服务面，任一不符即令整次运行失败：

- `evolution` boot：`evolutionExperience` 服务存在，`tools.schemas()` 含 `evolution_history`；
- `host-only` boot：`evolutionExperience` 不存在，`evolution_*` 工具数为 **0**；
- 所有 boot 的 `hmr` 服务均不存在（overlay 生效）；
- `evolution` / `evolution-repeat` 副本的 `storages/evolution-experience/experience.sqlite` 在运行后含有事件，`host-only` 副本不产生该写入。

所有主测量运行 `problems` 为空。

## 复现

宿主与插件安装（隔离目录，绝不触碰正式 `DSH_HOME`）：

```sh
WORK=/tmp/r16-web-turn
mkdir -p "$WORK/runtime" "$WORK/home"

# 官方宿主 0.2.2-rc.5
cat > "$WORK/runtime/package.json" <<'JSON'
{ "name": "dsh-evolution-r16-bench", "version": "0.0.0", "private": true, "type": "module",
  "dependencies": { "@deepseek-ai/dsh": "0.2.2-rc.5" }, "packageManager": "pnpm@11.26.0" }
JSON
(cd "$WORK/runtime" && pnpm install --config.strict-dep-builds=false)

# CLI 包装（bin.js 不可直接执行；堆上限固定）
cat > "$WORK/dsh-cli.sh" <<SH
#!/bin/sh
exec /opt/homebrew/bin/node --max-old-space-size=4096 "$WORK/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js" "\$@"
SH
chmod +x "$WORK/dsh-cli.sh"

# 只安装 web profile：desktop 由 Electron 独占，CLI 会拒绝，因此不用
# setup-experience 的整套循环，而是复用它导出的 managedPatch 写入同一托管块。
mkdir -p "$WORK/home/storages/evolution-package-cache"
cp release/dsh-evolution-0.2.25.tgz "$WORK/home/storages/evolution-package-cache/"
DSH_HOME="$WORK/home" "$WORK/dsh-cli.sh" plugin --profile web add \
  "$WORK/home/storages/evolution-package-cache/dsh-evolution-0.2.25.tgz"
WORK="$WORK" node -e '
import("./scripts/setup-experience.mjs").then(async (m) => {
  const fs = await import("node:fs");
  const file = process.env.WORK + "/home/profiles/web/cordis.patch.yml";
  fs.writeFileSync(file, m.managedPatch(fs.readFileSync(file, "utf8"), "web"));
});'
```

主测量（`--home` 必须是上一步准备好的隔离 home，脚本会拒绝 `~/.dsh`）：

```sh
node --max-old-space-size=4096 scripts/benchmarks/r16-web-turn.mjs \
  --runtime /tmp/r16-web-turn/runtime --home /tmp/r16-web-turn/home \
  --rounds 12 --turns-per-boot 5 --attempts 6 \
  --out docs/performance/r16-web-turn-baseline.json \
  --jsonl docs/performance/r16-web-turn-baseline.jsonl
```

形状分解（同一命令，加 `--turn-shape`）：

```sh
for shape in no-tools one-success two-success one-failure; do
  node --max-old-space-size=4096 scripts/benchmarks/r16-web-turn.mjs \
    --runtime /tmp/r16-web-turn/runtime --home /tmp/r16-web-turn/home \
    --rounds 12 --turns-per-boot 5 --attempts 6 --turn-shape "$shape" \
    --out "docs/performance/r16-web-turn-shape-$shape.json" \
    --jsonl "docs/performance/r16-web-turn-shape-$shape.jsonl"
done
```

`--turn-shape` 的可选值：`full`（默认，成功 `read` + 失败 `read` + 文本）、`no-tools`（只有文本）、`one-success`（一次成功 `read` + 文本）、`two-success`（两次成功 `read` + 文本）、`one-failure`（一次失败 `read` + 文本）。

### 噪声控制

- **墙钟窗口守卫**：每个回合计时前后各取一次 1 分钟 load 与 `ps -axo pid,pcpu,comm`（只读可执行名，从不读命令行）。`load1 > 2.5`（`--load-limit`）或存在 `du` / `pnpm` / `brew` / `install` / `make` / `cc` / `ld` 等构建与维护类进程时，该窗口作废；被污染的回合**重跑**（`--attempts`，默认 6），作废次数计入 `discardedWindows`，绝不进入任何统计。
- 主测量 3 次复跑全部 `discardedWindows: 0`，即 540 个回合样本（3 × 180）全部在干净窗口内取得。
- 15 次形状运行中 13 次 `discardedWindows: 0`；`one-success` 第 3 次与 `one-failure` 第 3 次各有 1–2 个 boot 在 6 次尝试内所有窗口都被污染，运行按设计以退出码 1 结束（不缩小样本、不静默继续）。它们已记录的样本同样通过同一清洁门禁；把它们剔除后形状中位数基本不变（见「归因」）。
- 机器负载：每次复跑的 `load1`（开始与结束）在 1.56–2.31；逐回合窗口观测到的 `load1` 在 1.45–2.49，全部低于 2.5 的门限。
- 失败样本不会缩小中位数：boot 失败、服务面与预期不符、可用样本数不足都以非零退出码结束整次运行。

## 主测量结果

3 次独立复跑，每变体 **144 个 warm 样本 / 36 个 cold 样本**；百分比用 R-7 线性插值。

### warm（同会话连续后续回合，主结论）

| 变体 | wall p50 | wall p95 | stub p50 | host-only wall p50 | host-only wall p95 | CPU p50 | CPU p95 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `evolution` | 95.16 | 100.52 | 0.94 | 94.20 | 99.49 | 92.62 | 98.62 |
| `host-only` | 92.59 | 96.46 | 0.93 | 91.70 | 95.50 | 86.27 | 94.92 |
| `evolution-repeat` | 94.82 | 100.15 | 0.91 | 93.91 | 99.25 | 92.65 | 98.74 |

`host-only wall = turnWall − stubWall`，把 stub 自己的处理时间从回合里扣掉；这是**分解**，不是互斥划分。`stub p50` ≈ 0.9 ms，说明每回合三次模型往返里 stub 自身只占约 1 ms，其余都是宿主工作。

### cold（新宿主进程 boot 后的第一个回合）

| 变体 | wall p50 / p95 | CPU p50 / p95 | n |
| --- | --- | --- | --- |
| `evolution` | 174.7 / 187.0 | 196.5 / 213.2 | 36 |
| `host-only` | 168.9 / 178.7 | 190.6 / 202.5 | 36 |
| `evolution-repeat` | 173.2 / 209.8 | 196.1 / 237.0 | 36 |

cold 的 A/B 差是 +5.0 ms 墙钟（A/A +1.28 ms）与 +5.80 ms CPU（A/A +0.39 ms），方向与 warm 一致、量级相当。

**注意**：cold 的 CPU 高于墙钟（196.5 > 174.7）。这是因为 `process.cpuUsage()` 覆盖整个进程，boot 之后仍在收尾的异步工作会落进第一回合的 CPU 增量，且多线程 CPU 可超过墙钟。所以 cold 的 CPU 不能当作「这一回合自身的工作量」。

### boot 到 ready（仅作上下文）

| 变体 | boot p50（三次复跑） | boot p95（三次复跑最大值） |
| --- | --- | --- |
| `evolution` | 914.0 / 913.0 / 917.6 ms | 986.7 ms |
| `host-only` | 872.9 / 870.4 / 874.4 ms | 957.8 ms |
| `evolution-repeat` | 909.1 / 913.0 / 914.9 ms | 934.5 ms |

A/B ≈ **+42.6 ms**（约 1.05×），A/A ≈ +2.7 ms。

**这里的 "ready" 指 Web server 打印出 `dsh web: http://…` 的那一刻**，与 Planning 已测的冷启动口径（`evolution` 服务 + 12 个工具可达）**不同**，因此上面的 ms 与 956/848 ms 不可直接比较。本节不作为新的冷启动结论，也不与 1.13× 并列。

### 首次工具调用前延迟与工具执行

| 指标（warm p50） | `evolution` | `host-only` |
| --- | --- | --- |
| prompt 入队耗时 | 1.47 ms | 1.45 ms |
| 首次工具调用前延迟 | 60.5 ms | 58.5 ms |
| 回合内工具执行合计 | 8.43 ms | 7.82 ms |

工具执行本身几乎不受影响（+0.6 ms），首次工具调用前延迟 +2.0 ms。

## 归因

形状分解用同一套 A/B/A-A 结构，每个形状 3 次独立复跑（12 轮 × 5 回合），下表是「每变体 CPU p50 的 A/B 差」在三次复跑上的中位数：

| 形状 | 模型轮次 | 工具结果 | A/B CPU 三次复跑 | 中位数 |
| --- | --- | --- | --- | --- |
| `no-tools` | 1 | 0 | +3.02, +2.60, +2.22 | **+2.60** |
| `one-success` | 2 | 1 成功 | +2.77, +2.97, +4.49 | **+2.97** |
| `two-success` | 3 | 2 成功 | +3.20, +5.10, +4.89 | **+4.89** |
| `one-failure` | 2 | 1 失败 | +4.74, +4.93, +4.54 | **+4.74** |
| `full`（主测量） | 3 | 1 成功 + 1 失败 | +6.37, +6.78, +5.79 | **+6.37** |

由此得到的边际量：

| 增量 | 估计 | 是否可分辨 |
| --- | --- | --- |
| 每回合固定开销（`no-tools`，零工具调用） | **+2.60 ms** | 可分辨：三次复跑落在 2.22–3.02，宽度 0.8 ms |
| 第一个工具结果（`one-success` − `no-tools`） | +0.38 ms | 不可分辨 |
| 第二个工具结果（`two-success` − `one-success`） | +1.92 ms | 不可分辨 |
| 失败而非成功（`one-failure` − `one-success`） | +1.77 ms | 不可分辨 |
| 追加一次失败 `read` + 一轮（`full` − `two-success`） | +1.48 ms | 不可分辨 |

**这类单项增量无法可靠归因。** 全部 15 次形状运行的 A/A CPU 噪声分布在 **−1.49 … +1.64 ms**，上述单项增量（0.38 / 1.92 / 1.77 / 1.48）与这个带同量级；单形状的一次运行的 A/B 估计本身就带 ±1 ms 级漂移，这正是每个形状要复跑 3 次的原因。剔除两个样本数不足的复跑后中位数几乎不动（`one-success` 2.97 → 2.87，`one-failure` 4.74 → 4.83），说明结论对它们不敏感，但也不改变「单项增量在噪声内」的判断。

因此能站得住的归因只有两条：

1. 大约 **40 %**（+2.6 / +6.4 ms）是**与工具调用无关的每回合固定 CPU 开销**：即使一个回合只做一次模型往返、不调用任何工具，插件仍然多花约 2.6 ms。
2. 其余约 **+3.8 ms** 随「带工具的模型轮次」增长；失败路径与额外工具结果看起来各贡献约 1.5–2 ms，但**在当前的 A/A 噪声水平下不能把这两项分开声称**。要拆开需要把形状作为同一进程内的交替轴（让漂移在同一轮内抵消），那是另一次任务。

### 每回合请求字节

| 指标（warm p50） | `evolution` | `host-only` | 差 |
| --- | --- | --- | --- |
| 回合内三次模型请求合计字节 | 186,758 B | 185,586 B | +1,172 B |
| 其中工具 schema 字节（每次请求） | 31,118 B | 30,718 B | +400 B |

插件把 `evolution_history` 的 schema 加进每一次模型请求（+400 B/请求，本夹具三次往返即 +1.2 KB/回合）。这是可复现的固定成本项，与 CPU 的固定开销方向一致。

### 未被本夹具触发的部分

- **`guard` 未被触发**：`evolution-trust-root-guard` 只在明确的不可逆操作（改 Cordis trust root、绕过生命周期）上拒绝。本夹具只做 `read`，从不尝试 write / shell / 不可逆操作，因此 guard 的判定路径**成本未测**，它的加载成本已包含在 boot 与常驻内存里。
- **promoted-consumer 走的是空索引路径**：隔离 home 里没有 `storages/evolution/shared-plugins/published.json`，因此 consumer 没有任何记录可挂载。它的 Include 挂载成本只覆盖「无记录」分支，**未测**有记录时的挂载成本。
- **`evolution_history` 工具从未被调用**：它已注册（+400 B/请求的 schema 成本已计入），但每调用一次的成本未测。
- 经验写入确实发生（`evolution` 与 `evolution-repeat` 副本的 `experience.sqlite` 运行后有事件，`host-only` 没有），但「每次写入多少字节、几次 fsync」没有单独插桩。

## 边界（明确未测）

- 浏览器渲染、React 更新、首屏与滚动 —— 未测。
- `/api/remote.mux` WebSocket 承载、序列化、多客户端广播 —— 未测（本基准在宿主进程内直调 `prompt`）。
- 真实网络、真实模型时延、GPU、真实 SSE 抖动 —— 未测（stub 的 p50 约 0.9 ms/回合）。
- Desktop / Electron 运行时、ACP profile、跨入口 consumer —— 未测。
- 单个宿主版本 `0.2.2-rc.5`、单个插件版本 `0.2.25`、单台机器（`darwin-arm64`，Node `v26.14.0`）。不与其他宿主或 Node 版本的样本混算；换宿主需要独立基线。
- 只测了 warm 主场（`evolution` kernel 未启用的 Web 组合）。Desktop 的 kernel 循环、Trial、canary、晋升路径完全不在范围内。
- 回合形状是合成的（固定三轮、固定两个 `read`）。真实对话的轮次分布、工具种类与载荷大小会改变占比，本文的百分比只对这个形状成立。

## 原始数据

每个运行写两份文件：`--out` 的汇总 JSON 与 `--jsonl` 的逐样本记录。

仓库的 `.gitignore` 把 `docs/performance/**/*.json` 当生成产物忽略（手写的分析留在 `.md`），因此**入库的是 `.jsonl` 逐样本记录**，汇总 JSON 可由上面的复现命令重新生成。

| 文件 | 内容 |
| --- | --- |
| `r16-web-turn-baseline.jsonl` | 主测量复跑 1，`full` 形状，3 变体 × 12 轮 × 5 回合 |
| `r16-web-turn-run2.jsonl` | 主测量复跑 2 |
| `r16-web-turn-run3.jsonl` | 主测量复跑 3 |
| `r16-web-turn-shape-no-tools.jsonl` | `no-tools` 复跑 1（另 `-run2`、`-run3`） |
| `r16-web-turn-shape-one-success.jsonl` | `one-success` 复跑 1（另 `-run2`、`-run3`；`-run3` 样本数不足） |
| `r16-web-turn-shape-two-success.jsonl` | `two-success` 复跑 1（另 `-run2`、`-run3`） |
| `r16-web-turn-shape-one-failure.jsonl` | `one-failure` 复跑 1（另 `-run2`、`-run3`；`-run3` 样本数不足） |

每行一个回合样本，字段包括：`variant` / `phase`（`cold` 或 `warm`） / `round` / `turnIndex` / `turnWallMs` / `admitMs` / `stubWallMs` / `stubCalls` / `stubSteps` / `hostOnlyWallMs` / `firstToolCallMs` / `toolCalls` / `toolErrors` / `toolMs` / `toolCallNames` / `cpuUserMs` / `cpuSystemMs` / `cpuMs` / `rssBeforeMiB` / `rssAfterMiB` / `heapUsedAfterMiB` / `modelRequestBytes` / `toolSchemaBytes` / `load1Before` / `load1After` / `noisyBefore` / `noisyAfter`。

样本不含凭据、会话正文或 sentinel 明文：prompt 与工具参数都是固定合成字符串，`event-bridge.key` 只存在于隔离 home 内且从不被读取或复制。
