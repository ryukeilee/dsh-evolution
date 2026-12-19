# 共享经验库冷目标恢复查询延迟（Collector 连续五次干净成功）

受理目标：降低日常工具调用中，冷目标首次连续五次干净成功时触发的共享经验查询延迟。挑战目标是
在 100,000 条知识记录下，完整五次 `tools/result` 事件处理的 p50 与 p95 均提升 10 倍。

基线运行时提交：`7b6225295f1d281af830ebccc413936980971a84`（Git 树与 `main` 的
`de51128203300b621915707b5d9553ab9a5a4c88` = PR #170 完全一致）。
候选运行时提交：`a4cf416791cc7399d721bbbac266fa80f1d5b1da`
（`perf: index shared experience tool recovery scope lookups`；该提交包含实现、回归测试与基准脚本）。

**结论：接受候选。** 在 100k 行全失败未命中场景，新进程首次访问的完整五次事件处理
p50 从 **308.157 ms** 降到 **1.776 ms（173.5x）**，p95 从 **311.553 ms** 降到 **1.827 ms（170.5x）**；
已打开进程的新未命中目标 p50 从 **304.993 ms** 降到 **0.107 ms（2855.7x）**，p95 从
**321.892 ms** 降到 **1.809 ms（177.9x）**。目标 10x 两项均明显超过，行为差分、定向测试、
全量测试与离线安装/历史库兼容检查均通过。没有修改密码、签名或安全机制相关代码。

本文只记录本机开发阶段的实测数据，不是发布产物或宿主验收声明。所有夹具都在 `os.tmpdir()`
下由基准脚本创建并清理；没有读取正式 `DSH_HOME`、正式经验库、`event-bridge.key` 或真实用户数据。

## 1. 实现与不变式

### 1.1 新增的离线可选索引

`lib/shared-experience.js` 导出并只在新库创建时创建两个普通附加索引：

- `knowledge_tool_scope_recent`：
  `ON knowledge(json_extract(body, '$.issueType'), json_extract(body, '$.scope'), revision)`
  部分条件为 `json_valid(body) AND json_type(body) = 'object' AND
  json_extract(body, '$.issueType') IN ('tool failure', 'tool recovery')`。
  它让 `latestToolFailure()` 与恢复写入守卫的 `latestEffectiveToolFailureForScope()`
  按 `(issueType, scope)` 精确查找，并按 `revision DESC` 直接取同一 scope 的工具失败/恢复行；
  不再对所有无关知识行逐行执行两次 `instr` 扫描与正文读取。
- `knowledge_tool_scope_irregular`：
  `ON knowledge(key) WHERE <marker-bearing row with scope key that is not a regular canonical JSON object>`。
  它只收录带有旧查询 `instr` 标记、但不能被规范 JSON 提取证明为普通行的记录（非法 JSON、嵌套标记、
  同名重复键、带 NUL 前缀、BLOB 正文等）。查询先以 `LIMIT 1` 探测该部分索引；**只要存在任意
  不规则标记行，就整体回退到原来的全表扫描 SQL**。因此：
  - 没有不规则行的规范库走索引；
  - 畸形/历史/手工写入的行不会被“跳过”或猜测，返回结果与旧查询逐字段一致（包括 JSON.parse 抛错）；
  - 该索引在规范库中只有 1 页（4,096 B）。

查询 SQL 在索引匹配的 `(issueType, scope)` 等值查找之外，仍保留原来的两个精确 `instr` 残留谓词，
所以索引只缩小候选集，不改变原始匹配语义。目录查询保留了 `knowledge_recent` 扫描的完全相同回退路径。

### 1.2 行为保持

- 有效失败选择顺序（actionable → generic → caller-input）、`revision DESC` 顺序、来源字段、
  `isCallerInputFailure()` 分类、当前 `failureMode` / `rootCause` / `semanticFact` 读取、
  `eventIds` 取最后一项作为失败 id、`lastSeen` 作为 `occurredAt`、恢复绑定与严格更晚时间关系
  全部原样保留。
- 未命中、单条命中、大量同 scope 记录、最新与较旧有效失败、actionable/generic/caller-input 混合、
  已恢复/未恢复、同毫秒/过期恢复、其他实例插入更新失败都与未索引路径逐字段一致。
- Collector 仍只在冷启动或 LRU 淘汰后的**第五次连续干净成功**查询一次共享库，并在第五次成功且
  严格晚于失败时写入恢复；后续成功不重复扫描/写入（`failureLookupDone` / `recoveryRecorded`）。
  没有增加长期缓存来隐藏其他实例提交的新事实。
- 新库创建 schema 2 的同一 DDL 中建立两个索引（空表，无扫描）。已有 schema 1/2 库普通打开、
  读写、迁移都**不**自动建索引、不写 schema；普通打开只做一次只读 `sqlite_master` 查询判断
  两个索引是否存在，不存在时走原 SQL。
- 查询语句句柄按 store 缓存（`readStatements`），所以同一进程第一次查询会支付 SQLite 语句编译
  成本，之后复用；基准把“新进程首次访问/进程首个样本”单独列出，不让缓存冒充冷启动。
- 没有新增后台预热、轮询、定时器、第二套持久化事实或历史数据清理；不改变晋升门禁、协议、
  默认行为、工具面或 #170 的停止/恢复语义。

### 1.3 显式离线安装与回退

`lib/shared-experience-migration.js` 新增 `installToolScopeIndexes(root, { dryRun, busyTimeoutMs })`，
`scripts/migrate-experience-store.mjs` 新增独立选项 `--install-tool-scope-indexes`（可与
`--dry-run` / `--json` 配合；与 `--install-conclusion-index` 互斥）：

- 与结论索引安装共用同一套校验与事务骨架：在单个 `BEGIN IMMEDIATE` 事务内幂等创建缺失索引；
  支持 schema 1 和 schema 2，不转换版本、不改表结构或 `user_version`、不写备份、不删除数据；
  `--dry-run` 只读且不改主库字节；`DROP INDEX knowledge_tool_scope_recent; DROP INDEX
  knowledge_tool_scope_irregular` 即可回退。
- 未知版本、表/列形状不符（含隐藏/生成列）、同名异定义索引拒绝并保留现场；写锁竞争映射为
  `E_EXPERIENCE_MIGRATION_BUSY`（可重试）。
- 冻结的 v0.2.4 schema 1 opener 与旧 baseline 都能打开并在带新增索引的 schema 1/2 库上继续读写；
  SQLite 会像维护 `knowledge_conclusions_recent` 一样自动维护这两个普通索引。
- README 的迁移命令说明与选项列表同步更新。

## 2. 复跑方法与口径

基准脚本：[shared-experience-cold-recovery.mjs](../../scripts/benchmarks/shared-experience-cold-recovery.mjs)

```sh
# 正式配对 A/B 基准：100 / 10k / 100k 行，5 轮 × 每侧 6 样本 = 每侧 30 个有效样本
NODE_OPTIONS=--max-old-space-size=4096 node \
  scripts/benchmarks/shared-experience-cold-recovery.mjs run \
  --scales 100,10000,100000 --rounds 5 --samples 6 \
  --out docs/performance/shared-experience-cold-recovery.json \
  --samples-out docs/performance/shared-experience-cold-recovery.samples.jsonl

# 基线 #170 与确切候选的完整差分（含 schema 1/2、不规则行、Collector 完整事件路径）
NODE_OPTIONS=--max-old-space-size=4096 node \
  scripts/benchmarks/shared-experience-cold-recovery.mjs differential \
  --out docs/performance/shared-experience-cold-recovery-differential.json
```

- **A/B 定义与交替顺序**：A = `git archive 7b622529...` 的基线 `lib/`，读取基线实现构建的
  **无新索引**夹具；B = 当前工作树 `lib/`，读取同一夹具的字节拷贝，并在测量前通过候选的显式
  离线入口 `installToolScopeIndexes()` 安装两个索引（安装耗时/CPU/索引页单独记录）。
  每个 `(round, side, workload)` 在独立 Node 子进程中运行（`--max-old-space-size=4096`）；
  每轮顺序交替 `A,B` / `B,A`。两侧在每个工作负载前都使用各自独立的工作副本（写工作负载）
  或原始夹具（只读工作负载），逻辑 `stats()` 写入前后逐轮断言相等。
- **样本数与首轮口径**：每侧每个工作负载 **30 个有效样本**（5 轮 × 6 样本），**不丢弃任何预热
  或首轮样本**。原始 JSONL 保留 `round/order/side/sample/globalSample/processFresh/coldProcess/
  firstInProcess/eventMs/fifthEventMs/recoveryWritten` 等字段。汇总另列：
  - `firstRound`：第 0 轮全部样本（每侧 6 个，单列，避免被后续热页缓存平均掉）；
  - `firstInProcess`：每个子进程的首个样本（open 模式每轮 1 个，每侧 5 个；cold 模式每进程
    只有一个样本，每侧 30 个）。
- **Collector 事件路径**：每个 worker 挂载两个真实 Cordis `Context`（各自 `applyCollector`，
  各自一条 SQLite 连接）到同一临时经验库，按样本索引交替使用两个 Context。每个样本使用新的
  未命中/命中目标（工具名由 digit-free token 生成，避免知识 identity 把数字折叠成同一 scope）。
  `collector-five-*` 计时完整五次 `tools/result` 干净成功；`collector-five-cold-*` 每个样本一个
  全新子进程（打开库后立即处理五次成功，无预热）；`collector-sixth-*` 先在同一目标上建立五次
  成功，再计时第六次成功（同目标后续成功，不期望再查询/写入）。
- **冷热条件**：同机、同 Node、同参数、同输入字节副本，热页缓存为主；首轮/首样本包含首次
  进程访问的冷启动成本并单独报告。没有清空操作系统页缓存，也没有把预热后的数字称为冷启动。
- **写与打开成本**：`write-failure-all-failure` 每次计时一条新的 `recordFailure`（含索引维护）；
  `write-recovery-sparse-hit` 每次计时一条带 `expectedFailureId` 的 `recordToolRecovery`（含
  写入事务内的有效失败守卫查询与恢复行合并）；`open-all-failure` 计时
  `openSharedExperience() + stats() + close()`。
- **代码调试/环境**：Node `v26.15.0`、`darwin-arm64`、APFS；正式 run 期间没有并行基准/验收。
  证据 JSONL 2340 行（13 workloads × 3 scales × 30 samples × 2 sides）。
  `docs/performance/*.json` 被仓库 `.gitignore` 忽略，作为本机汇总留存；入库的是原始逐样本
  [shared-experience-cold-recovery.samples.jsonl](shared-experience-cold-recovery.samples.jsonl)。

### 2.1 合成夹具构造

夹具由基线 `lib/` 的 `openSharedExperience()` 创建 schema 2，再以该库的模板生成：

- 先用**生产 API** 各写一条模板：`recordFailure({code:'CODE_RUN_FAILED'})`（actionable）、
  `recordFailure({code:null})`（generic）、`recordFailure({code:'INVALID_ARGS'})`（caller-input）、
  `recordToolRecovery()`、`recordDegradation()`、`recordConclusion()`。
- 再关闭 store，直接在一个 SQLite 事务里按生产 canonical 正文结构扩展模板行：每行拥有唯一
  `knowledgeKey`、唯一 `eventId`/`eventIds`、确定的 `FIXED_TIME = 2026-01-01T00:00:00.000Z`、
  递增 `revision` 与对应 `events` 账本行。夹具构建跳过逐条提交的 fsync（仅用于生成只读/基准输入）；
  被测读写路径仍走真实生产实现。夹具行数严格为 100 / 10,000 / 100,000。
- 工作负载夹具：
  - `all-failure`：全部是不同 scope 的 actionable 工具失败行；查询目标不存在（全失败未命中）。
  - `mixed`：每 10 行约 4 actionable failure、1 generic、1 caller-input、2 结论、1 tool recovery、
    1 tool degradation，全部不同 scope；查询目标不存在（混合类型未命中）。
  - `hotspot`：30 个热点 scope 各占约 20% 总行数的一批同 scope 工具失败行（旧→新为多条
    actionable、generic、caller-input），其余为不同 scope 干扰行；查询命中热点 scope。
  - `sparse-hit`：30 个稀疏命中目标各在最早 revision 有 1 条 actionable 工具失败，其余为不同
    scope 干扰行（深历史命中 + 恢复写入路径）。
  - 每行 `lastSeen` 固定为过去时间，因此真实 `Date.now()` 严格晚于失败，命中场景的第五次成功
    会实际写入恢复事件；worker 记录 `recoveryWritten`，汇总两侧 `recoveryWrites=30/30` 命中。

## 3. 100,000 行主结果

下表为 5 轮 × 6 样本 = 每侧 30 样本汇总（墙钟毫秒；`A→B 倍率` = A / B）。
`open` = 已打开进程中的新目标；`cold` = 每样本全新进程首次访问。`fifth` 是完整五次中的第五次
事件耗时（其余四次是纯内存计数，通常 <0.01 ms）。

| 工作负载 | A P50 | B P50 | P50 倍率 | A P95 | B P95 | P95 倍率 | 第五次 A→B P50（倍率） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `collector-five-open-all-failure` | 304.993 | 0.107 | **2855.7x** | 321.892 | 1.809 | **177.9x** | 304.910 → 0.069（4419.0x） |
| `collector-five-open-mixed` | 318.647 | 0.107 | **2969.7x** | 321.774 | 1.792 | **179.6x** | 318.578 → 0.066（4841.6x） |
| `collector-five-open-hotspot` | 890.850 | 2.926 | **304.5x** | 895.401 | 6.463 | **138.6x** | 890.721 → 2.864（311.0x） |
| `collector-five-open-sparse-hit` | 891.180 | 0.617 | **1444.8x** | 894.295 | 3.960 | **225.8x** | 891.106 → 0.563（1581.7x） |
| `collector-five-cold-all-failure` | 308.157 | 1.776 | **173.5x** | 311.553 | 1.827 | **170.5x** | 307.833 → 1.498（205.5x） |
| `collector-five-cold-mixed` | 322.696 | 1.781 | **181.2x** | 325.942 | 1.801 | **180.9x** | 322.374 → 1.502（214.7x） |
| `collector-five-cold-hotspot` | 893.979 | 6.502 | **137.5x** | 905.535 | 6.650 | **136.2x** | 893.690 → 6.214（143.8x） |
| `collector-five-cold-sparse-hit` | 894.374 | 3.945 | **226.7x** | 902.181 | 4.016 | **224.6x** | 894.081 → 3.654（244.7x） |

- 挑战目标为 100k 未命中 p50 ≤31.08 ms、p95 ≤36.98 ms（按探索基线 10x 折算）。实测首次访问
  完整五次成功 p50 **1.776 ms**、p95 **1.827 ms**；已打开进程新目标 p50 **0.107 ms**、
  p95 **1.809 ms**，均远低于挑战值，且 A/B 配对中位数倍率：open-all-failure P50 2852.8x /
  P95 221.4x；cold-all-failure P50 172.8x / P95 173.2x。
- 命中场景的基线 A 更慢（约 890 ms），因为第五次成功会依次执行有效失败查询、恢复查询和
  恢复写入事务内的守卫失败查询，三次旧实现都扫描 100k 行；B 把这三处 scope 查找都变成索引
  精确查找，仍保留三次真实查询/一次真实恢复提交，没有跳过守卫或复用过期内存事实。
- 第五次事件单独看：open-all-failure P50 304.910 → 0.069 ms（4419x），p95 321.773 → 1.527 ms
  （210.8x）；cold-all-failure P50 307.833 → 1.498 ms（205.5x），p95 311.203 → 1.545 ms
  （201.4x）。

### 3.1 首轮与进程首个样本（不丢弃、单列）

| 工作负载（100k） | 首轮 6 样本 A P50 → B P50（倍率） | 首轮 P95 A → B（倍率） | 进程首样本 A P50 → B P50（倍率） | 进程首样本 P95 A → B（倍率） |
| --- | ---: | ---: | ---: | ---: |
| `open-all-failure` | 312.098 → 0.109（2852.8x） | 592.979 → 1.633（363.2x） | 303.067 → 1.797（168.7x，5 个） | 606.488 → 2.048（296.1x） |
| `open-mixed` | 318.490 → 0.108（2938.1x） | 338.491 → 1.396（242.5x） | 316.953 → 1.789（177.1x，5 个） | 338.614 → 1.815（186.5x） |
| `open-hotspot` | 892.706 → 2.859（312.3x） | 895.924 → 5.542（161.7x） | 888.095 → 6.435（138.0x，5 个） | 890.347 → 6.548（136.0x） |
| `open-sparse-hit` | 890.032 → 0.612（1454.5x） | 892.513 → 3.172（281.4x） | 885.536 → 3.952（224.1x，5 个） | 887.544 → 4.002（221.8x） |
| `cold-all-failure` | 309.204 → 1.789（172.9x） | 650.640 → 2.110（308.4x） | 308.157 → 1.776（173.5x，30 个） | 311.553 → 1.827（170.5x） |
| `cold-mixed` | 324.266 → 1.775（182.7x） | 536.404 → 1.794（299.1x） | 322.696 → 1.781（181.2x，30 个） | 325.942 → 1.801（180.9x） |
| `cold-hotspot` | 893.805 → 6.484（137.9x） | 901.462 → 6.556（137.5x） | 893.979 → 6.502（137.5x，30 个） | 905.535 → 6.650（136.2x） |
| `cold-sparse-hit` | 894.374 → 3.964（225.7x） | 897.817 → 4.014（223.7x） | 894.374 → 3.945（226.7x，30 个） | 902.181 → 4.016（224.6x） |

说明：A 的第 0 轮首个样本在 100k 全失败场景出现 682 ms（cold 场景 764 ms），随后同轮样本
回落到约 305 ms；这是首次进程访问叠加首次读取大库的冷启动/页缓存成本，已原样纳入 30 样本
汇总并在此单列。B 首样本约 2.1 ms 主要来自每进程首次准备 SQLite 语句；后续样本复用已准备
语句（open 模式中位数 0.107 ms）。没有丢弃首个样本，也没有用预热后的数字替代首轮。

## 4. 100 / 10,000 趋势、10,000 主结果与后续成功

| 规模 | 工作负载 | A P50 | B P50 | P50 倍率 | A P95 | B P95 | P95 倍率 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | `collector-five-open-all-failure` | 0.375 | 0.105 | 3.57x | 1.963 | 1.720 | 1.14x |
| 100 | `collector-five-open-mixed` | 0.381 | 0.105 | 3.62x | 1.991 | 1.715 | 1.16x |
| 100 | `collector-five-open-hotspot` | 1.508 | 0.589 | 2.56x | 4.636 | 3.837 | 1.21x |
| 100 | `collector-five-open-sparse-hit` | 1.530 | 0.551 | 2.77x | 4.619 | 3.822 | 1.21x |
| 100 | `collector-five-cold-all-failure` | 1.964 | 1.705 | 1.15x | 2.000 | 1.737 | 1.15x |
| 100 | `collector-five-cold-mixed` | 1.987 | 1.708 | 1.16x | 2.016 | 1.738 | 1.16x |
| 100 | `collector-five-cold-hotspot` | 4.662 | 3.870 | 1.20x | 4.803 | 3.948 | 1.22x |
| 100 | `collector-five-cold-sparse-hit` | 4.617 | 3.829 | 1.21x | 4.739 | 3.885 | 1.22x |
| 10,000 | `collector-five-open-all-failure` | 30.671 | 0.105 | **291.8x** | 31.942 | 1.732 | **18.5x** |
| 10,000 | `collector-five-open-mixed` | 32.277 | 0.107 | **302.8x** | 33.697 | 1.736 | **19.4x** |
| 10,000 | `collector-five-open-hotspot` | 90.002 | 0.816 | **110.3x** | 91.707 | 4.140 | **22.2x** |
| 10,000 | `collector-five-open-sparse-hit` | 90.326 | 0.560 | **161.4x** | 91.788 | 3.827 | **24.0x** |
| 10,000 | `collector-five-cold-all-failure` | 32.354 | 1.721 | **18.8x** | 32.766 | 1.761 | **18.6x** |
| 10,000 | `collector-five-cold-mixed` | 33.725 | 1.717 | **19.6x** | 34.183 | 1.732 | **19.7x** |
| 10,000 | `collector-five-cold-hotspot` | 92.229 | 4.133 | **22.3x** | 92.968 | 4.170 | **22.3x** |
| 10,000 | `collector-five-cold-sparse-hit` | 92.390 | 3.831 | **24.1x** | 93.848 | 3.901 | **24.1x** |
| 10,000 | `collector-sixth-open-all-failure` | 0.0225 | 0.0121 | 1.86x | 0.0546 | 0.0390 | 1.40x |
| 10,000 | `collector-sixth-open-sparse-hit` | 0.0326 | 0.0163 | 2.00x | 0.0645 | 0.0499 | 1.29x |
| 100,000 | `collector-sixth-open-all-failure` | 0.0451 | 0.0119 | 3.79x | 0.0831 | 0.0430 | 1.93x |
| 100,000 | `collector-sixth-open-sparse-hit` | 0.0352 | 0.0173 | 2.03x | 0.1739 | 0.0519 | 3.35x |

- 100 行绝对耗时都在亚毫秒到几毫秒，受进程/连接准备与小样本噪声影响，P50 只有 1.15–3.6x；
  100 行场景没有 100k 那样的扫描成本，不属于挑战目标，但所有结果均无行为差异。
- 10k 已全面达到 ≥10x（miss/hits 18x–303x）；100k 全部主要场景 136x–2970x。
- 第六次/同目标后续成功在两侧都接近纯事件派发成本（0.012–0.045 ms P50，P95 0.04–0.17 ms）；
  它不再访问共享库，B 的差异主要来自更少的进程/测量噪声，绝对收益很小，且没有重复扫描或写入。

## 5. 附带成本：存储、安装、打开、写入与并发连接

### 5.1 夹具大小、索引增量与离线安装（100k）

| 夹具 | 主库字节（未索引） | 主库 MiB | 两索引增量（字节 / MiB / 占比） | `dbstat` 两索引 | 离线安装中位数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `all-failure` | 220,291,072 | 210.09 | 4,055,040 / 3.87 / 1.84% | 4,050,944 + 4,096 | 1,733 ms |
| `mixed` | 302,641,152 | 288.62 | 2,801,664 / 2.67 / 0.93% | 2,797,568 + 4,096 | 1,585 ms |
| `hotspot` | 220,254,208 | 210.05 | 4,616,192 / 4.40 / 2.10% | 4,612,096 + 4,096 | 1,744 ms |
| `sparse-hit` | 220,311,552 | 210.11 | 4,767,744 / 4.55 / 2.16% | 4,763,648 + 4,096 | 1,746 ms |

10k 夹具主库 20.99–28.84 MiB，索引增量 0.26–0.45 MiB（0.89%–2.16%），安装约 174–179 ms；
100 行主库 0.24–0.32 MiB，索引增量 8 KiB，安装约 3.0–4.2 ms。异常行索引在所有规范夹具中
始终只有 1 页 4,096 B；主要增量是 scope 索引。安装是显式离线操作，会取得写锁并扫描一次
`knowledge`；100k 约 1.6–1.75 秒，期间其他入口并发写入会按既有契约以
`E_EXPERIENCE_MIGRATION_BUSY` 拒绝（可重试）。

### 5.2 普通打开、失败写入与恢复写入

| 规模 | 工作负载（每侧 30 样本） | A P50 | B P50 | P50 变化 | A P95 | B P95 | P95 变化 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | `open-all-failure` | 0.646 | 0.628 | -2.82% | 1.421 | 1.434 | +0.91% |
| 100 | `write-failure-all-failure` | 0.288 | 0.298 | +3.40% | 3.362 | 3.432 | +2.08% |
| 100 | `write-recovery-sparse-hit` | 0.696 | 0.399 | -42.66% | 3.902 | 3.756 | -3.74% |
| 10,000 | `open-all-failure` | 0.748 | 0.792 | +5.98% | 1.658 | 1.700 | +2.52% |
| 10,000 | `write-failure-all-failure` | 0.291 | 0.327 | +12.36% | 3.303 | 3.440 | +4.14% |
| 10,000 | `write-recovery-sparse-hit` | 30.559 | 0.389 | -98.73% | 34.435 | 4.021 | -88.32% |
| 100,000 | `open-all-failure` | 2.162 | 2.163 | +0.03% | 3.432 | 3.522 | +2.63% |
| 100,000 | `write-failure-all-failure` | 0.263 | 0.297 | +12.99% | 3.321 | 3.424 | +3.10% |
| 100,000 | `write-recovery-sparse-hit` | 304.939 | 0.397 | **-99.87%** | 309.073 | 4.101 | **-98.67%** |

- **普通打开**：B 只多一次只读 `sqlite_master` 索引存在性查询；100k 主库 P50 2.162 → 2.163 ms
  （+0.03%），P95 +2.63% 在噪声内；10k P50 +0.045 ms（相对 +5.98%）来自稍大的索引副本与打开
  固定成本，绝对值很小；没有启动时建索引或后台扫描。
- **失败写入**：新索引由 SQLite 在 `knowledge` INSERT/UPDATE 时自动维护。100k 单条新失败写入
  P50 0.263 → 0.297 ms（约 +0.035 ms，+12.99%），P95 +3.10%；10k +12.36% P50 / +4.14% P95；
  100 行 +3.4%。这是持续代价，绝对量低于 0.04 ms/条（本机热盘），但相对比例超过 5%，需要在
  适用边界中明确声明；写入仍保持同步 COMMIT 语义与相同事件/知识行。
- **恢复写入**：`write-recovery-sparse-hit` 计时真实 `recordToolRecovery()`（含事务内守卫有效失败
  查询与恢复行合并）。100k P50 304.939 → 0.397 ms（768.5x），P95 309.073 → 4.101 ms（75.4x）；
  10k P50 30.559 → 0.389 ms（78.5x）；100 行也因守卫路径减少扫描而 -42.66%。
- **内存与 CPU**：100k 所有工作负载峰值 RSS 约 51–64 MiB（A/B 差异在数 MiB 内，主要为进程
  高水位噪声）；例如 `collector-five-open-all-failure` CPU 中位数 305.161 → 0.218 ms。
- **共享连接并发访问**：Collector 工作负载始终使用两个真实 Cordis Context、两条独立 SQLite
  连接交替访问同一临时库（每个样本在 `context` 字段记录 0/1）；没有出现锁冲突或丢事实，两侧
  逻辑 `stats()` 逐轮一致。本轮没有测高并发多写者争用、长时间 WAL 竞争或冷盘/低内存设备。

## 6. 正确性、差分与兼容性证据

- **实现差分**：`shared-experience-cold-recovery.mjs differential` 实跑 **117 / 117 相等，failed 0**。
  覆盖：
  - 基线 #170 无索引夹具 vs 候选无索引副本 vs 候选离线安装索引副本，在 4 类夹具上比较
    `latestToolFailure()`、`discover()`、`recall()`、`stats()`、最终
    `planEvolutionCandidates()` 候选/拒绝/排序；
  - 写入路径：新失败、较新失败、带绑定守卫的恢复、写入后的 stats/records/plan 归一化逐字段相等；
  - 畸形/不规则行：缩进 JSON、重复 scope、嵌套 marker、非法 JSON、BLOB 正文在两边返回相同值或
    相同错误（索引路径回退到原扫描，不是静默跳过）；
  - schema 1：冻结 v0.2.4 opener 建库，候选离线安装索引后两侧读/恢复写入结果一致；
  - Collector 完整事件路径：基线实现与候选索引副本在固定假时钟下执行失败+连续成功，比较写入
    后的 stats、记录语义投影与 planner 结果（`collector:full-five-path` 相等）。
- **定向回归**（放在既有相关测试文件中）：
  - `test/review-fix-tool-recovery.test.mjs` 新增：新库创建两索引且读不改字节；索引/未索引逐字段
    比较未命中、单条/多 scope、actionable/generic/caller 混合、恢复绑定、同毫秒/较新/过期恢复、
    失败分母 metrics、计划结果；守卫恢复写与 stale 拒绝；畸形/不规则行回退与错误等价；大量同
    scope 记录；历史 schema 1 无索引库可直接工作并显式安装索引后继续恢复；冻结 opener 写入后
    当前实现可读。
  - `test/shared-experience-migration.test.mjs` 新增：`installToolScopeIndexes()` 在 schema 1/2
    上 dry-run 只读、幂等、不改版本/表/数据、不写备份、能力不变、二次安装字节不变、可
    `DROP INDEX` 回退；拒绝忙库/未知版本/错误形状/同名异定义索引/生成列并保留现场；CLI
    `--install-tool-scope-indexes` 的 JSON/dry-run/human/互斥/冻结 schema 1 opener 写入。
- **已执行命令与结果**：
  - 定向：
    `node --max-old-space-size=4096 --test test/review-fix-tool-recovery.test.mjs test/shared-experience.test.mjs \
    test/shared-experience-conclusion.test.mjs test/shared-experience-migration.test.mjs \
    test/shared-experience-schema-v2.test.mjs test/shared-experience-v2-verification.test.mjs \
    test/shared-experience-prepared-equivalence.test.mjs test/experience-degradation.test.mjs \
    test/experience-evolution-lifecycle.test.mjs` → **225 / 225 通过**；
    追加同 scope 测试后 `test/review-fix-tool-recovery.test.mjs` → **33 / 33 通过**。
  - 全量：`NODE_OPTIONS=--max-old-space-size=4096 npm test` → **tests 2983, pass 2976, fail 0,
    skipped 7, todo 0**。
  - 打包一致性：`npm run pack:check` → **17 项全部通过**（development successor of the pinned
    release；分发改动的 `/README.md`、`lib/shared-experience*.js`、
    `scripts/migrate-experience-store.mjs` 已先本地提交，未修改固定发布产物）。
  - 正式基准与差分命令见 §2；原始逐样本证据 2340 行已入库。

## 7. 门槛判定

| 门槛 | 实测 | 结论 |
| --- | --- | --- |
| 100k 未命中完整五次成功 P50 提升 ≥10x | open 304.993 → 0.107 ms（2855.7x）；cold 308.157 → 1.776 ms（173.5x）；mixed 同量级 | 通过 |
| 100k 未命中完整五次成功 P95 提升 ≥10x | open 321.892 → 1.809 ms（177.9x）；cold 311.553 → 1.827 ms（170.5x）；mixed 同量级 | 通过 |
| 100k 命中/热点/稀疏场景 P50、P95 均 ≥10x | open/cold hotspot、sparse-hit 最小 136.2x、最大 1444.8x | 通过 |
| 10k/100k 无行为差异 | 差分 117/117 相等；定向测试与全量测试全绿 | 通过 |
| 历史无索引库兼容、显式离线安装/回退 | 单元 + 差分 + 基准夹具（A 无索引、B 离线安装副本）；schema 1/2、冻结 opener、幂等/dry-run/拒绝/回退均通过 | 通过 |
| 附带成本合理 | 索引增量 0.93%–2.16%；100k 离线安装 1.6–1.75 s；打开无实质变化；失败写入 P50 +12.99%（+0.035 ms）但 P95 +3.10%；恢复写入 768x 加速 | 通过（失败写入相对成本与历史库需显式安装为边界） |

## 8. 适用边界与剩余风险

- **历史库必须显式安装才受益**：长期已有 schema 1/2 库普通打开不会自动补建索引，查询仍走原
  全表扫描；B0 控制与差分证明无索引时行为逐字段一致但无加速。操作者需停止入口后运行
  `dsh-evolution-experience-migrate --install-tool-scope-indexes`。新库自动带索引。
- **离线安装成本/锁**：100k 约 1.6–1.75 秒全表构建，期间持有写锁；并发写者按既有契约得到
  `E_EXPERIENCE_MIGRATION_BUSY`。`--dry-run` 只读、不改主库字节。
- **失败写入维护成本**：新增的两个索引在每条 `knowledge` 写入时自动维护；100k/10k 单条失败写入
  P50 上升约 12–13%（约 +0.035 ms/条），P95 +3–4%。该成本低于恢复查询收益几个数量级，但并非
  零成本；高频纯失败写入且从不触发恢复查询的负载收益较小。
- **不规则标记行会关闭快路径**：只要库里存在任意带 `"issueType":"tool failure"/"tool recovery"`
  与 `"scope":` 标记但不符合规范 JSON 唯一键布局的持久行（损坏、手工构造、嵌套/重复键），
  `knowledge_tool_scope_irregular` 会令后续查询回退到原来的全表扫描，保证结果/错误等价但失去
  加速；需要操作者修复或处置这些未知状态记录，不会自动删除或猜测。
- **热点 scope 成本**：索引把扫描范围缩小到同一 `(issueType, scope)` 的 canonical 行，但该
  scope 自身行数很多时仍会读取/物化这些行（100k hotspot 每目标约 666 行，B 仍快 136x–304x）。
  如果未来真实分布出现单个 scope 远超本夹具的行数，收益会随该 scope 行数增长而收窄。
- **测量边界**：合成夹具按生产 canonical 模板扩展但均匀分布；未证明真实用户库分布。Node
  26.15.0 / darwin-arm64 / 热页缓存为主；未测冷盘、低内存、多进程强写锁竞争、>100k 行或长期
  运行后的 WAL/页碎片。RSS 为整进程高水位，不主张内存下降。密码、签名与安全机制未在本次
  分析、修改或测量范围内。

## 9. 复现与证据文件

- 原始逐样本 JSONL（入库）：
  [shared-experience-cold-recovery.samples.jsonl](shared-experience-cold-recovery.samples.jsonl)
  （2340 行；包含全部 scale/workload/round/side/sample 与事件细分、恢复写入标记、RSS、fixture 字节）。
- 本机汇总 JSON（被 `.gitignore` 忽略，不提交）：
  `docs/performance/shared-experience-cold-recovery.json` 与
  `docs/performance/shared-experience-cold-recovery-differential.json`。
- 脚本与模式：
  `scripts/benchmarks/shared-experience-cold-recovery.mjs` 的 `run` / `differential` / `worker` /
  `fixture` 模式；全部临时目录只在 `os.tmpdir()` 下创建并在 `finally` 清理，不删除调用方
  `--base-tree`，不触碰正式 `DSH_HOME`、`event-bridge.key` 或真实用户数据。
- 相关用户文档：`README.md` 的“共享经验库 schema 2 与一次性迁移”小节记录新库自动创建、旧库显式
  `--install-tool-scope-indexes`、校验与回退方式。
