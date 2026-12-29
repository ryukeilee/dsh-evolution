# 跨入口共享已验证的晋升插件

基线：`0.2.4` 正式版。第 6.1 节的统一检查路由来自 `0.2.8`（`git show 25df170`）；同一 profile 并发会话与关闭取消语义来自 `0.2.9`（`git show 387d842` 与 `c3a24c5`）；其余行为以本树代码为准。
本文只描述本树 `lib/promoted-sharing.js`、`lib/promoted-consumer.js`、`lib/orchestrator.js`、`lib/diagnostics.js` 与 `scripts/shared-plugins.mjs` 的实际行为；没有实际执行过的验证不写成已验证。

## 1. 架构

- **一个晋升权威：Desktop。** Trial、measure、promotion、canary、rollback 与 restart recovery 仍只由
  Desktop 的 Evolution kernel 拥有。`lib/promoted-sharing.js` 本身不判断 stable，只从 kernel 已经提交的
  durable stable 事实（promotion evidence sidecar、promoted composition 记录与 `promoted/` 中的插件源码）
  构造发布记录。
- **一个发布索引。** 所有入口通过同一个 `$DSH_HOME` 看到
  `$DSH_HOME/storages/evolution/shared-plugins/published.json`。插件源码不复制，仍引用
  `$DSH_HOME/storages/evolution/promoted/dsh-evolution-promoted-<12 位十六进制>/`；发布与每次激活前都会
  按记录里的摘要重新哈希该源码。
- **各入口独立消费。** bundle entry `dsh-evolution/promoted-consumer`（`lib/promoted-consumer.js`，
  由 `scripts/setup-experience.mjs` 的托管块在 `acp` / `web` 启用、在 `desktop` 禁用）在
  `acp` 与 `web` 启动时读取索引，逐条做兼容性判定，只把 eligible 的记录通过官方 Cordis Include 生命周期
  挂载进该 profile 自己的 composition `shared-plugins/consumers/<profile>.cordis.yml`，并把本次启动结果
  写入 `shared-plugins/consumers/<profile>.json`。它不运行 Evolution kernel（无 orchestrator、无
  Trial/Canary 状态机、无领域存储、无工具注册、无模型调用），也不写发布索引、晋升 journal、canary 状态、
  Desktop composition 或领域存储。
- **数据布局**：发布索引 `published.json`、逐 profile 撤销表 `disabled.json`、消费状态
  `consumers/<profile>.json`、消费 composition `consumers/<profile>.cordis.yml` 与发布锁数据库
  `.publish.lock.sqlite` 都在 `$DSH_HOME/storages/evolution/shared-plugins/` 下；插件源码与 Desktop 的
  `promoted/` 是同一份。旧版本留下的 `.publish.lock` 租约文件不参与新协议，也不会被删除。
- **没有后台同步。** consumer 只在启动时读索引，没有定时器、watcher 或轮询。发布发生在 consumer 已经
  启动之后时，需要重启该入口才生效（部署形态保持宿主 HMR 关闭，见 `README.md`）。

## 2. 发布记录与保证

记录 schemaVersion 为 `1`，字段与保证：

| 字段 | 含义与保证 |
| --- | --- |
| `id` / `pluginName` | `evolution-promoted-<12 位十六进制>`；插件目录名固定为 `dsh-<id>`，两者必须互相吻合 |
| `experimentId` | 产生该 stable 事实的实验身份，`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `moduleUrl` / `entry` | 被引用的源码位置；只允许 `promoted/<pluginName>/lib/index.js`，任何符号链接、越界路径或 URL 不匹配都被拒绝 |
| `sourceSha256` / `manifestSha256` | 发布时对源码与 `package.json` 的摘要；激活前重新计算，不一致即 `skipped-invalid` |
| `publisherProfile` | 发布者入口（当前为 `desktop`）；带 kernel 的同名入口不会再挂载自己发布的记录 |
| `approvedProfiles` | 所有者的显式跨入口批准，非空且只含 `acp` / `web`；`confirmation: true` 不隐含该列表 |
| `stable` | 必须同时有 `committedAt`、`decision: "benefit"` 与满足窗口的 canary（`startupVerified: true`、`healthObservationWindow >= 1`、`observations >= healthObservationWindow`） |
| `requiredServices` / `serviceMembers` | 从插件模块命名空间读取的 `inject` 服务与 `requires.services` 成员声明（只 import 模块读声明，不执行 `apply`） |
| `requiredCapabilities` | consumer 必须在自己的 live context 上真实证明的官方能力：`fiberLifecycle`、`fiberAwait`、`include`；插件 inject `tools` 时才要求 `toolsRegistry` |
| `host` | 发布/上次验证时从官方 `pluginPackages.packageOf` 读取的精确宿主身份（DSH、Cordis、Include 版本与 Node 版本） |
| `revalidation` | 每次采用真实隔离宿主证据时追加的 revalidation 代（含证据摘要），发布身份与首次 `publishedAt` 不变 |
| `hostOnly: true` | consumer 只接受 Host-only 记录 |

只有 durable stable 事实能生成记录：缺少 stable commit 时间、未满足的 canary 窗口、非 `benefit` 决策、
canary 未通过启动验证，或没有任何显式批准，都会被拒绝。**历史 Desktop-only 晋升不会自动出现在索引里。**

## 3. 兼容性判定与状态

consumer 先做静态判定（不执行插件），再挂载并验证 live 行；顺序如下：

1. 记录结构 / schema / 摘要 / URL / Host-only 校验 → 不通过 `skipped-invalid`；
2. 本 profile 的 Evolution kernel 若启用，且记录由本 profile 发布 → `disabled`；
3. 该模块 URL 已被本 profile 的 loader 挂载（检查 `loader.entries()`，跳过 disabled 行）→ `disabled`
   （`already-mounted`，不会出现第二个实例）；
4. 操作者对这一 profile 的撤销 → `disabled`；
5. profile 不在 `approvedProfiles` → `skipped-unapproved`；
6. 源码不可用或摘要不匹配 → `skipped-invalid`；
7. 宿主身份不匹配 → `pending-revalidation`（不挂载）；
8. 缺少必需能力、服务或服务成员 → `skipped-incompatible`；
9. 上一次启动对同一源码摘要 + 同一宿主身份的插件 apply / 评估类失败是 sticky 的 → 保持 `failed`，直到操作者 `reset`；
   `include-unavailable` 与旧版 `include-refresh-failed` 属宿主 / Include 失败，非 sticky，下一次启动自动重试，不需要 `reset`。

通过后，consumer 只把 eligible 行写入自己的 composition 并 `refresh()`，再逐行验证：公开 resolver 能取到
该行、`entry.options.name` 等于记录中的模块 URL、行未被禁用、`Fiber.await()` 已 settle、Fiber 处于活动
状态、`inject` 的服务都绑定在该 entry 自己的 scope 里。任一行验证失败只把该行标为 `failed`，不影响其他行。
回退不再刷新旧树：它先 dispose 旧 Include 子树并证明所有旧行已释放，再写入 intended composition 并
重新 mount 一棵只含 intended 的子树，再逐行验证；失败或被替换的版本无法在干净的新树里残留。旧子树的
disposer 可能把它加载过的 composition 刷回磁盘，所以写盘必须在 dispose 之后。

状态词表（consumer 启动时写入 `consumers/<profile>.json` 的 `plugins[].status`）：

| 状态 | 含义 |
| --- | --- |
| `active` | 本次启动已通过官方 Include 挂载并通过 live 行验证 |
| `disabled` | 由发布入口自身（kernel 已启用，reason `publisher-profile`）、已挂载重复实例（`already-mounted`）或操作者撤销（`operator-disabled`）而跳过 |
| `skipped-unapproved` | 该 profile 不在 `approvedProfiles` |
| `skipped-incompatible` | 缺少记录要求的能力 / 服务 / 服务成员 |
| `skipped-invalid` | 记录或源码摘要 / manifest 不合法（含索引里的非法记录） |
| `pending-revalidation` | 宿主兼容事实（DSH 精确版本、Cordis/Include `major.minor`）不匹配；Node 不参与该判定，只作为记录里的证据；等操作者重验证 |
| `failed` | 插件 apply / 评估类失败在同源码 + 同宿主下 sticky，直到 `reset`；`include-unavailable` 与旧版 `include-refresh-failed` 属宿主 / Include 失败，非 sticky，下一次启动自动重试，不需要 `reset` |

`pending-restart` 不是启动时产生的状态：`reset` 会把目标行改写成 `pending-restart`（操作标记）以清除
sticky 失败并让下一次启动重试一次。诊断另有一个派生标记 `pendingRestart`（按 profile）：consumer 状态的
`observedIndexUpdatedAt` 与当前 `published.json` 的 `updatedAt` 不同，表示上次启动后索引已更新、需要重启
该入口才生效；它不是 consumer 状态文件里的字段。

**同一 profile 的并发会话。** 状态文件只保存最近一次由某个会话发布的结果；ACP 可能同时运行多个入口进程。
会话在 Include 启动阶段被关闭时，其 Cordis context 先于 dispose 失活，`INACTIVE_EFFECT` 表示这次启动已被取消，
而不是宿主或插件结论：该会话不再重试、不写 `include-unavailable` 失败行；dispose 只在上一次有效报告上追加
`disposedAt` / `disposal`，保留其 `plugins`、`observedIndexUpdatedAt` 与 `sessionId`。因此短命失败会话不会覆盖
仍在运行会话的 `active` 报告。发布前还会检查本会话是否仍能发布：自己的 fiber `uid` 已清空，或关闭中的宿主先把
祖先 fiber 置为 UNLOADING（`state === 5`），都按取消处理，因此「挂载已成功、但 capability/service 探针在关闭中
退化」得到的 `skipped-incompatible` / `include-unavailable` 行同样不会被发布。会话仍处于可发布 context 时，
首次 Include refresh 失败可在首轮即写非 sticky 的 `include-unavailable`，没有重试。回退阶段改为重建 Include
子树：dispose 旧子树 → 证明释放（只把「在自己 mount / refresh / 逐行验证前后新出现」的工具名记入
`ownedTools`，dispose 后仍在的这些名字才是 `toolSurfaceLeftovers`；独立宿主插件在基线之后注册的工具不算
旧树残留；但公开接口 `schemas()` / `ctx.get()` 不提供注册归属，若独立插件恰好在 refresh 窗口内并发注册，
仍会被保守地算作残留，本轮以非 sticky `include-unavailable` 收口并在下一次启动重试，这是已知的并发窗口；
再加捕获的每个 Fiber 都已离开 active、旧 resolver 不再返回任何已评估行，resolver 抛错按已释放
计）→ 写入 intended composition → 用同一 composition 重新 mount 一棵干净子树（仅对有证明的
`INACTIVE_EFFECT` 做三次有界重试）→ 把官方子树**实际加载**的 entry 列表（`liveEntries()`）与 intended 列表
逐项精确比对（环安全，递归 YAML 别名只会被判为不匹配，不会抛错跳过清理），不一致就 dispose 这棵新树并
fail closed → 再逐行验证其中全部 intended 行。首次 refresh 后也做（包括 refresh 报错的路径）同样的精确比对；
被拒绝的树一律走同一套 dispose + 工具面释放核验，未证明释放就保留该树并标记
`unreleasedOldTree`，不让多余行留在挂载表里冒充预期的行。工具面是唯一无法被「Fiber uid
已清空、resolver 已丢行」伪造的信号：Cordis 会捕获并记录 effect disposer 的异常，官方子树的 `dispose()`
仍正常返回，但插件注册的工具仍在线。未释放时 fail closed：intended 行写 `include-unavailable`，不挂第二棵
树，会话标记 `unreleasedOldTree`，并保留旧 adapter / Fiber 供宿主 `dispose()` 重试且如实报 `released:false`
（`disposeOnce` 同样重新检查工具面，即使 uid 与 resolver 都已清空也不报 `released:true`）；只有证明释放后
才清空它们。
新树不可能包含被排除的版本，因此不再有「refresh 重试」「settled 树」「live Entry 仍在线」等判断，也不会
因为一个 Entry 存在但 Fiber 已失败而把健康前驱报成 `include-unavailable`。候选的插件 apply 失败仍记
`plugin-apply-failed` 并在下一次 pass 回退到它替换的记录；宿主级错误（含重建本身失败、以及中间版本缺少
Fiber）同样把该行排除出本轮回退，状态保持非 sticky `include-unavailable` 并在下一次健康启动重试，不会让
循环在同一版本上反复重建；停止本次回退时不谎报 `active`。每轮 pass 仍受 `evaluated.length` 上界约束。

索引本身缺失是正常的 Desktop-only 安装；索引不可读或格式错误时视为「没有任何记录被授权」，所有记录都不能
挂载（doctor 报 `blocked`）。单个记录非法不会丢弃其它合法记录。

撤销表按同一条安全规则处理：`disabled.json` 存在但不可读或格式错误时状态是 `invalid` / `unreadable`，
consumer 拒绝挂载**任何**记录（不能把「读不出撤销项」当成「没有任何撤销」）。统一只读检查一直按阻断处理，
doctor 的 `promotion.sharing` 现在也报 `blocked`，不再只报 `degraded`；只有 `ok`（可读）与 `absent`（没有撤销表）
是正常状态。即使某条记录同时存在宿主版本不匹配，撤销表损坏仍先按阻断处理：consumer 在读取记录 host 之前就因
撤销表不可读而 fail-closed，revalidate 不能修复这个前置条件。

### 3.1 每会话 composition 的有界回收

`lib/promoted-consumer.js` 每次 consumer 启动都会写一份
`shared-plugins/consumers/<profile>.<sessionId>.cordis.yml`，原来只在 `disposeOnce()` 证明释放后删除；
进程被强杀或释放未证实时文件永久残留。`lib/promoted-consumer-gc.js` 提供一次有界的启动期回收：
`apply()` 在 `await created.mount()` 之后 `await created.collectStaleSessions()` 调用一次，结果挂在
`session.gcResult`。只在 `acp` / `web` consumer 入口运行；`desktop` / 未知 profile 在前面直接返回，
会话已 dispose 时跳过。没有定时器、watcher、轮询或后台任务。

**文件模式与永不删除清单。** 只处理普通文件，且名称严格匹配
`^([a-z0-9-]+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(cordis\.yml|lease\.json)$`
（UUID 为小写标准形式）；第一个捕获组（profile）必须等于本次启动的 profile。永不删除：
`<profile>.cordis.yml`（稳定 composition）、`<profile>.json`（消费状态）、`published.json`、
`disabled.json`、`promoted/` 源码、`.consumer-*.tmp` 残件、其它 profile 的匹配文件（计
`keptOtherProfile`）、目录与符号链接以及其它不匹配项（计 `ignored`）。

**为什么 `state.sessionId` 不是存活证明。** `claimConsumerSession()`（`lib/promoted-sharing.js`）
每次启动都把 `consumers/<profile>.json` 的 `state.sessionId` 覆盖为最新领取的会话；它只证明
“最近一次领取”，不证明某个文件的所有者仍存活。同一台机器可以并行运行多个入口会话，各持自己的
per-session composition；按 `state.sessionId` 判定会把仍存活会话的文件当成孤儿删除。因此本回收
完全不读取 consumer state 文档。

**lease 契约（真正的存活信号）。** 新会话在写自己的 composition **之前**，在同一目录原子写入
`<profile>.<sessionId>.lease.json`：`0600` 文件、父目录 `mkdir 0700`、temp `0600` + `fsync` +
`rename`；写入顺序固定为 lease → composition。字段为 `schemaVersion: 1`、
`kind: "dsh-evolution-consumer-session-lease"`、`profile`、`sessionId`、`pid`、`hostname`、
`createdAt`、`processStartedAt`。`pid` + `hostname` 是判据，`createdAt` / `processStartedAt` 仅用于
诊断，不参与判定。会话 dispose 时无论 `result.released` 与否都删除自己的 lease（失败只记诊断）。
lease 不刷新、没有心跳；lease 写失败只记 `session.leaseFailure`，会话仍挂载，其 composition 退化为
“无 lease 文件”，24h 后可能被回收（已挂载行不受影响），属已知残余风险。

**决策表**（每个 session stem，与 `lib/promoted-consumer-gc.js` 一致）：

| lease | hostname | pid | 结论 |
| --- | --- | --- | --- |
| 合法 | 等于本机 | 存活 / 无法证明 | `keep` / `live-lease` |
| 合法 | 等于本机 | `ESRCH` | `remove` / `stale-lease`（composition 与 lease 都删） |
| 合法 | 不等于本机 | 任意 | `keep` / `foreign-host`（报告，不删） |
| 缺失 | — | — | mtime 超过窗口 → `remove` / `legacy-window`；否则 `keep` / `recent` |
| 不可读 / 非法 / 字段不符 / 过大 | — | — | `keep` / `unproven-lease`（报告，不删） |
| 只有 lease 没有 composition | 同上 | 同上 | 证明死亡则删 lease，否则保留 |

**只认 `ESRCH` 的死亡证明。** `defaultIsProcessAlive()`：`pid === process.pid` 视为存活；
`process.kill(pid, 0)` 成功视为存活；抛错且 `error.code === 'ESRCH'` 是**唯一**死亡证明；
`EPERM` 等其它错误、非正整数 pid 或抛错的判定都按“存活 / 无法证明”保留。pid 复用只会让已死会话
看起来存活，产生保守假阴性，永远不会让活会话被删；活会话的 pid 一定存在，不会被判成 `ESRCH`。
一切无法证明的形状只报告、不删除。

名称匹配但目录项不是普通文件（符号链接、目录等）的 lease / composition 条目不会被跟随或删除，
该 stem 判为 `keep / unproven-lease`；形如 lease 的不可读条目不会让同一 stem 的 composition 落到
`legacy-window`。

**24h 窗口作用于任何无 lease 的 composition。** `staleCompositionMs` 默认
`24 * 60 * 60 * 1000`：没有 lease 的 composition 若 mtime 超过窗口 → `remove` / `legacy-window`，
否则 `keep` / `recent`。常见来源是已结束会话留下的无 lease 文件：(1) 升级前遗留（本功能之前
没有 lease）；(2) dispose 未证实释放（`released: false`）时被保留、但 lease 已随会话删除的
composition。但窗口**不以“会话已结束”为判据**：lease 写失败（权限 / 空间等）时会话仍挂载，
其 composition 同样是无 lease 文件，24h 后也可能被回收——这是已知残余风险，删除只影响该文件
本身，已挂载行不受影响。依据是 consumer 的 composition 只在 `mountOnce()` 写入后、同一次 mount
内被 `refresh()` 读取；官方 Include 没有文件 watcher，`lib/promotion-include.js` 只在调用方请求时
读文件，所以删除磁盘上的文件不会卸载已经挂载的行（要等下一次入口启动才会改变）。24h 远大于
一次 mount 的写→refresh 间隔，正常写入的文件不会被误删。

**有界性、公平性与时机。** `scan` 阶段只做 `readdir`，窗口外的 session 不做 stat、不读 lease、
不删除；每次启动最多**处理**（stat + 读 lease + 判定 + 删除）`maxEntries` 个 session。公平推进
用**持久游标**，不依赖启动时刻：仅当 `truncated: true`（session 数超过 `maxEntries`）时才读取
`consumers/.consumer-session-gc-cursor-<profile>.json`（`0600`，≤ `maxCursorBytes`），内容为
`{ schemaVersion: 1, kind: "dsh-evolution-consumer-session-gc-cursor", profile, lastSessionId }`。
游标缺失、不可读、字段非法、profile 不匹配或超过字节上限都视为无游标，从排序列表起点开始；
窗口从排序后第一个 `sessionId > lastSessionId` 的 stem 开始，环绕整个列表取 `maxEntries` 个。
非 `dryRun` 且 `truncated` 的一轮处理完后原子写入窗口最后一个 sessionId（temp `0600` + fsync +
rename）；写失败只记闭集诊断、不改变回收结果，下一轮从旧游标重试，`dryRun` 不写游标。在**串行
启动**下，即使宿主每天同一时刻启动，每次也推进 `maxEntries` 个 stem，
`ceil(sessions / maxEntries)` 次内覆盖全部。并发启动不提供这个保证：两个 GC 可能读到同一游标、
处理同一窗口并写入同一个 `lastSessionId`，于是两次启动只推进一个窗口，可能重复处理同一批 stem；
每次启动仍最多处理 `maxEntries` 个 session，不会越界，也不会误删活文件。本回收不承诺无条件的
“每个 stem 最终都会被处理”，覆盖依赖启动被串行化。游标文件名不匹配 session 模式，计入
`ignored`，GC 永不删除它。

| 上限 | 默认值 | 含义 |
| --- | --- | --- |
| `maxEntries` | 8192 | 每次启动最多处理的 session 数 |
| `maxRemovals` | 1024 | 删除数上限，超出后计入 `deferred` |
| `maxLeaseBytes` | 4096 | lease 超过即视为不可证明并保留 |
| `maxCursorBytes` | 2048 | 游标字节上限，超过视为无游标 |

另有 `failures` 最多 8 条 `{ name, code }`。每次 consumer 启动、mount 之后运行一次，由调用方
`await`，没有定时器；回收耗时就是启动耗时增量，实测见 `docs/performance/consumer-session-gc.md`。

**失败只诊断。** 回收自身任何失败都不抛异常、不改变 `apply()` 的返回、不写 consumer state、不改
`published.json` / 撤销表 / 晋升 journal / canary。目录不存在 → `status: 'absent'` 且不创建目录；
`readdir` 失败 → `status: 'unavailable'`；单个删除失败记 `{ name, code }`（basename + 闭集错误码）
后继续处理其它条目。日志与 `failures` 的 `code` 都是闭集：
`EACCES EPERM ENOENT EISDIR ENOTDIR ENOSPC EMFILE ENFILE EBUSY EROFS EEXIST
E_LEASE_TOO_LARGE SyntaxError TypeError RangeError Error unknown other`；闭集之外的任何字符串
（包括调用方注入的任意 code）一律映射为 `other`，不写原始错误文本。只在 `status !== 'ok'` 或
`failures.length > 0` 时发一次受控 `ctx.logger.warn`
（闭集标签与计数，不含路径、原始错误文本或 lease 内容），与 `warnConsumerStartup()` 共用同一
非抛异常边界。

**lease 自身回收边界。** 只有 dead lease 而没有 composition 时也会删除该 lease；外地 hostname →
`keep` / `foreign-host`，不可读 / 字段不符 / 非法 pid / 超过 `maxLeaseBytes` → `keep` /
`unproven-lease`，都只报告不删除。跨主机共享数据根不在支持范围（与 target claim 协议同一边界）：
外地 pid 不能证明本机进程死亡。

**操作者视角收益。** 在 `~/.dsh/storages/evolution/shared-plugins/consumers/` 的本机样本上
（2026-11-26，R2 修复后重跑）：522 个目录项、513 个 session composition、336,965 逻辑字节、
`du` 约 2.0 MiB；对副本的一次回收删除 453 个 acp 遗留文件、回收 272,799 逻辑字节，目录项降到 69。
副本上 3 次独立运行的 GC 调用中位数 40.099 ms、最大 43.198 ms；dry-run 判定的中位数
5.504 ms、最大 6.237 ms；N=600 合成对照中位数 99.211 ms、最大 100.056 ms。本轮样本 session 数
远小于 `maxEntries` 8192，`truncated` 均为 false，未触发持久游标，也没有轮换计时证据。真实目录
未被修改；完整数据表、符号链接与 TMPDIR 自检、逐条复现命令见
`docs/performance/consumer-session-gc.md`。

## 4. 发布是原子且幂等的

- 索引与 consumer 状态都通过「同目录临时文件 + fsync + rename」原子替换，因此读者只会看到上一份完整文件或
  下一份完整文件，不会看到半写。
- 发布索引的 read-modify-write 在索引旁的 `.publish.lock.sqlite` 独占事务下进行：每次发布打开这个私有
  SQLite 数据库并执行 `BEGIN IMMEDIATE`，成功即持有跨进程写锁，`COMMIT`/`ROLLBACK`（或进程崩溃时 SQLite
  的自动回滚）释放。互斥由 SQLite 的事务与文件锁保证，因此没有「租约」需要回收：不存在按 mtime/pid 判定
  陈旧并抢占的窗口，暂停的持有者不会被第二个写者顶掉，崩溃的持有者也不会把锁永久留下。2.5 s 内拿不到
  写锁以 `E_SHARED_PUBLISH_BUSY`（可重试）报告。同一进程内的并发发布先在进程内排队（排队与跨进程等待
  共用同一 2.5 s 预算），避免同步 `node:sqlite` 的等待阻塞当前持有者完成索引写入。锁库必须可写：取得事务
  后会做一次真实写入证明它是写事务（SQLite 对不可写文件会静默退回只读连接，只读连接上的 `BEGIN IMMEDIATE`
  不取得写锁），不可写时以 `E_SHARED_PUBLISH_LOCK_UNWRITABLE` 失败关闭。旧协议遗留的 `.publish.lock` 文件
  不是所有权，被原样保留。
- 同一 stable 事实重复发布是逐字节 no-op；已有记录若源码摘要冲突则拒绝（**不会**用不同字节静默
  替换已验证源码）；重发布保留发布身份与首次发布时间，只追加 revalidation 代（`revalidate` 采用新宿主
  证据时同时更新该记录的 host 身份）。
- 发布失败只是诊断：晋升本身已经 durable，失败不会撤销晋升，也不会让 canary 结果看起来失败。下一次启动的
  reconciliation 会从同一份 durable stable 证据重试。
- **崩溃 reconciliation**：kernel 启动时（在恢复中断的晋升事务、挂载 promoted Include 之后）调用
  `reconcileSharedPromotions()`（`lib/orchestrator.js`）扫描
  `archive/experiments/<experimentId>.evidence.json`，只采纳同时具备 `stableCommittedAt`、
  committed `durable` 身份与非空 `shareTargets` 的快照，为索引中缺失的记录补发布。它从不重新打开 canary、
  不推断批准、不删除记录；重复执行是幂等的。候选按名称倒序（实验 id 内嵌创建时间，最新优先）读取，已在索引
  中的 experiment 直接跳过、不消耗读取预算，因此补发布预算落在真正缺失的记录上——即使 archive 里的实验数
  （`*.evidence.json`）超过单次读取上限（200），最近的崩溃窗口也不会被旧记录挤掉。覆盖的崩溃窗口包括
  stable journal 阶段写出后、journal 清理前，以及 stable 提交与索引写入之间。

## 5. 操作流程

操作命令是 `dsh-evolution-shared`（即 `scripts/shared-plugins.mjs`）。子命令如下：

```sh
# 只读报告：索引、每条记录的源码摘要状态、撤销表与各 consumer 上次启动结果
dsh-evolution-shared list [--home <DSH_HOME>] [--data-root <dir>] [--json]

# 撤销 / 恢复某一 profile 的激活资格（只改变该 profile 的资格；Desktop stable 晋升不受影响）
dsh-evolution-shared disable --plugin <evolution-promoted-...> --profile acp|web [--reason <text>]
dsh-evolution-shared enable  --plugin <evolution-promoted-...> --profile acp|web

# 清除某条记录的 sticky 失败，让下一次启动重试一次
dsh-evolution-shared reset --plugin <evolution-promoted-...> --profile acp|web

# 采用真实隔离宿主验证证据，追加 revalidation 代并采用该宿主身份（用于 DSH 升级后）
dsh-evolution-shared revalidate --evidence <evidence.json>

# 给已 stable、已发布的记录增加一个消费 profile：复用既有收益证据，不重跑实验
dsh-evolution-shared approve --plugin <id> --profile acp|web --approval "<所有者明确批准原文>"

# 让一条已发布记录在同一 profile 让位给另一条已发布记录（迭代替换，双方字节与 stable 证明不变）
dsh-evolution-shared supersede --old <id> --new <id> --profile acp|web --approval "<所有者明确批准原文>"

# 撤销上述让位：清除该记录在该 profile 的条目并恢复其资格（下一次启动生效）；仅当没有其它记录仍引用同一替换方时才禁用替换方
dsh-evolution-shared revoke-supersede --old <id> --profile acp|web --approval "<所有者明确批准原文>"
```

证据产出 runner `scripts/acceptance/run-revalidation.mjs` 位于仓库检出，不在安装 tarball 内；随包的
`dsh-evolution-shared revalidate` 只负责采纳已审阅证据。安装包用户需要从仓库检出运行取证流程，
详见[宿主升级后的重验证](revalidation.md)。

`revalidate` 的证据格式为：

```json
{
  "schemaVersion": 1,
  "kind": "dsh-evolution-cross-entry-evidence",
  "host": { "dsh": "...", "cordis": "...", "include": "...", "node": "..." },
  "plugins": [
    { "id": "evolution-promoted-...", "sourceSha256": "<64 hex>", "profiles": { "acp": { "active": true }, "web": { "active": true } } }
  ]
}
```

它要求证据里的插件 id 是已发布记录、源码摘要与索引一致、至少有一个 consumer profile 被证明
`active: true`；证据文件的 SHA256 会写入新 revalidation 代。任何条件不满足即拒绝，不会只凭证据里的版本号
放宽兼容性。命令**不会**晋升、回滚或删除记录、journal、canary 状态或经验数据。退出码：`0` 成功，
`1` 拒绝 / 参数错误，`2` 状态不可读。

### 5.1 新增 profile 与迭代替换为什么不需要新实验

一次晋升产生的收益证据绑定的是候选源码摘要、任务身份、模型与 DSH/Cordis 版本，而不是消费 profile。
`approve` 只记录所有者对**新增 profile** 的明确批准，复用同一份已验证事实；它不会重新哈希宿主充当新证明，
也不会改写 `publishedAt`、`stable`、源码摘要或 revalidation 代。因此“先发布到 ACP，之后想再发布到 Web”
不再需要另起一次 Trial / 配对会话 / canary / 晋升。

`supersede` 解决的是另一个问题：新候选本质上是既有 stable 插件的改进时，旧插件不应与新插件在同一 profile
同时挂载（两个 `tools/post-execute` 监听器会重复处理同一结果）。它在**同一次索引锁与原子写**里给旧记录写入
一个有界的 `supersededBy` 条目，**按 profile 分别保存**，精确绑定新记录的 id 与源码摘要，并记录所有者批准原文
的 SHA256。同一 profile 内再次替换同一对记录是 no-op，形成环的替换在写入前被拒绝；不同 profile 的替换互不影响。
consumer 在完成该快照内**全部**记录的资格判定后才应用这些条目，并沿替换链走到**最远的仍合格**版本：只有该终点
`eligible` 且每一跳的字节都与批准时一致，链条上的旧记录才报 `disabled` / `superseded-by`。穿透中间版本时允许
`disabled`（含 `operator-disabled`）、`pending-revalidation`、`skipped-incompatible` 等非完整性不合格状态；但下一跳的 decision 是
`skipped-invalid`（任何完整性 / 记录无效原因，含 `source-digest-mismatch`）时停止穿越，不把后续版本当作可继承的
批准目标。链尾升级后停在 `pending-revalidation` 时，其前一个仍合格的记录自动成为终点，不会让更早的版本重新挂载。
断开的摘要绑定不抑制任何记录；某条链遇到环时该条链不抑制任何记录，也不会退回到环中的某个中间版本，其它链照常
应用。若替换方通过了静态检查但官方 Include 挂载后 `apply()` 抛错，consumer 去掉失败版本后**重新应用**剩余替换
关系，只恢复应当生效的那个候选，替换方保留失败回执。上述保证只覆盖链完整且未成环的替换路径，且**仅当链上存在可验证挂载的候选时成立**：这类路径上不会出现“两条都不挂”或两条同时挂载。若所有候选都 `apply` 失败或在 live tree 中缺失，链上的前驱候选报非 sticky `include-unavailable` 且不挂载，下一次健康启动重试；失败版本仍保留自己的 `plugin-apply-failed` 回执。
完整性阻断（`skipped-invalid`）或环按上文刻意不抑制，可能保留多个 eligible，不在这一保证内。

回滚用 `revoke-supersede`：在同一把锁里清除该 profile 的条目；仅当该 profile 内没有其它记录仍以
`supersededBy[profile].recordId` 指向同一替换方时才禁用替换方。若替换方被多条关系引用，撤销其中一条后替换方
保持启用，被撤销的旧记录恢复资格并与仍启用的替换方共存；要真正下线替换方须先处理所有引用它的关系。链式替换
必须从链尾开始撤销；直接撤销非链尾条目会被拒绝，以免中段回到 `active` 而链尾仍挂载。发布锁只串行化单次撤销
或启用操作，不保证排在撤销之后到达的显式 `enable` 不会重新启用替换方；操作者紧邻执行两者时需自行确认最终拓扑。
批准原文不进入索引或撤销原因；索引里只留 SHA256 与结构化字段。所有注释都拒绝格式错误的标记、未变更字节的
重新批准、缺失的明确批准与非消费 profile。

## 6. 升级与重验证策略

- DSH 版本按**精确版本**比较；Cordis 与官方 Include 只要求 `major.minor` 相同（patch 按 semver 兼容，
  但记录的能力仍必须在 live context 上逐项证明）。**Node 不参与兼容门禁**：它只作为 `host` / `hostDigest`
  与重验证证据存在——Desktop 用 Electron 的 Node 发布、ACP/Web 用用户的 CLI Node 消费，两端 major 不同是
  正常形态；把它当比较字段会让同一条记录总有一侧永远挂载不上。`test/promoted-sharing.test.mjs` 断言跨 major
  仍为兼容，同时断言换 Node 会改变 `hostDigest`。
- 任何不匹配都会让记录停在 `pending-revalidation`：不挂载、不删除、不改写插件源码，其它记录不受影响。
  operator 在真实隔离宿主上重跑对应入口的验证后，用 `revalidate` 追加一代新证据。
- 源码摘要与记录不一致（插件被编辑、移动或篡改）是 `skipped-invalid`：consumer 拒绝该行，其它记录照常。
  doctor 的 `promotion.sharing` 检查对这种情况报 `blocked`，建议重新晋升或人工移除该记录；它不提供 repair，
  也不会自动删除任何文件。
- 没有自动删除路径：索引、撤销表、consumer 状态与 `promoted/` 源码都由操作者处置。

### 6.1 显式“自我进化”请求中的路由

用户在 Desktop / ACP 的自我进化模式里用自然语言说“自我进化”时，`evolution_plan`（Desktop）或
`evolution_desktop` 的只读 `audit` 动作（ACP）会先做统一检查。停在 `pending-revalidation` 的记录会被列为
`revalidate` 动作，附带既有 `revalidate` 命令、所需证据说明与禁止项（编辑 / 重新生成 / 重新晋升源码）。
检查本身只读：不改写索引、不挂载插件、不执行 revalidate。Desktop 或操作者按第 5 节在真实隔离宿主上验证后
执行 `revalidate`，再由 consumer 启动重新读取索引。该路径不新增审批、门禁或第二套晋升引擎。

## 7. 诊断

`dsh-evolution-doctor` 与会话内 `evolution_doctor` 共用同一个只读检查 `promotion.sharing`：

- 索引缺失 → `ok`（全部 Desktop-only）；
- 所有记录源码摘要匹配、撤销表可读（`ok` / `absent`）、consumer 无失败且无派生的 `pendingRestart`、每个 consumer 都证明了激活、也没有孤儿挂载 → `ok`；
- 存在兼容性问题、失败激活、需要重启 → `degraded`；
- 已有发布记录时，某个 consumer 状态是 `invalid` / `unreadable` → `degraded`，写入 `evidence.unverifiedConsumers`
  （`{profile, status}`），summary 与 remediation 说明**重启无法修复**并点名该状态文件
  （`evidence.consumers[profile].statePath`）：consumer 与 `dsh-evolution-shared reset` 都拒绝改写损坏的状态文件，
  所以需要操作者检查该文件后从有效备份恢复或显式决定处置，doctor 自己不重写也不删除它；
  索引 `absent` 时保持既有形状，不出现这个字段（从未挂载的损坏状态属于历史残留）；
- consumer 已观察当前索引（`observedIndexUpdatedAt` 等于索引的 `updatedAt`）却缺少某条已批准且未撤销记录的
  activation 行 → `degraded`，写入 `evidence.missingConsumerRows`（`{profile, id}`），同样给出重启建议：
  “看过当前索引却没有这一行”不能证明该记录被激活；consumer 从未启动（`status: "absent"`）不当作缺行；
- 索引可读，但某条记录已被删除或该 profile 已不在 `approvedProfiles`，而 consumer 仍把该行报为 `active` → `degraded`。
  这类孤儿挂载写入 `evidence.orphanMounts`（`reason: record-missing` / `profile-not-approved`），summary 与 remediation
  明确“删除记录或收窄批准范围不会卸载已运行的插件，必须重启对应 consumer”；不新增 repair；
- 索引缺失但某个 consumer 仍报告 `active` 行（索引文件被删除时的同一窗口）→ `degraded`，`evidence.orphanMounts` 形状
  保持 `{profile, id}`；
- 索引不可读 / 格式错误、某条记录与其源码摘要不一致，或撤销表 `invalid` / `unreadable` → `blocked`。撤销表损坏
  时 consumer 拒绝挂载任何记录，evidence 给出 `disableStatus`（阻断原因同时记为 `blockingReason`）；统一只读检查
  此前就按阻断处理，doctor 现在与它一致。

`unverifiedConsumers` 与 `missingConsumerRows` 只把检查提升到 `degraded`，不进入 `blocked`，也没有 repair：
它们描述的是“激活未被证明”，而不是索引或记录本身损坏。

孤儿挂载与缺失激活行在两个只读面上必须一致：统一检查（`lib/self-evolution-review.js`）为每个孤儿产出按 profile
区分的 `restart-consumer` 动作（`code: "orphan-active-mount"`），索引 `ok` 时把最终状态至少提升到 `restart-required`，
索引 `absent` 且有 active 孤儿时返回 `restart-required` + `reason: "orphan-active-mount"`；缺少激活行的 profile
落到 `restart-required`，而状态损坏（`invalid` / `unreadable`）的 profile 走 `consumer-state-damaged`、把记录标为
`blocked` 并产出点名该文件的 `operator-action`——重启修不好它。读取边界不同：review 只读每个 profile 的前 50 条 consumer 行
（`SELF_EVOLUTION_REVIEW_LIMITS.maxRecords`），超过时增加一条 `operator-action`（`code: "consumer-rows-truncated"`）
指明未评估的条数、把 review 标为不完整，并指向本检查；doctor 的 `promotion.sharing` 读取全量 consumer 状态，
因此超出上限的行与孤儿仍然会被 doctor 报出。

检查只报告，不激活、不撤销、不修复。撤销表不可读时，operator 应从备份恢复，或**刻意**删除该文件表示
「没有任何逐 profile 撤销」（这会重新启用所有曾被撤销的插件）；`shared-plugins disable|enable` 在撤销表
不可读时拒绝写入，不会用空 entries 覆盖已有撤销。

## 8. 明确的非目标

- **不做跨机器同步。** 只支持同一台机器、同一 OS 用户、同一本地文件系统与同一个 `DSH_HOME`。
- **不是插件市场。** 没有远端 registry、下载、发布或版本解析；共享的只有本机 Desktop 已 stable 的晋升。
- **不是第二个晋升 / canary 引擎。** consumer 不决定 stable、不重试失败插件、不写 journal / canary /
  领域存储，也不提供第二套 registry、生命周期管理器或调度器。
- **没有后台同步或轮询。** 新发布在入口下次启动时生效；没有定时器或后台任务。
- **不是安全沙箱。** 记录校验与摘要只保证字节与批准范围；被晋升的插件代码仍来自 Desktop 的合作式
  `Function(hostCode)()` 晋升路径，需要可信审批。

## 9. 验收

隔离真实宿主验收记录在 `docs/evidence/cross-entry-0.2.2-rc.1.json`：官方 `0.2.2-rc.1` runtime、
隔离 `$DSH_HOME`、HMR 关闭，31/31 步通过，最终 live doctor `healthy`。该运行证明：

- 晋升发布路径：`confirmation: true` 但不带 `targetProfiles` 时没有发布；带 `['acp','web']` 的晋升在 canary
  窗口完成前不发布，stable 提交后索引里恰好出现带 stable 证明、批准范围与源码摘要的记录；Desktop-only
  对照晋升从不进入索引。
- Web consumer（kernel 关闭，`evolution_*` 工具数为 0）：合格记录 `active`，marker 监听器每次启动恰好执行
  一次；第二次启动仍只有一次挂载且 `activatedAt` 前移；完整 kernel 同时启用的入口里 consumer 对这些记录报
  `disabled`（`publisher-profile`），marker 仍只执行一次；缺少必需服务的记录 `skipped-incompatible`；
  源码被篡改后 `skipped-invalid`（`source-digest-mismatch`），恢复源码后重新 `active`；逐 profile 撤销后
  `disabled`（`operator-disabled`），`enable` 后恢复 `active`；模拟宿主升级后 `pending-revalidation`，
  恢复索引后 `active`。
- 真实 ACP consumer：安装到 acp profile 后同样在没有 Evolution kernel 的情况下挂载并执行一次。
- 数据保留：`promoted/` 源码、archive sidecar、共享经验库与 `evolution-memory.json` 在流程后仍在且摘要不变。

边界：该验收环境没有 Desktop 二进制，因此由带完整 kernel 的 Web profile 充当 publisher
（证据记录 `publisherProfile: "web"`）；生产安装形态仍只在 Desktop 运行完整 kernel。它不是 Desktop UI /
Desktop 布局验收，也不覆盖真实的 Desktop Electron 入口。

### 9.1 真实 Desktop Electron 三入口验收

`scripts/acceptance/run-cross-entry.mjs`（以及 `scripts/acceptance/` 下的其它验收与 task-benefit 生产器，
都在仓库检出中而不在安装 tarball 内）在本机用已安装的 macOS Desktop 应用执行同一角色分离流程，
隔离 `$DSH_HOME` 与 Electron user-data-dir，证据记录在
`docs/evidence/cross-entry-desktop-0.2.2-rc.1.json`（本树实测：Desktop 应用与 DSH `0.2.2-rc.1`、
Electron `44.7.0`、Chrome `152.0.7977.130`、Electron 内置 Node `24.21.0`、Cordis `4.1.0`、
官方 Include `1.1.0`、Evolution `0.2.4`）。该运行证明：

- 真实 Desktop Electron 中的 publisher 完成四个候选：带 `['acp','web']` 显式批准的 stable 晋升、
  Desktop-only 对照（stable 但不发布）、缺少 kernel 服务的 incompatible 候选、以及只在 kernel 存在时
  才可加载的 consumer 侧加载失败候选。`confirmation: true` 的确认门禁与 canary 窗口未完成前，索引里都
  不出现记录；stable 记录的批准范围、源码与 manifest 摘要、`committedAt` 与 canary 窗口由 runner 从发布
  字节重新计算。
- 每个 Trial 与 Promoted marker 的 listener 恰好 1 个、执行恰好 1 次。历史 `hits=2` 不是重复激活：手工
  重跑复用了已包含前一次稳定晋升插件的 `$DSH_HOME`，两个不同插件注册了同一个固定事件名。runner 现在为
  每次运行生成独立 marker 命名空间，并在 Trial 前后与每次执行前后断言 listener 数量。
- 真实 Web 与 headless ACP 入口各启动两次：每次只挂载一次、marker 执行一次，`activatedAt` 跨重启前移；
  两个入口的 Evolution 工具面只有共享经验的 `evolution_history`，没有 `evolution` 服务或 kernel-only
  工具。incompatible 记录 `skipped-incompatible`，加载失败记录 `failed`（`plugin-apply-failed`）且不注册
  listener，stable 记录不受影响。
- 真实拒绝路径：篡改 stable 源码后 Web 报 `skipped-invalid`/`source-digest-mismatch` 且不挂载，恢复字节后
  重新 `active`；改写索引 host 版本后 `pending-revalidation` 且不挂载，恢复索引字节后重新 `active`。
- 所有 consumer 启动前后，`storages/evolution`（除 consumer 自己的状态目录）逐文件摘要不变，发布索引字节
  不变，共享经验库行数不变；证据文件本身可被 `dsh-evolution-shared revalidate` 采纳（在隔离副本上验证）。

该 runner 需要已安装的 macOS Desktop 应用，不在 CI 中运行；CI 的 `--cross-entry` 官方宿主验收仍是发布
门禁引用的宿主证据。
