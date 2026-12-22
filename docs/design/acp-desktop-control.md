# ACP → Desktop 自我进化控制链路（生产方案）

基线：`main` + PR #55 的消费启动可靠性修复。本文只描述本树新增的机制，不代表已经发布。

## 1. 为什么不是“连到正在运行的 Desktop”

官方 Desktop 运行时（`@deepseek-ai/dsh-desktop-host` + Electron 主进程）把 Web 应用的启动令牌通过
Electron 子进程 IPC 交给窗口；该令牌不落盘、没有公开的读取入口。官方 CLI 明确拒绝在 Electron 之外
boot `desktop` profile（`@deepseek-ai/dsh/lib/bin.js` 的 `rejectElectronProfile`）。因此“读取正在运行
Desktop 的认证地址并提交任务”没有受支持、可维护的入口，本方案不实现它，也不使用 Electron 私有
凭据、调试注入或修改 `app.asar`。

本方案选择的官方机制：

1. **Desktop 侧插件**：`dsh-evolution/desktop-task-host` 由官方 bundle patch 装入 `desktop` profile。
   它只使用官方 Host 服务和官方 tools registry（`ctx.agents.create` 取得实验所有者身份，
   `ctx.tools.get(...).execute(...)` 走真实工具管线），不实现第二个 Evolution kernel，也不做模型调用。
2. **ACP 侧插件**：`dsh-evolution/desktop-task-client` 由安装器只在 `acp` profile 启用。它登记一个
   `evolution_desktop` 工具（delegate/status/confirm），负责发现或启动官方 Desktop、写入任务、读取
   状态与结果、把用户明确确认过的晋升授权写回 Desktop。
3. **跨进程任务通道**：`$DSH_HOME/storages/evolution/desktop-tasks/` 下的原子 JSON 文件。与仓库既有的
   发布索引、撤销表、claim 一样，只支持同一台机器、同一 OS 用户、同一 `DSH_HOME`；所有文件 0600，
   原子写（临时文件 + fsync + rename），不是第二个服务、没有网络监听。Desktop 侧用 `fs.watch` 响应新
   任务，另有一个低频有界安全重扫（默认 1500 ms，`unref()`）只用于弥补 watcher 丢事件，不承担任何
   Evolution/晋升生命周期判断。
4. **启动方式**：Desktop 未运行时，ACP 侧按官方 macOS 应用路径启动正式 DeepSeek Harness 应用
   （Electron 自己的单实例锁保证不会出现第二个 Desktop）。Desktop 已运行但没有本插件时，明确报错并
   要求重启 Desktop 让新 profile 生效。

## 2. 职责边界

- **Desktop 保持唯一 Evolution kernel 与晋升权威**：propose / trial / measure / promote / canary /
  revert 全部由 Desktop 进程里的真实 `evolution_*` 工具执行；ACP profile 的 orchestrator 保持禁用。
- **ACP 负责发起、协调、接收结果**：ACP 会话里的模型把自然语言任务整理为一份受校验的进化计划
  （proposal 字段、候选 Host 组合、验证样本），通过 `evolution_desktop` 交给 Desktop。候选由 ACP
  模型提出，但**是否实验、是否满足门禁、是否 stable、是否回滚**都由 Desktop kernel 判定。
- **共享插件消费不变**：stable canary 提交后由 Desktop 写出发布索引；新的 ACP 进程启动时由既有的
  `dsh-evolution/promoted-consumer` 通过官方 Include 挂载。本方案不新增消费路径。

## 3. 任务通道布局

```
$DSH_HOME/storages/evolution/desktop-tasks/
  host.json                     Desktop host 启动时原子写入；dispose 时尽力删除
  inbox/<taskId>.json           ACP 写入的任务请求
  state/<taskId>.json           Desktop 拥有的任务状态（客户端只读）
  approvals/<taskId>.json       ACP 写入的、绑定 experimentId + sourceSha256 的所有者确认
  claims/<taskId>.lock          Desktop 任务占用锁（same-machine pid 证明）
```

`host.json`：`{schemaVersion, protocol, instanceId, pid, startedAt, host:{dsh, cordis, node}, profile:"desktop"}`。

任务请求（schemaVersion 1）由 `lib/desktop-task-protocol.js` 校验，计划字段以该模块的
`TASK_SCHEMA` / `WORKLOAD_SCHEMA` 为准。下面是一个 context-policy 计划：`improvement` 必须显式声明，
`verification.task` 与 `verification.functionalCheck` 必填，且通常不得声明 `targetTool` / `samples` /
`workload`（唯一例外：`verification.task.mode` 为 `repair` 时必须声明 `repetitions` 为 5 的
`workload`）。tool 形态（`improvement` 缺省为 `"tool"`）反过来：不声明 `task` / `functionalCheck`，
而声明 `targetTool` 与 1–5 个 `samples`。`task.mode` 缺省 `efficiency`；`repair` 额外要求
`workload.repetitions` 为 5。

```json
{
  "schemaVersion": 1, "protocol": 1, "taskId": "desktop-task-...",
  "createdAt": "...", "requester": { "profile": "acp", "sessionId": "..." },
  "plan": {
    "proposal": {
      "why": "...", "target": "...", "impactScope": ["..."], "successMetrics": ["..."],
      "improvement": "context-policy", "benefitModel": { "kind": "workflow" }
    },
    "composition": { "name": "...", "purpose": "...", "code": { "host": "..." } },
    "verification": {
      "observations": 2,
      "task": {
        "id": "complete-read-line", "mode": "efficiency", "runs": 3,
        "prompt": "真实任务的自然语言描述", "expect": "验收文本"
      },
      "functionalCheck": {
        "tool": "read", "arguments": { "file_path": "/absolute/path", "limit": 1 },
        "expected": { "text": "..." }
      }
    },
    "requestedTargetProfiles": ["acp"]
  },
  "cwd": "/absolute/path"
}
```

状态文件（Desktop 写）phase 词表：

`accepted → running → awaiting-owner-confirmation → promoting → canary-observing → stable`
终态：`stable` / `failed` / `interrupted` / `cancelled`。`failed` 记录有界、脱敏的错误摘要与
revert 结果；`interrupted` 用于宿主重启或进程消失后的遗留任务，**不会被自动重跑**。

确认文件（ACP 写）：

```json
{
  "schemaVersion": 1, "protocol": 1, "taskId": "...",
  "experimentId": "...", "sourceSha256": "64 hex",
  "confirmation": true, "confirmationText": "用户明确确认的原文（有界）",
  "targetProfiles": ["acp"], "confirmedAt": "..."
}
```

Desktop host 只在以下全部成立时把该确认转成 `evolution_promote({ confirmation: true, targetProfiles })`：
状态正停在 `awaiting-owner-confirmation`；`experimentId` 与 `sourceSha256` 和内存中待确认候选完全
一致；`confirmation === true`。任何不匹配都保留现场、写 `failed` 并回滚 Trial，绝不猜测或复用旧确认。

ACP 的 `confirm` 只在确认会被实际消费时返回成功：当前 state 记录的 host 身份必须与仍存活（同机 pid 证明）
的 `host.json` 一致，且 `claims/<taskId>.lock` 仍存在并记录同一 `pid + instanceId`。`host.json` 或 claim
缺失、不可读、pid 已死、instanceId/pid 不匹配，或 host 已把任务推进到其他 phase / 释放 claim 时，返回
`E_DESKTOP_HOST_NOT_WAITING`（终态由已有的 phase 校验拒绝），不写新 approval、不修改 state、不删除旧
approval。`confirm` 不会因此启动或重启 Desktop。

## 4. Desktop 任务执行

`desktop-task-host` 对每个任务：

1. 校验任务文件；`claims/` 取得占用锁（pid 证明）；创建官方 Agent 身份（只作为实验 owner，不触发模型调用）。
2. 等运行时稳定：`evolution_runtime_inspect` 连续 4 次指纹相同。
3. `evolution_propose` → `evolution_trial`（任务里的 host 组合）→ 按 `verification.samples` 调用真实工具
   管线，逐条比较期望值 → `evolution_measure`（样本来自真实调用）。
4. `evolution_promote`（不带 confirmation）必须返回 `awaiting-owner-confirmation`；写状态
   `awaiting-owner-confirmation`，暴露 `experimentId` 与候选源码摘要 `sha256(host code)`。
5. 等待绑定确认；过期、身份不匹配或宿主停止都停在现场并回滚。
6. `evolution_promote({ confirmation: true, targetProfiles })` → `evolution_canary_observe` 按任务
   `observations` 次数，每次先执行验证样本（工具形态 workload 计划还按声明 repetitions 循环执行完整 ordered workload steps，外层 repetition、内层 steps）再用真实结果作
   barrier 证据；功能检查、工具 samples-only 样本、工具形态 workload 与 `observations` 在 promotion 前作为内核义务持久化，健康观测不能完成它。
   工具管线明确无结果或超时只保留 `canary-observing` 与 `verificationPending`，不计数或提交观测；回归时按 kernel 规则回滚。
   重启恢复仍以原任务 owner identity 执行验证：已持久化的官方会话以 `agents.resume({ resumeSessionId, setup })` 恢复并重新挂载同一 preset，而不是创建新的会话身份。
7. 从 durable evidence / 发布索引读取 stable 事实，写终态结果；任何 Trial 之后的失败路径都尝试
   `evolution_revert`，清理失败如实记录但不覆盖原始错误。

任务执行是确定性的（不调用模型），因此可测试、可复现；新插件的“是否值得晋升”仍由八项门禁、
真实测量与 canary 决定。

## 5. 生命周期、并发与恢复

- **单实例**：Desktop 由 Electron 单实例锁保证唯一；host.json 的 pid + instanceId 用于客户端判断
  “已就绪 / 已消失”，不用于抢占。
- **并发任务**：host 一次只执行一个任务，其余任务按 `createdAt` 排队；占用锁带 pid 证明，死亡进程的
  锁可被同一台机器的下一个 host 回收，活着的 owner 永不回收。
- **宿主重启**：没有可重放 Canary 义务的非终态任务在下次 host 启动时标记 `interrupted`，不会自动重跑；
  带功能检查、工具 samples-only 或 workload 义务的 `promoting` / `canary-observing` 任务按持久化描述符重放原义务，绑定不符或描述符不完整时保守停止，
  已经 durable 的 stable 事实不会被撤销。
- **ACP 侧失败**：客户端超时只报告真实状态，不合成结果；任务与状态文件保留供下一次会话查询。
- **Desktop 未运行**：客户端启动正式应用；启动失败或版本不含本插件时给出可操作的错误，不伪造成功。
- **不破坏既有数据**：任务通道只写 `storages/evolution/desktop-tasks/`；不修改 Desktop 会话、配置或
  正在执行的任务。

## 6. 安全与信任边界

- 仅同一机器、同一 OS 用户、同一 `DSH_HOME`；目录 0700、文件 0600。
- 任务通道是“同一用户可写”的通道，不是安全边界；与发布索引、claim、共享经验库的前提一致。
- 推广仍需真实所有者确认：ACP 工具要求 `confirmation: true` 与用户确认原文；Desktop host 用
  `experimentId + sourceSha256` 绑定本次候选，绝不自动批准，也不把旧确认复用到新候选。
- 不使用 Electron 私有认证凭据、调试注入、签名绕过或修改 `app.asar`。

## 7. 已知边界

- **硬杀进程没有清理窗口。** 优雅停止（Cordis 卸载、SIGTERM 处理路径）会用独立清理信号尝试一次
  `evolution_revert`；`SIGKILL` 无法执行清理，但新进程的运行时是全新的，遗留 Trial 随旧进程消失，
  任务在下次启动时标记 `interrupted`。
- **暂时性 revert 失败会保留占用者与 claim**，由有界的 interval 重试直到取得恢复证明；确认任务在
  这期间保持非终态，因此不会用新任务顶掉仍被占用（`revert-failed`）的运行时。
- **`host.json` 的存活判断依赖同机 pid 证明。** pid 被无关进程复用属于已知边界：此时新 host 会认为
  已有 host 存活而不接管队列；操作者可以删除陈旧的 `desktop-tasks/host.json` 后重启 Desktop。
- **安装/升级本插件后需要重启 Desktop 与 ACP 入口**（HMR 关闭）：正在运行的旧进程不会获得新 entry；
  客户端在旧 Desktop 上会返回要求重启的可操作错误。
- 任务计划中的候选源码会成为 Trial 与（获批后）stable 插件字节；这是 Evolution 的既有语义，
  不是本通道新增的信任扩张。任务通道不提供跨用户隔离，也不是审批替代品。
