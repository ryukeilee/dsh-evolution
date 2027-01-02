# Task-coupled evidence（成对真实会话收益证据）

状态：`efficiency` 维度的契约、门禁与 **producer** 已实现（2026-11-18）；`0.8.0` 起核心 producer 与模型桥随发布 tarball 分发在 `evaluation/`（`evaluation/producer.mjs`、`evaluation/bridge.mjs`），并提供显式操作者 CLI `dsh-evolution-evaluate`（`evaluation/cli.mjs`），历史仓库路径保留为薄兼容包装。证据见
`docs/evidence/task-benefit-0.2.2-rc.3-20261118.json`；`repair` 维度只有契约（内核校验、条件门禁
与计划/宿主绑定规则），还没有真实模型的 repair 证据。端到端隔离验收由
`scripts/acceptance/run-task-benefit-loop.mjs` 执行。本文是 `promotionGates.taskBenefit`
与 producer 的契约来源。

## 1. 为什么需要它

确定性 probe 只能把“同一个工具、同一组参数”在 baseline 与 candidate 两边各跑一次。真实模型的
工作流不是这样：一次退化（例如 `read` 把长行截断到 2000 字符）之后，模型会走
`read` → `run_code`/`bash` → 继续。恢复路径落在 probe 的安全策略之外
（`assertProbeSafety` 只接受 `isConcurrencySafe(args) === true` 的官方工具，并拒绝 `run_code`、
写、shell、委派、后台、网络）。因此“候选优于模型实际走的完整路径”只能由真实配对会话证明。

## 2. 证据契约

`evolution_measure({ experimentId, taskId?, observation: { taskBenefit } })` 接受如下 JSON，
由 `validateTaskBenefit` 校验（`lib/orchestrator.js`）：

```json
{
  "schemaVersion": 1,
  "kind": "paired-real-session",
  "complete": true,
  "taskId": "<desktop task id>",
  "task": { "id": "<scenario id>", "promptSha256": "<64 hex>", "expectSha256": "<64 hex>" },
  "candidateHostSha256": "<sha256(composition.code.host)>",
  "model": "opencode-go/deepseek-v4.1-flash",
  "host": { "dsh": "0.2.2-rc.3", "cordis": "4.1.0" },
  "runs": { "baseline": 3, "candidate": 3 },
  "baseline":  { "sessions": 3, "correct": 3, "failures": 0, "turns": 16, "toolCalls": 13, "tokens": 514935, "durationMs": 122492 },
  "candidate": { "sessions": 3, "correct": 3, "failures": 0, "turns": 12, "toolCalls": 9,  "tokens": 390933, "durationMs": 47572 },
  "adoption": { "sessionsUsingCandidate": 0, "sessionsExercised": 3 }
}
```

判定按计划声明的维度给出（`verification.task.mode`，缺省 `efficiency`，见 §3.2），下列为必要项：

- 正确性：`efficiency` 要求每个会话在两侧都正确（`correct === sessions`）；`repair` 要求 baseline
  每个会话都答错、candidate 每个会话都答对，部分正确（`0 < correct < sessions`）是契约违规而不是
  部分收益。两侧会话数相同且 ≥3。
- 机制确实运行：`improvement: "tool"` 要求 `sessionsUsingCandidate >= 1`；
  `improvement: "context-policy"` 要求 `sessionsExercised >= 1`。
- `efficiency` 还要求 `candidate.turns < baseline.turns` 或 `candidate.toolCalls < baseline.toolCalls`；
  `repair` 由正确性判定，不以轮次或调用下降为前提。
- 无实质回归（两个维度相同，不放宽）：failures 不增加；tokens ≤ `max(baseline*1.05, baseline+2000)`；
  durationMs ≤ `max(baseline*1.25, baseline+60000)`。
- 绑定：`candidateHostSha256` 必须等于 Trial 记录的 `record.composition.hostSha256`；
  `host.dsh`/`host.cordis` 必须等于当前宿主；`taskId` 必须等于本次 Desktop 任务。
- 没有声明维度的历史 artifact 保持原有字节，所有读取方都按 `efficiency` 解析；`qualityBenefit`
  只出现在 repair artifact 上。producer 新产出的 artifact 一律自带 `task.mode`（`efficiency` 也写），
  所以新旧 artifact 在形状上不同、在判定上相同。

`tokens` 是模型账单，不是 DSH 原生计量：producer 把每个决策轮的
`input + output + cache.read` 相加（`model-bridge.mjs` 转发给 `opencode run`，模型与生产 ACP
profile 相同）。artifact 里的 `tokenBasis` 记录这一点，校验器忽略该只读字段。

## 3. Producer

`evaluation/producer.mjs` 实现生产方（历史路径 `scripts/acceptance/task-benefit.mjs` 保留薄兼容包装；`scripts/acceptance/run-task-benefit-loop.mjs` 仍是仓库 only 的验收 harness，不随包分发）：

1. 只在 `$TMPDIR`（含 `/tmp`）下的隔离 home 运行，拒绝正式 `~/.dsh`；会话的真实工作目录（cwd）指向准备好的 workspace 以读取 fixtures，隔离 home 与 workspace 分离。
2. 把计划里的 `composition.code.host` 原样写成 preview 插件（不经过 Trial），在隔离 ACP
   profile 中通过 `--patch` overlay 挂载；baseline 侧使用同一 overlay 但不插入该条目，并禁用
   promoted consumer，保证唯一差异是候选。
3. 每侧跑 `runs` 个新 ACP 进程；每个会话由真实模型（`model-bridge.mjs`）驱动，工具由真实宿主执行。
   candidate-first / baseline-first 交替，避免 provider 缓存把差异归给一侧。
4. 正确性由任务声明的 `expect` 外部判定：`expect` 是 JSON 字符串数组（或单个字符串）。未声明
   `task.answers` 时保留既有规则，每个值都必须出现在最终 assistant 文本里；声明 `task.answers`
   时它必须是覆盖全部 `expect` 值的文件名到精确字符串映射，最终 assistant 消息必须恰好是一个
   由 JSON 空白包围的严格 JSON 对象（不得有前缀、后缀或 Markdown 围栏），且键集合与每个值都
   完全相等（键顺序无关）。重复键、两个冲突对象、多余键、缺失文件、值多一个字符或 A/B 互换均
   判错；中间消息即使包含正确值也不能挽救错误的最终消息。
   artifact 记录 `answersSha256`，计划与宿主按同一规范摘要绑定；fixture 的 sentinel 每轮随机生成，
   猜中不构成正确。
5. 逐会话记录 turns、tool calls、token、墙钟、失败数与 adoption。context-policy 的
   `sessionsExercised` 只在某次 `read` 结果确实包含期望值时记 1；tool 形式只在模型选择候选工具时记 1。
6. 任何模型轮失败、无法解析的回复或空会话都令 `complete=false`，不把未知四舍五入成零。
7. 把 artifact 原子写到
   `$DSH_HOME/storages/evolution/desktop-tasks/task-evidence/<taskId>.json`（`0600`）。默认写入
   隔离 home 自身；操作者可以用 `--channel-home <dir>` 指定“读取该证据的 profile 的 home”，此时
   会话仍然只在隔离 home 运行，**只有最后一次 artifact 写入**跨到那个 channel。宿主只按 taskId 读
   固定名字，计划不携带任意路径。

### 3.1 为已存在的 profile 生成证据（`--channel-home`）

正式/长期 profile 的 Desktop 宿主只从自己的 channel 读证据，而 producer 拒绝把会话跑在正式 home。
`--channel-home` 是显式的操作者选择：会话继续在隔离 home 中真实运行（候选对 baseline 的唯一差异
不变），artifact 直接原子写进 `<channel-home>/storages/evolution/desktop-tasks/task-evidence/<taskId>.json`。

- 通道根必须是**已存在的目录**，且不能是、也不能位于隔离 home 内；`--out` 与该选项互斥（两个
  artifact 权威）。通道内的 `storages/...` 若解析到通道根之外则拒绝写入。
- 操作顺序：先用 `prepare` 生成并保留 workspace，再取一个桌面任务 id，用同一 `taskId` 与同一 `composition.code.host` 跑 producer
  （`--channel-home` 指向目标 profile 的 home；`0.8.0` 随包 CLI 为 `run --workspace ... --home <临时隔离 home> --channel-home <dsh-home>`，`run` 会话以该 workspace 为 cwd 读取 fixtures），
  再把带同一 `taskId`、同一 `verification.task`（`id`/`prompt`/`expect`/`runs`）与同一候选源码的计划交给该 profile 的 Desktop 宿主，并把 delegate 请求的 `cwd` 指向保留的 workspace，使功能检查与 canary 重放能读取 fixtures。
  workspace 在 `prepare` 后不要删除或移动。必须先完成 artifact 写入再 delegate；缺文件、错误、不完整、绑定不匹配或测得无收益的 artifact 会被 Desktop host / kernel 拒绝。
- 绑定不变：内核仍逐项校验 `taskId`、`candidateHostSha256`、`task.id`、prompt/expect 摘要、
  `runs`、宿主版本与两侧正确性。会话隔离被保住，操作者为“这次运行就是它声明的运行”负责——这与
  `revalidate --evidence` 处于同一信任级别，见 §5。

### 3.2 两个收益维度：`efficiency` 与 `repair`

`taskBenefit` 有两个维度，由计划里的 `verification.task.mode` 选择；producer 只写入测量事实，
收益判定由校验器（`validateTaskBenefit`）给出。

- `efficiency`（缺省）：同一任务的真实路径确实变短（轮次或工具调用下降），且两侧都答对。纯粹的
  “预防一次非法调用”在没有减少轮次/调用时不构成收益。
- `repair`：baseline 每个会话答错而 candidate 每个会话答对，机制确实运行，成本预算不变。它证明的
  是“同一任务、同一模型、同一工具面下从错到对”，与“更快”无关，因此不要求轮次下降。

维度必须由计划在运行**之前**声明，不能由 artifact 事后声称。baseline 偶发失败在 `efficiency` 下是
契约违规（两侧都必须答对）；若允许把它重读为收益，一次模型抖动就会变成一次晋升，也无法区分
“候选修好了”与“基线这次没答出来”。同理，声明的 repair 若没有在 baseline 上复现出失败，结论是
**没有收益**（`the declared repair did not reproduce in the baseline`），而不是无效证据：那次运行
仍然真实发生并绑定到本候选，只是没有证明任何东西。producer 的 run-level admission 只给出
`baseline-recovered` 或具体的不可归因拒绝码；把「基线未复现」记成 `insufficient` 的是验收 runner
（`classifyRepairRun`），而且只在候选每个会话都被完整测量、`ok: false` 落在基线侧时成立——候选侧没被
测量出来的运行保留自己的拒绝码。验收 runner 据此停止且不进入审批，而不是把它报成一次 harness 失败。宿主在
`evolution_measure` 之前核对的也是同一件事——artifact 声明的维度必须等于计划声明的维度（缺省都按
`efficiency`），不一致即 `E_DESKTOP_TASK_EVIDENCE_MISMATCH`。内核只读 artifact 里的 mode：这条绑定
由任务宿主在测量前执行，与“会话数字同样由调用方提供”处于同一信任级别（见 §5）。

repair 计划因此还受两条额外约束，它们决定“候选是否真的被要求回答一次”：必须声明
`verification.workload`（确定性 workload probe 是 repair 的第二层证据，见下）且 `repetitions`
固定为 5；context-policy repair 的 workload target 步不得声明 `candidateName`（否则载荷本身决定
答案，测到的就不再是候选）。`verification.functionalCheck` 对两类计划都仍然必填。

repair 的收益只建在正确性上，所以门禁在八项无条件证据与既有 `workflowBenefit` / `taskBenefit`
之外，还要求确定性 probe 的 workload 目标步从错到正（`workload.quality`）且全部 control 步稳定
（`controlStable`）。这两项不是充分的晋升凭据：`qualityControl` 可以在比较器判定证据不足
（`workload.sufficient: false`，例如没有 control 步）时仍为真，真正挡住晋升的是 `realBenefit`
依赖的 probe `benefit`，后者要求足够的重复、多个 case 与稳定的 control。这是由声明的维度触发的条件门禁 `qualityControl`，`efficiency` 证据的门禁
标识与判定逐项不变。repair 结论因此还带上正确性 delta，效率结论的键集与字节不变。canary 与
`functionalCheck` 的复验、所有者显式确认、probe 的安全策略与成本
预算（failures 不增、tokens ≤ `max(baseline*1.05, baseline+2000)`、durationMs ≤
`max(baseline*1.25, baseline+60000)`，probe 自身的 25% / 5 ms 与 4× + 1024 B 预算）都不因 repair
而放宽。

## 4. context-policy 的功能复验

`verification.task` 证明收益来自真实会话，但“插件被安装”不等于“它真的生效”。context-policy
计划因此还必须声明 `verification.functionalCheck`：

```json
{
  "tool": "read",
  "arguments": { "file_path": "a.json", "offset": 1, "limit": 1 },
  "resultPath": ["lines", "0", "text"],
  "expected": "<the complete line>"
}
```

- 只允许 `read` / `glob` / `grep`，参数与期望值都是有界、无损 JSON；工具面不允许 `evolution_*`、写、
  shell 或 `run_code`。
- 多文件任务可声明 `verification.functionalChecks`（1–8 项有序集合）替代单个 `functionalCheck`；
  `functionalCheck` 保持旧计划与历史证据兼容，二者不得同时声明。
- 宿主在 Trial 挂载候选之后执行全部检查；任一不匹配就以 `E_DESKTOP_FUNCTIONAL_CHECK` 失败并回滚
  Trial，不进入待确认晋升状态。挂载前的基线必须全部不匹配。
- 每次 canary 观测都重放完整检查集合；任一项失败按 `metricRegression` 交给内核 rollback。内核
  journal 持有序逐项绑定摘要与聚合绑定摘要，functional 观测必须逐项匹配；健康观测不能满足。
- 重启恢复从持久化的描述符重新校验完整集合与聚合摘要，再逐项重放；缺少检查项或绑定不符时拒绝
  重放（不偷偷退化为只检查第一项）。状态投影只保留 label/tool/matched/结果 sha256/长度（集合投影
  为数组），不保留工具输出正文。
- Desktop 工具任务即使未声明 `verification.workload`，也会把 `verification.samples`（顺序、候选工具、参数、期望值与观察次数）绑定为 `candidate-samples` 内核义务；健康观测不能完成它，重启恢复按原样本顺序重放，描述符缺失、被篡改或绑定不符时保守停止，不产生学习；真实样本不匹配、候选抛错或工具缺失仍走既有回归回滚与失败学习。手动直接调用内核且未声明义务的旧工具流程保持健康窗口语义。
- 工具形态计划声明的 `verification.workload` 使用同一套内核义务边界：完整样本与 workload 步骤
  （顺序、目标/对照工具、参数、`resultPath`、期望值、repetitions 及观察次数）在 promotion 前绑定并持久化；现场与恢复按声明 repetitions 重复完整步骤顺序，而 samples 每次观察只执行一次，健康
  观测同样不能满足。重启恢复只重放同一候选验证，不重跑 baseline、measure 或 promotion；描述符缺失、
  被篡改或绑定不符时保守停止。只有宿主自行识别的工具管线无结果或超时进入 `verificationPending`
  暂不可验证状态（unavailable），不计观察次数、不提交观测、不产生失败记忆或回归结论；候选抛错、缺工具、
  真实结果不匹配、观察提交结果未知与功能检查失败仍按既有边界处理。

### 4.1 宿主侧的期望比较与 canary 证据

两类样本的取值方式不同，`resultPath` 只属于后两类：

- Trial 能力样本（`verification.samples[]`）只能声明 `label` / `tool` / `arguments` / `expected`，宿主把目标工具的**完整返回值**与 `expected` 做无损比较；它不支持 `resultPath`，带该字段的计划会被 `validateTaskRequest()` 以 `plan.verification.samples[N] has unexpected field: resultPath` 拒绝；
- `verification.workload.steps[]` 与 context-policy 的 `verification.functionalCheck` 支持 `resultPath`：宿主先按声明的键路径从真实返回值取值，再与该 step / check 的 `expected` 比较。

比较发生在宿主，宿主必须用与内核一致的无损判定：

- 宿主用无损结构相等（`lib/desktop-task-host.js` 的 `sameValue()`）而不是 JSON 文本比较：`undefined` 不等于 `null`，
  数组空洞不等于 `null`，稀疏数组按自有下标比较，`NaN` / `Infinity` / `-0` 不等于普通 JSON 数值；
- 只接受 plain object（`Object.prototype` / `null` 原型）与 dense array：`Date`、`Map`、`Set`、类实例不与 plain 对象相等，
  访问器属性与循环引用判为不相等并返回 `false`，不抛栈溢出；
- 普通 JSON 语义不变：对象键顺序无关、数组顺序有关。`canonical()` 只保留给运行时稳定指纹（比较连续两次轮询），
  它会把 `undefined`/空洞折叠成 `null`、把 `-0` 折叠成 `0`，因此不得用于证据判定。

canary 观测写入晋升 journal 与 stable sidecar 的 `evidence.actualToolOutput` 只有
`{ label, resultSha256, resultCharacters }`：摘要取自无损 canonical 文本，长度是该文本的字符数，真实工具输出正文
不跨宿主边界（它可能包含用户文件或会话数据）。Trial 与 canary 的样本不匹配同样不携带正文：`E_DESKTOP_SAMPLE_MISMATCH`
的消息只含 label（截断到 8 字符）与 actual / expected 各自的 `resultSha256`、`resultCharacters`（错误消息会落进
`state/*.json` 并进入 `logger.warn`，所以必须无正文又有界），内存中的 `error.sample` 仍保留 actual / expected 本身，
供 canary 回归路径生成上面那份摘要证据。无损文本无法计算的形状（循环、访问器、类实例）使用固定的类型化
`x` 标记，记录仍可写、诊断异常不改变任务结果。内核的通用 `evidence` 契约没有变化：它仍接受调用方提交的有界证据，
只由生产宿主负责不把正文放进去。

canonical 文本带类型前缀，使不同形状不会共用同一摘要：`null` → `n`，`undefined` → `u`，字符串 →
`s` + JSON 文本，布尔 → `b` + `true`/`false`，数字 → `d` + 字面量（含 `d-0`、`dNaN`），数组 → `a[...]`，
plain object → `o{...}`，不支持或不可计算的形状 → `x`。这取代了旧版 `"[undefined]"` / `"[unavailable]"` 这类
可被普通字符串拼出的标记，因此一份包含字面量 `"[unavailable]"` 的工具输出不会与一个缺失值共享摘要。它只影响
证据摘要的 canonical 文本，`sameValue()` 的无损相等判定不变。

## 5. 信任边界

通道是同一 OS 用户可写的传输层，不是授权边界（与 `desktop-tasks` 其余文件相同）。
kernel 只验证结构、绑定与内部一致性，不能证明 harness 的诚实性；这与
`shared-plugins.mjs revalidate --evidence <file>` 处于同一信任级别。真正的晋升权威仍然是八项
无条件门禁、由声明触发的条件门禁（`workflowBenefit` / `taskBenefit` / `qualityControl`）与所有者
显式确认；taskBenefit 只让“workflow 声明”不再能靠自测通过。

## 6. 能证明什么，不能证明什么

repair 证据能证明的是：同一任务、同一模型、同一工具面下，baseline 在每个会话都答错，而候选在
每个会话都答对；配合 `qualityControl`，确定性 probe 的目标步也从错到正。它不能证明其他任务不受
影响——覆盖只有两层，probe 的 control 步与 canary 观测，超出这两层的回归不在任一层的检查范围内。

repair 还有一处它自己特有的边界：在允许 shell 或 `grep` 的 profile 上，baseline 可能自己从别处
读出答案，“已修好的候选”与“没修好但基线自己恢复了”看起来完全一样。repair 场景因此必须把当时的
工具面与证据一起记录（模型、宿主版本与工具面共同构成这份证据的适用范围），否则同一份结论无法
判断在哪套权限下成立。

## 7. 仍然未知

- repair 维度尚无真实模型取证：本文只描述它的契约，没有任何 repair 结论由实际运行支撑。
  `docs/evidence/task-repair-0.2.24-20261202-insufficient.json` 是唯一一次真实 repair 取证（基线未复现）；
  它的 `error.category` 仍是 `acceptance-failure`，因为当时 runner 的 `insufficient` 分支排在
  `producer.ok` 断言之后，pilot 先撞上断言（该顺序已修正）。文件字节保持原样，它与
  `producer.admission` 一起描述的就是本文这一条负结论。
- 三个或五个会话仍不构成统计置信区间；它证明的是“在这组真实任务上可重复的成本方向”，不是长期使用率。
- token 差异包含 provider 提示缓存命中状态；producer 记录的是真实账单，不是因果分解。
- `functionalCheck` 只能检查可观察的输出变换；纯 prompt 注入型 context policy 若无法用只读工具
  观察到效果，就不能通过该契约晋升（这是有意的边界）。
- 真实宿主验收只覆盖本机 macOS Desktop 0.2.2-rc.3；其他宿主需要各自重跑。

## 8. 0.8.0：随包评估 CLI、共享绑定与边界

### 8.1 分发内容与版本摘要

`0.8.0` 随 GitHub Release tarball 分发 `evaluation/` 目录：`cli.mjs`、`bridge.mjs`、`producer.mjs`、`prepare.mjs`、`verify.mjs`、`scenarios.mjs`、`manifest.mjs`、`manifest.json` 与 `assets/` 下的候选 Host 源码。`package.json#files` 纳入 `evaluation/` 并增加 `bin` 入口 `dsh-evolution-evaluate`（`evaluation/cli.mjs`），但不把它加入 `exports`、`cordis.patch.yml`、`lib/index.js` 注入或任何宿主 loader entry。因此它**不是宿主插件**：宿主运行时不加载，也不新增宿主工具或内部接口依赖。`evaluation/manifest.json` 记录 `toolVersion`、文件数、逐文件 sha256 与场景摘要；每次 CLI 启动及 `pack:check` 都校验版本、文件集合与逐文件摘要，缺文件、改字节、额外未列文件或版本漂移直接 fail-closed。

### 8.2 显式操作者 CLI 与零模型 / 真实运行

- `scenarios`：零模型列出随包的 `line`、`capped`、`repair-line` 场景（`lossKind`、`taskMode`、场景摘要与资产摘要）。
- `prepare --scenario <line|capped|repair-line> --work <dir> [--task-id <id>] [--runs 3-5]`：零模型生成新的密码学随机 sentinel fixtures 与 `task.json` / `plan.json` / `binding.json`；每次都是新任务实例，不复用旧 sentinel 或旧 artifact。生成的 workspace 需要保留（不要删除或移动），供 `run` 与后续 Desktop delegate 复用。
- `check --workspace <dir> [--home <isolated-home>] [--channel-home <dir>] [--out <file>]`：零模型静态校验 task / plan / candidate 绑定、场景摘要、路径规则与隔离 home / channel 约束。
- `validate --workspace <dir> --artifact <path> [--binary <desktop-binary>]`：零模型复核，使用与 Desktop 任务宿主共享的 `lib/desktop-task-evidence.js` 绑定规则和 kernel `validateTaskBenefit()`；宿主适用版本无法证明时 fail-closed，不写盘、不启动模型。
- `run --workspace <dir> --home <临时隔离 home> (--channel-home <dsh-home> | --out <artifact.json>) [--replace]`：由用户显式调用一次真实配对评估，以 `--workspace` 指向的 workspace 作为真实会话工作目录（cwd）读取 fixtures，`--home` 仍是临时隔离 DSH_HOME 且与 workspace 分离；只执行 1 次 run-level pilot isolation preflight 与最小 2×runs（3–5）真实会话，保留有限重试与早停；不执行仓库验收 loop 的 discovery / negative / consumer 额外模型轮次。artifact 写入 `<channelHome>/storages/evolution/desktop-tasks/task-evidence/<taskId>.json` 或隔离 `--out`，默认拒绝覆盖已有 `complete` artifact（显式 `--replace` 才允许）；报告分项 `modelCalls`（含 preflight 实际重试与全部 session attempts）与 `usage`（preflight、所有 session attempts 含 voided 重试、total，来自模型桥真实账单；缺失 usage 时标 incomplete / `complete: false`，不伪造或四舍五入成零）。`--channel-home` 与 `--out` 互斥。

`scenarios` / `check` / `prepare` / `validate` 都报告 `modelCalls: 0`。不新增预算预确认、Token 硬上限或额外审批步骤：用户显式调用 `run` 即执行并报告实际消耗。默认不缩短 prompt、不缓存模型回复；前筛、复用或抽样不冒充正式晋升证据。

### 8.3 共享绑定与 Desktop 交互顺序

`lib/desktop-task-evidence.js` 是 artifact 完整性分类与 task / plan / 候选 / prompt / expect / answers / runs / mode 绑定的唯一实现，Desktop 任务宿主与 CLI `validate` 共用它，并保留既有 `E_DESKTOP_TASK_EVIDENCE_*` 分类与顺序。宿主仍以 `validateTaskBenefit()` 判定是否存在可晋升收益；complete 但无收益的 artifact 被拒绝。

交互顺序固定为先完成 artifact 写入，再用同一 `taskId`、同一 `plan` 与同一候选源码按既有 Desktop / ACP 流程 delegate，并把请求 `cwd` 指向保留的 workspace，使 Desktop 功能检查与 canary 重放能读取 fixtures。缺文件、错误、不完整、绑定不匹配或测得无收益时，Desktop 任务宿主与 kernel 拒绝；评估工具不会自动 delegate 或自动确认。`run` 自身不启动 Desktop，不写 profile 的 inbox 或审批文件。评估之后的真实 Trial、measure、promote、canary 仍由 Desktop kernel 执行，所有者仍需显式 `confirmation: true`。

### 8.4 不自动运行与隐私边界

评估工具不会自动运行：没有后台定时器、watchdog / watcher、自动探测 Trial、自动 delegate / confirm 或自动模型循环；只有用户显式运行 CLI `run` 或显式发起 Desktop 流程才会消耗模型调用。

`run` 的隔离 home 必须位于临时目录且拒绝正式 `~/.dsh`，并与 prepare 生成的 workspace 分离；会话与存储不写入正式 `~/.dsh`。只有最终 artifact 可以写入明确指定的 profile channel 根（必须已存在、不得等于或位于隔离 home 内）。artifact 与报告只保留绑定摘要、计数、用量与固定边界文案，不含 prompt、expect、answers、工具参数或聊天正文；不上传、不跨机、不引入新的外部模型提供者，继续使用现有本地模型桥，保持同机、同用户、同一 `DSH_HOME`。

### 8.5 证据标准与适用范围不变

`0.8.0` 不改变八项无条件晋升门禁、`workflowBenefit` / `taskBenefit` / `qualityControl` 条件门禁、所有者显式确认、Host-only 晋升、canary / 回滚或 Desktop 唯一晋升权威；也不改变持久化 schema、12 个工具面与参数结构或十四个精确宿主集合。

kernel 在 `classifyExperimentDecision()` 中按已验证来源派生可选 `evidenceScope`（`lib/evidence-scope.js`）：task-coupled 含任务摘要、模型、宿主、轮次/会话计数、候选摘要与收益/回归布尔；workflow probe 含场景摘要、版本、收益种类与有界 workload 投影；工具级 probe 标记 `probe-derived` 且边界明确不声称工作流或整体生产收益。scope 经 decision 的既有持久链保留到 archive（存在时 `## Evidence scope`）、sidecar、snapshot / hydrate / merge、rollback receipt 与 stable 重建；shared published record 与统一审查有可选有界投影。未验证 / capability / 自报来源不生成 scope，判决保持 `insufficient-evidence`，审查显示 `unproven`；scope 不含原文、不参与任何门禁或判决，旧记录无字段时逐字节不变。固定边界明确不声称整体生产收益，局部代表性结果不冒充整体收益。

canary 与晋升后的真实使用验证只重放确定性 functionalCheck / tool samples / workload，不调用模型桥，无需模型即可完成。
