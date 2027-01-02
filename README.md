# dsh-evolution

**在 DSH 中以证据驱动的方式试验、回滚和晋升 Cordis Plugin。**

`dsh-evolution` 是独立的 DSH bundle：它让 Agent 在真实 Cordis Runtime 上提出改进、启动临时 Trial、测量结果，并在回滚或满足晋升条件后保存为插件。它通过官方 bundle / profile 机制接入，不是 DSH fork。

| 关键事实 | 当前值 |
| --- | --- |
| 版本 | `0.8.0`（稳定版） |
| 固定产物 | 由 `release/manifest.json` 记录的固定点决定；发布阶段用 `npm run pack:check -- --release` 校验工作树就是固定内容，tag 与 Release 状态以远端为准 |
| 支持的 DSH | `0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2`、`0.2.2-rc.1`、`0.2.2-rc.2`、`0.2.2-rc.3`、`0.2.2-rc.4`、`0.2.2-rc.5`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.4.0-rc.1`、`0.4.0-rc.2`（`0.2.2-rc.1` 至 `0.2.2-rc.5` 须关闭宿主 HMR；`0.3.0-rc.1` 至 `0.4.0-rc.2` 按同一部署形态验收；`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2` 保持 HMR-enabled，`0.2.1-rc.2` 的探针会先等待宿主 HMR 就绪，见下） |
| Node | 本包要求 `^22.19.0 || >=24.0.0`。宿主自身另有要求，与本包无关：DSH `0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.4.0-rc.1` 与 `0.4.0-rc.2` 都声明 `^24.22.3 || >=26.13.1`，DSH `0.2.2-rc.5` 声明 `>=24.9.0` |
| 分发 | GitHub Release tarball；不发布 npm 包 |
| 许可证 | MIT |

> `0.2.2-rc.4` 与 `0.2.2-rc.5` 自 `0.2.13` 起进入固定产物与 GitHub Release；`0.3.0-rc.1` 自 `0.3.0` 起、`0.3.0-rc.2` 自 `0.3.1` 起、`0.3.0-rc.3` 自 `0.4.0` 起、`0.3.0-rc.4` 自 `0.4.1` 起、`0.4.0-rc.1` 自 `0.5.0` 起、`0.4.0-rc.2` 自 `0.7.0` 起进入。十四个官方宿主按同一矩阵验收；`release/manifest.json` 记录当前固定产物的验收证据与摘要，逐宿主记录以当前固定点及其 `docs/evidence/dsh-*.json` 为准。`0.2.2-rc.1` 至 `rc.5` 与 `0.3.0-rc.1` 至 `0.4.0-rc.2` 仍按既有 `--no-hmr` 部署形态验收；`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2` 保持 HMR-enabled，`0.2.1-rc.2` 也存在同形上游启动窗口，但探针已等待就绪（见 `COMPATIBILITY.md` 与下文）。

## 30 秒了解

本版本（`0.8.0`）是 `0.7.0` 的稳定后继：新增随 tarball 分发的显式操作者评估 CLI `dsh-evolution-evaluate`（`evaluation/cli.mjs`）与 `evaluation/` 资产目录、共享的 Desktop 任务证据绑定校验，以及 kernel 派生的可选 `evidenceScope` 适用范围。评估 CLI 与资产带 `evaluation/manifest.json` 的版本 / 逐文件 / 场景摘要校验（每次启动与 `pack:check` 校验），不是宿主插件，不进入 `cordis.patch.yml`、`lib/index.js` 注入或宿主工具面，也不会自动运行；`evidenceScope` 是加法可选字段，不改变持久化 schema 与 schema 版本、12 个工具及参数结构、授权来源、八项无条件晋升门禁、Host-only 晋升、Cordis 信任根、`engines`、十四个精确宿主范围或既有宿主兼容性。`0.8.0` 的固定产物、固定点摘要与十四宿主真实隔离验收记录由 `RELEASE.md` 发布流程生成并记录，固定点与逐宿主证据以 `release/manifest.json` 与 `docs/evidence/dsh-<host>.json` 为准；发布仍走既有独立审核、PR 合并与固定点流程。`0.7.0` 是 `0.6.0` 的稳定后继：新增第 14 个精确宿主 DSH `0.4.0-rc.2`（依赖集合与 `0.4.0-rc.1` 相同：Cordis `~4.3.0` 解析 `4.3.0`、Include `~1.3.0` 解析 `1.3.0`、loader `1.3.0`、`js-yaml ^4.3.2`、宿主自身声明 `engines.node: ^24.22.3 || >=26.13.1`，行为差异仅新建文本文件的 POSIX 权限为 `0644`；`peerDependencies` 只在三条精确宿主声明追加 `0.4.0-rc.2`，Include / Cordis / `js-yaml` 范围与本包 `engines` 不变），并纳入三项主链路质量修复（回滚 receipt 的有界脱敏 canary 投影与 2 MiB 逐级裁剪保留 `## Canary` 证据；`planLogPrune()` 的 `keep` 配额只按最近 N 条非空完整记录计算、空行不占配额；Desktop `delegate` 在存在但损坏 / 不可读的同名 state 上以 `E_DESKTOP_TASK_ID_CONFLICT` 拒绝且不写孤立请求或改 state）与两项主链路性能修复（promoted 源码 / 共享文档读取不再按 1 MiB / 4 MiB 上限预分配，`evaluateSharedRecord` 可选 `previousRowsById`，consumer 每次启动只投影一次 previous activation rows 的 first-wins Map 并传入主循环与两处 fallback，消除 O(R×A) 重扫；语义、校验顺序、挂载顺序与写盘输出不变）。性能实测与边界见 `docs/performance/main-chain-read-buffer-and-row-index-20270101.md`（3 轮×3 样本，`sharingDiagnostics` CPU 2.68× / wall 1.43×，`consumerStartup` CPU 3.11× / wall 1.43×；辅助堆增量与 RSS 候选中位数更高，不主张内存下降）。`0.6.0` 的 M0–M11 质量计划与 `0.5.0` 的 `0.4.0-rc.1` 精确兼容（第 13 个宿主：Cordis `~4.3.0`、Include `1.3.0`、loader `1.3.0`、`dsh-tools` / `dsh-cordis-host-runner` `0.4.0-rc.1`，官方 PTC 根 `@deepseek-ai/dsh-tool-registry-ptc`）全部继续保留。本版本不改变持久化 schema 与 schema 版本、12 个工具及参数结构、授权来源、八项无条件晋升门禁、Host-only 晋升、Cordis 信任根、`engines`、除了上述三条 `0.4.0-rc.2` 追加之外的 `peerDependencies` 或 `package.json#files` 白名单；`0.6.0` 及更早的 tag、Release 与固定产物原样保留。固定产物经十四宿主真实隔离验收与仓库回归验证并固定，固定点与逐宿主证据以 `release/manifest.json` 与 `docs/evidence/dsh-<host>.json` 为准。

更早版本（`0.3.2`、`0.3.1`、`0.3.0` 及更早）的真实任务收益、usage 审计、read 损失恢复、跨阶段可靠性、宿主扩展、跨入口替换与回收路径单次认证等能力已包含在 `0.3.2` 及更早版本中；各版本的详细边界与证据见 `CHANGELOG.md`。

### Desktop、ACP、Web 共用经验

日常采集由独立的 `dsh-evolution/experience` 插件订阅官方 `agent/error`、`tools/result`，同步提交有界失败元数据；不读取工具正文、参数或聊天记录，不调用模型，也不触发 Trial。普通工具成功不作为解决方案。Desktop 完整 Evolution 的已签名晋升/canary 事实另外投影到共享经验中；发布失败时保留原桥日志，重启会重试其仍保留的已验证记录。

共享库是同一 `DSH_HOME/storages/evolution-experience/experience.sqlite`，只支持同一机器、同一 OS 用户和本地文件系统。SQLite WAL 事务同时提交永久去重身份与 canonical knowledge 更新，跨进程不共享 JSON 内存快照。目录/数据库要求私有权限。未知格式拒绝打开，不删除或重建。永久去重账本会随不同事件增长，目前没有自动回收任务；新库以 schema 2 保存它（每个事件身份是两列 32 字节 BLOB，`STRICT` + `WITHOUT ROWID`，不再是两列 64 字符 TEXT 加独立唯一索引），旧 schema 1 库继续按原 TEXT 布局读写，直到操作者显式运行一次性离线迁移（见[升级、回滚与卸载](#升级回滚与卸载)下的迁移说明）。

手动 Trial、测量、晋升和回滚集中在 Desktop；ACP 和 Web 只提供自动采集与 `evolution_history`，并可按下面的显式批准挂载 Desktop 已验证的 stable 晋升插件。Desktop 继续使用原工具查询本地历史，并合并共享来源；其他入口查询新增共享经验。旧的自由文本经验和冷档案原地保留，不自动迁移到共享库。各入口默认不会把经验注入每个 Agent 回合，只有显式 history/proposal 检索会返回有界结果。

一次配置三个 profile（需要先启动过 Desktop 完成官方初始化，再完全退出；正式环境安装需由操作者执行）：

```sh
# 查看计划，不写 profile
node scripts/setup-experience.mjs --tarball dist/dsh-evolution-0.8.0.tgz
# 使用官方 CLI 安装并应用计划；可用 --home 指定隔离 DSH_HOME
node scripts/setup-experience.mjs --tarball dist/dsh-evolution-0.8.0.tgz --apply
```

安装器只维护标记块，保留其他插件、Skills、T3 工作流与 storage route；HMR 保持关闭。它不会复制或迁移历史，不会启停正在运行的正式应用。待安装包以内容摘要缓存在 `storages/evolution-package-cache`，由官方 CLI 从不可变路径安装，避免同版本本地重建被文件依赖缓存误判为已安装。缓存内容不匹配时拒绝覆盖。每个 profile 的官方安装结果分别报告，途中失败会停止并报告已完成项；多 profile 安装不是原子事务。安装后重启对应入口。非 macOS 或自定义安装可用 `--cli <官方 dsh 可执行文件>` 指定 CLI。`desktop` profile 只由 Desktop 应用自带的 CLI 管理，普通 `dsh` 会拒绝该 profile；因此用其他 CLI 安装时先完成 `acp` 与 `web`，`desktop` 需在 Desktop 应用内或用它自带的 CLI 单独安装，安装器会如实报告停在哪个 profile、哪些已完成。

采集不增加模型调用。轻量入口为显式检索增加一个 history 工具 schema；它仍占上下文，不能宣称零 Token。实际延迟和 schema 字节测量见 [性能记录](docs/performance/shared-experience.md)。卸载插件不会删除共享库；降级同样保留它，旧版本不会读取该库。

- 通过官方 Cordis runner 做隔离实验，保留首次修改运行时前捕获的基线。
- Trial 可以回滚；回滚路径比较运行时签名，恢复失败时拒绝继续晋升。
- 晋升需通过 8 项证据门禁，并由所有者显式传入 `confirmation: true`。门禁只接受内核从 probe 配对派生或经 `validateTaskBenefit` 校验并标记的 task-coupled 证据；调用方自报的指标、窗口、样本数、重复性/回归布尔值与 `benefitEvidence` 文本不单独构成门禁凭证，未验证测量归为 `insufficient-evidence`，不写永久负面学习。
- 晋升后进入 canary；启动健康、依赖或屏障上报告的指标回归会按规则提交或回滚候选。
- 失败与观测可在无模型参与下保存；经验只在提交 proposal 或带查询的 history 时读取。同一假设按最新有效判决与 loss kind 作用域复用结论：较新的 adopted 不被旧 no-benefit 压制，未带作用域的 adopted 不遮蔽仍未解决的 loss kind。
- CLI 和会话内 doctor 不依赖模型；CLI 无法观测的运行时项目会明确标为 `not-evaluated`。

### 跨入口共享已验证的晋升插件

Desktop 是唯一的晋升权威：Trial、measure、promotion、canary 与 rollback 仍只由 Desktop 的 Evolution kernel
执行。ACP / Web 可以挂载 Desktop 已提交 stable 的插件，但不会因此运行 Evolution kernel。

- **发布需要显式批准。** 只有
  `evolution_promote({ experimentId, confirmation: true, targetProfiles: ['acp', 'web'] })` 会声明跨入口范围；
  `confirmation: true` 本身不隐含该批准，省略 `targetProfiles` 仍是 Desktop-only。未知 profile 在写入任何状态前
  被拒绝。只有 canary 提交 stable 之后才会发布；回滚或不带批准的晋升不会留下可共享记录。
- **消费走官方生命周期。** ACP / Web 的 bundle entry `dsh-evolution/promoted-consumer`（安装器
  `scripts/setup-experience.mjs` 的托管块在 `acp` / `web` 启用它、在 `desktop` 禁用它）在启动时读取发布索引，
  逐条校验记录结构、源码摘要、显式批准、宿主身份与所需服务/能力，再把合格记录通过官方 Cordis Include 挂载到
  该 profile 自己的 composition。插件源码仍引用 `promoted/` 中的同一份字节，不复制；重复启动或已被 profile
  loader 挂载的插件不会被挂载第二次。不兼容、未批准或失败的记录按条跳过，并写入该 profile 自己的状态文件，
  一条失败不影响其它记录。
- **操作与撤销。** `dsh-evolution-shared`（`scripts/shared-plugins.mjs`）提供只读 `list`、逐 profile 的
  `disable` / `enable`、清除 sticky 失败的 `reset`，以及在宿主升级后采用真实隔离宿主验证证据的
  `revalidate --evidence <json>`。证据不需要手写：仓库检出中的 `scripts/acceptance/run-revalidation.mjs`
  会克隆数据根、用当前宿主启动真实 ACP / Web 入口取证，先与撤销快照、索引摘要一起人工审阅，
  采纳前重查并确认人工禁写窗口，再用官方
  `revalidate --evidence` 采纳；runner 的 `--apply` 是既有一步“验证并立即采纳”路径，不用于该流程采纳
  （流程与计划见 `docs/revalidation.md`）。`disable` 只移除该 profile 的激活资格，Desktop 的 stable 晋升不受影响；
  Include 尚未建立时的 `include-unavailable` 属于宿主可用性失败，不会锁死插件；下次入口启动会重新检查全部门禁。
  启动内只对官方 `INACTIVE_EFFECT` 且已证明 child 清理（或未创建 child）的情况重试，最多三次尝试，间隔 100 / 200 ms；不会重试插件自身的 apply 失败。
  本会话自身的 fiber 已失活，或宿主关闭时先进入 UNLOADING 的祖先 fiber，都视为本次启动取消（包括已经挂载成功、
  但 capability/service 探针在关闭过程中退化的窗口）：立即停止，不写 `include-unavailable` 失败报告也不写退化行，
  dispose 只在上一次有效报告上追加 `disposedAt` / `disposal` 并保留其 rows、`observedIndexUpdatedAt` 与 sessionId，
  因此同一 profile 中一个短命会话不会覆盖另一个仍在运行会话的 `active` 报告。
  持续失败时先用 `list --json` 查看错误码与摘要，修复宿主后重启入口；真实插件失败须查明原因后显式 `reset`，让下一次启动重试一次。
  每个启动会话使用独立 composition，正常退出且证明清理后删除；崩溃残留不自动删除。状态报告只接受当前会话写入，旧 host 的迟到结果与退出记录不会覆盖新 host；启动中被取消的会话不发布失败状态。
  宿主版本变化时记录停在 `pending-revalidation`，不会自动挂载或删除。兼容判定只看 DSH 精确版本与 Cordis / Include 的 `major.minor`；
  Node 版本变化不触发它（记录里的 Node 只作重验证证据）。
- **生效时机与数据位置。** consumer 只在启动时读索引，因此新的发布在入口下次启动时生效；部署形态同时保持
  宿主 HMR 关闭（见下）。索引、撤销表与各 profile 的消费状态都在
  `$DSH_HOME/storages/evolution/shared-plugins/`；插件源码仍在 `$DSH_HOME/storages/evolution/promoted/`。
- **新增入口与迭代替换。** 已 stable 的记录可以用 `dsh-evolution-shared approve --plugin <id> --profile <p>
  --approval <所有者原文>` 获得另一个消费 profile；它复用同一份收益证据与已验证字节，不会重跑实验。
  当新候选是既有 stable 插件的改进时，`supersede --old <id> --new <id> --profile <p> --approval <所有者原文>`
  让旧记录在**替换方确实可挂载**时才让位，避免两个重叠策略同时生效；替换方失效时旧记录自动保持启用。
  `revoke-supersede` 可逐 profile 撤回该决定：它清除该条替换标记，并在同 profile 没有其它记录仍指向
  同一替换方时把替换方写入该 profile 的撤销表（`disabled.json`）；替换方仍被其它关系引用时不禁用，只清标记。
  approve 与 supersede 只写发布索引上的有界审批注释，revoke-supersede 还会写上述撤销表；三者都不改写插件源码、
  journal、canary、stable 证明或已有经验。详见[跨入口共享](docs/shared-plugins.md)。
- **边界。** 只支持同一台机器、同一 OS 用户、同一 `DSH_HOME`；没有跨机器同步、插件市场、第二个晋升/canary
  引擎，也没有定时器或后台轮询。记录校验与摘要不是安全沙箱。

诊断把发布与消费状态合并为只读的 `promotion.sharing` 检查：没有发布时报告 `ok`（全部 Desktop-only），
源码摘要不一致或索引损坏报告 `blocked`，有兼容性问题、失败激活或待重启报告 `degraded`。完整记录 schema、
状态词表与操作流程见 [跨入口共享](docs/shared-plugins.md)。隔离真实宿主验收记录在
`docs/evidence/cross-entry-0.2.2-rc.1.json`、`docs/evidence/cross-entry-0.2.2-rc.2.json`（各 31/31 步通过）
以及 `docs/evidence/cross-entry-0.2.2-rc.3.json`、`docs/evidence/cross-entry-0.2.2-rc.4.json` 与
`docs/evidence/cross-entry-0.2.2-rc.5.json`（35/35 步通过，隔离 runtime/home，未触碰正式 `$DSH_HOME`）：验收在真实 Web 与 ACP 入口分别证明 consumer 在无 Evolution
kernel 时挂载插件并执行一次、重启后只挂载一次，同时覆盖不兼容跳过、源码篡改、撤销 / 恢复与升级重验证；
因为 CI 环境没有 Desktop 二进制，该隔离验收用带完整 kernel 的 Web profile 充当 publisher，生产安装形态仍
只由 Desktop 晋升。本机真实 Desktop 应用的 ACP → Desktop 控制链另有
`docs/evidence/acp-desktop-control-0.2.2-rc.5-20261119.json`（该确定性运行按设计停在 `TASK_BENEFIT_REQUIRED` 门禁；真实模型的正向闭环见
`docs/evidence/task-benefit-0.2.2-rc.5-20261119.json`）；`0.2.15` 的 PTC workload 验收见
`docs/evidence/acp-desktop-control-ptc-workload-0.2.15-20261120.json`，native 对照见
`docs/evidence/acp-desktop-control-native-workload-0.2.15-20261120.json`，PTC 真实模型闭环见
`docs/evidence/task-benefit-0.2.2-rc.5-ptc-0.2.15-20261120.json`；`0.2.16` 的验证隔离对照与 PTC 恢复归因对照见
`docs/evidence/verification-experience-isolation-20261121.md` 与 `docs/evidence/ptc-read-recovery-attribution-20261121.md`；
`0.2.17` 的 capped read 闭环与 planner 形态证据见
`docs/evidence/task-benefit-0.2.16-capped-tail-20261124.json` 与
`docs/evidence/task-benefit-0.2.16-plan-driven-form-final-20261124.json`。这些历史 task-benefit 证据由仓库检出中的
`scripts/acceptance/task-benefit.mjs` / `run-task-benefit-loop.mjs`（及 `model-bridge.mjs`）在隔离真实宿主与模型中产出；
`0.8.0` 起核心 producer 与模型桥已迁入随包 `evaluation/`（`evaluation/producer.mjs`、`evaluation/bridge.mjs`），旧路径保留为薄兼容包装，安装包用户无需克隆仓库即可按下文“无需克隆仓库的真实工作负载评估”由自己主动发起评估；`run-task-benefit-loop.mjs` 等仓库验收 harness 仍不在安装 tarball 内。`0.2.18` 的跨入口闭环证据见
`docs/evidence/cross-entry-0.2.2-rc.5.json`，跨进程 target claim 的互斥与释放边界见
`test/target-claim-ownership.test.mjs`。`0.2.19` 的五轮研究与最终收敛记录见
`docs/audit/2026-11-24-evolution-loop-reliability.md`、`docs/audit/2026-11-24-open-reliability-round2.md`、
`docs/audit/2026-11-24-open-reliability-round3.md`、`docs/audit/2026-11-24-open-reliability-round4.md`
与 `docs/audit/2026-11-24-final-convergence.md`；`0.2.20` 的第八 / 九轮与 SIGKILL 崩溃恢复验证记录见
`docs/audit/2026-11-24-round8-open-chain-research.md`、`docs/audit/2026-11-24-round9-generation-and-diagnostics.md`
与 `test/retention-process-boundaries.test.mjs`。rc.5 克隆数据根上的 stable 重验证见
`docs/evidence/revalidation-0.2.2-rc.5-20261119.json`。

### 从 ACP 发起、由 Desktop 执行的自进化任务

安装器还会在 `desktop` profile 启用 `dsh-evolution/desktop-task-host`，只在 `acp` profile 启用
`dsh-evolution/desktop-task-client`。两者组成 ACP → Desktop 的任务通道：ACP 会话里的模型把自然语言
自我进化任务整理成受校验的进化计划（proposal、候选 Host 组合、能力样本与可选对照工作负载），通过
`evolution_desktop` 工具写入 `$DSH_HOME/storages/evolution/desktop-tasks/`；Desktop 侧的宿主只使用官方
`agents` / `sessions` / `tools` 服务，按真实 `evolution_propose → evolution_trial →（真实工具样本）→
evolution_measure → evolution_promote → evolution_canary_observe` 顺序执行。**Evolution kernel、八项晋升门禁、Canary、
Stable、Rollback 仍然只存在于 Desktop 进程**；ACP 侧没有 orchestrator，也没有 `evolution_trial` /
`evolution_promote` 工具。

- **真实工作负载收益。** `verification.workload` 在 Trial 前执行既有工具路径，在 Trial 内交替执行既有路径与候选路径；
  两侧共用输入和验收条件。measure 从真实调用派生正确性、成功率、失败率、耗时与返回字节，不采信自报收益。
  至少五轮、多个用例、稳定 control 与已知宿主身份才有足够证据；无收益、退化或证据不足在请求批准前停止。
  `samples` 单独只算能力自测。Desktop 工具任务在晋升前把验证声明绑定为内核 Canary 义务：工具形态的 workload
  绑定完整候选样本与工作负载步骤，宿主会按原 repetitions 轮、每轮按声明步骤顺序及原工具、参数与期望值重放；
  未声明 workload 的工具计划也绑定其有序 samples 与观察次数；健康观测不能替代它们，缺少或有篡改时保守停止。
  隔离实验结果不能声明为生产收益。
  契约、成本预算与证据边界见 [Desktop 工作流对照证据](docs/desktop-workflow-benefit.md)。
- **Desktop 未运行时自动启动官方应用。** 客户端读取 Desktop host 原子写入的 `host.json`（pid/instanceId/
  协议版本），未就绪时按官方 macOS 应用路径启动正式 DeepSeek Harness；Electron 单实例锁保证不会出现第二个
  Desktop。已运行的旧版本 Desktop 没有本插件时，工具返回可操作的错误并要求重启 Desktop，不伪造成功。
- **所有确认都绑定本次候选。** 无 `confirmation` 的 promote 停在 `awaiting-owner-confirmation`；
  ACP 必须先在对话中向用户展示 experimentId、候选源码摘要与门禁结果，取得真实明确确认后才调用
  `evolution_desktop` 的 `confirm`，把用户原话与 `experimentId + sourceSha256` 一起写成授权文件。
  `confirm` 只在当前 state 对应的 Desktop host 仍存活、ready 记录的身份与 pid 一致且仍持有该任务 claim 时
  才写入；宿主已退出、claim 已释放或这些记录不可读/不匹配时返回 `E_DESKTOP_HOST_NOT_WAITING`，不写也不删
  任何 approval 文件。Desktop 只在该身份与内存中待确认候选完全一致时继续晋升；不匹配或超时就回滚并保留现场，
  绝不自动批准，绝不复用旧确认。
- **失败与恢复。** 没有可重放 Canary 义务的非终态任务在 Desktop 重启后标记 `interrupted`，不会自动重跑；
  带功能检查、工具 samples 或 workload 义务的 Canary 保留 `canary-observing` / `promoting` 并在下次启动重放同一义务，义务缺失、损坏或无法验证绑定（含持久 inbox 请求缺失或畸形）时也保持可重放并给出阻塞警告，不再终结为 `interrupted` / `E_DESKTOP_HOST_LOST`，工具管线明确无结果或超时
  只记录为暂不可验证，不计数、不提交观测、不触发回滚学习；并发任务在 Desktop 内串行，claim 锁带同机 pid 证明，
  stale claim 回收在按任务 guard 下持锁重读并只删除仍 stale 的条目，per-claim token 使释放只删除自己的 claim；
  客户端校验既有 inbox 请求，JSON 合法但畸形的请求按冲突处理并保留原字节不变；宿主遵守 `config.dataRoot`，任务通道路径仍从 `dshHome` 派生；
  Trial 之后的失败路径尝试 `evolution_revert` 并如实记录回滚结果。
- **消费不变。** stable canary 提交后仍由 Desktop 写出共享发布索引；新的 ACP 进程启动时由既有的
  `promoted-consumer` 通过官方 Include 自动挂载，不需要人工切换到 Desktop。
- **边界。** 只支持同一机器、同一 OS 用户、同一 `DSH_HOME`；任务通道是同一用户可写的传输层，不是安全
  边界或审批替代品。没有跨机器控制、没有新的网络服务、没有 Electron 私有凭据或 `app.asar` 修改。
  设计、文件布局与状态机见 [ACP → Desktop 控制链路](docs/design/acp-desktop-control.md)。
  隔离真实宿主验收（官方 Desktop 应用 + 真实 Evolution kernel + 真实 ACP，包含
  awaiting-owner-confirmation 不自动批准、stable、fresh ACP 消费与重启保持）记录在
  [acp-desktop-control-20261112.md](docs/evidence/acp-desktop-control-20261112.md)。

### 用户主动要求自我进化时的统一检查

Desktop 或 ACP 的自我进化模式里，用户直接用自然语言说“自我进化”时，助手第一步不是写新插件，而是做一次只读统一检查：
Desktop 的 `evolution_plan` 同时返回 `stablePlugins`（已发布 stable 插件对当前宿主的兼容性）与 `selfEvolution`
（有排序的 `nextActions`，以及只读 `productionSignals`：usage 投影状态、consumer 状态、待重验证数与共享库结论索引建议；最多列出 3 个 `experience-candidate`，阻塞性 stable 动作仍优先）；ACP 用既有 `evolution_desktop` 的只读 `audit` 动作调用同一份分类逻辑。检查同时覆盖两类
已有事实：旧 stable 记录的可用性，以及共享经验里证据排序后的候选。

1. `revalidate`：记录因兼容身份变化（DSH 精确版本，或 Cordis / Include 的 `major.minor`）停在 `pending-revalidation`。`scripts/acceptance/run-revalidation.mjs`
   （位于仓库检出，不在安装 tarball 内；安装包用户需要从仓库检出运行取证）在数据根副本上用当前宿主启动真实 ACP / Web 入口重新验证并产出证据；先不带 `--apply`、用 `--out` 取证，
   把证据与撤销快照、索引摘要一起人工审阅，再用 `dsh-evolution-shared revalidate --evidence <json>`
   只采纳已审阅证据（采纳前需重查快照与摘要、并确认人工禁写窗口）；不修改、不重新生成、不重新晋升插件源码。
   `--apply` 是既有的一步“验证并立即采纳”
   路径，不用于本流程采纳，细则见 `docs/revalidation.md`。
2. `repair-stable`：记录在当前宿主上被证明不兼容或 apply 失败。读取历史经验定位根因，生成最小修复候选，
   沿用既有 `propose → probe(baseline) → trial → probe(candidate) → measure → promote/revert` 流程；
   源码变更仍需所有者显式确认。
3. `restart-consumer`：只是 consumer 启动状态过期；重启入口即可重新校验，不需要源码改动。
4. `operator-action`：索引、源码摘要或撤销表损坏；按报告恢复现场，不猜测。
5. `review-retirement`：插件已安装、但只读用量投影里没有工作流调用、也没有工作流收益证据，且能力被明确标注为
   `self-contained`（输入完全由调用方提供）。建议只包含证据、可逆的停用命令与 `requiresOwnerAuthorization: true`；
   检查不会自行停用或删除任何记录。
6. `experience-candidate`：没有更优先的 stable 插件问题时，才从有证据的历史候选继续，并沿用
   proven-ineffective 拒绝规则。
7. 以上都不存在时返回 `no-action` 并明确结束，不强行生成新插件。

用量证据来自一次显式、离线的只读扫描，运行时不会扫描会话日志：

```sh
node docs/audit/replay/capability-usage.mjs --assessments assessments.json --write
```

扫描只统计工具名与次数（不输出正文、参数或结果），把结果投影写入
`<DSH_HOME>/storages/evolution/shared-plugins/usage.json`；`evolution_plan` 与 ACP 的 `audit` 只在显式调用时读取
这一份小文件。原生 `tool/call` 与官方 PTC（`run_code`）的嵌套分派都计入：一次 `tool/ptc-dispatch` 与它的
`tool/ptc-dispatch-start` 合并为一次、不重复计数；不在 native 生命周期调用内、且父调用是同一会话中恰好一个
尚未返回的 `run_code` 时算工作流流量；PTC 内调用的生命周期 start 不能可靠界定窗口（结果日志异步追加），
其间的 PTC 发布调用与无法连到模型选择的调用、以及会话结束时只有 start 没有最终分派都算不可归因；同一窗口内的
native 发布调用仍按真实工作流计数（native 调用不可能嵌套在 PTC 程序里）。扫描覆盖当前代的两种编码
（`session.v4.jsonl.zstd` 与明文 `session.v4.jsonl`，官方最小 SDK 包使用 `compression: none`）；同一会话目录
同时存在两份当前编码时记为编码二义性并令投影不完整，而不是重复计数；其它 canonical
会话形状记为未扫描并令投影不完整，而不是计入一个实测的 0。只有“同一会话里晋升生命周期调用尚未返回时”发生的
调用才算验证流量；调用无法归因（日志截断、同名工具属于多条记录）或投影不完整、超过 30 天时，零调用按未知处理，
不能触发停用建议。投影带扫描覆盖标记；没有 coverage 标记的投影与升级前生成、缺少 PTC/明文会话覆盖的旧投影同判为 legacy coverage，零调用同样按未知处理，
显式重新运行扫描后才恢复“实测零”的含义。未传 `--assessments` 且用 `--write` 重扫时，只有记录的源摘要 `sourceSha256` 与既有投影一致时才会沿用已记录的非 `unknown` 评估，并写入加法标记 `assessmentCarried: true`；源变化或旧投影缺少源摘要会把既有评估重置为 `unknown` 并在 stderr 提示；新记录没有可沿用的旧评估，直接保持 `unknown`。显式 `--assessments` 提供的合法值始终覆盖/更新且不标 carried。

检查完全只读：不写发布索引、不启动 Trial、不创建任务；Desktop 仍是唯一执行与晋升权威，ACP 只负责审计并把
新计划交给 Desktop。ACP 的 `audit` 不会在本机执行 revalidate，它返回需要操作者执行的证据步骤。设计见
[统一只读检查](docs/design/self-evolution-review.md)。

## 无需克隆仓库的真实工作负载评估

`0.8.0` 随 tarball 分发 `evaluation/` 目录与显式操作者 CLI `dsh-evolution-evaluate`（入口 `evaluation/cli.mjs`）。它不依赖仓库检出或仓库 fixtures；`evaluation/manifest.json` 记录 `toolVersion`、逐文件 sha256、场景摘要与文件数，每次 CLI 启动和 `pack:check` 都会校验，缺文件、改字节、额外未列文件或版本漂移直接非零失败。

**它不是宿主插件。** `evaluation/` 不进入 `cordis.patch.yml`、`lib/index.js` 注入、`exports` 或宿主的 12 个工具面，宿主运行时不会加载它；它只是安装在包目录里的操作者工具。`scripts/acceptance/` 的仓库验收 harness 仍属于仓库检出，不随包分发。

安装后可经 `bin`（若 profile 的 `node_modules/.bin` 在 PATH）或直接调用已安装 tarball 内的入口：

```sh
dsh-evolution-evaluate scenarios
node "$DSH_HOME/profiles/web/node_modules/dsh-evolution/evaluation/cli.mjs" scenarios
```

- `scenarios`：零模型列出随包的三个代表场景 `line`、`capped`、`repair-line`（`lossKind`、`taskMode`、场景摘要与资产摘要）。
- `prepare --scenario <line|capped|repair-line> --work <dir> [--task-id <id>] [--runs 3-5]`：零模型生成新的随机 sentinel fixtures 与 `task.json`、`plan.json`、`binding.json`；只写隔离 workspace，不复用旧 sentinel 或旧 artifact。`prepare` 生成后请保留该 workspace（fixtures、task、plan、binding），不要删除或移动，供后续 `run` 与 Desktop delegate 复用。
- `check --workspace <dir> [--home <isolated-home>] [--channel-home <dir>] [--out <file>]`：零模型静态校验 task / plan / candidate 绑定、场景摘要、路径与隔离 home / channel 规则。
- `run --workspace <dir> --home <临时隔离 home> (--channel-home <dsh-home> | --out <artifact.json>) [--replace]`：由用户显式发起一次真实配对评估，只执行 1 次 run-level pilot isolation preflight 与最小 2×runs（3–5）真实会话，保留有限重试与早停；成功时把 Desktop 可读 artifact 以 `0600` 原子写到 `<channelHome>/storages/evolution/desktop-tasks/task-evidence/<taskId>.json` 或隔离 home 内的 `--out`（`--channel-home` 与 `--out` 互斥）。默认拒绝覆盖已有 `complete` artifact，必须显式 `--replace`。`run` 以 `--workspace` 指向的 workspace 作为真实会话工作目录（cwd）读取 fixtures；`--home` 仍是临时隔离 DSH_HOME，与 workspace 分离，会话与存储不落到正式 `~/.dsh`。`run` 报告分项 `modelCalls`（含 preflight 实际重试与全部 session attempts）与 `usage`（preflight、全部 session attempts 含 voided 重试、total，token 取自模型桥真实账单；缺失 usage 时标 incomplete / `complete: false`，不伪造 0）。`run` 沿用现有本地模型桥与 Desktop / ACP CLI，可用 `--binary` / `--cli` 覆盖默认路径，无法定位或传输失败时非零退出且不写 `complete` artifact。
- `validate --workspace <dir> --artifact <path> [--binary <desktop-binary>]`：零模型复核，使用 Desktop 任务宿主共享的绑定校验（`lib/desktop-task-evidence.js`）与 kernel `validateTaskBenefit()`；宿主版本无法证明时 fail-closed，不写盘。

提供的三个场景只在每次 `prepare` 生成候选与任务实例；`line` 与 `capped` 为 `efficiency` 读数，`repair-line` 为 `repair` 并绑定控制工作负载。评估后的真实 Trial、measure、promote、canary 仍只由 Desktop kernel 执行，所有者仍需显式传 `confirmation: true`；八项无条件门禁、`workflowBenefit` / `taskBenefit` / `qualityControl` 条件门禁与 Desktop 唯一权威都不变。

**Desktop 交互顺序。** 必须先完成 artifact 写入（`--channel-home` 指向读取该证据的 profile home，或写在隔离 home 的 `--out`），再用同一 `taskId`、同一 `plan` 与同一候选源码按现有 Desktop / ACP 流程 delegate，并把请求 `cwd` 指向保留的 workspace，使 Desktop 的功能检查（functionalChecks / canary 重放）能读到 fixtures 的 `a.json` / `b.json` / `c.json`（`repair-line` 另有 `control.json`）；缺文件、错误、不完整、绑定不匹配或测得无收益的 artifact 会被 Desktop task host 与 kernel 拒绝，评估工具不会自动 delegate 或自动确认。`run` 自身不启动 Desktop，也不写入 profile 的 inbox 或审批文件；Desktop kernel 仍是唯一执行与晋升权威，所有者仍需显式传 `confirmation: true`。

**成本边界与不自动运行。** 不会自动运行：没有后台定时器、watcher、自动探测 Trial、自动 delegate / confirm 或自动模型循环；只有用户显式运行 CLI 的 `run` 或显式发起 Desktop 流程才会消耗模型调用。用户显式调用即执行，没有预算预确认、Token 硬上限或额外审批步骤，报告实际消耗。`scenarios` / `check` / `prepare` / `validate` 零模型调用并报告 `modelCalls: 0`；`run` 只做 1 次 preflight 加最小 2×runs 会话，不运行仓库验收 loop 的 discovery / negative / consumer 额外模型轮次，报告分项 `modelCalls`（含 preflight 实际重试与全部 session attempts）与 `usage` 汇总（preflight、所有 session attempts 含 voided 重试、total，来自模型桥真实账单；缺失 usage 时 incomplete，不伪造 0）。默认不缩短 prompt、不缓存模型回复；正式晋升仍需完整真实证据，前筛、复用或抽样不能冒充。

**隐私与权限。** `run` 的隔离 home 必须位于临时目录且拒绝正式 `~/.dsh`；只有最终 artifact 可写入明确指定的 profile channel 根（必须已存在、不得等于或位于隔离 home 内）。artifact 与报告只含绑定摘要、计数、用量与固定边界，不含 prompt、expect、answers、工具参数或聊天正文；不上传、不跨机、不引入新的外部模型提供者，继续使用现有本地模型桥，保持同机、同用户、同一 `DSH_HOME`。

**证据适用范围（`evidenceScope`）。** 晋升结论、decision、archive（存在时追加 `## Evidence scope` JSON 块）、sidecar、shared published record 与统一只读审查会显示由 kernel 派生的可选只读加法字段 `evidenceScope`，只覆盖已验证来源（task-coupled、workflow probe、工具级 probe）声明过的任务、模型、宿主、工具面与轮次等，只含摘要与计数，不含任务或工具原文。未验证、capability 或自报来源不生成 scope，判决保持 `insufficient-evidence`，审查显示 `unproven`；scope 不参与任何门禁或判决。其固定边界明确不声称整体生产收益，局部代表性结果不冒充整体收益；旧记录无字段时保持原字节。

**晋升后验证不消耗模型。** canary 与晋升后的真实使用验证只重放确定性的 functionalCheck、工具 samples 或 workload，不调用模型桥或发起模型请求；评估 CLI 也未被宿主运行时加载。

## 它解决什么问题

| 常见问题 | 对应机制 |
| --- | --- |
| 临时改动留下后无法确认如何撤销 | 先用官方 runner 激活 Trial；回滚时 dispose 并验证 Runtime 签名恢复到基线 |
| “看起来更好”被当成“确实有效” | 晋升要求 8 项证据全部成立；领域 evaluator 不能代替生产门禁 |
| 同一失败反复尝试 | 无模型地记录失败与结果；新 proposal 可读取已有结论 |
| 晋升后突然崩 | 晋升后进入 canary 观察，跨重启校验启动、健康与依赖；屏障报告指标回归即自动回滚 |
| 宿主 API 漂移而无从判断 | doctor 逐项探测真实运行状态，缺什么报什么，并给出 `blocked` / `degraded` 分级 |

## 它是什么 / 不是什么

它是一个通过 DSH profile 加载的独立插件，所有组件、服务、Fiber、Effect、事件监听、工具和 dispose 生命周期仍由 Cordis 管理。

它不是 DSH fork，不修改官方源码，不向宿主 `node_modules` 复制实现，也不创建第二套 registry、resolver 或生命周期管理器。晋升代码经合作式执行 gate 加载；这不是安全沙箱，生产晋升需要可信审批。默认模式是 `advisory`，晋升是 Host-only 且必须由所有者显式传入 `confirmation: true`，任何模式或自主观察者都不能绕过晋升门禁或自动批准生产晋升。

数据与共享经验只支持同一机器、同一 OS 用户、同一 `DSH_HOME` 的本地文件系统，目录和数据库要求私有权限；原始错误文本在进入领域存储或工具输出前经脱敏投影，不写入凭据、密钥或聊天记录。支持的 DSH 版本是下表中的十四个精确版本，范围外宿主由诊断报 `blocked`，不会用宽松范围绕过。

`dsh-evolution/guard` 只拒绝直接修改 Cordis trust root、或绕过 Cordis 生命周期的明确不可逆操作；普通 composition、promoted plugin、guard 与 orchestrator 本身的演进不受影响。

### 组件与启用条件

`cordis.patch.yml` 向 profile 的 loader 树插入下列条目。未运行安装器时，bundle 默认启用 `experience`、`orchestrator`、`promoted-consumer` 与 `guard`，禁用 `experience-history`、`desktop-task-host` 与 `desktop-task-client`。安装器 `scripts/setup-experience.mjs` 按 profile 重写托管启用 / 禁用块（并保持 `hmr` 关闭）；各 profile 的实际启用条件如下：

| 条目 | 职责 | 默认与启用条件 |
| --- | --- | --- |
| `dsh-evolution/experience` | 轻量采集入口：订阅官方 `agent/error` 与 `tools/result`，把有界失败与非报错退化元数据写入共享经验库，并提供 `evolutionExperience` 服务；不加载 orchestrator | 默认启用；安装器在所有 profile 保持启用 |
| `dsh-evolution/experience-history` | 在轻量入口上按需注册 `evolution_history` 工具 | bundle 默认禁用；安装器在 `acp` / `web` 启用，在 `desktop` 禁用（Desktop 使用完整 kernel 的历史工具） |
| `dsh-evolution`（`orchestrator` / 完整 kernel） | 注册 12 个 `evolution_*` 工具，负责 Trial、测量、晋升、canary、回滚、经验发现与统一只读检查 | bundle 默认启用；安装器只在 `desktop` 启用，在 `acp` / `web` 禁用 |
| `dsh-evolution/promoted-consumer` | 在 ACP / Web 读取发布索引，经官方 Include 挂载 Desktop 已提交 stable 且获显式批准的插件；只写本 profile 的消费状态，不运行 Evolution kernel | bundle 默认启用；安装器在 `acp` / `web` 启用，在 `desktop` 禁用 |
| `dsh-evolution/desktop-task-host` | Desktop 侧任务宿主：只使用官方 `agents` / `sessions` / `tools` 服务执行 ACP 提交的进化任务，独占任务 `state/` 与 `host.json` | bundle 默认禁用；安装器只在 `desktop` 启用 |
| `dsh-evolution/desktop-task-client` | ACP 侧 `evolution_desktop` 客户端（`audit` / `delegate` / `status` / `confirm`），只写任务请求与绑定 `experimentId + sourceSha256` 的确认，不注册 `evolution_*` 工具 | bundle 默认禁用；安装器只在 `acp` 启用 |
| `dsh-evolution/guard` | 只拒绝直接修改 Cordis trust root 或绕过 Cordis 生命周期的明确不可逆操作 | 默认启用；安装器在所有 profile 保持启用 |

Desktop、ACP、Web 的分工：Desktop 是唯一的晋升权威，Trial、measure、promotion、canary 与 rollback 只由 Desktop 的完整 kernel 执行；ACP 与 Web 提供轻量经验采集、按需历史检索，并按显式批准挂载已发布的 stable 插件。ACP 还可以通过任务通道把自然语言自我进化任务交给 Desktop 执行，但任务通道只是同一用户可写的传输层，不是授权边界或审批替代品；Web 不承担任务控制。

## 工作原理

十二个工具按系统提示词规定的生命周期顺序工作：

```text
evolution_plan ─────────────── 只读：审计旧 stable 插件 + 从共享经验与失败记忆发现候选，给出有序 nextActions；
                               没有可执行动作时返回 no-action
        ↓
evolution_runtime_inspect
        ↓
evolution_propose
        ↓
evolution_probe（baseline）── 在 proposed 状态用官方工具管线执行固定场景，记录真实基线样本
        ↓
evolution_trial
        ↓
evolution_probe（candidate）─ Trial 挂载后重跑同一场景，记录候选样本
        ↓
evolution_measure
        ↓
evolution_revert ───────────── 放弃：dispose 并校验恢复
        或
evolution_promote ──────────── 采纳：持久写入后进入 canary
        ↓
evolution_canary_observe ───── 报告屏障结果、推进 canary
        ↓
跨重启启动屏障 ────────────── 提交 stable 或回滚候选

evolution_history ──────────── 读取有界历史；传 query 时检索经验
evolution_maintain ─────────── 容量回收：dryRun 先看收益，确认后才删除
evolution_doctor ──────────── 无模型诊断
```

`evolution_measure` 在 baseline/candidate 成对存在时，用 probe 的真实执行样本自行派生
`beforeMetrics` / `afterMetrics` / `sampleCount` / `observationWindow` / `solvesProblem` /
`repeatable` / `regressionPassed`，并覆盖调用方填写的同名字段；只有内核派生的 probe 观测，或经
`validateTaskBenefit()` 校验并由内核在观测上标记 `taskBenefitVerified` 的 task-coupled artifact，
才能满足晋升门禁的收益、可测证据与回归项。调用方传入的 `metrics`、窗口、样本数、`repeatable`、
`regressionPassed` 与自由文本 `benefitEvidence` 只归档用于诊断，不单独构成门禁凭证；旧归档仍可读取，但升级前
的自报观测不会自动变成可晋升证据。taskBenefit 校验从逐轮数据派生确定性统计（efficiency 要求完整
逐轮归因并受逐轮回归约束；repair 的 baseline 部分正确是合法负测量，归为 `benefit=false` /
`insufficient-evidence`）；未验证、混合或证据不足的测量保持 `insufficient-evidence`，不写永久
`no-benefit` / `regression` 学习，也不成为后续同假设的永久阻断。8 项晋升门禁的数量、owner 确认、
canary 与回滚语义不变（`noOrphans` 的判定按下一句收紧）。**`orphanResources` 不会被派生，也不会被默认填成空数组：** 它是
“这次候选留下了什么孤儿资源”的声明，必须由调用方显式给出——无孤儿时传 `["none"]`（旧的
`[]` 仍然算干净）。**省略字段**时 `noOrphans` 无法判定，门禁按未证明失败；传入 `null` 时
`evolution_measure` 会把它归一成空数组，与 `0.2.23` 的旧调用方同语义（仍算干净），所以请
显式传 `["none"]`。已知不一致（待后续版本统一）：门禁层把 `null` 当未证明，而 measure
入口先把 `null` 归一为 `[]`，两者对 `null` 的结论相反。这条声明不占固定模型
上下文的余量（schema 里只留 `Required; ["none"] = none.`），门禁拒绝时会给出完整提示。实验结束（revert 证明恢复、门禁拒绝、canary 回滚或 stable）时，
结构化结论（问题、策略、根因、决策、实测 delta、DSH/Cordis/Evolution 适用版本）写回统一共享
经验；同 target + 同 strategy + 同适用条件已被证明无效时，`evolution_propose` 返回
`strategy-already-proven-ineffective`，换假设或换适用版本即可继续；阻断按同一假设的最新有效判决
（较新的 `adopted` 不被旧 `no-benefit` 压制），带作用域的 `adopted` 只覆盖声明的 loss kind，未带
作用域的 `adopted` 不会遮蔽仍合格且未解决的 loss kind。详见
`docs/design/experience-driven-evolution.md`。

`evolution_probe` 只执行官方工具定义中 `isConcurrencySafe(args) === true` 的步骤：该契约要求
不修改父级拥有的状态。write/edit/apply_patch、shell、未注册工具、保留的 `run_code`、
`evolution_*`，以及委派/后台执行入口（`subagent`、`workflow`、`job_*`、`schedule_*`、
`send_message` 等）、网络、session/transcript 与 UI/权限入口都会在任何执行之前被拒绝
（`E_EVOLUTION_PROBE_UNSAFE_STEP`）。原因是并发安全只是官方并行调度契约，不保证调用在返回前
完成（真实 `subagent` 立即返回 activation、后台继续执行）；baseline 与 candidate 共用同一套
检查。Trial 要新增的能力可以进入同一组配对样本：step 上声明 `absentInBaseline: true` 后，
baseline 把该 step 记为一次真实的「能力不存在」失败样本（不执行、不算安全证明），candidate
仍必须解析到同名工具并通过同一条 `isConcurrencySafe(args) === true` 检查；未声明的未知工具
照旧拒绝。于是「安装前 baseline / 挂载后 candidate」仍由原始样本比较，收益不是调用方自报的。

适用版本身份只从官方包清单读取：Evolution 用自身 `package.json`，DSH 精确匹配
`@deepseek-ai/dsh`（Desktop 的真实 host 是其 `dsh-desktop-host` entry 的同级包，前缀匹配不会
借版本），Cordis 取 host 同级或嵌套的官方包；Electron 打包布局用官方
`process.resourcesPath` 兜底。无法可靠识别时保持 `unknown`，不猜测、不降低匹配门槛。

Trial 的恢复基线在首次修改运行时之前同步捕获一次，后续 inspect、measure 和清理不会重建基线。Trial 期间仍存在的外部漂移会使恢复校验失败，并保留目标锁；漂移消失后重试才会判定恢复（基线仍只有那一条）。define / run 失败没有激活任何内容，会释放目标锁并丢弃实验记录（与失败学习写入是否成功无关）。清理无法证实运行时已恢复时（`revert-failed` / `trial-cleanup-failed`）记录与目标锁都保留，但该记录仍可再次调用 `evolution_revert`：重试跑的是同一套官方 disposer 与同一条基线的比较，只有同一份证据通过才释放 claim。官方 disposer 不是幂等的，所以重试看到的是 `stop` 的 `not-running` / `plugin-missing` 与 `undefine` 的 `plugin-missing`——这三个 reason 本身就是证明，其他 reason 与抛出的 receipt 仍然不算（口径见 `COMPATIBILITY.md`）。

晋升的 8 项门禁缺一不可：

1. 真实收益（`realBenefit`）
2. 可测量证据（`measuredEvidence`）
3. 可重复（`repeatable`）
4. 回归测试通过（`regressionTest`）
5. 可回滚（`reversible`）
6. 清理证据（`cleanupEvidence`）
7. 无孤儿资源（`noOrphans`）
8. Runtime 已恢复（`runtimeRecovered`）

领域 evaluator 只提供 advisory 判断（已识别 task-coupled 指标与 `testResult`），并在识别到 regression 时否决；`promotionGates` 才是生产晋升权威。

晋升先一次性捕获三份计划文件与回滚基线，把备份持久写入，再以 `prepared` / `committing` 落 journal，然后原子写入并做 Include 校验。证据 sidecar 的持久写入属于同一事务：写入失败会回滚已落盘的 prepared journal 并恢复本次尝试之前的 sidecar 状态；`promote()` 在失败后仍残留 promotion journal 或 state 目录时保留归档面并以 `.failure.json` 记录失败证据。成功后持久 Plugin 行与 archive 指针供下一 session 加载。canary 必须由调用方在确定性屏障上报告结果；指标回归由调用方报告，插件不会自行比较指标数值。canary 观测记录 `verificationKind` / `healthOnly` 与 `metricRegressionSource`（`host-assertion` 或 `none`），供审查与档案区分健康观察与功能/工作负载/样本复验。达到观察条件后提交 stable；启动健康或依赖不成立、或屏障报告指标回归时会自动回滚，而且只回滚新候选。已 stable 并清理 journal 的晋升不能从 evidence sidecar 或 archive 重新打开为 canary。

晋升生成的 Host-only 模块会给 Trial 中的 `harness.defineTool` / `harness.registerTool` 提供真实等价物：生成源码导入本机安装的官方 runner sandbox helper（与 Trial 使用同一实现：参数规范化、带标记的 defineTool 与 guard 后的注册），所以工具型候选在晋升后与 Trial 中行为一致，也能在 ACP / Web 的 consumer 入口加载执行。其它 runner-only helper（如 `harness.handle`）与裸 `harness` 引用仍被拒绝；这仍是合作式 `Function(hostCode)()` gate，不是安全沙箱。

启动时先恢复中断的晋升事务，再让 Include 加载子项。启动 canary 屏障检查插件健康与依赖，并固定报告 `metricRegression: false`；canary 完成要求启动验证和所需观察屏障都满足。跨 session 推进要求存在活动 canary journal，所有者从持久状态读取；调用者自己的 Agent id 不是 fallback。同一进程内的并发 canary 观察会与 revert / promote 共用操作 claim 串行化，重复并发请求会被拒绝；该 claim 是进程内 Map，不是跨进程锁（跨进程的晋升提交由 `promotion.lock` 保护）。

## 默认安全姿态

- **所有者确认是生产晋升的显式批准条件。** 除 `confirmation: true` 外，`evolution_promote` 只返回等待确认，不写生产状态；自主观察者也只会停在 `candidate-awaiting-confirmation`。
- **自主 Trial 有硬约束。** 只有存在匹配的 `autonomousStrategies` 条目、同一失败模式达到 `patternThreshold`、且风险为 `low` 并配置为 `autonomousPolicy.low === "experiment"` 时，观察者才会启动隔离 Trial。`medium` 等待确认，`high` 阻止；修改策略不能放宽这两级，自定义风险字符串也不会启动实验。
- **抑制以「假设」为单位，不以失败模式为单位。** 自主 Trial 的抑制键是 `patternKey` 加策略声明指纹（`target` / `targets` / `idPrefix` / `risk` / `impactScope` / `successMetrics` 与 composition 的 `name` / `purpose` / Host、Client 代码摘要）；宿主回调（`measure` / `observation`）不参与身份，因为它们无法跨进程复现。同一声明在重启后仍被已记录的失败拦住，改动声明是新假设、会被真正尝试一次。解除抑制的方式只有这一条：改声明。
- **已经测出证据的候选不会被重复实验。** 观察者在 `measured` 且门禁通过后返回 `candidate-awaiting-confirmation` 并把实验留在原地；同一假设再次被观测到时返回同一个 `experimentId`（`reason: already-measured-awaiting-owner`），不会启动第二个 Trial，也不会再去争抢它自己已持有的 target claim。只有 revert / promote / 门禁否决把记录移出 `measured` 后，新的一次尝试才合法。
- **环境失败不写持久判定，也不会因为一次冲突就停掉一个假设。** target claim 冲突、claim 不可读（权限错误或半写入残件）、操作忙、权限或资源错误，以及实验尚未建立之前发生的失败，都不写入失败记忆，也不进入 session 终局抑制：它们只把该假设推迟 `transientRetryCooldownMs`（默认 30000 ms），响应为 `phase: experiment-deferred`，冷却期内 `reason: transient-retry-cooldown` 并带 `retryAfterMs`，冷却过后的一次观测会重新尝试同一个假设。因此占用运行时的候选被所有者 revert、权限恢复或宿主操作结束后，本 session 内就能继续执行该策略、隔离 Trial 与后续测量，而不是只能等重启；一次并发冲突也就不会否掉一个可能有效的策略。重试由观测触发、按冷却间隔上界，不在两次观测之间自行重试，并与第一次尝试走完全相同的门禁（清理重试、待确认候选、`E_EVOLUTION_RUNTIME_BUSY` 检查与 target claim），所以不会产生第二个 Trial、重复记录或绕过资源互斥。已记录的策略失败仍按上一条终局抑制。
- **未证实的清理会被后续观测重试。** 每次符合条件的观测在做出任何决定之前，先用同一个 `revert` 重试上一轮未能证实的自主清理（同一份已捕获基线、同一套官方 disposer、只有证明通过才释放 claim），因此暂时性 disposer 故障消失后运行时能被重新释放，而不是等到重启；重试由观测触发并按 `cleanupRecoveryCooldownMs` 间隔，不会重跑已经抑制的策略，也不会为同一假设启动第二个 Trial。持续失败、运行时漂移或所有权不匹配时保持 claim、基线与记录，响应里的 `cleanupRecovery`（`unproven` / `cooling-down`）会指出剩余手段是显式的 `evolution_revert`。
- **跨 session 的边界。** 官方领域存储保留版本化故障身份和发生样本，重开后从最近 200 个观测恢复精确匹配的累计；没有该身份的旧记录不参与推测。**同 session 内的累计不受其它模式的观测挤出：** 模式证据窗口是「存储仍保留的该身份行」与「本 session 已计入的该身份行」的并集（按 `observationId` 去重，每个模式仍只保留窗口内最近 `patternThreshold` 行），因为一次忙 session 里每个失败的工具调用和每个 provider 错误都是独立一行，把它们当作该模式窗口的替代会让缓慢复发的故障被无关观测挤掉、永远到不了 `patternThreshold`。跨重启时仍以存储保留的最近 200 个观测为界：已经掉出这个尾部的发生不会被重建，该模式从仍保留的那些重新累计。故障身份是**故障形状**，不是承载它的字节。`agent/error` 的模式身份只对带标签的耗时 `after N ms` 归一化：同一故障在耗时变化及宿主重启后仍累计到同一个模式并触发既定决策，而状态码、计数与嵌入标识符等其它数字仍然参与身份，不同根因（包括脱敏后摘要完全相同的那些）不会合并。`tools/result` 的模式身份是宿主自己发布的失败文本的形状（`toolFailurePatternDigest`）：文件系统路径、数字、带标签的耗时（含官方的 `after 120000ms` 写法）是**值**并被替换，其余文本是结构并原样参与身份，因此先脱敏再有界地投影；带引号的路径作为一个**被定界**的值一直取到收尾引号，所以名字里带空格或方括号的目录（`'/repo/build cache/a.json'`、`'/repo/[cache]/b.json'`）仍是同一个值，而未被定界的路径在第一个空格处结束——一段无引号的 `/a b/c` 与「一个路径加两个词」无法区分，在那里猜测会把本该分开的故障合并；超过脱敏上界（64 KiB）的失败文本不做投影（它会被整体替换成一个占位符，投影后所有超长故障形状相同），此时沿用整份结果字节的精确身份，宁可不累计也不会把不同根因合并；渲染出的 `content`、`meta` 与 `additionalContexts` 不参与身份，整份结果字节仍以 `errorDigest` 作为精确证据保留。于是「同一个缺失目录让同一个工具反复失败、每次只说另一个文件名」累计到同一个模式并触发既定决策，而 `ENOENT` 与 `EACCES`、或同一个工具对两个不同参数的模式校验拒绝，仍然各自是独立的模式，不会因为共享工具名与错误码而被合并。兼容边界：`agent/error` 里不含该耗时的旧身份与改动前逐字相同；`tools/result` 的旧记录携带「整份结果字节」的旧身份，无法从新身份重建，因此不参与计数（该模式从 1 重新累计），也不做猜测性合并——旧失败记忆仍按可重建的旧身份做一次只读精确匹配。同一假设在 Trial 前持久占位；占位若由本进程继承（上一个进程在 Trial 之前结束，占位描述的那个 Trial 已随进程消失），新的观测会释放该占位并为该假设重新建立一次隔离 Trial，而不是永久拒绝它——它既不重建旧 Trial，也绝不把旧候选当作可晋升证据。本进程自己取得的占位仍然生效，第二次决策仍返回 `prior-decision-requires-owner`；由本进程内仍回答该身份的记录（`measured` 待确认、宿主尚未批准的 Trial、未证实的清理）保护的占位一律不释放。`measured` 的 Cordis Trial 是本进程的运行时事实，不能在另一进程里晋升。占位与当前抑制表同样保留最近 200 项；同进程已证实的 revert 或已干净丢弃的环境冲突会释放占位，已记录的策略失败仍由失败记忆拦住。并发观测同一假设时只有一个进程内 claim，其余返回 `observing`。
- `mode`（默认 `advisory`；可用 `manual` / `advisory` / `autonomous`）和 `unattended`（默认 `false`）会记录在策略报告中，但**不是自主观察者的前置开关**。
- 任何模式都不能绕过晋升门禁或所有者确认；Trial 不直接改写生产 composition。

## 无模型的经验积累与按需检索

失败和观测由事件进入失败记忆与 canonical knowledge，不需要模型或轮询。`agent/error` 与 `tools/result` 事件可关联到 target；事件桥以带 MAC 的签名 JSONL 保存事实，诊断可识别同 id 冲突 MAC、重复事件和截断尾行。

原始错误文本不会写入领域存储或工具输出。失败记录、实验档案、事件桥与运行时报告使用 `errorCode`、`errorCategory`、`errorDigest`（`sha256:` 加 16 位十六进制）和脱敏短摘要 `errorSummary`（最多 240 字符，并记录原始长度）。

经验检索/发现只由显式动作触发：`evolution_plan`（有界发现候选）、`evolution_propose`（附带 recall）与带 `query` 的 `evolution_history`；自主观察者提交 proposal 时走同一入口。inspect、measurement、canary、定时器、轮询和后台模型回合都不会单独触发检索。检索与发现只读：结果由已知字段重建为副本并夹在上限内，不修改来源记录；读取失败会在 `unavailable` 中显式报告，不伪装成没有历史。发现候选附带结构化 `acceptance` / `structuredAcceptance`（按 loss kind 给出验收指标）与 `evidenceStrength`（`count-only` / `structured` / `verified`）；只有带实测 delta 的同适用条件 `adopted` 结论会获得有界的小幅评分加成。

失败后的连续干净成功在达到恢复阈值前，以中性 `tool outcome` 事实持久化（不进入失败分母，也不表示已恢复）；重启后继续累计同一失败事件的恢复进度，达到阈值并满足原恢复规则时才写入 `tool recovery`。

结果包含三类事实：

| 组 | 内容 |
| --- | --- |
| `resolved` | 已解决的问题与既有结论 |
| `failures` | 已失败的做法 |
| `candidates` | 已测量成功且带策略的候选 |
| 附加信息 | `duplicate` 报告同 target 的精确历史重放；`advice` 只复述记录事实 |

只有归一化描述和完整结果 / 测量集合相同的记录才合并；任何结果或计数不同仍是不同事实。精确 `knowledgeKey` 重放优先于普通文本匹配，且不受文本扫描窗口限制，但仍计入每来源条数上限。`duplicate.occurrences` 取同 key 快照的最高记录次数，不累加；`firstSeen` 取最早时间，`lastSeen` / `state` / `outcome` 取最新快照。来源内重复计入 `sources[].duplicates`，总重复数计入 `counts.duplicates`；`counts.matched` 是去重后进入最终阶段的候选数。排序按匹配覆盖度、成功率、实测 fitness 与证据量级加权评分（最高 0.95），评分是单条记录与匹配覆盖度的纯函数，不读时钟或其它记录；每来源保留与最终排序使用同一比较器，因此结果不受来源顺序影响。同分时按 `lastSeen` 降序，再按与 locale 无关的完整排序键排序。`truncated` 表示返回组未覆盖全部不同候选，或来源在最终合并前丢弃过候选（`sources[].dropped`）。

上限集中由 `lib/experience-recall.js` 管理；调用方只能收紧，不能放宽。

| 上限 | 值 |
| --- | ---: |
| 每组返回条数 | 3 |
| 每个来源贡献条数 | 12 |
| 单个内容字段长度 | 160 字符 |
| 证据引用数 | 2 |
| 普通文本匹配扫描范围 | 最近 2000 条 |
| 建议条数 / token 数 / 引用长度 | 3 / 48 / 96 |

来源标识 `source` 和字符串 `key` 按原值带过，其长度由来源决定；其他投影字段会被重建和限制。来源错误的摘要最多 64 字符，另以 `sourceErrors` 报告分类与指纹。

## 无模型诊断

`evolution_doctor` 会话工具与 `dsh-evolution-doctor` / `doctor.mjs` CLI 使用同一套检查和分级，不依赖模型推理、不联网、不上传 Evolution 数据。CLI 没有实时 Cordis context，`runtime.capabilities`、`runtime.registration` 和 `runtime.internal-api` 会标为 `not-evaluated`；具体接口探针须在会话内检查。

冷历史 JSONL 的行摘要检查（活动归档与 rotation 文件的行数、不可解析行、未终止尾行）按 1 MiB 有界块字节扫描并逐行解析，不再把整份文件解码成一个字符串，因此这项检查的瞬时内存不再随文件大小整份增长；`state.archives` 的完整性校验仍会读取并校验归档与封存段的字节，其成本仍随被校验字节增长。超过 V8 单个字符串上限的文件仍走原有整份读取路径，读取失败按既有规则报告 `unreadable`。改动前后的峰值实测与收益边界见 `docs/performance/diagnostics-archive-streaming-20261109.md`。

| 覆盖组 | 检查内容 |
| --- | --- |
| 宿主 | CLI、版本与模块、安装、官方 composition、跨 profile 安装版本落差（main 未发布：`degraded`，给出逐 profile 重装命令，`recoverable: false`） |
| 运行时 | 能力、12 个工具的注册、Cordis / Include 接口探针 |
| 数据与状态 | 数据根、key、target claim、memory、档案、事件桥 MAC、domain 聚合 / staging / 锁、旧 Dockyard 状态 |
| 迁移与晋升 | migration manifest；journal、composition、pointer、usage 投影覆盖（main 未发布：无数据根为 `not-evaluated`；投影不可用时相关零值无法确认为实测 0，已记录的正数仍有效） |
| 插件与能力 | 插件目录、包、patch、支持矩阵、legacy adapter、已知限制 |

分级含义：

| level | 含义 |
| --- | --- |
| `ok` | 已验证健康 |
| `degraded` | 仍可用，但有已命名的有界限制或可安全恢复状态 |
| `blocked` | 关键保证无法满足；不要继续破坏性流程 |
| `not-evaluated` | 当前模式无法观测；会列入 coverage，不会静默跳过 |

表格是覆盖组概览；以报告 `coverage` 和每项检查的 `id` 为准。

CLI 退出码：`0` 健康、`1` 存在降级项、`2` 存在阻塞项、`3` 参数解析或诊断执行本身出错。报告写入 stdout；本地绝对路径只出现在本地报告中。

## 快速开始

从 GitHub Release 下载 tarball 和校验文件：

```sh
RELEASE_URL=https://github.com/ryukeilee/dsh-evolution/releases/download/v0.8.0
curl -fL "$RELEASE_URL/dsh-evolution-0.8.0.tgz" -o dsh-evolution-0.8.0.tgz
curl -fL "$RELEASE_URL/SHA256SUMS" -o SHA256SUMS
sha256sum --check SHA256SUMS
```

macOS 可用 `shasum -a 256 -c SHA256SUMS` 校验。也可用 GitHub CLI 下载同一 Release 的 tarball、`SHA256SUMS` 与 `manifest.json`。校验通过后，用官方 CLI 安装：

```sh
DSH_HOME=/isolated/home dsh plugin --profile web add ./dsh-evolution-0.8.0.tgz
DSH_HOME=/isolated/home dsh web --no-open
```

> 上面的 `v0.8.0` Release tarball 声明支持全部十四个宿主（`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2`、`0.2.2-rc.1` 至 `0.2.2-rc.5`、`0.3.0-rc.1` 至 `0.3.0-rc.4`、`0.4.0-rc.1` 与 `0.4.0-rc.2`）；逐宿主验收记录以 `docs/evidence/dsh-*.json` 为准。`0.2.2-rc.1` 至 `0.2.2-rc.5` 与 `0.3.0-rc.1` 至 `0.4.0-rc.2` 按既有部署形态关闭宿主 HMR（见下节）；`0.2.0-rc.2`、`0.2.1-alpha.1`、`0.2.1-rc.2` 保持 HMR-enabled，`0.2.1-rc.2` 的探针会先等待宿主 HMR 就绪。

安装后 bundle 会登记在官方 profile 的 `dsh.profile.bundles`，随 profile 加载，无需每个 session 手工挂载 preset。下面用 `$DSH_HOME/profiles/web` 指代 `web` profile 的安装目录。首次诊断：

```sh
node "$DSH_HOME/profiles/web/node_modules/dsh-evolution/scripts/doctor.mjs" --home "$DSH_HOME" --profile web
```

### 在 DSH `0.2.2-rc.1` 至 `0.2.2-rc.5` 上关闭宿主 HMR

`0.2.2-rc.1` 至 `0.2.2-rc.5` 的 `PluginManager` 在**宿主启动窗口内**做 profile 变更时存在一个属于上游的事务缺口：
`configure()` 在 `hmr` 服务尚未可用时直接执行操作（不进入 `runExclusive`），而同一个操作后面的
`reload()` 会重新读取 `hmr`，看到刚变为可用就调用 `reconcileProfile()`；该实例的
`executing.getStore()` 不是 `true`，于是官方保护正确拒绝，结果是
`changed: true` / `application: failed` / `HMR profile reconciliation must run inside runExclusive`。
这与本 bundle 无关：只用官方 bundle、不装 Evolution 也能复现（见 `COMPATIBILITY.md`）。

官方为这种情况准备了明确的配置：**关闭 `hmr` 行，profile 变更按重启生效**。这不是绕过官方保护，
也不改宿主源码；五个宿主的 `dsh-hmr` `lib/index.js` 逐字节相同，`dsh-plugin-manager` 在 rc.2 至 rc.5 逐字节相同（rc.1 是另一版本，但同一序列仍在），受控复现也相同；`PluginManager.configure()` 直接执行操作、`reload()` 只重组已保存的 profile，
并报告 `application: "restart-required"` / `restartReason: "no-hmr"`。在 `$DSH_HOME/profiles/web/cordis.patch.yml`
（你的 profile patch 层）里追加：

```yaml
- id: hmr
  disabled: true
```

然后重启宿主。此后 `dsh plugin add/remove`、`setPluginEnabled()`、`setBundleEnabled()` 都只保存选择，
下一次启动才生效；Evolution 自己的晋升（官方 Include adapter + `refresh()`）不受影响，仍然实时生效，
因为它是独立的 Include，不走宿主 HMR 队列。`scripts/acceptance/run-host-acceptance.mjs --no-hmr`
用同一个 overlay 形式在每个引导进程里关闭该行，并断言启用 / 禁用确实报告 `restart-required` 且在重启后生效。

实测（隔离 0.2.2-rc.1 runtime，Evolution 已安装，9 轮交替 A/B 冷启动中位数，见
`docs/performance/host-startup-0.2.2.md`；该数字来自 rc.1，rc.2 至 rc.5 只复用同一部署形态）：关掉 HMR 后冷启动 **−87.9 ms / −5.8%**、CPU **−128.0 ms / −6.6%**、
RSS **−6.8 MiB / −2.0%**；不装 Evolution 时该收益为 −122.8 ms / −8.4%。这是本 bundle 在 0.2.2-rc.1 / 0.2.2-rc.2 / 0.2.2-rc.3 / 0.2.2-rc.4 / 0.2.2-rc.5
上的推荐部署形态，也是验收覆盖的唯一形态。

`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.4.0-rc.1` 与 `0.4.0-rc.2` 也按同一形态验收，但这**不**是给它们记一条上游缺陷：本次没有对这些版本的启动窗口做受控复现，`--no-hmr` 在这里只是沿用操作者实际使用的部署形态（宿主重启后应用 profile 变更），并让本 bundle 的引导与既有 rc 宿主的验收完全可比。`0.3.0-rc.1` 的实际差异在接口而非生命周期：Include 1.2.0 删除了 `entryListSchema`，`dsh-tools` 删除 `schemas()` 改为 `getAll()`（见 `COMPATIBILITY.md` 的接口矩阵）；`0.3.0-rc.2` 沿用同一接口面；`0.3.0-rc.3` 的差异是 Chat 工具可见性、可选工作目录上下文与纯版本号升级的依赖（见 `COMPATIBILITY.md`）；`0.3.0-rc.4` 的差异是内置 `bash` 执行允许省略 `description`（schema 仍要求）与客户端 terminal-card 展示，模块代际与 rc.3 相同；`0.4.0-rc.1` 的差异是 Cordis 4.3 / Include 1.3、移除旧 workflow 工具/服务与自定义预设/工具注册契约；`0.4.0-rc.2` 与 `0.4.0-rc.1` 依赖集合与模块代际相同，唯一已核对的行为差异是新建文本文件的 POSIX 权限为 `0644`（见 `COMPATIBILITY.md`）。

最短会话闭环：

```text
evolution_plan（旧 stable 插件审计 + 经验候选；无动作则结束）→ evolution_runtime_inspect → evolution_propose
→ evolution_probe(baseline) → evolution_trial → evolution_probe(candidate)
→ evolution_measure → evolution_revert（放弃）
                    或 → evolution_promote → evolution_canary_observe（采纳）
```

## 配置

配置通过 profile patch 传入，均可选。默认值与约束如下：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `dataRoot` | `$DSH_HOME/storages/evolution` | Evolution 数据根 |
| `mode` | `"advisory"` | `manual` / `advisory` / `autonomous`；旧写法 `autonomous: true` 等价于 `autonomous`；只记录在策略报告 |
| `unattended` | `false` | 记录在策略报告，不是自主观察者的前置开关 |
| `autonomousPolicy` | `{ low: "experiment", medium: "confirm", high: "deny" }` | `medium` / `high` 为硬约束，不能经配置放宽 |
| `experienceRecall` | `true` | 仅 `false` 会整体关闭按需检索 |
| `domainSeed` | `false` | 显式授权载入已迁移的 `dockyard/state.json` 种子 |
| `canaryWindow` | `2` | canary 需要的屏障数 |
| `patternThreshold` | `3` | 相同失败模式成为候选的观测次数，下限 2 |
| `cleanupRecoveryCooldownMs` | `30000` | 同一份未证实的自主清理两次重试之间的最小间隔；`0` 表示不间隔，仅供测试 |
| `transientRetryCooldownMs` | `30000` | 环境类失败推迟同一假设两次尝试之间的最小间隔；`0` 表示不间隔，仅供测试 |
| `promotionLockTtlMs` | 15 分钟 | 晋升跨进程锁 TTL，下限 1000ms |
| `autonomousStrategies` | 未配置 | 显式策略表；提供失败模式对应的 `target` / `composition` / `measure` / `risk`；`measure` 返回的 observation 必须显式声明 `orphanResources`（无孤儿时传 `["none"]`；`[]` 仍算干净，`null` 会被归一成 `[]`）：省略该字段时 `noOrphans` 无法判定，该次尝试以 `declaration-missing` 结束 —— 本 session 不再重试同一身份（直到声明变化），且不写失败记忆、不记成策略失败 |
| `memoryMaxEntries` / `memoryMaxText` / `memoryMaxItems` | `200` / `1200` / `8` | 有界失败记忆容量 |

## 使用

### CLI 诊断

```sh
# Web 只读诊断
node "$DSH_HOME/profiles/web/node_modules/dsh-evolution/scripts/doctor.mjs" --home "$DSH_HOME" --profile web

# 只应用报告标记为可恢复且幂等的修复，再重新验证
node "$DSH_HOME/profiles/web/node_modules/dsh-evolution/scripts/doctor.mjs" --home "$DSH_HOME" --profile web --repair

# Desktop 只读诊断
node "$DSH_HOME/profiles/desktop/node_modules/dsh-evolution/scripts/doctor.mjs" --home "$DSH_HOME" --profile desktop

# ACP 只读诊断
node "$DSH_HOME/profiles/acp/node_modules/dsh-evolution/scripts/doctor.mjs" --home "$DSH_HOME" --profile acp
```

Web、Desktop 与 ACP 共用同一个 Evolution 数据根 `$DSH_HOME/storages/evolution`；`--home` 相同时 `--data-root` 也相同。只有 `dataRoot` 配置被覆盖时才需要显式传入 `--data-root`。

Desktop 如需完整 CLI 侧检查，可用 `--dsh-cli` 指向实际安装的 Desktop CLI。macOS 当前安装路径可写为 `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`；其他平台使用自己的 CLI 路径，或该 profile 实际使用的可解析 CLI。Desktop CLI 由 Electron 管理，`--profile desktop --dump-config` 不一定能提供 Node 可解析的宿主包，因此 `host.modules` 可能为 `not-evaluated`；composition 则由独立探测判定。报告为 `not-evaluated` 的项目计入 coverage/SKIP，但不计入 `status` 或退出码，这不代表 composition 已被检查；而 CLI 确实无法 compose 该 profile 时 composition 报 `blocked`，会体现在 `status` 与退出码上。

官方 CLI 安装的包也会在 profile 的 `node_modules/.bin/` 下生成 `dsh-evolution-doctor`，它与 `scripts/doctor.mjs` 是同一个入口；上表路径是验收脚本实际执行的那一条。

可选参数：`--home`、`--profile`、`--data-root`、`--dsh-cli`、`--json`、`--repair`、`--no-composition`、`--quiet`、`--help` / `-h`。`--repair` 只处理 `recoverable=true` 且有 repair 定义的项目；`recoverable=false` 项目不会自动修改。

所有 repair 都是幂等操作；损坏或未知状态不会通过 repair 猜测、合并或删除现场。

### 会话内

按上面的生命周期顺序调用工具；随时可调用 `evolution_doctor`。系统提示词要求不得在没有根因实验时把一次错误观测变成永久规则。

### 旧数据迁移

把旧 preset 和 Dockyard 快照导入新的数据根：

```sh
node scripts/import-evolution-data.mjs \
  <old-preset-root> \
  "$NEW_HOME/storages/evolution" \
  <dockyard-evolution-snapshot-dir>
```

迁移会先取得锁，再暂存和逐文件 SHA256 校验，最后原子发布；manifest 保存 `importId` 与不可变来源副本。锁内会重读完成态：另一导入仍持锁时直接失败；对方已完成时返回 `already-imported`，不会留下第二份 staging。重复执行不追加或覆盖运行后的数据；来源不一致或迁移期间发生变化会拒绝。含未完成 promotion journal 的来源必须先显式恢复。

已有 `*.migration.lock` 不会被替换；释放时只删除本次导入创建的锁，若锁被其他进程替换则保留并报告。

### 升级、回滚与卸载

```sh
# 升级到新版本 tarball
DSH_HOME=/isolated/home dsh plugin --profile web add ./dsh-evolution-<new>.tgz

# 回滚到旧版本 tarball
DSH_HOME=/isolated/home dsh plugin --profile web add ./dsh-evolution-<old>.tgz

# 卸载前停止应用
dsh plugin --profile web remove dsh-evolution
```

升级只替换插件包；Evolution 数据、`promoted.cordis.yml`、promoted 子插件源码、archive 和 evidence 保留，不迁移、不下线。回滚旧插件包不会自动撤销已 stable 提交的 promotion。旧归档仍可读取，但升级前由调用方自报的观测不会自动成为可晋升证据；在途旧实验需要重新测量（probe 配对或经校验的 taskBenefit）才能通过门禁。残留的 `prepared` / `committing` journal 会按边界校验回滚；`stable-committed` / `committed` 只清理 journal。stable commit 后若要移除 composition 引用，需人工处理后重启。卸载不删除用户数据；官方 pluginManager 禁用 / 启用可热切换或要求重启，dispose promoted 子 Fiber 时 composition、源码和档案仍保留。

### 共享经验库 schema 2 与一次性迁移

共享经验库使用 SQLite schema 2：`events` 表用两列 32 字节 BLOB 保存完整的 SHA-256 事件 id 与内容摘要（等价于原来的 64 字符小写十六进制），表是 `STRICT` + `WITHOUT ROWID`，不再为每行支付 rowid 与 TEXT 唯一索引。永久去重、重复投递识别、同 id 不同内容冲突、knowledge 合并与检索语义都不变；不使用截断哈希，也不通过删除历史取得空间收益。

**普通启动永不迁移。** 新库直接创建 schema 2；已有 schema 1 库继续按原 TEXT 布局读写（旧版本插件仍可共存），只有操作者显式运行一次性离线命令才转换。迁移在单个 `BEGIN EXCLUSIVE` 事务内完成复制、逐行校验（全部事件 id/digest 与 knowledge 指纹）和替换，任何失败都回滚到未改动的 schema 1 库；事务前先完整 checkpoint，并在库旁写入私有备份 `experience.sqlite.v1-backup`，事务提交之后才执行 WAL 截断与 `VACUUM`。重复执行是幂等的。

```sh
# 1. 完全退出 Desktop、ACP、Web（迁移需要独占写事务）
# 2. 只读检查（不修改数据库内容、不写备份）
dsh-evolution-experience-migrate --dry-run
# 3. 迁移；默认在库旁保留 experience.sqlite.v1-backup
dsh-evolution-experience-migrate
# 安装包之外的仓库内等价命令
node scripts/migrate-experience-store.mjs --root "$DSH_HOME/storages/evolution-experience"
```

- 选项：`--root <dir>` 或 `--home <DSH_HOME>` 指定库位置；`--backup <path>` 改备份路径；`--no-backup` 跳过备份；`--no-vacuum` 只回收 WAL 而不执行 `VACUUM`；`--install-conclusion-index` 安装结论检索索引（不改版本，支持 schema 1/2）；`--install-tool-scope-indexes` 安装工具失败/恢复 scope 查询索引（不改版本，支持 schema 1/2）；`--dry-run` 只读检查；`--json` 输出机器可读报告。退出码 `0` 成功 / 无操作，`1` 拒绝（库忙、版本或表形状未知、既有备份不匹配），`2` 失败。
- 库忙或 WAL 无法完整 checkpoint 时命令拒绝执行（`E_EXPERIENCE_MIGRATION_BUSY`），不会降级成部分迁移；确认入口进程已退出后重试。迁移期间需要额外磁盘空间（库旁备份 + 事务期间的 WAL 增长），请先确认可用空间。
- 报告区分可回收空闲页与实际回收页：`reclaimed.reclaimablePages` 是操作前由 SQLite `freelist_count` 测得的可回收页，`reclaimed.freedPages` 只在真实执行 `VACUUM` 且前后统计证明减少时报告实际减少量；`--no-vacuum`、未触发或 `VACUUM` 失败时 `freedPages` 为 0，人类可读输出会显示 `reclaimable ... (not reclaimed)` 而不是已回收。
- 只读检查不修改主库字节、不创建备份；SQLite 只读连接可能在该目录创建或复用 WAL/SHM 辅助文件，它们不是迁移产物。既有备份必须是自包含的：如果备份依赖自己未 checkpoint 的 WAL 帧（主库单独无法恢复全部行），迁移会拒绝并保留该备份的全部文件，而不是读取后删除其 WAL。
- **迁移后不要降级到 0.2.4 或更早版本**：旧版本以未知 `user_version` 拒绝打开共享库，不会猜测或重建。迁移时仍在运行的旧版本进程，其后续 TEXT 写入会被 `STRICT` 表 loud 拒绝；重启入口加载新版本即可，不会产生混合格式的账本。
- **恢复备份**：停止所有入口，删除 `experience.sqlite`、`experience.sqlite-wal`、`experience.sqlite-shm`，把 `experience.sqlite.v1-backup` 复制为 `experience.sqlite` 并保持 `0600`，然后重启。备份与库同目录且包含完整账本，确认迁移成功后可按需删除。
- 迁移不引入后台服务、定时器，也不在日常事件写入路径上执行 `VACUUM` 或全库重建。实测体积、写入延迟、打开成本与迁移成本见 [共享经验存储对照](docs/performance/shared-experience-storage.md)。
- **结论检索索引（新库自动，旧库需显式安装）**：新库创建 schema 2 时会一并建立结论部分索引 `knowledge_conclusions_recent`，让 `evolution_propose` 检查“策略是否已被证明无效”时跳过无关经验行。已有库（schema 1 或 2）普通打开、读写或迁移都不会自动补建，也不会启动后台扫描；未安装时行为与旧版完全一致（仍可用，但没有额外加速）。需要给长期积累的旧库启用时，在退出 Desktop / ACP / Web 后显式运行 `dsh-evolution-experience-migrate --install-conclusion-index`（可先加 `--dry-run` 查看，`--json` 输出机器可读报告）。它与 schema 转换相互独立：支持 schema 1 和 schema 2，不转换版本、不改表结构或 `user_version`、不写备份、不删除数据，重复执行幂等；库忙（`E_EXPERIENCE_MIGRATION_BUSY`）、版本/表形状未知（会核对 `events` / `knowledge` / `clock` 的完整列、声明类型、隐藏或生成列以及 STRICT / WITHOUT ROWID 布局）、或同名索引定义不符时拒绝并保留现场，`--dry-run` 与安装使用同一校验。报告中的 `rollback` 给出本次实际安装索引的可执行回退 SQL（仅删除本次安装的索引；无变更时不输出回退指令）；安装耗时随库大小线性增长，100k 行约 0.4 秒。`--dry-run` 只读检查可能在该目录创建或复用零字节 WAL/SHM 辅助文件，不修改主库。
- **工具恢复查询索引（新库自动，旧库需显式安装）**：新库创建 schema 2 时会一并建立 `knowledge_tool_scope_recent` 与 `knowledge_tool_scope_irregular`，让 Collector 在冷目标连续五次干净成功以及恢复写入前只查询该 scope 的工具失败/恢复行，不必扫描全部经验正文；无法证明是规范工具行的历史/畸形记录会走 `knowledge_tool_scope_irregular` 回退到原来的全表扫描，结果与旧版一致。已有库（schema 1 或 2）普通打开、读写或迁移都不会自动补建；未安装时仍使用原扫描路径。需要给长期积累的旧库启用时，在退出 Desktop / ACP / Web 后显式运行 `dsh-evolution-experience-migrate --install-tool-scope-indexes`（可先加 `--dry-run`，`--json` 输出机器可读报告）。它与 `--install-conclusion-index` 一样支持 schema 1/2、不转换版本、不改表结构或 `user_version`、不写备份、不删除数据、重复执行幂等；已识别的 0.4.1 旧版 `knowledge_tool_scope_irregular` 定义会按当前定义替换，普通打开遇到旧定义时按未安装索引走原扫描路径；库忙/未知版本/表形状或无法识别的同名异定义索引时拒绝并保留现场。报告区分本次实际安装、替换与原本已存在的索引，并给出同一份事实派生的 `rollback` 可执行 SQL：只删除本次安装或替换的索引，替换旧定义时先删除当前定义再按原 0.4.1 定义重建；操作前已存在且未变更的索引不会被建议删除，无变更时不输出回退指令。两个离线安装选项相互独立，不能在同一个命令中同时指定。

## 数据根与状态处置

默认数据根为 `$DSH_HOME/storages/evolution`。主要文件包括 `event-bridge.key`、`execution-events.jsonl`、`evolution-memory.json`、`promoted.cordis.yml`、`EVOLUTION.md`、`promoted/`、`archive/experiments/`、`promotion/`、`promotion.lock`、`ownership/`、`dockyard/`、`domain-staging/`、`domain-archive.lock`、`migration-manifest.json` 和 `official-runtime-baseline.json`。领域聚合名为 `evolution_domain`，位于 `$DSH_HOME/storages/evolution_domain.json`。统一共享经验库独立位于 `$DSH_HOME/storages/evolution-experience/experience.sqlite`，其一次性迁移备份默认是同目录的 `experience.sqlite.v1-backup`。

`event-bridge.key` 仅当路径不存在时由运行时以 `wx` 创建（`0600`）；创建失败时只清理由本次创建且未写成的条目。已有非法密钥会拒绝启动，永不替换。禁用、卸载和 doctor 都不会删除或改写密钥。Doctor 只报告状态，不会修复 claim 或 key。

| 状态 | 处置 |
| --- | --- |
| journal `prepared` / `committing`，边界校验通过 | 从 journal 备份回滚，采用 CAS，不覆盖并发修改；doctor `--repair` 或下次启动处理 |
| journal `canary-observing` | doctor 报 `degraded`、`recoverable=false`，不提供 repair；保持观察状态，重启后继续推进屏障，或显式回滚 |
| journal `stable-committed` / `committed` | 只清理 journal，不改 composition 或已提交插件 |
| journal `rollback-failed`、无法解析或边界拒绝 | `blocked`，不自动处理，保留现场 |
| journal 阶段未知或缺失，边界校验通过 | `blocked` / `state-unknown`，不提供 repair；启动恢复和 canary 读取同样拒绝，保留 journal、备份、目标文件和 staging |
| 晋升因外部并发修改 EVOLUTION.md / 归档而拒绝覆盖，或因晋升失败后仍残留 promotion journal / state 目录而不覆盖归档 | 保留 journal；本实验 `exp-*.md` 不改写，脱敏失败证据写入同目录 `<experimentId>.failure.json` |
| promotion 目录存在但没有可读 `journal.json` | 启动被阻断；人工检查 composition 与 promoted 目录后决定保留或移走，插件不会删除目录 |
| event bridge 有未闭合尾行 | repair 只丢弃不构成记录的尾部字节；执行前重读并校验计划条件，准备期间变化则跳过。完整行都没有时不提供 repair；最后一次重读与 rename 之间的追加仍可能被丢弃，建议宿主停止时执行 |
| 活动档案文件末尾没有换行 | 下次追加前逐字节复制残片到同目录 `state.json.<collection>quarantine-archive.jsonl`，再原子重写活动档案，只留完整行。隔离文件 append-only、不由插件删除；其不可解析行会使 `state.archives` 报 `degraded`，由人处置 |
| 冷档案中段或 sealed 段有不可解析行 | `state.archives` 报 `degraded`，保留原字节；`archiveIntegrity()` 分类故障，`verifyConsistency()` 返回 `archive_bytes_unreadable`，`reconcile()` verifier 失败并回滚自身改动，需人工处置 |
| domain 孤儿 staging | 仅在聚合完整校验通过且无进程持有 archive 锁时清理；聚合、pending 记录或锁无法验证时拒绝 |
| domain archive 锁无主（不可读且超过 settle 窗口，或指向已死 pid） | 运行时按同一协议回收；repair 也使用设备号、inode、字节围栏和 rename 隔离。有活主不抢占；符号链接、目录等非普通条目只报告、不 repair |
| target claim | 同一 `experimentId` 的 claim 在分类前直接采纳；其余 0 字节、半截 JSON、外地主机或缺 hostname / pid 的 claim 只报告，不删除、不改写、不提供 repair。没有“创建时捕获身份、使用前再证明”协议，0 字节文件可能仍对应已取得独占句柄的进程；删除会造成两个实验同时持有同一 target |
| `event-bridge.key` 缺失、0 字节或不是 64 位小写十六进制 | doctor 只报告；路径缺失时下次启动创建，已有非法密钥永不替换。`data.key` 列出 `execution-events.jsonl`、domain `applied` / `pending.applied`、checkpoint 与临时文件；只有 ENOENT、0 字节普通文件或完整校验且 marker 为 0 的聚合可证明没有 MAC 产物。能证明没有 MAC 时由操作者按诊断指引处置空 / 坏文件；仍有 MAC 或无法证明时从备份恢复原密钥 |
| failure memory 损坏 | 不删除；报告 `degraded`，下次启动隔离并保留原字节 |
| domain 聚合、事件 MAC 或不可变迁移证据损坏 | 报 `blocked`，不重写、不猜测、不合并 |

未知或损坏的持久状态不会被猜测、静默合并或删除。journal 阶段的判定由启动恢复、canary 读取和 doctor 共用；见上表。

## 已知限制

以下边界是显式记录在产品行为里的，不通过隐藏 patch 绕过。完整清单与剩余发布风险见 `COMPATIBILITY.md` 与 `RELEASE.md`。

1. **领域 evaluator 仍是 advisory。** `promotionGates` 是生产权威；领域 evaluator 提供记录在案的决策与“识别到 regression 即否决”的硬性 veto，但本插件尚未接入宿主提供的独立生产 baseline/test 指标。因此只有自定义指标时 evaluator 会返回 `reject`（不阻塞），真实独立指标接入待补。
2. **`continuous/` 与 `governance/` 领域模块已提取并单测通过，但未接入 orchestrator 实时循环。** 它们是纯领域实现，当前不启动第二套 Engine 或 scheduler；旧 `dockyard` 数据以文件形式完整保留，可用 `domainSeed` 载入。
3. **晋升是 Host-only，且不是安全沙箱。** 只有持久化晋升拒绝带 `client` 的 Package（`evolution_trial` 允许 Client half）；持久化源码走合作式 `Function(hostCode)()` gate，始终需要可信审批。
4. **依赖内部 / 未文档化宿主接口。** introspection 使用 `ctx.registry.values()`、`ctx.reflect.props/_getImpl()`、`ctx.events._hooks`、Fiber effect 元数据；Include adapter 使用公开但未文档化的 `root.data` / `store` / `Entry.fiber` / `Fiber.state` / `ctx.get()`。这些不是稳定跨版本公共契约，升级 DSH 前必须重新验收；`runtime.internal-api` 会逐探针报告可用性，缺失时降级为 `degraded`。
5. **手工 dispose 底层 bundle Fiber 的路径无法自我断言。** `disposeTrial` 走官方 runner 的 stop/undefine；直接 dispose bundle Fiber 会让探针自身注入的 `tools` 失活，因此不作为用户关闭流程。
6. **Trial 期间持续存在的外部漂移会拒绝恢复。** 恢复签名比较前后可观察清单，不重建基线，因此不能记录已自行恢复的瞬态漂移，也不能证明任意合作式代码或 disposer 的全部外部效果。漂移仍在时重试 `evolution_revert` 会得到同一个拒绝并继续保留目标锁；漂移消失后重试才会判定恢复。`revert-failed` / `trial-cleanup-failed` 记录本身可达（可重试），但本 session 内没有“丢弃未证实现场”的入口——那需要重启进程，让 claim 按 pid 回收规则处理。
7. **事件签名密钥没有轮换 / 吊销流程。** `event-bridge.key` 只在该数据根首次创建，禁用与卸载都不会删除。
8. **file 后端的失败记忆是 last-writer-wins，`save()` 不做 fsync。** 同一数据根下两个 host 实例同时归档时，后写者会覆盖整份快照；断电时最后一次 `record()` 可能丢失。跨进程锁保护领域归档事务，不保护这个文件。它是有界、advisory 的失败记忆（`promotionGates` 仍是生产权威），单实例使用不触发。
9. **指标 ID 不是授权凭证。** 兜底 ID 使用 `crypto.randomUUID()`，同一记录只生成一次；调用方仍可提供 ID，不能把可猜测或不可猜测的 ID 当作权限控制。
10. **不提供供应链签名。** 未做 npm 发布、代码签名 / provenance（SLSA）或 SBOM；已启用 GitHub Code Scanning。
11. **宿主版本只在验收后扩展。** 列表之外的宿主由 `host.version` 报 `blocked`，不使用宽松范围绕过诊断阻断。
12. **`0.2.1-alpha.1` 与 `0.2.1-rc.2` 的 npm dist-tag 会移动。** 验收记录精确版本号。这里的日期取自一次历史验收运行写下的 `startedAt`（2026-10-17，当时该证据记录的候选是 `0.2.0-rc.13`）；`docs/evidence/dsh-0.2.1-rc.2.json` 每次重新固定都会重跑重写，当前 `startedAt` 已不是该日期。该日期查询 npm registry 得到 `alpha` 指向 `0.2.1-alpha.5`、`latest` 指向 `0.2.0-rc.2`、`next` 指向 `0.2.1-rc.2`。这些 tag 值不在验收证据中，是该日期对 registry 的只读快照；tag 后续会移动，仓库声明的仍是三个精确版本号。
13. **冷档案读取缓存依赖文件系统的纳秒 mtime，并占用内存。** 解析结果按“设备 + inode + 字节数 + 纳秒 mtime”缓存；在 mtime 精度只有秒级的文件系统上，同尺寸原地重写可能读不到新内容（插件自己追加会改变字节数，不受影响）。常驻成本约 **0.7 MiB heap / MiB 冷档案**（例如 28 MiB 冷档案约 20 MiB）；`compact()` 后丢弃重建。本进程自己提交的 append 以进程内 scan memo 延续扫描事实（上限 32 个活跃归档，键为 collection + 文件名 + 设备 + inode，并复核字节数与纳秒 mtime；只保留索引事实与已解析条数，不复制冷档案中的记录行），seal / compact / quarantine 替换文件时对应条目会被丢弃，因此它不是新的持久化状态。数字、假设和复现脚本见 `RELEASE.md` 第 6 节第 20 条与 `docs/performance/archive-read-cost.md`。
14. **只带显式 `knowledgeKey`、没有任何身份维度的知识事件会塌缩到同一个身份。** 已知、本轮未修：六个维度全空时身份落在常量桶（`knowledge:a615…`），不同显式 key 会合并成一行。本插件所有生产写入路径都会同时给出维度，所以普通使用遇不到；只有外部代码直接调用 `EvolutionMemory.recordKnowledgeEvent()` 且只给 `knowledgeKey` 时会触发。修复会改变持久化身份语义（需要迁移决策）并改动冻结身份基线。
15. **UTF-16 长度超过 240 的身份维度会得到新身份。** 旧实现按 UTF-16 code unit 只保留前 239 个单位（还会切在代理对中间），因此后缀不同的事实会被合并。现在前缀按 code point 切，并附完整文本的 16 位摘要；这类事实会被区分，旧行保留到 retention 到期。归一化后 UTF-16 长度 ≤ 240 的维度逐字节不变、身份不变；长度 > 240 时身份改变：code point 数 ≤ 240 时整段保留，> 240 时保留前 222 个 code point 并附 `…#` 与 16 位十六进制摘要，结果总长 240 个 code point。因此既有记录的身份、命中与保留结果只在后一类维度上变化。
16. **执行事件日志与领域标记表随历史单调增长；回收是显式 owner 操作，不自动运行。** `execution-events.jsonl` 每个执行事件一行（含 measurement / promotion / canary 事实），领域文档的 `applied` 每个去重身份一个 64 位十六进制 MAC（上限 9 类事件 × experiment 数）。代价是：启动时按日志字节线性读取并逐条验签，`flush()` 每个 pass 读取并 HMAC 整份已提交前缀并对整张标记表重算摘要，领域文档随标记数增长。retention/compact 规划按行读取历史并转移行所有权（`#retentionPlan({ materialize })`），`dryRun` 只计算报告、不物化会被丢弃的输出，峰值内存因此随历史规模增长更慢；实测与唯一负项见 `docs/performance/retention-plan-streaming.md`。`evolution_maintain` 是唯一的回收入口：`dryRun` 只报告字节与记录数，`confirmation: true` 才执行。归档侧沿用既有语义压缩（终态记录折叠为聚合行），被替换的 sealed 段以 `pending.files` 的 `removed` 条目在同一事务里发布，**只有新文件全部安装成功之后才删除**；日志侧先把被丢弃记录携带的 promotion / measurement 事实写进 evidence sidecar（`*.evidence.json`，hydration 链中优先级高于事件桥），再提交裁剪后的 marker 与 `retention` floor（被裁 marker 的 keyed 链、累计的裁剪数与被丢弃字节/记录数、原文件摘要 `prior`、保留尾部摘要 `tail`），最后才截断那些已证明被吸收的字节。顺序是安全论证的一部分：**先提交 floor、后截断**。floor 记录计划时整份日志的摘要（`prior`）与截断后保留前缀的摘要（`tail`），所以“floor 已提交、截断未发生或被打断”是一个可以由下一次 replay 幂等完成的已提交事务（先核对 `prior` 再重写，再核对 `tail`），不会变成永久拒绝；反过来（先截断、后提交）会让 floor 描述已经不存在的字节，第二次回收崩溃后无法恢复。replay 只信任 floor 描述的字节：日志必须要么以保留尾部开头（`continuation`），要么**恰好**是 floor 记录的 `prior` 文件（此时先幂等完成那次已提交的截断）。两者都不是时以 `E_DOMAIN_EVENT_LOG_FLOOR_MISMATCH` 拒绝吸收，而不是重放可能已裁剪 marker 的记录——空文件也一样：空日志不能证明保留字节没有丢，而接受它会让下一次追加造出永远对不上 floor 的头部，所以这里直接失败、把现场留给操作者（恢复那段保留字节，或换一个数据根）。

回收后的已知边界：领域文档的 `retention` 键从 `0.2.0-rc.19` 起可读，`0.2.0-rc.18` 及更早版本的严格 schema 会拒绝它；`0.2.20` 仍读取旧格式 floor，但一旦回收写入带 `ambiguousPrefix` / `identity` 的 ambiguous floor，`0.2.19` 会以 `unrecognized_keys` 拒绝该 floor。因此**回收后不要降级到不识别对应结构的版本**（先回滚再回收，或回收后不要回滚）；被裁 marker 的 eventId 不再参与重放冲突检测：同一身份重新发出时领域 ledger 以新 MAC 重新吸收，而内存 marker 窗口仍按 id 把它当重复，记录效果不会重复应用（不再抛冲突）；段目录里 `.tmp` 形状的 seal 残件会被保留、不进事务；doctor 的 `state.retention-floor` 与运行时共用只读分类，检查已提交（含 pending）的 floor：正常保留尾部为 ok、待截断原文件为 degraded，缺失或摘要不匹配为 blocked，不提供猜测式 repair；floor 自身不自洽（有被裁 marker 却没有链、链与零被裁数矛盾、累计丢弃字节小于最后一次丢弃、`prior` 与 `tail` 摘要相同）或 pending floor 落后于已提交 floor 时先报 `floor-inconsistent`（blocked，附 `floorProblems`），并在证据里给出 floor 计数器投影、floor 来源与仅报告不删除的回收临时残件。seal 临时残件由 `state.archives` 报告为 degraded 并保留。二次回收必须先补完上一轮已提交截断并验证保留尾部；**已补完的 floor 不需要 append lock**，所以无关的并发写者不会让启动重放或回收失败，只有确实需要补完时 append lock 竞争才以 `E_DOMAIN_EVENT_LOG_BUSY`（可重试）拒绝推进新 floor，dry run 则只读报告 `pending-truncation`；截断自身的其它失败保留原来的错误码，不会被伪装成锁竞争。没有任何定时器或后台任务调用回收；诊断仍由 `state.event-bridge` 报告 `bytes`、`lines`、`verifiedEvents`、`absorbedRecords`、`unabsorbedRecords`、`oldestRecordAt`、`newestRecordAt` 让操作者先看增长与“已吸收 / 未吸收”的分布。实测数字、修复前三个阻塞的复核与收益边界分别见 `docs/performance/capacity-reclaim-20261027.md`、`docs/performance/retention-reclaim-blockers.md` 与 `docs/performance/capacity-reclaim-evaluation.md`。
17. **`0.2.2-rc.1` 至 `0.2.2-rc.5` 只验收了关闭宿主 HMR 的形态，且该缺口属于上游。** 在这五个宿主上，`hmr` 行启用时，**宿主启动窗口内**的 profile 变更可能以 `application: failed` + `HMR profile reconciliation must run inside runExclusive` 结束（选择已保存、未应用）。用纯官方 bundle 可复现，所以本 bundle 不声称修复它，也不绕过官方事务保护；已验收的部署形态是 `- id: hmr / disabled: true` + 重启生效。Evolution 自己的试用、测量、回滚与晋升在关闭 HMR 的验收形态下通过；晋升走自己的官方 Include，不经过宿主 HMR 队列。新宿主的 HMR 开启组只是纯官方对照，不加载 Evolution。复现与证据见 `COMPATIBILITY.md` 与 `docs/evidence/hmr-022/`。`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.4.0-rc.1` 与 `0.4.0-rc.2` 同样只用关闭 HMR 的形态验收，但**没有**对它们的启动窗口做受控复现：那里 `--no-hmr` 是沿用操作者实际部署形态，不是一条已证明的上游缺陷记录。

18. **共享经验库的空间回收是显式离线操作，日常写入不触发维护。** schema 1 的永久去重账本按原 TEXT 布局保留，只有显式运行 `dsh-evolution-experience-migrate` 才转换为 schema 2（32 字节 BLOB + `STRICT` + `WITHOUT ROWID`）并回收空闲页与 WAL；转换要求 Desktop / ACP / Web 已退出，默认留下完整 schema 1 备份，失败回滚且不删除任何事件、知识或结论。迁移后旧版本插件拒绝打开该库（未知 `user_version`），仍在运行的旧版本进程的 TEXT 写入会被 `STRICT` 拒绝，不会静默混写；日常事件写入路径没有 `VACUUM`、全库重建、后台清理服务或定时器。体积与延迟证据见 `docs/performance/shared-experience-storage.md`。
19. **主链路读取分配与 previous rows 索引的性能收益不含内存下降。** promoted 源码 / 共享文档读取不再按 1 MiB / 4 MiB 上限预分配（默认摘要路径按 `stat` 大小分块，`readFileAtMost()` 打开后按已知 / 实际大小分配并按需倍增，`ENOENT` 不预分配），`evaluateSharedRecord()` 可选 `previousRowsById` 并由 consumer 每次启动只投影一次 previous activation rows 的 first-wins Map 传入主循环与两处 fallback；错误文本、返回字节、摘要、校验顺序、`includeSource` 语义、重复行 first-wins / sticky 判定 / 挂载顺序与写盘输出不变。3 轮×3 样本 A/B 实测仅来自单机、热页缓存的合成夹具，辅助堆增量与 RSS 候选中位数反而更高，不主张内存或分发体积下降；数据、噪声边界与复现命令见 `docs/performance/main-chain-read-buffer-and-row-index-20270101.md`。

## 验证与证据

仓库验证入口：

```sh
NODE_OPTIONS=--max-old-space-size=4096 npm test
npm run pack:check
npm run release:verify

# 在隔离 runtime / DSH_HOME 中执行真实宿主验收
npm run acceptance:host -- --host 0.2.0-rc.2 --out <evidence-path>
npm run acceptance:host -- --host 0.2.1-alpha.1 --out <evidence-path>
npm run acceptance:host -- --host 0.2.1-rc.2 --out <evidence-path>
npm run acceptance:host -- --host 0.2.2-rc.1 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.2.2-rc.2 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.2.2-rc.3 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.2.2-rc.4 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.2.2-rc.5 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.3.0-rc.1 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.3.0-rc.2 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.3.0-rc.3 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.3.0-rc.4 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.4.0-rc.1 --no-hmr --experience-evolution --out <evidence-path>
npm run acceptance:host -- --host 0.4.0-rc.2 --no-hmr --experience-evolution --out <evidence-path>
# 跨入口发布 → ACP / Web 消费（真实 Web / ACP 入口）
npm run acceptance:host -- --host 0.2.2-rc.5 --no-hmr --cross-entry --out <evidence-path>
npm run acceptance:host -- --host 0.3.0-rc.1 --no-hmr --cross-entry --out <evidence-path>

# 宿主升级后重验证已发布的 stable 记录：先取证并与撤销快照、索引摘要一起审阅，采纳前重查并确认禁写窗口
# 每次取证必须换用新的、未占用的证据文件名（同宿主同天会覆盖）
node scripts/acceptance/run-revalidation.mjs --home ~/.dsh --out <evidence-path>
node scripts/shared-plugins.mjs revalidate --home ~/.dsh --evidence <evidence-path>
# runner 的 --apply 是既有一步路径（验证并立即采纳），不用于本流程采纳，见 docs/revalidation.md
```

分发边界：`evaluation/` 目录与 `dsh-evolution-evaluate`（`evaluation/cli.mjs`）随安装 tarball 分发，是显式操作者工具与随包场景资产；它不是宿主插件，不进入 `cordis.patch.yml`、`lib/index.js` 注入、`exports` 或宿主工具面，宿主运行时不加载。`scripts/acceptance/`（包括 `run-revalidation.mjs`、旧路径 `task-benefit.mjs` 薄兼容包装、`run-task-benefit-loop.mjs`、`run-host-acceptance.mjs` 与模型桥兼容包装）仍是仓库检出中的验收 / 取证 harness，不在安装 tarball（`package.json#files`）中；核心 producer 与模型桥实现已迁入随包 `evaluation/producer.mjs` 与 `evaluation/bridge.mjs`。随包提供的还有运行时、`scripts/shared-plugins.mjs`（`dsh-evolution-shared`）、`scripts/doctor.mjs`、`scripts/setup-experience.mjs`、迁移 CLI 与 `docs/audit/replay/capability-usage.mjs`，不含上述验收 harness。

`scripts/acceptance/run-host-acceptance.mjs` 按实际记录路径生成 21 个步骤：每个宿主包含官方安装、CLI doctor、核心 Trial / revert、pluginManager 禁用 / 启用、卸载与重装、升级 / 回滚，以及 promotion（有批量工具的宿主使用真实 probe 配对；三个旧宿主验证 legacy 自报被拒绝与 clean revert）、跨重启 canary 和最终 doctor。十四个宿主的验收矩阵结构为：三个旧宿主各 21 步，`0.2.2-rc.1` 至 `0.2.2-rc.5`、`0.3.0-rc.1` 与 `0.3.0-rc.2` 以 `--no-hmr --experience-evolution` 各 25 步，`0.3.0-rc.3` 以 `--no-hmr --experience-evolution` 27 步（额外的 `tool-visibility-standard-chat` 与 `ptc-default-persistent-scoped-repl` 在真实隔离宿主内验证：Standard 可见并执行 12 个 Evolution 工具，Chat 只列出当时可用的 Web 工具且对 Evolution 与 `run_code` 返回 `UNKNOWN_TOOL`，默认 `scoped-repl` 持久运行时支持包装程序重复调用、捕获日志结果传输、保留状态、顶层 `return` 拒绝与嵌套失败后恢复），`0.3.0-rc.4` 以 `--no-hmr --experience-evolution` 28 步（保留 rc.3 两步并增加 `bash-description-optional`：Standard 会话经官方批量工具管线分别以省略与提供的 `description` 调用内置 `bash`，要求 `isError !== true`、`exitCode === 0` 且输出包含固定夹具标记），`0.4.0-rc.1` 与 `0.4.0-rc.2` 以 `--no-hmr --experience-evolution` 各 28 步（保留 rc.3 两步并增加 `o4-custom-preset-tool-registration`：官方 `@deepseek-ai/dsh-agent-preset` 自定义预设、`ctx.tools.register()` 自定义工具、`tool-registry-ptc` 根上的 `run_code` SDK 调用与已移除 workflow 工具/服务缺位检查；`0.4.0-rc.2` 的最终结果见其证据文件）；`--cross-entry` 是在此之上追加的独立覆盖，共 42 步，不替代任一基础宿主记录；逐宿主的通过数与最终 doctor 状态以 `docs/evidence/dsh-<host>.json` 的记录为准。

安装步骤之后还会从已安装 tarball 直接运行零模型 evaluation CLI 检查：`scenarios`、`prepare`（`line` 场景）、`check` 与 `validate --help`，断言 `modelCalls: 0` 且不新增宿主工具；结果写入 evidence 的 `evaluation` 字段，十四宿主的 21 / 25 / 27 / 28 步矩阵不变。

覆盖分为 9 组：官方 CLI 只读诊断；核心 `inspect → propose → trial → measure → revert`（要求 Runtime 恢复并注册 12 个工具，legacy 自报被门禁拒绝后用真实失败 Trial 写 failure memory）；pluginManager 禁用 / 启用并验证 memory 字节不变；卸载、无插件启动、重新安装；重装后核心流程和已有 memory 保留；升级与回滚并验证工具和 memory 哈希；真实 probe 配对晋升进入 canary 且监听器跨进程重启存活（三个无批量工具的旧宿主验证 legacy 拒绝与 clean revert）；startup 提交 stable 并验证指标回归只回滚新候选（旧宿主验证无晋升泄漏）；再次重启验证候选状态并以最终 doctor 收尾。

| DSH 宿主 | Cordis | Include | Loader | 验收步数（结构） | 最终诊断 |
| --- | --- | --- | --- | --- | --- |
| `0.2.0-rc.2` | `4.0.5` | `1.0.10` | `1.0.6` | 21 | 见证据文件 |
| `0.2.1-alpha.1` | `4.0.5` | `1.0.10` | `1.0.6` | 21 | 见证据文件 |
| `0.2.1-rc.2` | `4.0.5` | `1.0.10` | `1.0.6` | 21 | 见证据文件 |
| `0.2.2-rc.1` | `4.1.0` | `1.1.0` | `1.1.0` | 25（`--no-hmr --experience-evolution`） | 见证据文件 |
| `0.2.2-rc.2` | `4.1.0` | `1.1.0` | `1.1.0` | 25（`--no-hmr --experience-evolution`） | 见证据文件 |
| `0.2.2-rc.3` | `4.1.0` | `1.1.0` | `1.1.0` | 25（`--no-hmr --experience-evolution`） | 见证据文件 |
| `0.2.2-rc.4` | `4.1.0` | `1.1.0` | `1.1.0` | 25（`--no-hmr --experience-evolution`） | 见证据文件 |
| `0.2.2-rc.5` | `4.1.0` | `1.1.0` | `1.1.0` | 25（`--no-hmr --experience-evolution`） | 见证据文件 |
| `0.3.0-rc.1` | `4.2.1` | `1.2.1` | `1.2.1` | 25（`--no-hmr --experience-evolution`） | 见证据文件 |
| `0.3.0-rc.2` | `4.2.1` | `1.2.1` | `1.2.1` | 25（`--no-hmr --experience-evolution`） | 见证据文件 |
| `0.3.0-rc.3` | `4.2.1` | `1.2.1` | `1.2.1` | 27（`--no-hmr --experience-evolution`，含 Standard/Chat 工具可见性与默认持久 PTC 契约） | 见证据文件 |
| `0.3.0-rc.4` | `4.2.1` | `1.2.1` | `1.2.1` | 28（`--no-hmr --experience-evolution`，含 rc.3 两步与 Bash 省略/提供 `description` 步骤） | 见证据文件 |
| `0.4.0-rc.1` | `4.3.0` | `1.3.0` | `1.3.0` | 28（`--no-hmr --experience-evolution`，含 rc.3 两步与自定义预设/工具注册契约） | 见证据文件 |
| `0.4.0-rc.2` | `4.3.0` | `1.3.0` | `1.3.0` | 28（`--no-hmr --experience-evolution`，含 rc.3 两步与自定义预设/工具注册契约；最终结果见证据文件） | 见证据文件 |

对应证据为 `docs/evidence/dsh-0.2.0-rc.2.json`、`docs/evidence/dsh-0.2.1-alpha.1.json`、`docs/evidence/dsh-0.2.1-rc.2.json`、`docs/evidence/dsh-0.2.2-rc.1.json`、`docs/evidence/dsh-0.2.2-rc.2.json`、`docs/evidence/dsh-0.2.2-rc.3.json`、`docs/evidence/dsh-0.2.2-rc.4.json`、`docs/evidence/dsh-0.2.2-rc.5.json`、`docs/evidence/dsh-0.3.0-rc.1.json`、`docs/evidence/dsh-0.3.0-rc.2.json`、`docs/evidence/dsh-0.3.0-rc.3.json`、`docs/evidence/dsh-0.3.0-rc.4.json`、`docs/evidence/dsh-0.4.0-rc.1.json` 与 `docs/evidence/dsh-0.4.0-rc.2.json`。`docs/evidence/cross-entry-<host>.json` 是同一次验收追加 `--cross-entry` 的独立记录，不替代基础记录。表中的 `healthy` 指最后一步 `doctor-final`（exit code `0`）；同一文件的顶层 `doctor` 是更早的 CLI 诊断（运行时尚未创建数据根与密钥），记为 `degraded` 是因 `data.root` 与 `data.key` 两项，而不是 `runtime.*`：那三项在 CLI 下是 `not-evaluated`，而 `not-evaluated` 不计入状态判定。文件记录 `contentSha256`（内容）和 `tarballSha256`（实际安装字节）。每个已声明宿主的记录都必须描述当前 `release/` 固定产物的内容与字节，后续工作树修改不会改写它们；`release/manifest.json#verifiedHosts` 决定哪些宿主走这条通道，固定点之后新增的宿主只核对本树构建的内容。验收里的数据保留检查比较 `evolution-memory.json` 的 SHA256，不是整个数据根的逐文件比较。

`npm run pack:check` 两种模式都执行 18 项检查（含 `evaluation/manifest.json` 与 package 版本、文件集合及逐文件 sha256 摘要校验）。开发模式允许工作树是固定点的**已提交**后继（脚本会逐条点名与固定产物不同的文件），但分发文件存在**未提交**改动时一律失败；`--release` 则把“固定点描述自己的提交 / 工作树是固定点或已提交后继”换成更严格的“固定点固定本树内容 / 工作树构建出固定内容”。

源码贡献者可运行 `npm ci`、`npm run release:pack` 和 `npm run pack:check`。不同 Node / npm 的 tarball 压缩字节可能不同；需要跨环境比较本机重建内容时使用 `npm run release:verify -- dist/dsh-evolution-0.8.0.tgz --content-only`。

## 相关文档

- `COMPATIBILITY.md` — 宿主接口审计、兼容矩阵与阻塞依赖
- `docs/shared-plugins.md` — 跨入口共享已验证晋升插件的记录、状态与操作流程
- `docs/revalidation.md` — 宿主升级后已发布 stable 记录的取证与采纳流程
- `docs/design/` — 统一经验存储、经验驱动进化、ACP → Desktop 控制、统一只读检查、task-coupled 证据与随包工作负载评估的设计
- `docs/design/release-workload-evaluation.md` — 0.8.0 随包评估 CLI、资产清单与证据适用范围
- `docs/design/task-coupled-evidence.md` 与 `docs/desktop-workflow-benefit.md` — 真实策略/工作流证据的契约、成本与边界
- `RELEASE.md` — 固定产物、验证命令、复现步骤与发布风险
- `CHANGELOG.md` — 版本变更记录
- `AGENTS.md` — 仓库开发约定与验证要求
