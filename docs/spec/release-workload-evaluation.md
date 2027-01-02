# 发布资产内真实工作负载评估与证据适用范围（SPEC）

- 文档状态：设计契约；本文件由 planning 角色编写，不表示任何实现、测试、发布或验收已经执行。
- 基线：隔离 worktree，版本 `0.7.0`，HEAD `8b68e5ac`；目标版本 `0.8.0`（L 级，新分发功能）。
- 依据：T3 任务简报、用户最终补充约束、Lead 任务卡/设计基线（调研结论 1–4）、仓库 `AGENTS.md`、`RELEASE.md`、`README.md`、`COMPATIBILITY.md`，以及下列代码只读核对：`scripts/acceptance/task-benefit.mjs`、`scripts/acceptance/model-bridge.mjs`、`scripts/acceptance/run-task-benefit-loop.mjs`、`lib/orchestrator.js`、`lib/desktop-task-host.js`、`lib/promoted-sharing.js`、`lib/self-evolution-review.js`、`scripts/release/verify-package.mjs`、`scripts/release/verify-syntax.mjs`、`scripts/release/release-lib.mjs`、`test/desktop-task-host.test.mjs`、`test/task-benefit-*.test.mjs`。
- 实际采用的 planning 参考：`~/.agents/skills/t3-planning/SKILL.md`、`references/plan.md`、`references/templates.md`（未读 `domain-skills.md`；本任务不涉及共享技能改动）。
- 边界：本轮只写并提交本 SPEC；未运行测试、未运行真实模型/宿主验收、未读取正式数据根、密钥、用户会话或工具参数。

## 1. 背景与任务目标

当前 `dsh-evolution` 的真实工作负载（task-coupled）证据只能由 `scripts/acceptance/task-benefit.mjs` + `model-bridge.mjs` 产出，它依赖仓库相对路径、`scripts/acceptance/fixtures`、仓库验收脚本与 macOS Desktop 固定路径；普通用户从 GitHub Release 安装 tarball 后无法直接发起真实工作负载评估，只能克隆仓库或复用验收资产。证据聚合在 `<channelHome>/storages/evolution/desktop-tasks/task-evidence/<taskId>.json`，由 Desktop 任务宿主按 plan 绑定后交给 kernel `validateTaskBenefit()`；晋升结论目前记录判决与有限 probe 摘要，但不统一说明“这份收益证据覆盖的任务/模型/宿主/工作负载范围”。

任务目标（引用简报关键句）：

- “让安装 GitHub Release tarball 的用户无需克隆仓库即可由用户主动发起真实工作负载评估并产出 Desktop 内核认可的证据”；
- “在不放宽既有晋升门禁与证据标准的前提下，降低重复验证成本和 Token 消耗，提供可复用的代表性评估资产，并让晋升结论明确适用范围、避免以局部结果冒充整体收益”；
- “保留现有 8 项晋升门禁、真实工作负载对照、所有者显式确认、canary/回滚以及 Desktop 作为唯一晋升权威”；
- “不要增加预算预确认、Token 硬上限或额外审批步骤；用户只要求‘不要自动运行进化，用户想进化时自己主动发起/选择’”。

## 2. 目标与不做

### 2.1 目标

1. 随官方 GitHub Release tarball 分发一个**显式 operator CLI**（`dsh-evolution-evaluate`，实现 `evaluation/cli.mjs`）和随包 `evaluation/` 资产目录；不是宿主插件，不进入 `cordis.patch.yml`、`lib/index.js` 注入或宿主工具面。
2. 把 `scripts/acceptance/model-bridge.mjs` 与 `scripts/acceptance/task-benefit.mjs` 的核心逻辑抽到随包 `evaluation/` 唯一实现；`scripts/acceptance/` 保留薄重导出/兼容 CLI 包装，现有验收与测试 API 保持。
3. 提供可复用代表性工作负载资产（`line`、`capped`、`repair-line`）与零模型子命令 `scenarios` / `check` / `prepare` / `validate`；`run` 由用户显式调用，只执行一次现有 pilot isolation preflight + 2×runs 真实配对会话（保留有限重试与早停），写出可被 Desktop 内核校验、与候选/任务/计划绑定的 artifact。
4. CLI 与资产带版本和逐文件摘要校验（`evaluation/manifest.json`），每次启动及 `pack:check` 校验；篡改、缺文件、版本漂移 fail-closed。
5. 让晋升记录（decision、archive、sidecar、rollback receipt、抗毁恢复、shared published record、统一审查）带可选、由 kernel 派生的 `evidenceScope`，只描述已验证来源的适用边界，不放宽任何 gate、不把局部结果说成整体收益；旧记录无字段时逐字节不变。
6. 补齐单元/集成/静态无自动路径测试、文档、版本、`pack:check`、真实宿主验收、发布流程与三 profile 升级验收的记录要求。

### 2.2 不做

- 不改持久化 schema / `user_version`、storage aggregate schema、共享经验库 schema 1/2、12 个工具名与参数结构、8 项无条件晋升门禁、条件门禁（`workflowBenefit` / `taskBenefit` / `qualityControl`）或宿主兼容集合；不新增 DSH 核心改造、插件市场或额外控制面。
- 不放宽 `validateTaskBenefit()` 或 Desktop 任务宿主绑定规则；不用前筛、缓存复用、抽样或一次性通过冒充正式晋升证据；不以局部评估资产结果宣称整体生产收益。
- 不新增后台定时器、轮询、watcher、自动探测后自动跑 Trial、自动 `delegate` / `confirm`、自动消耗模型的持续循环或自动重试外循环。
- 不增加预算预确认、Token 硬上限、额度审批或额外人工审批步骤；用户在 `run` 时显式发起一次即执行，不提示确认预算、不限制 token 上限。
- 不引入新的外部模型提供商；继续使用现有本地 `opencode` 模型桥与现有 Desktop/ACP 宿主路径；不上传任务内容、工具参数、prompt/expect/answers/聊天正文，不跨机器同步；保持同机、同用户、同 `DSH_HOME` 隔离规则。
- 不发布 npm 包；发布仍走 GitHub Release tarball；不手改 `release/` 固定产物；不自动 tag/公开 Release/推送/push（需明确授权）。
- 不整目录打包 `scripts/acceptance/` 验收 harness、fixtures 或 repo-only 脚本；`evaluation/` 只包含运行评估必需的模块、资产和 manifest。
- 不默认改 model-bridge 的 prompt 语义或缩短 transcript（如需改变必须独立版本化并重测，本版不做）。
- 不修改共享经验结论行形状、不延长 canary 等待逻辑、不把 `evidenceScope` 当作门禁输入或评分来源。
- 不改 `lib/dockyard-domain/continuous/` 或 `governance/` 接线状态；不删除、不重写历史归档或证据。

## 3. 约束、假设与风险

### 3.1 约束

- 同机同用户同 `DSH_HOME`：`run` 的 `--home` 必须是临时目录下的隔离 home（沿用 `assertIsolatedHome`、`assertIsolatedTarget`、symlink/hop 逐组件解析与拒绝正式 `~/.dsh`）；只有最终 artifact 写入可通过 `--channel-home` 指向读取证据的 Desktop home，或通过 `--out` 留在隔离 home；二者互斥，channel 必须是已存在真实目录且不得等于/位于隔离 home 内。
- 隐私与权限：artifact 仅保留既有绑定摘要、计数与脱敏后的有界字段（真实 artifact 不含 prompt/expect/answers 原文、聊天记录、工具正文）；`evidenceScope` 只含 id、模式、版本、摘要、轮次/会话计数与固定边界文案；工具输出、日志摘要均有界。不读取正式用户数据或密钥补齐测试/验收，只用临时 home 与隔离 runtime。
- 分发约束：`package.json#files` 纳入 `evaluation/`；`bin` 增加 `dsh-evolution-evaluate`；不加入 `exports`、`cordis.patch.yml`、`lib/index.js` 注入或任何宿主 loader entry；`scripts/release/verify-syntax.mjs` 要求随包模块相对 import 目标也在随包集合，因此 `evaluation/` 模块只 import `evaluation/` 随包文件、`lib/` 随包文件或 Node 内置模块，绝不 import `scripts/acceptance/`。
- 提交顺序：分发文件改动先跑聚焦测试并本地提交；`npm test` 带堆上限（`NODE_OPTIONS=--max-old-space-size=4096`），不得裸跑、不得用临时下载的 Node 发行版；`test/release-pin.test.mjs` 在未提交树上按预期失败。
- 版本与文档受 `scripts/release/verify-package.mjs` 断言：README 含当前版本与全部 14 个宿主版本、安装/doctor/升级/回滚/卸载文案；COMPATIBILITY 含全部宿主；CHANGELOG 含 `## 0.8.0`；`package-lock.json` 与 `package.json` 版本、依赖声明及根 `bin` 同步。
- 外部写入（push、tag、Release、`release:publish`、正式 profile 升级）必须明确授权并记录实际执行；`docs/evidence/` 与固定产物不得编造。

### 3.2 假设

- A-1：现有 `opencode` CLI 与本地 Desktop 应用（macOS 标准路径，可用 `--binary`/`--cli` 覆盖）是评估用户已有环境；沿用现有 `DEFAULT_BRIDGE_MODEL`，不新增 provider。无法定位 Desktop/CLI 或 transport 失败时 `run` 以非零退出且不写 `complete` artifact。
- A-2：代表性场景 `line` / `capped` / `repair-line` 的规则可从 `scripts/acceptance/run-task-benefit-loop.mjs` 与两个 `.host` fixture 迁移/固定为随包资产；场景只提供可复用的**候选与任务生成规则**，每次 `prepare` 用新随机 sentinel 生成新任务，旧证据、旧 sentinel、旧 artifact 不被复用为正式证据。
- A-3：`decision.evidenceScope` 为加法可选字段，不进入 `promotionGates`、`classifyExperimentDecision` 判决逻辑或任何门禁布尔值；旧记录无字段时 decision/archive/sidecar/shared record 保持原字节语义（历史 decision 精确字节测试需按新增字段的预期更新，但旧 fixture 渲染不得变）。
- A-4：评估 CLI 在安装后的包目录内可直接运行；用户文档给出通过 bin 或 `node <已安装包>/evaluation/cli.mjs` 的调用方式，无需仓库检出（不同安装布局的 bin PATH 可见性需在文档与真实验收中确认）。
- A-5：`validate` 的零模型“宿主绑定”指读取本地已安装 Desktop 包版本（`readDesktopVersions` 在 `ELECTRON_RUN_AS_NODE=1` 下执行只读 node 脚本，不启动模型/交互）或用 `--binary` 指定二进制；若宿主版本不可证明则 fail-closed，不猜测。
- A-6：现有 `test/task-benefit-*.test.mjs`、`test/desktop-task-host.test.mjs`、`test/promoted-sharing.test.mjs`、`test/self-evolution-review.test.mjs` 的公开导出/错误码/文案断言可通过薄重导出与共享校验模块保持；如有精确 decision 字节断言，只更新因新增已验证 `evidenceScope` 导致的预期，历史无字段渲染保持逐字节。

### 3.3 风险

- R-1（高）：抽离 2200+ 行 task-benefit 与 650 行 model-bridge 到随包模块时，容易漏导出、破坏既有验收 CLI 的参数/报错语义、或引入非随包相对 import。缓解：阶段 P2/P3 只移动实现、保持原导出面与 CLI 兼容包装，用现有 4 个 task-benefit 测试文件与 `verify-syntax` 兜底；不新增重复实现。
- R-2（高）：Desktop 任务宿主的 artifact 绑定校验与 CLI `validate` 若各写一份会产生漂移。缓解：阶段 P1 把纯绑定校验抽到 `lib/desktop-task-evidence.js` 唯一实现，宿主与 CLI 共用，并保留宿主原有 `E_DESKTOP_TASK_EVIDENCE_*` / `E_DESKTOP_BENEFIT_UNPROVEN` 分类与顺序。
- R-3（中）：`evidenceScope` 穿过 decision 多处写入路径（当前 `classifyExperimentDecision()` 的调用点：measure、revert、promotion-gates、promotion、恢复/自主测量；以及 `!record.decision` 条件路径、rollback receipt 重建的最小 decision、`safeDecisionForPersistence` 两处 archive 渲染、snapshot/sidecar/hydrate/merge）时容易在某路径丢失。缓解：派生集中在一个纯函数，在 `classifyExperimentDecision` 返回对象内生成；为所有持久路径逐一写保留测试（含 receipt/重启重建与旧档字节不变）。
- R-4（中）：`promoted-sharing.js` 的 `validateSharedRecord` 加可选字段校验若过严会拒绝旧记录，`mergeSharedRecord` 若覆写会丢已有范围。缓解：缺省合法、只校验出现时的有界形状、不改 `schemaVersion`；重发缺省保留 existing，有缺失时从 sidecar/decision 取；旧记录字节 pin 与回归测试。
- R-5（中）：场景资产与现有 repo fixture/验收脚本漂移。缓解：`evaluation/assets` 为随包权威副本，P4/P5 测试断言与 repo fixture 字节相等；现有 `run-task-benefit-loop.mjs` 不因本轮重排（避免打破其 source-text 回归），新 CLI 使用 evaluation 场景定义并测试关键规则一致。
- R-6（中）：真实模型会话耗时/花费与网络/Provider 波动。缓解：`run` 只有一次 preflight + 最小 2×runs，保留现有早停/有限重试；先用零模型子命令和注入 stub 测试，再用真实隔离验收；失败不完整非零退出且不可被当作证据。
- R-7（中）：14 宿主真实验收与发布固定点需要完整环境与授权，且加 `evaluation/` 改变内容摘要会令旧固定点失效；在本轮完成前必须以真实执行结果更新。缓解：按 `RELEASE.md` 与 `AGENTS.md §7.1` 顺序执行；未执行项在交付回报中显式列出，不写“已完成”。
- R-8（低）：`capped` 场景要求 `maxToolText=72000` 等 transport 限制、repair-line 的 `control.json` workload 和 `functionalChecks` resultPath 若与宿主实现不符会被拒绝。缓解：场景定义复制现有已验证规则并写绑定摘要/测试；在真实宿主验收中覆盖 plan 生成与宿主接受（或按现有 probe 证据对照）。
- R-9（低）：安装后 `bin` PATH 或 profile 目录布局差异导致用户找不到 CLI。缓解：README 同时给出 `dsh-evolution-evaluate` 与直接 `node <已安装包>/evaluation/cli.mjs` 两条路径，真实安装验收从隔离安装目录直接调用。

## 4. 方案与取舍

### 4.1 评估资产分发方式

- 方案 1（采用）：随包 `evaluation/` 目录 + 显式 CLI `bin: dsh-evolution-evaluate`（`evaluation/cli.mjs`）；核心逻辑从 `scripts/acceptance` 抽成随包唯一实现，旧脚本保留薄包装。CLI 不在 `exports` / `cordis.patch.yml` / `lib/index.js`，宿主运行时不加载；用户显式运行 `scenarios/check/prepare/run/validate`。
- 方案 2（拒绝）：把 `scripts/acceptance/` 整目录或精简 harness 加入包。它携带 repo 相对路径、fixtures、Desktop/CLI 硬编码假设、验收 loop 的 discovery/negative/consumer 额外模型轮次与大量与普通用户无关的文件；复制一份会产生第二套实现与漂移。
- 方案 3（拒绝）：工具只放 GitHub 仓库，由用户下载独立脚本运行。无法把工具版本/摘要绑定到已安装包，增加第二个下载信任通道，验收无法证明“发布资产内工具与内核契约匹配”。

### 4.2 证据适用范围

- 方案 1（采用）：kernel 在 `classifyExperimentDecision()` 中按已验证来源派生可选 `decision.evidenceScope`（task-coupled / workflow probe / 工具级 probe），仅有已验证来源时生成；通过既有 decision 持久链（archive、sidecar、snapshot、hydrate、merge、rollback receipt、stable 重建）保留；shared published record 顶层可选 `evidenceScope`（validate 允许并校验出现时的形状、merge 缺省保留、重发从 sidecar/decision 取）；`self-evolution-review` 只读有界投影。不改 `promotionGates` 输入、不改 storage schema、不改 `schemaVersion`。
- 方案 2（拒绝）：只在审查/导出时即时计算，不持久化。重启、归档重建、共享发布或跨入口读取时来源丢失，无法让晋升记录本身明确适用范围。
- 方案 3（拒绝）：新增顶层 `record.evidenceScope` / 新 storage schema 字段。会改持久文档形状与 strict aggregate schema，扩大兼容与迁移风险；且 decision 已经是结论的唯一持久载体，挂在 decision 上语义自然、旧档无字段可逐字节不变。
- 方案 4（拒绝）：把 `evidenceScope` 作为 gate 或 `classifyExperimentDecision` 判决输入。会改变门禁语义，与“不放宽、不替代证据标准”冲突；本设计只描述、不参与判定。

### 4.3 降本机制

- 方案 1（采用）：零模型子命令把准备/校验/复核从真实模型调用中分离；`run` 复用现有一次 preflight + 2×runs + 既有早停/有限重试，不执行仓库验收 loop 的额外 discovery/negative/consumer 模型轮次；默认拒绝覆盖已有 `complete` artifact（显式 `--replace` 才允许），避免误重跑；报告真实分项模型调用次数与 token 用量，测试以桩/子进程断言零模型子命令的调用数为 0。
- 方案 2（拒绝）：降 prompt/transcript、缓存模型回复或抽样会话。会改变测量语义与正式证据标准；本版不改 bridge prompt，不把缓存/复用当证据。

### 4.4 具体数据形状（短说明，不写实现代码）

- `evaluation/manifest.json`：`{ schemaVersion: 1, toolVersion: "0.8.0", fileCount, files: [{ path, sha256 }], scenarios: [{ id, digest, assets: [...] }] }`；覆盖 `evaluation/` 除自身外全部随包文件（含 `cli.mjs`、核心模块、assets、manifest.mjs），路径为包内相对路径、不含绝对路径；`manifest.mjs` 提供计算与校验函数。
- 场景定义：`{ id: "line"|"capped"|"repair-line", lossKind, forbiddenReadText, maxToolText?, candidateAsset, taskMode, planRules }`；`prepare` 每次用 `crypto.randomBytes` 生成新 sentinel（与旧证据/旧 task 不共享），生成 fixtures、`task.json`（`id/prompt/expect/answers/reads/mode`）、`plan.json`（`proposal`、`composition.code.host`、`verification.task/functionalChecks/workload/observations`、`requestedTargetProfiles`）与 `binding.json`（task/plan/candidate sha256、scenarioId/scenarioDigest、maxToolText、runs）。
- CLI 子命令：`scenarios`（零模型列表/摘要）；`check --workspace <dir>`（零模型静态校验 task/plan/candidate/路径/隔离 home/版本与场景摘要/绑定，输出 `modelCalls: 0`）；`prepare --scenario ... [--task-id] [--runs 3-5] [--work]`（零模型生成新 workspace）；`run --workspace <dir> --home <isolated-home> (--channel-home <dsh-home>|--out <artifact.json>) [--replace]`（用户显式触发一次真实配对评估）；`validate --workspace <dir> --artifact <path> [--binary]`（零模型 kernel+共享绑定校验，不写盘）。所有子命令退出码 0 成功、1 拒绝/校验失败/运行不完整、2 用法或不可用；每次启动先校验 manifest 与 `package.json` 版本。
- Artifact 契约不变（`schemaVersion:1`、`kind:"paired-real-session"`、`complete`、`taskId`、`task{id,promptSha256,expectSha256,answersSha256?,mode}`、`candidateHostSha256`、`model`、`host{dsh,cordis}`、`runs`、`baseline/candidate`、`adoption`、`rounds`、`tokenBasis` 等）；CLI `run` 只额外输出运行报告/审计字段（`modelCalls` 分项、token usage、earlyStop/attempt 信息），不删减既有字段、不把报告写进 artifact 通道路径。
- `decision.evidenceScope`（仅已验证来源生成，加法可选）：
  - 公共：`{ version:1, source, proven:<decision.kind === "benefit">, outcome:<decision.kind>, boundary:<固定有界说明> }`；
  - task-coupled：`kind:"task-coupled"`、`taskId`、`task{id,mode,promptSha256,expectSha256,answersSha256?}`、`improvement`、`model`、`host{dsh,cordis}`、`runs{baseline,candidate}`、`sessions{baseline,candidate}`、`candidateHostSha256`、`benefit`、`regression`、可选 `qualityBenefit`；
  - workflow probe：`kind:"comparative-workload"`、`scenarioId`、`scenarioDigest`、`versions`、`benefitKind`、`workload`（id/有界摘要）、`sampleDigest`；
  - 工具级 probe：`kind:"probe-derived"`，无 `workload`，`boundary` 明确“仅单工具前后对照，不声称工作流/整体生产收益”；
  - 无已验证来源（capability/自报）：不生成 `evidenceScope`，decision 保持 `kind:"insufficient-evidence"` 与既有 reason；审查输出将缺失 scope 显示为 `unproven`；`evidenceScope` 永不包含 prompt/expect/answers/工具正文/聊天正文等原文。

## 5. 阶段与任务

> 原则：每阶段尽量 ≤3 个文件（含测试文件）；有依赖的串行，无依赖的显式标“可并行”。阶段验证命令见 §7。P9 与 P1–P8、P10/P11 与 P12 可在各自依赖满足后并行。

| 阶段 | 目标 | 涉及文件/模块 | 依赖与并行 | 验证方式 |
| --- | --- | --- | --- | --- |
| P1 | 抽取 Desktop 任务证据共享绑定校验，供宿主与 CLI `validate` 共用；不改错误码与校验顺序 | `lib/desktop-task-evidence.js`（新）；`lib/desktop-task-host.js`；`test/desktop-task-host.test.mjs` | 无；可与 P2/P4/P9 并行 | 聚焦 `node --max-old-space-size=4096 --test test/desktop-task-host.test.mjs`；确认 taskId/candidate/prompt/expect/answers/runs/mode/incomplete/missing 各拒绝路径与成功绑定通过共享函数和宿主两条路径；`assertTaskEvidenceModeBinding` 仍从宿主可导入 |
| P2 | model-bridge 核心移入随包 `evaluation/bridge.mjs`；旧脚本变薄重导出；保持全部导出与零自动调用 | `evaluation/bridge.mjs`（新）；`scripts/acceptance/model-bridge.mjs`；`test/task-benefit-producer.test.mjs`（加导出同一性/无 repo 相对依赖断言） | 无；可与 P1/P4 并行 | `node --check` 两文件；`node --max-old-space-size=4096 --test test/task-benefit-concurrency-preflight.test.mjs test/task-benefit-producer.test.mjs`；确认包装 re-export 与原函数相等 |
| P3 | task-benefit producer/CLI 核心移入随包 `evaluation/producer.mjs`；旧脚本变薄重导出并保留现有验收 CLI 行为（usage、别名/软链入口、--home/--task/--candidate-host/--task-id/--runs/--concurrency/--serial/--out/--report/--channel-home）；增加 CLI 可用的 `modelCalls`/usage 报告字段与可选“拒绝覆盖 complete artifact”守卫参数（默认保持旧调用行为） | `evaluation/producer.mjs`（新）；`scripts/acceptance/task-benefit.mjs` | 依赖 P2；可与 P4/P5/P9 并行 | `node --max-old-space-size=4096 --test test/task-benefit.test.mjs test/task-benefit-producer.test.mjs test/task-benefit-concurrency-preflight.test.mjs test/task-benefit-repair-loop.test.mjs`；确认旧 CLI 参数/错误文案与隔离规则不变 |
| P4 | 把两个候选 host 源码作为随包权威资产（与现有 repo fixture 字节一致） | `evaluation/assets/complete-read-line.host`（新）；`evaluation/assets/complete-capped-read.host`（新） | 无；可与 P1/P2 并行 | `node` 读取两对文件比对 sha256 相等；`test/capped-read-candidate.test.mjs` 仍通过 |
| P5 | 三个代表性场景定义与生成规则（line/capped/repair-line：prompt/expect/answers/reads、functionalChecks、repair-line `control.json` workload、capped `maxToolText=72000`、随机 sentinel、plan/binding 生成），零模型纯函数 | `evaluation/scenarios.mjs`（新）；`test/task-benefit-repair-loop.test.mjs`（补资产字节一致/场景生成/随机 sentinel/绑定规则断言） | 依赖 P4；可与 P2/P3/P9 并行 | 聚焦 `node --max-old-space-size=4096 --test test/task-benefit-repair-loop.test.mjs`；断言两次生成 sentinel 不同、plan task 摘要与 task/answers 绑定、candidate host sha 绑定、repair-line 有 control workload、capped 规则 maxToolText |
| P6 | 零模型准备与校验模块：workspace 生成/读取、隔离与 channel 规则复用、manifest 校验调用、kernel `validateTaskBenefit` + 共享绑定校验复核、用户 CLI 五个子命令（懒加载 producer/bridge，仅 `run` 路径可触发模型；不自动 delegate/confirm/启动 Desktop） | `evaluation/prepare.mjs`（新）；`evaluation/verify.mjs`（新）；`evaluation/cli.mjs`（新） | 依赖 P1（共享绑定）、P3、P5；可与 P9 并行 | `node --check` + 模块导入 smoke；`scenarios`/`prepare`/`check`/`validate` 注入 stub 断言模型调用 0；`validate` 用合法/非法 fixture artifact 复核；暂不做真实模型运行 |
| P7 | 随包 manifest 模块、生成 manifest、`pack:check` 增补一致性检查 | `evaluation/manifest.mjs`（新，计算/校验函数，含 `--write` 生成入口）；`evaluation/manifest.json`（生成，不手改）；`scripts/release/verify-package.mjs` | 依赖 P2–P6（全部 `evaluation/` 文件已就位） | `node evaluation/manifest.mjs --verify`；改动任一 evaluation 文件/增加未列文件/改版本后 refuses；`pack:check` 在打包阶段验证 manifest version == package.version、文件集合 exact、逐文件 sha 与场景摘要一致 |
| P8 | 分发面接入与 CLI 重点测试：`package.json#files` 加 `evaluation`、`bin` 加 `dsh-evolution-evaluate`；`package-lock.json` 根 `bin` 同步；新增跨模块/独立进程测试文件（理由：CLI 进程、fixtures、独立 workspace、需要验证安装包消费路径） | `package.json`；`package-lock.json`；`test/release-workload-evaluation.test.mjs`（新） | 依赖 P6/P7；可与 P9–P12 并行（P12 依赖本阶段） | `node scripts/release/verify-syntax.mjs` 通过（evaluation 所有相对 import 目标均在随包集合）；聚焦该测试文件：零模型子命令 0 调用、manifest/版本/缺文件/篡改拒绝、随机 sentinel 不复用、`run` stub 精确 1 次 preflight + 2×runs、早停不再跑剩余会话、默认拒绝覆盖 complete 需 `--replace`、`validate` 接受/拒绝绑定与无 benefit、无后台/无自动入口静态断言 |
| P9 | kernel 派生、持久化与渲染 `evidenceScope`；不改变任何 gate/判决；历史无字段字节不变 | `lib/orchestrator.js`；`test/evolution-quality-evidence-authority.test.mjs`；`test/evidence-persistence.test.mjs` | 无（可与 P1–P8 并行）；P10/P11 依赖本阶段 | 聚焦两测试文件 + `test/orchestrator-durability-stable-commit-evidence.test.mjs` 回归；覆盖 verified task-coupled/workflow probe/tool probe 派生字段、unverified/自报无 scope、proven 仅 benefit、各 decision 写入路径（measure/revert/promotion-gates/promotion/recovery）一致；archive `## Evidence scope` 条件渲染，旧无字段/无 decision 档案逐字节不变；sidecar/snapshot/hydrate/merge/rollback receipt 最小 decision/stable 重建均保留 scope；metadata 6 字段/json-v1 不破坏 |
| P10 | shared published record 可选 `evidenceScope`：validate 允许并校验出现时形状、build 从 decision/sidecar 取值、merge 缺省保留 existing、scan candidates 透传；旧记录/schemaVersion 不变 | `lib/promoted-sharing.js`；`test/promoted-sharing.test.mjs` | 依赖 P9；可与 P11/P12 并行 | 聚焦 `test/promoted-sharing.test.mjs`；旧无字段记录 validate/merge/字节不变；新记录 round-trip 保留 scope；畸形 scope 拒绝；重发不丢已有 scope |
| P11 | 统一只读审查输出有界 `evidenceScope`（缺失显示 unproven；不读原始任务文本、不放大小上限） | `lib/self-evolution-review.js`；`test/self-evolution-review.test.mjs` | 依赖 P9（P10 可选同期货）；可与 P10/P12 并行 | 聚焦 `test/self-evolution-review.test.mjs`；对带/不带 scope 的 sidecar/shared 投影字段与有界性、旧输出形状回归 |
| P12 | 真实宿主验收增加“安装 tarball 后从已安装包零模型运行 evaluation CLI”步骤（不改变宿主工具面；repo-only 脚本不随包），并在测试中断言验收步骤存在、CI/宿主矩阵不变 | `scripts/acceptance/run-host-acceptance.mjs`；`test/release-workload-evaluation.test.mjs`（扩展静态/验收形状断言） | 依赖 P8；可与 P10/P11 并行 | `node --check scripts/acceptance/run-host-acceptance.mjs`；聚焦测试；真实隔离宿主验收时执行（见 P15） |
| P13 | 版本号与变更日志切片一：`0.8.0` | `package.json`；`package-lock.json`；`CHANGELOG.md` | 依赖 P8–P12 功能与测试稳定；可与 P14 同切片并行（不同文件） | `node --check`/JSON parse；聚焦 `test/release-pin.test.mjs`（未提交/固定点更新前按预期）；`node scripts/release/verify-package.mjs` 的 lock 版本/声明检查在提交后按阶段执行 |
| P14 | 用户文档与兼容/发布文档切片一：README 安装/doctor/升级/回滚/卸载 + 评估 CLI 用法与无自动运行/成本/隐私/证据范围边界 + 0.8.0 + 14 宿主；COMPATIBILITY 版本/宿主表；RELEASE 当前版本与验收小节 | `README.md`；`COMPATIBILITY.md`；`RELEASE.md` | 依赖 P8–P12；可与 P13 并行；文档断言由 P15 校验 | `node scripts/release/verify-package.mjs` 文档检查（版本/宿主/关键命令词）在固定点阶段最终验证；人工复核无本机路径/凭据/未执行“已完成”表述 |
| P15 | 发布固定点、真实宿主验收与交付（生成物/人工/外部写入，不是手工编辑阶段） | 生成/更新：`dist/`（本地不入库）；`release/dsh-evolution-0.8.0.tgz`、`release/manifest.json`、`release/SHA256SUMS`；`docs/evidence/dsh-<14 hosts>.json`；随后 PR/tag/draft Release/三 profile 升级证据 | 依赖 P13+P14 先本地提交切片一；需授权与完整环境；发布/推送/tag/正式升级为人工发布阶段 | 见 §7.2 固定序列与证据计划；未执行项在交付中如实列出 |

> P15 的 `release/` 文件与 14 份 `docs/evidence/*.json` 数量超过 3，因为它们是固定产物/验收生成物；严禁手工编辑，只能由 `npm run release:pack`、真实宿主验收、`npm run release:publish -- --force` 生成；验收按已声明 14 宿主执行且不减少矩阵。

## 6. 适用技能/参考

- 已采用：`~/.agents/skills/t3-planning/SKILL.md`、`references/plan.md`、`references/templates.md`。
- 仓库合同：`AGENTS.md`（不变量 1–17，尤其 4 证据权威、5 显式确认、6 不自动上生产、8 脱敏边界、10 发布字节固定、11 残件、12 特殊键、14 journal 自证、16 retention、17 shared schema）、`RELEASE.md`（§4 验收、§7.1/7.2 序列）、`README.md`/`COMPATIBILITY.md` 文档断言、`docs/design/task-coupled-evidence.md`、`docs/audit/2026-11-24-task-benefit-loop.md`、`docs/audit/2026-11-24-evolution-loop-cost-research.md`（实施阶段先读再改对应模块）。
- 不涉及共享技能或 `t3-craft` 领域参考；无需额外技能安装。

## 7. 验收清单（逐条对回简报/Lead 基线）

- **A1（无仓库检出可用）**：从官方 tarball 安装后的用户可按 README 以 bin 或 `node <已安装包>/evaluation/cli.mjs` 调用 `scenarios`/`check`/`prepare`/`validate`，不依赖仓库相对路径、仓库 fixtures 或未随包脚本；真实宿主验收从隔离安装目录执行该路径并通过。对回简报“安装官方 tarball 的用户不克隆仓库即可按文档由自己主动发起可验证评估”。
- **A2（资产随包且带版本/摘要校验）**：`evaluation/` 在 `package.json#files` 中；`evaluation/manifest.json` 的 `toolVersion` 与 `package.json` 版本一致，逐文件与场景资产 sha256 可校验；缺文件、改字节、额外未列文件或版本漂移均拒绝并退出非零；`pack:check` 增补检查断言这些事实；`evaluation` 不出现在 `exports`/`cordis.patch.yml`/`lib/index.js`，宿主 12 工具与注入集合不变。对回“评估工具随发布资产交付并带版本/摘要校验，不作为宿主运行时插件加载”。
- **A3（代表性资产与重用安全）**：`line`、`capped`、`repair-line` 可从 `scenarios` 零模型列出并有明确 lossKind/taskMode/资产摘要；`prepare` 每次生成新的密码学随机 sentinel 与新 fixtures/task/plan/binding 摘要，不复用旧 sentinel/旧 artifact；规则覆盖 prompt/expect/answers/reads、functionalChecks（read 路径与 expected）、repair-line `control.json` workload、capped `maxToolText=72000`；随包 assets 与现有 repo fixture 字节一致（防漂移）。对回“提供可复用的代表性评估资产”。
- **A4（零模型准备与静态校验）**：`scenarios`/`check`/`prepare`/`validate` 在测试桩与真实子进程监测下模型调用数为 0，并报告 `modelCalls: 0`；`check` 校验 task/plan/candidate 绑定、路径规范化/workspace 边界、隔离 home 与正式 `~/.dsh` 拒绝、`channelHome`/`out` 互斥与逃逸、版本绑定与场景资产摘要；`prepare` 只写隔离 workspace，不写 artifact、不 delegate、不启动 Desktop。对回“由用户主动发起可验证评估并产出可被 Desktop 内核校验且绑定候选的真实证据”的准备与静态可验证性。
- **A5（真实 run 语义与成本边界）**：`run` 由用户显式调用，只执行 1 次 pilot isolation preflight + 2×runs（3–5）真实配对会话，保留原有有限 session 重试与早停；不执行 discovery/negative/consumer 额外模型轮次；默认拒绝覆盖已有 `complete` artifact（需显式 `--replace`，拒绝发生在 preflight/模型调用前）；成功产出既有契约 artifact 并写入 `<channelHome>/storages/evolution/desktop-tasks/task-evidence/<taskId>.json`（0600 原子写、目录防 symlink 逃逸）或隔离 `--out`，失败/不完整非零退出且不能作为有效证据；输出分项实测 `modelCalls` 与真实 token usage；`channelHome`/`out` 规则沿用且不能指正式 `~/.dsh` 作为隔离 home；不自动 delegate/confirm/启动 Desktop。对回“降低重复验证成本和 Token 消耗”“不新增预算预确认/Token 硬上限/额外审批”。
- **A6（validate 使用 kernel+宿主共享规则）**：`validate` 不写盘、零模型；对合法绑定完整 artifact 通过（`ok/binding/kernel/benefit` 全部），对 candidate host、taskId、task id、prompt/expect/answers 摘要、runs、mode、task host dsh/cordis applicability、incomplete、缺失文件、无 benefit 等逐项拒绝并给出原因；使用 `lib/desktop-task-evidence.js` 与 `validateTaskBenefit()` 的同一实现，并以 Desktop host fixture/集成测试证明宿主也接受/拒绝同一组绑定。对回“产出可被 Desktop 内核校验且绑定候选的真实证据”“不放宽证据标准”。
- **A7（既有权威与门禁不变）**：8 项无条件门禁、`workflowBenefit`/`taskBenefit`/`qualityControl` 条件门禁、`confirmation:true` 唯一生产条件、canary/rollback、Host-only 晋升、Desktop 唯一晋升权威、真实工作负载对照与 owner 确认不变；legacy 自报/capability/前筛/复用/抽样不成为正式证据；既有 task-benefit/kernel/desktop/quality evidence 测试回归通过，新增集成证明接受已绑定真实 artifact 并拒绝负面对照（缺/错/无收益/未采用/不完整）。对回“保留既有 8 项门禁、真实工作负载对照、所有者显式确认、canary/回滚以及 Desktop 作为唯一晋升权威”“不得以前筛、复用或抽样结果冒充正式晋升证据”。
- **A8（可验证降本）**：单测/子进程监测证明零模型子命令 0 调用；`run` stub 计数证明只做 1 次 preflight + 2×runs 会话（含重试/早停规则）；早停在剩余会话不可能满足 admission 时不再发起后续会话；覆盖拒绝避免重复模型花费；报告展示分项模型调用与真实 usage；文档写明收益边界（仅相对仓库验收 loop 的额外轮次与重复验证，不改正式证据标准、不默认缩短 prompt、不主张整体收益）。对回“在不放宽既有晋升门禁与证据标准的前提下，降低重复验证成本和 Token 消耗”“可验证的降本机制”。
- **A9（evidenceScope 派生与边界）**：kernel 从已验证来源派生可选 `decision.evidenceScope`：task-coupled 含 kind/task.id/mode/improvement/model/host{dsh,cordis}/runs/sessions/task 摘要/candidateHostSha256/benefit/regression/可选 qualityBenefit；workflow probe 含 evidenceKind/scenarioId/scenarioDigest/versions/benefitKind/workload 有界摘要/sampleDigest；工具级 probe 标 `probe-derived` 且 boundary 明确非工作流收益；`proven` 仅当 decision benefit；capability/自报不生成 scope 且保持 `insufficient-evidence`/unproven；固定 boundary 文案明确“仅限声明的代表性任务/模型/宿主/工具面观察，不声称整体生产收益”；不含 prompt/expect/answers/工具/聊天原文；不参与任何 gate/判决。对回“让晋升结论明确适用范围、避免以局部结果冒充整体收益”“晋升记录明确证据适用范围”。
- **A10（evidenceScope 持久/归档/旧字节）**：measure/revert/promotion-gates/promotion/recovery 等所有 `classifyExperimentDecision` 调用与 `!record.decision` 路径写入一致；snapshot、sidecar、hydrate、mergeEvidenceSources、rollback receipt（含仅由 journal 合成的最小 decision）与 stable 重建均保留 scope；两处 archive 渲染（`renderExperimentArchive` 与 `archive()` 内联同源）仅在存在 scope 时追加 `## Evidence scope` JSON 块；旧无字段 archive/decision/sidecar 逐字节不变，metadata 6 字段/json-v1 格式不变；domain-storage strict schema 不改。对回“晋升记录明确证据适用范围”与仓库不变量 2/4/12/14。
- **A11（共享发布与统一审查）**：`buildSharedRecord` 从 decision/sidecar 取可选 `evidenceScope`，`validateSharedRecord` 允许缺省并校验出现时形状、`mergeSharedRecord` 重发缺省保留 existing、`scanStableShareCandidates`/reconcile 透传；`schemaVersion` 与旧记录字节不变；`self-evolution-review` 只读有界投影 scope（缺省 unproven，不读原文）；`promotion.sharing`/doctor 一致不误报。对回“晋升记录明确证据适用范围”与跨入口一致。
- **A12（无自动运行、隐私与授权边界）**：静态+测试断言无新增后台 timer/watcher/自动探测/自动 Trial/自动 `delegate`/自动 `confirm`/自动模型循环；真实模型仅由用户显式运行 CLI `run` 或显式 Desktop 流程触发；晋升后 canary 观测/真实使用验证只重放确定性 functionalCheck/tool samples/workload，不调用模型桥/模型请求；artifact/scope/报告/日志不输出或上传 prompt/expect/answers/工具参数/聊天正文，不跨机同步、不新模型提供商，保持同机同用户同 `DSH_HOME`；不新增预算预确认/Token 硬上限/额外审批步骤。对回用户最终约束“不要自动运行进化，用户想进化时自己主动发起/选择”“保持既有隐私与权限边界”。
- **A13（测试覆盖与文件纪律）**：新增/并入测试覆盖 A1–A12 的可判定点：CLI 零模型与独立进程、manifest 篡改/版本/缺文件、assets 复用与随机 sentinel、producer 全导出回归、Desktop host+kernel 绑定接受/拒绝（共享实现 + 宿主 fixture）、降本计数/早停/不覆盖、evidenceScope 派生/持久/归档/共享/审查/旧字节、无自动模型路径；新建测试文件仅 `test/release-workload-evaluation.test.mjs`（跨模块 CLI/独立进程/独立 fixture 理由），其余并入既有测试文件。对回“补齐单测/集成测试”。
- **A14（版本、文档与 pack:check）**：`package.json`/`package-lock.json` 版本 `0.8.0`、根 `bin` 同步；CHANGELOG 含 `## 0.8.0 — 稳定版` 且只写实际完成内容；README 含当前版本、14 宿主、安装/doctor/升级/回滚/卸载说明，以及评估 CLI 用法、显式发起/无自动运行、成本边界、隐私边界、证据范围与 Desktop 交互顺序、CLI 不在宿主运行时加载、晋升后验证不耗模型；COMPATIBILITY 含版本与宿主；RELEASE 更新当前版本与验收/未核实小节；开发阶段 `pack:check` 与发布阶段 `pack:check -- --release` 按序列通过；文档无本机路径/凭据/未执行结论。对回“补齐文档、版本、manifest、SHA 与发布验收”。
- **A15（发布资产与真实宿主验收）**：按 RELEASE 序列生成两个逐字节相同 tarball；对全部 14 个声明宿主在隔离 `DSH_HOME` 运行真实安装验收并写 `docs/evidence/dsh-<host>.json`（含安装后从已安装 tarball 运行零模型 evaluation 子命令、工具面/宿主兼容性不回归的新步骤）；`npm run release:publish -- --force` 更新固定点；`npm run release:verify` 校验字节/内容摘要/条目/权限；`pack:check -- --release` 通过；`release/manifest.json`（版本、filename、sha256、contentSha256、entries、sourceCommit、verifiedHosts 14、evidence 14）与 `release/SHA256SUMS` 一致，且 `verifiedHosts` 等于 package 声明宿主；不手改固定点；真实宿主对 `evidenceScope`/无模型 canary 的结论以实际证据为准。对回“版本、manifest、SHA 与发布验收”“完成实现、测试、独立审核、PR 合并，并按既有发布流程发布新版本”。
- **A16（交付、发布与三 profile 升级验收）**：独立审阅绑定最终候选 HEAD；PR 合并（发布提交）；tag 后 release workflow 生成 **draft**，逐字节核对附件与 `release/SHA256SUMS`/manifest 后（明确授权下）公开；`verify-provenance` 通过；按 `AGENTS.md §7.2` 在获得授权且不打断活跃会话时完成桌面/ACP/Web 三 profile 升级前备份、官方 CLI 安装正式发布 tarball、核对版本/托管标记/数据摘要、真实入口取证（评估工具存在且非宿主插件加载、12 工具未变、既有 stable 插件无需 repair）、记录回滚方式；实际证据落地并在回报中区分已执行/未执行/未核实项。对回“PR 合并、新版本发布、本机三 profile 升级与验收完成，未验证项如实标注”。

## 8. 验证策略与证据计划

### 8.1 实际命令（仓库根执行）

- 聚焦单测示例（每阶段按需）：
  - `node --max-old-space-size=4096 --test test/desktop-task-host.test.mjs`
  - `node --max-old-space-size=4096 --test test/task-benefit.test.mjs test/task-benefit-producer.test.mjs test/task-benefit-concurrency-preflight.test.mjs test/task-benefit-repair-loop.test.mjs`
  - `node --max-old-space-size=4096 --test test/release-workload-evaluation.test.mjs`
  - `node --max-old-space-size=4096 --test test/evolution-quality-evidence-authority.test.mjs test/evidence-persistence.test.mjs test/orchestrator-durability-stable-commit-evidence.test.mjs`
  - `node --max-old-space-size=4096 --test test/promoted-sharing.test.mjs test/self-evolution-review.test.mjs`
- 打包/语法/清单：`node scripts/release/verify-syntax.mjs`（P8 起会覆盖 `evaluation/`）；`node evaluation/manifest.mjs --verify`；`npm run pack:check`（开发阶段，注意版本切片与固定点关系，旧固定点期间版本落差属预期；漂移只允许通过正式发布流程转绿）。
- 全量回归（硬性堆上限）：`NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test`；需要真实 Include 夹具时先装 `npm ci --ignore-scripts` 与 `test/fixtures/include-compat/{1.1.0,1.2.0,1.3.0}`（各自独立前缀）。不得裸跑 `npm test` 或临时下载 Node 发行版。
- 分发文件改动顺序（`AGENTS.md §5`）：先跑受影响聚焦测试 → 本地提交切片一（版本/文档）→ 全量回归 → 切片二 `npm run release:pack`（同次运行产出两个逐字节相同包）→ 各声明宿主隔离 `DSH_HOME`：`npm run acceptance:host -- --host <version> --out docs/evidence/dsh-<host>.json`（14 个宿主，不得触碰正式 `DSH_HOME`；需本地真实宿主与授权环境）→ `npm run release:publish -- --force` → `npm run release:verify` → `npm run pack:check -- --release`。
- 补丁/发布后：`node scripts/release/verify-provenance.mjs --tag v0.8.0 --require-source-commit`。
- 本机升级（Lead 交付阶段，需明确授权）：按 `AGENTS.md §7.2` 备份 profile 文件/promoted 记录（`event-bridge.key` 只记哈希不复制）→ 用文档化官方 CLI 逐 profile（desktop / acp / web）安装正式发布 tarball → 核对版本、托管标记块、数据摘要 → 在真实入口取证（工具面 12、无 evaluation 插件加载、stable 插件无需 repair、评估 CLI 零模型 `scenarios`/`check` 可运行）→ 记录回滚步骤与实际结果。

### 8.2 证据计划

- 单元/集成/静态证据：测试文件实际运行输出；新增 `test/release-workload-evaluation.test.mjs` 的测试名对回 A1–A14；现有回归测试文件全量通过记录。
- 零模型/降本证据：测试桩记录的 model/process 调用计数（零模型子命令=0，`run` stub=1 preflight+2×runs，早停跳过数，覆盖拒绝在 preflight 前，分项 usage 读取）；静态检查 `lib/`/cordis/exports 无 evaluation 入口、canary/晋升后验证无模型调用。
- 兼容/发布证据：`docs/evidence/dsh-<14 hosts>.json` 真实宿主输出；`release/manifest.json`、`release/SHA256SUMS`、`npm run release:verify`、`pack:check -- --release` 输出；PR/审核记录、tag/draft/Release 核对记录、`verify-provenance` 输出。
- 本机升级证据：三 profile 升级前后版本/托管标记/data digest 核对与真实入口取证摘要（按隐私要求只留类别/数量/占位符，不入仓库原始路径/会话/凭据）。
- 人工/外部项：正式发布（分支 push、tag、创建/公开 Release、`release:publish`、正式 profile 升级）由任务给出授权但必须如实记录实际执行与时间；真实模型运行成本/耗时、14 宿主验收环境、独立审核需实际运行后才能报告；未执行项不得写成已通过。

## 9. 未核实项与需 Lead 关注事项

- U1：本 SPEC 未运行任何测试/验收；下列均为静态阅读或设计推断，需实施阶段先复现/验证：现有 `review-fix-*`、`evidence-persistence`、`evolution-quality-evidence-authority` 等测试中是否存在精确 decision/archive 字节 pin 需要因新增已验证 `evidenceScope` 做预期更新（历史无字段必须保持逐字节不变）。
- U2：`scripts/acceptance/run-task-benefit-loop.mjs`/producer 测试对源文件文案/导出与直接 CLI 的精确断言范围需在 P2/P3 实施时逐条核对；薄包装是否完全保持所有导出与报错需以实际测试为准。
- U3：`opencode` CLI、Desktop 标准路径/`--binary`、`ELECTRON_RUN_AS_NODE=1` 读取版本在目标环境（CI/新宿主/用户机器）的可用性未核实；非 macOS/非标准安装路径仅能通过参数覆盖，失败必须 fail-closed 且不写 complete artifact。
- U4：`evaluation/` 新增文件对 `package.json#files`、`verify-syntax.mjs`、`verify-package.mjs` 的 expectedEntries/模式（0644/0755）/内容脱敏检查、以及 `release-pin` 与 17 项 pack:check 的具体交互尚未运行；manifest 自身排除/包含规则与 pack:check 断言需一致实现并测试。
- U5：真实 Desktop 宿主在 `confirm`→canary→observe 路径上对确定性 functionalCheck/workload/samples 的重放证明“零模型调用”目前以代码静态路径与测试设计为准，仍需在真实宿主验收（14 宿主）中观察记录，不能只凭本 SPEC 断言。
- U6：14 宿主真实安装验收（含新增安装包内 CLI 零模型步骤）与 `repair-line`/`capped` 场景在各宿主上的 plan 接受情况、`maxToolText` 传递、真实模型配对会话耗时/费用与统计稳定性尚未执行；结果以 `docs/evidence/` 与真实运行日志为准，可能需要按实际失败调整实现（但不放宽证据标准）。
- U7：三 profile 正式升级前需确认本机无活跃会话、备份位置与官方 CLI 布局；该动作及 PR 合并、tag、Release 公开、`release:publish` 属外部写入，虽由任务给出授权，仍需在实际执行时记录命令、结果与未完成原因。
- U8：`docs/evidence/` 写入与 release 固定点更新只能在真实验收后发生；本轮不预写验收数字、SHA 或“已完成”结论。
