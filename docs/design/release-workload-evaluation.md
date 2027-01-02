# 随包真实工作负载评估与证据适用范围（0.8.0）

状态：设计说明。本文记录 `0.8.0` 已实现的随包评估 CLI、资产清单、共享绑定与 `evidenceScope` 边界；固定产物、固定点与十四宿主真实隔离验收记录由 `RELEASE.md` 发布流程生成并记录，以 `release/manifest.json` 与 `docs/evidence/dsh-<host>.json` 为准。

## 1. 目标与位置

`0.8.0` 让安装 GitHub Release tarball 的用户无需克隆仓库即可由自己主动发起真实工作负载评估，并让晋升记录明确证据适用范围。

- 随包分发 `evaluation/` 目录与 `bin` 入口 `dsh-evolution-evaluate`（`evaluation/cli.mjs`）。
- 核心 producer 与模型桥各自只有一份实现：`evaluation/producer.mjs` 与 `evaluation/bridge.mjs`；历史 `scripts/acceptance/task-benefit.mjs`、`scripts/acceptance/model-bridge.mjs` 保留为薄兼容包装，旧导出面与 CLI 路径不变。
- 评估 CLI 不是宿主插件：不进入 `cordis.patch.yml`、`lib/index.js` 注入、`exports` 或宿主的 12 个工具面，宿主运行时不加载；也不新增宿主内部接口依赖。
- 仓库验收 harness（`run-task-benefit-loop.mjs`、`run-host-acceptance.mjs`、`run-revalidation.mjs` 等）仍不随包分发。

## 2. 版本与摘要清单

`evaluation/manifest.json` 是随包权威清单，记录：

- `schemaVersion` 与 `toolVersion`（必须等于 `package.json` 版本）；
- `fileCount` 与逐文件 `path` / `sha256`，覆盖 `evaluation/` 下除 manifest 自身外的全部随包文件；
- 代表性场景的 `id`、`digest` 与资产摘要。

每次 CLI 启动都会先校验清单，`scripts/release/verify-package.mjs` 的 `pack:check` 也校验版本、文件集合与逐文件 sha256。缺文件、改字节、额外未列文件或版本漂移都 fail-closed 并以非零退出。

随包资产包含 `evaluation/assets/complete-read-line.host` 与 `evaluation/assets/complete-capped-read.host` 两个候选 Host 源码，场景定义提供 `line`、`capped`、`repair-line` 的候选、任务与计划生成规则。每次 `prepare` 都用新的密码学随机 sentinel 生成新实例，不复用旧 sentinel、旧任务或旧 artifact。

## 3. 子命令与成本边界

- `scenarios`：零模型列出场景、`lossKind`、`taskMode`、场景摘要与资产摘要。
- `prepare`：零模型写出隔离 workspace（fixtures、`task.json`、`plan.json`、`binding.json`），只写 workspace，不写 artifact、不 delegate、不启动 Desktop。操作者需保留该 workspace（不要删除或移动），供 `run` 与后续 Desktop delegate 复用。
- `check`：零模型静态校验 task / plan / candidate 绑定、场景摘要、路径规则、隔离 home 与 `--channel-home` / `--out` 规则。
- `validate`：零模型使用共享绑定模块与 kernel `validateTaskBenefit()` 复核 artifact；宿主版本无法证明时 fail-closed，不写盘。
- `run`：由用户显式调用一次真实配对评估，以 `--workspace` 指向的 workspace 作为真实会话工作目录（cwd）读取 fixtures，`--home` 仍是临时隔离 DSH_HOME 且与 workspace 分离；只执行 1 次 run-level pilot isolation preflight 与最小 2×runs（3–5）真实会话，保留有限重试与早停；默认拒绝覆盖已有 `complete` artifact，必须显式 `--replace`；报告分项 `modelCalls`（含 preflight 实际重试次数与全部 session attempts）与 `usage`（preflight、所有 session attempts 含 voided 重试、total，来自模型桥真实账单；缺失 usage 时标 incomplete / `complete: false`，不伪造 0）。

`scenarios` / `check` / `prepare` / `validate` 都报告 `modelCalls: 0`。`run` 不执行仓库验收 loop 的 discovery / negative / consumer 额外模型轮次；默认不缩短 prompt、不缓存模型回复。用户显式调用即执行，不新增预算预确认、Token 硬上限或额外审批步骤。正式晋升仍要求完整真实证据，前筛、复用或抽样不能代替。

## 4. 共享绑定与 Desktop 交互顺序

`lib/desktop-task-evidence.js` 是 artifact 完整性分类与 task / plan / 候选 / prompt / expect / answers / runs / mode 绑定的唯一实现，Desktop 任务宿主与 CLI `validate` 共用同一分类、错误码与校验顺序，保留 `E_DESKTOP_TASK_EVIDENCE_*` 分类。

操作顺序：

1. 用 `prepare` 生成并保留 workspace，再用 `run` 的 `--channel-home <读取证据的 profile home>`（或隔离 home 内的 `--out`）写出 artifact；`run` 会话以该 workspace 为 cwd 读取 fixtures，`--home` 仍是临时隔离 home，二者分离，会话与存储不写入正式 `~/.dsh`，只有最终 artifact 写入离开隔离 home。`--channel-home` 与 `--out` 互斥。
2. 用同一 `taskId`、同一 `plan` 与同一候选源码按现有 Desktop / ACP 流程 delegate，并把请求 `cwd` 指向保留的 workspace，使 Desktop 功能检查与 canary 重放能读取 fixtures（`a.json` / `b.json` / `c.json`，`repair-line` 另有 `control.json`）；再由所有者按既有流程确认。
3. 缺少 artifact、JSON 损坏、`complete !== true`、绑定不匹配或测得无收益时，Desktop 任务宿主与 kernel 拒绝；评估工具不会自动 delegate 或自动确认。`run` 自身不启动 Desktop，也不写 profile 的 inbox 或审批文件；Desktop kernel 仍是唯一执行与晋升权威，所有者仍需显式 `confirmation: true`。

评估之后的真实 Trial、measure、promote、canary 仍只由 Desktop kernel 执行，所有者仍需显式 `confirmation: true`；八项无条件晋升门禁、`workflowBenefit` / `taskBenefit` / `qualityControl` 条件门禁、Host-only 晋升与 Desktop 唯一权威均不变。

## 5. 不自动运行与隐私边界

评估工具不会自动运行：没有后台定时器、watcher、自动探测 Trial、自动 delegate / confirm 或自动模型循环；只有用户显式运行 CLI `run` 或显式发起 Desktop 流程才会触发模型调用。

`run` 的隔离 home 必须位于临时目录且拒绝正式 `~/.dsh`，并与 prepare 生成的 workspace 分离；只有最终 artifact 可写入明确指定的 profile channel 根（必须已存在、不得等于或位于隔离 home 内）。artifact 与报告只含绑定摘要、计数、用量与固定边界文案，不含 prompt、expect、answers、工具参数或聊天正文；不上传、不跨机、不引入新的外部模型提供者，继续使用现有本地模型桥，保持同机、同用户、同一 `DSH_HOME`。

## 6. evidenceScope 与晋升后验证

kernel 在 `classifyExperimentDecision()` 中按已验证来源派生可选 `evidenceScope`，通过 decision 的既有持久链保留到 archive（存在时追加 `## Evidence scope` JSON 块）、sidecar、snapshot / hydrate / merge、rollback receipt 与 stable 重建；shared published record 顶层允许并校验可选 `evidenceScope`，重发缺省时保留已有值；统一只读审查输出有界投影，缺失时显示 `unproven`。未验证、capability 与自报来源不生成 scope，判决保持 `insufficient-evidence`。

scope 只描述声明过的任务、模型、宿主、工具面、轮次、场景摘要与有界 workload 投影，不包含 prompt、expect、answers、工具输出或聊天原文；固定边界明确不声称整体生产收益。scope 不参与任何门禁或判决，不改变持久化 schema 与 schema 版本、工具面或旧记录字节。

canary 与晋升后的真实使用验证只重放确定性 functionalCheck、工具 samples 或声明 workload，不调用模型桥，无需模型即可完成。评估 CLI 未被宿主运行时加载。

## 7. 固定产物与验收记录

本文描述实现与边界。`0.8.0` 的固定产物、固定点摘要与十四宿主真实隔离验收记录（含安装后零模型 evaluation CLI 步骤）由 `RELEASE.md` 发布流程生成并记录，以 `release/manifest.json` 与 `docs/evidence/dsh-<host>.json` 为准；真实模型 `run` 成本观察与发布后三 profile 本机升级以对应验收记录与证据文件为准。
