# `evolution_propose` 已证无效策略检查（`findConclusions()`）长期规模基准与结论部分索引

受理目标：降低长期积累经验后 `evolution_propose` 检查策略是否已被证明无效的等待时间。
基线：`main` 的 `e021cc4180f8c64997e9d6e3229b425550ec3bdc`（本机 `origin/main`）。
**结论：接受候选——固定结论 marker 写为 SQL 常量字面量，新库创建结论部分索引
`knowledge_conclusions_recent`，已有库通过显式离线命令可选安装。所有正确性与性能门槛通过。**

上一版以 NO CHANGE 结案时的主要阻断是“部分索引属于 schema 变更、历史库无收益、没有真实的
`findConclusions()`/`propose()` 闭环证据”。本版按修订后的 SPEC 实现并重新取证：索引只由**新库创建**
或**显式离线命令**安装，普通打开/读写/迁移路径绝不补建；历史无索引库保持原全表扫描语义与结果；
旧 baseline 代码可以打开、读和写带索引的 schema 1/2 库。上一版“索引违反 schema 约束所以 NO CHANGE”
的结论撤回，改由下面的实测数据决定。上一版留下的 A/A 数据文件
（`evolution-propose-conclusion-latency-1k-10k.samples.jsonl` 等）仅作为历史基线复现记录保留。

本文只记录本机开发阶段实测数据，不是发布产物或宿主验收声明。所有合成夹具都在 `os.tmpdir()`
下由基准脚本自行创建并删除；没有访问正式 `DSH_HOME`、正式经验库、`event-bridge.key` 或用户数据。

## 1. 实现与不变式

- `lib/shared-experience.js`
  - 固定结论标记 `CONCLUSION_MARKER = '"issueType":"experiment-conclusion"'` 与部分索引定义
    `CONCLUSION_INDEX_SQL = "CREATE INDEX knowledge_conclusions_recent ON knowledge(revision) WHERE instr(body, '<marker>') > 0"`
    各自只有一份常量，查询、新库创建与离线安装共用同一字符串。
  - `findConclusions()` 保留全部谓词、排序、窗口上限、`scanned`/`considered`/`scoped`/`truncated`
    与错误语义；只把固定结论 marker 作为 SQL 字符串字面量（无调用方输入、无注入面），scope 与
    strategy 指纹仍参数绑定。索引存在时 SQLite 选择部分索引；不存在时查询计划仍是原来的
    `SCAN knowledge USING INDEX knowledge_recent`，结果逐字段一致。
  - 新库创建 schema 2 的同一条 DDL 中创建该索引（空表，无全表扫描）。已有库普通打开**不创建索引、
    不写 schema**；不改变 schema 1/2 表结构、`user_version`、迁移或启动行为，没有后台任务/扫描。
- `lib/shared-experience-migration.js` / `scripts/migrate-experience-store.mjs`
  - 新增显式离线入口 `installConclusionIndex(root, { dryRun, busyTimeoutMs })` 与 CLI 选项
    `--install-conclusion-index`（可与 `--dry-run` / `--json` 配合）。
  - 在单个 `BEGIN IMMEDIATE` 事务内幂等创建索引；支持 schema 1 和 schema 2，不转换 schema 1，
    不改表结构/`user_version`，不写备份，不删除数据；`DROP INDEX knowledge_conclusions_recent`
    即可回退。`--dry-run` 只读不改库。未知版本、任一表（`events`/`knowledge`/`clock`）的完整列、声明类型、隐藏/生成列（`PRAGMA table_xinfo` 中 `hidden != 0`）或 STRICT/WITHOUT ROWID 形状不符、同名但定义不符的索引拒绝并保留现场（`--dry-run` 与 live 安装均如此）；
    写锁竞争映射为 `E_EXPERIENCE_MIGRATION_BUSY`。
  - 原有 schema 1→2 迁移行为、备份、校验、`VACUUM` 与幂等契约未变。
- 兼容性：schema 校验只检查表名（`clock,events,knowledge`）与事件表形状，不新增表；旧 baseline
  （`e021cc4`）与冻结的 v0.2.4 schema 1 opener 都能打开、读、写带索引的库，`user_version` 不变；
  旧代码写入时 SQLite 会自动维护已有索引。

## 2. 复跑方法与口径

基准脚本：

- [evolution-propose-conclusion-latency.mjs](../../scripts/benchmarks/evolution-propose-conclusion-latency.mjs)
  - `run`：每个 `(round, side, workload)` 一个独立 Node 子进程（`--max-old-space-size=4096`），
    每侧预热 **3** 次、采样 **9** 次，**7** 轮，顺序交替 `A,B,B0` / `B0,B,A`。
    - `A`：基线 `e021cc4` 的真实 `lib/`，读基线构建的**无索引**夹具副本。
    - `B`：当前工作树真实 `lib/`，读同一夹具副本的一份拷贝，并在测量前通过候选的文档化离线入口
      `installConclusionIndex()` 安装部分索引（安装耗时单独记录）。
    - `B0`：当前工作树真实 `lib/`，读与 A 相同的**无索引**夹具（历史库控制；`write`/`write-conclusion`
      不跑 B0）。
    - 每轮断言 A/B/B0 的完整返回值指纹（含 `matches`/`best`/`records`/`propose` 完整结果，忽略
      `experimentId`/`proposal.createdAt` 两个随机/墙钟字段）与 `stats()` 完全一致；写工作负载还
      断言确定性 `events` 摘要与 knowledge key 摘要一致；写入类夹具字节大小不作为逻辑状态比较。
  - `differential`：基线 vs 候选真实实现完整返回值/错误深比较（有索引与无索引、schema 1/2、未知
    版本、历史负结论、不同策略、未知/不同版本、畸形记录、窗口边界、propose 同策略拒绝/不同策略
    允许、确定性写入、读不改 schema）。
  - 夹具构建使用基线实现（因此被测代码打开的是既有数据库）；写工作负载在独立新临时库中创建
    （A 基线新库无索引；B 候选新库自带索引）。
  - 修正了失败时的临时根清理：脚本创建的全部夹具/子进程临时根都登记在 `owned` 并在 `finally`
    清理；调用方提供的 `--base-tree` 从不删除。
- [evolution-propose-conclusion-candidates.mjs](../../scripts/benchmarks/evolution-propose-conclusion-candidates.mjs)
  - SQL 改写候选（GLOB / LIKE / 单 `instr` 下界）、语义反例；部分索引安装/查询/存储成本；写入成本
    改为独立子进程交替多轮（7 轮 × 每轮每侧 3 预热 + 9 样本 × 100 条事实）；启动成本；所有索引后
    查询从**第一个样本**起就与基线结果深比较。
- 原始逐样本 JSONL（已跟踪）：
  - [evolution-propose-conclusion-index-1k-10k.samples.jsonl](evolution-propose-conclusion-index-1k-10k.samples.jsonl)
    （1,000 + 10,000 行，6,174 行样本）
  - [evolution-propose-conclusion-index-100k.samples.jsonl](evolution-propose-conclusion-index-100k.samples.jsonl)
    （100,000 行，3,087 行样本）
- 汇总/差分/候选 JSON（脚本同目录产出；仓库 `.gitignore` 忽略 `docs/performance/*.json`，本机留存）：
  `evolution-propose-conclusion-index-1k-10k.json`、`evolution-propose-conclusion-index-100k.json`、
  `evolution-propose-conclusion-index-differential.json`、`evolution-propose-conclusion-index-candidates.json`。

合成夹具按 SPEC：`recordFailure({ id, type:'tool/error', code:'ENOENT', target:'tool:noise_<i>' })`，
固定 seed 1，`knowledge` 恰好为 1,000 / 10,000 / 100,000 行；查询 target `tool:read`、
`strategyFingerprint: 'aaaaaaaaaaaaaaaa'`、applicability
`{ dsh: '0.3.0-rc.1', cordis: '1.0.0', evolution: '1.0.0' }`、默认窗口 500。工作负载：

| 工作负载 | 夹具 | 预期 / 说明 |
| --- | --- | --- |
| `query-miss` | N 行 noise | 未命中；有索引时不扫无关行 |
| `query-recent-hit` | N-1 noise + 最新 1 条 no-benefit 结论 | 最近命中 |
| `query-deep-hit` | 最旧 1 条 no-benefit 结论 + N-1 noise | 历史深处命中 |
| `query-different-strategy` | 最新 1 条同 target 不同指纹结论 + N-1 noise | 同目标不同策略 |
| `query-full-window` | N-500 noise + 500 条匹配结论 | `considered=500`、`scoped=500`、`truncated=false` |
| `query-over-window` | N-600 noise + 600 条匹配结论 | `considered=500`、`scoped=600`、`truncated=true` |
| `discover` | 同 noise | 对照：`discover({window:500})` |
| `recall` | 同 noise | 对照：`recall({problem:'read'})` |
| `startup` | 同 noise | `openSharedExperience()` + `stats()` + `close()` |
| `propose-miss` | 同 noise | 完整 `EvolutionOrchestrator.propose()`，返回 proposed |
| `propose-recent-hit` / `propose-deep-hit` | 对应结论指纹为 propose 策略指纹 | 必须返回 `strategy-already-proven-ineffective` |
| `propose-different-strategy` | 同 target 其他策略 | 必须仍允许 proposed |
| `propose-full-window` / `propose-over-window` | 500 / 600 条匹配结论 | 必须返回 `strategy-already-proven-ineffective` |
| `write` | 每次独立临时库，预置 200 行 | 每次计时样本写 100 条新 `recordFailure` |
| `write-conclusion` | 每次独立临时库，预置 200 行 | 每次计时样本写 100 条新 `recordConclusion`（索引维护生效） |

完整 `propose` 使用隔离临时 promotion 根与合成经验库，最小 `ctx` 驱动真实
`EvolutionOrchestrator.propose()`；主指标为调用墙钟与 `process.cpuUsage()`，另记每进程峰值 RSS、
主库字节与索引占用。

环境：Node `v26.15.0`、`darwin-arm64`、apfs、热页缓存；`run` 期间没有并行基准/验收。

## 3. 正确性与兼容性证据

`evolution-propose-conclusion-index-differential.json`：**114 / 114 项完全相等，failed 0**，覆盖：

- schema 1（`user_version=1`）与 schema 2（`user_version=2`）：未索引候选 vs 基线、**索引副本**候选 vs
  基线的完整 `findConclusions` 返回值深比较（`source/scanned/considered/scoped/truncated/matches/best`
  逐字段、顺序、计数）；schema 状态中除新增的 `knowledge_conclusions_recent` 索引外逐字段一致；
- 未知版本读取、不同版本、同目标不同策略、归一化 target、历史负结论（adopted→no-benefit→neutral
  覆盖后仍按 `effectiveConclusionDecision` 还原）、`window` 取 1/2/500/0/负数/非数字/5000 截断、
  `discover`、`recall`、非法 target/fingerprint 错误；
- 畸形记录（无效 JSON、非 cordis 策略、转义 marker、乱序 marker、内嵌 NUL、BLOB body），有索引与
  无索引的 `find`/`discover` 结果或错误逐字段一致；
- 完整 `propose` 门禁：同版本同策略必须返回 `strategy-already-proven-ineffective`，不同策略与不同
  根因仍允许；schema 1/2、无索引/有索引两侧一致；
- 旧 baseline 代码打开带索引库：schema 1/2 上旧代码读、写（`recordFailure` + `recordConclusion`）与
  无索引库的结果及落盘事件/知识行逐字节一致，`user_version` 不变，索引仍在；候选随后打开可读到
  旧代码写入的结论；
- 未知 `user_version=3` 两侧都以 `E_EXPERIENCE_SCHEMA` 拒绝且不修改数据库；
- 确定性写入（fake clock）后的事件账本与 canonical `knowledge` 行逐字节相等；B 新库有索引、A 新库
  无索引且其余逻辑状态相同；
- 所有读取前后 `sqlite_master`、`user_version`、行数完全不变（`schemaChecks`：schema 2 与 schema 1
  各 1 项，`changedByReads: false`）。

定向回归（实跑）：

```text
node --max-old-space-size=4096 --test \
  test/shared-experience-conclusion.test.mjs \
  test/experience-evolution-lifecycle.test.mjs \
  test/autonomous-continuity.test.mjs \
  test/shared-experience-schema-v2.test.mjs
=> tests 119, pass 119, fail 0, skipped 0
```

全部 shared-experience 相关测试（`test/shared-experience*.test.mjs`、
`test/review-fix-shared-experience-migration*.test.mjs`、`test/r13-shared-experience-equivalence.test.mjs`）：

```text
=> tests 100, pass 100, fail 0, skipped 0
```

新增覆盖（放在既有测试文件中）：新库含部分索引且 `user_version=2`；`EXPLAIN QUERY PLAN` 有索引时
`SCAN knowledge USING INDEX knowledge_conclusions_recent`、无索引时 `USING INDEX knowledge_recent`；
有/无索引对未命中、历史深处命中、满/超窗口、不同策略、未知/不同版本、历史负结论、畸形记录逐字段
深比较；读取不改数据库字节；离线安装幂等、dry-run 不改文件、schema 1/2 均可且不改
`user_version`/表集合/数据、无备份、可 `DROP INDEX` 回退；未知版本/错误形状/同名异定义索引拒绝并
保留现场；写锁竞争 `E_EXPERIENCE_MIGRATION_BUSY`；CLI human/JSON/dry-run；schema 1 安装后冻结
v0.2.4 opener 仍可打开并写入。生成/隐藏列拒绝覆盖 schema 1/2 的 `knowledge`（VIRTUAL 与 STORED）、
schema 1/2 的 `events` 与 `clock`，拒绝时主库字节不变且不安装索引。本次纠偏只收紧离线安装器的
形状校验（改用 `PRAGMA table_xinfo` 并拒绝隐藏/生成列），未改动索引查询、写入或启动热路径，因此
§4–§6 的端到端基准仍然适用，无需重跑。

## 4. 100,000 行主规模 A/B/B0 结果

原始逐样本见 100k JSONL；下表为 7 轮 × 每侧 9 样本汇总。A = 基线 `e021cc4`（无索引），
B = 当前工作树（索引副本），P50/P95 为墙钟毫秒，CPU 为中位数毫秒，RSS 为峰值 MiB，B0 为历史无索引
控制侧 P50（括号内为相对 A 的 P50 变化，仅用于证明历史库无额外收益）。

| 工作负载 | A P50 | B P50（变化） | B0 P50（变化） | A P95 | B P95（变化） | A/B CPU | A/B RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `query-miss` | 282.498 | 0.075 (-99.97%) | 282.308 (-0.07%) | 296.842 | 0.105 (-99.96%) | 282.564 / 0.128 | 52.1 / 52.2 |
| `query-recent-hit` | 282.910 | 0.091 (-99.97%) | 282.816 (-0.03%) | 285.217 | 0.123 (-99.96%) | 282.975 / 0.131 | 52.3 / 52.2 |
| `query-deep-hit` | 282.459 | 0.092 (-99.97%) | 282.746 (+0.10%) | 283.625 | 0.124 (-99.96%) | 282.573 / 0.132 | 52.3 / 52.3 |
| `query-different-strategy` | 282.181 | 0.078 (-99.97%) | 282.529 (+0.12%) | 283.170 | 0.108 (-99.96%) | 282.211 / 0.131 | 52.1 / 52.1 |
| `query-full-window` | 274.077 | 5.151 (-98.12%) | 272.852 (-0.45%) | 275.924 | 5.333 (-98.07%) | 274.214 / 5.393 | 72.5 / 72.6 |
| `query-over-window` | 274.438 | 5.736 (-97.91%) | 274.278 (-0.06%) | 276.280 | 6.023 (-97.82%) | 274.808 / 5.926 | 72.5 / 72.5 |
| `discover` | 3.291 | 3.268 (-0.71%) | 3.306 (+0.46%) | 3.662 | 3.665 (+0.07%) | 3.509 / 3.511 | 75.9 / 75.9 |
| `recall` | 14.717 | 14.706 (-0.08%) | 14.669 (-0.33%) | 17.587 | 17.803 (+1.23%) | 17.228 / 17.234 | 142.1 / 142.0 |
| `startup` | 1.829 | 1.841 (+0.61%) | 1.840 (+0.60%) | 2.038 | 2.035 (-0.16%) | 1.862 / 1.868 | 50.8 / 50.7 |
| `propose-miss` | 298.060 | 15.428 (-94.82%) | 297.979 (-0.03%) | 321.131 | 17.363 (-94.59%) | 303.561 / 19.211 | 148.4 / 148.5 |
| `propose-recent-hit` | 298.448 | 15.547 (-94.79%) | 297.915 (-0.18%) | 308.204 | 18.006 (-94.16%) | 304.438 / 21.761 | 147.3 / 147.1 |
| `propose-deep-hit` | 298.757 | 15.628 (-94.77%) | 297.632 (-0.38%) | 303.420 | 18.183 (-94.01%) | 301.884 / 19.151 | 147.7 / 148.0 |
| `propose-different-strategy` | 298.098 | 15.668 (-94.74%) | 298.412 (+0.11%) | 302.311 | 17.986 (-94.05%) | 302.693 / 21.878 | 148.7 / 148.1 |
| `propose-full-window` | 295.695 | 25.923 (-91.23%) | 295.233 (-0.16%) | 299.672 | 28.552 (-90.47%) | 300.317 / 30.882 | 155.2 / 155.1 |
| `propose-over-window` | 296.914 | 27.535 (-90.73%) | 297.381 (+0.16%) | 318.608 | 29.840 (-90.63%) | 300.869 / 31.922 | 155.0 / 155.1 |
| `write`（100 条/样本） | 10.686 | 10.921 (+2.20%) | — | 11.380 | 11.488 (+0.95%) | 7.829 / 8.048 | 62.3 / 62.2 |
| `write-conclusion`（100 条/样本） | 18.275 | 19.075 (+4.38%) | — | 19.953 | 20.608 (+3.28%) | 15.535 / 16.068 | 64.7 / 64.9 |

- 100k 夹具大小约 **220.3 MB**；B 索引副本仅增加 4,096 B（0 条结论）或 12,288 B（500/600 条
  结论），主库字节变化见 §6。
- 所有 11 个 fixture 的 100k 离线建索引耗时中位数 **383.4 ms**（范围 375.3–385.3 ms，CPU 同量级）；
  1k 约 **5.7 ms**、10k 约 **38.8 ms**。
- B0 控制侧在全部 1k/10k/100k 工作负载上相对 A 的最大 P50 偏差为 **1.4%**，平均接近 0，证明历史
  无索引库仅靠查询字面量改写没有可报告的收益，需要显式安装索引。

## 5. 1,000 / 10,000 行趋势与对照

下表为 A/B P50 毫秒（B 相对 A 变化）；完整逐样本在 1k-10k JSONL。

| 工作负载 | 1k A | 1k B（变化） | 10k A | 10k B（变化） |
| --- | ---: | ---: | ---: | ---: |
| `query-miss` | 2.681 | 0.061 (-97.72%) | 27.660 | 0.063 (-99.77%) |
| `query-recent-hit` | 2.694 | 0.079 (-97.08%) | 27.269 | 0.078 (-99.71%) |
| `query-deep-hit` | 2.704 | 0.077 (-97.14%) | 27.210 | 0.080 (-99.71%) |
| `query-different-strategy` | 2.678 | 0.066 (-97.53%) | 27.268 | 0.066 (-99.76%) |
| `query-full-window` | 6.454 | 4.715 (-26.95%) | 30.386 | 4.808 (-84.18%) |
| `query-over-window` | 6.617 | 5.175 (-21.79%) | 30.617 | 5.322 (-82.62%) |
| `discover` | 2.831 | 2.855 (+0.87%) | 2.877 | 2.894 (+0.59%) |
| `recall` | 7.144 | 7.174 (+0.41%) | 14.654 | 14.693 (+0.26%) |
| `startup` | 0.560 | 0.564 (+0.82%) | 0.680 | 0.674 (-0.81%) |
| `propose-miss` | 10.082 | 7.471 (-25.90%) | 43.013 | 15.168 (-64.74%) |
| `propose-recent-hit` | 10.114 | 7.475 (-26.09%) | 43.267 | 15.358 (-64.51%) |
| `propose-deep-hit` | 10.108 | 7.489 (-25.91%) | 42.987 | 15.257 (-64.51%) |
| `propose-different-strategy` | 10.229 | 7.572 (-25.97%) | 43.320 | 15.530 (-64.15%) |
| `propose-full-window` | 20.010 | 18.332 (-8.39%) | 51.791 | 25.636 (-50.50%) |
| `propose-over-window` | 21.333 | 20.012 (-6.19%) | 53.098 | 27.200 (-48.77%) |
| `write` | 10.637 | 10.916 (+2.62%) | 10.720 | 10.923 (+1.89%) |
| `write-conclusion` | 18.231 | 19.013 (+4.29%) | 18.261 | 19.166 (+4.96%) |

- 1k 的相对收益小于 10k/100k 是因为窗口路径（500 条）本身很小，索引固定开销与 JS 解析/排序占比
  更高；但均有显著改善且无退化门槛问题。
- 1k `startup` 的 P95 为 0.643 → 0.742 ms（+15.29%，绝对值约 0.1 ms，样本很小）；P50 +0.82%、
  7 轮配对中位数 +0.59%，不构成稳定退化；10k/100k 与候选脚本 startup 均 <1%（候选脚本单独一轮为
  +3.91%，仍 <5%）。其余非目标路径 `discover`/`recall` 在全部规模最大 P50 变化 <1.75%。

## 6. 写入、启动、存储与安装成本

### 6.1 写入成本（交替 A/B 多轮）

A = 基线新库（无索引），B = 候选新库（schema 2 自带索引）。每个样本批量 100 条事实，7 轮 ×
每侧 9 样本，交替顺序；写入的 `events` 内容摘要、knowledge key 摘要与 `stats()` 每轮逐字节相等。
100k 运行逐轮 P50（毫秒）与变化：

| 轮次 | 顺序 | `write` A → B（变化） | `write-conclusion` A → B（变化） |
| ---: | --- | --- | --- |
| 0 | A,B,B0 | 10.916 → 10.972 (+0.51%) | 18.283 → 19.229 (+5.17%) |
| 1 | B0,B,A | 10.747 → 10.981 (+2.19%) | 18.231 → 18.903 (+3.69%) |
| 2 | A,B,B0 | 10.578 → 10.886 (+2.92%) | 18.241 → 18.960 (+3.94%) |
| 3 | B0,B,A | 10.659 → 10.885 (+2.12%) | 18.242 → 18.991 (+4.11%) |
| 4 | A,B,B0 | 10.564 → 10.884 (+3.03%) | 18.518 → 19.141 (+3.37%) |
| 5 | B0,B,A | 11.191 → 11.042 (-1.34%) | 19.401 → 19.292 (-0.56%) |
| 6 | A,B,B0 | 10.520 → 10.864 (+3.27%) | 18.163 → 19.038 (+4.82%) |

- 100k 汇总：`write` P50 +2.20%、P95 +0.95%、CPU 中位数 7.829 → 8.048、配对中位数 +2.19%；
  `write-conclusion` P50 +4.38%、P95 +3.28%、CPU 15.535 → 16.068、配对中位数 +3.94%。
- 1k / 10k 汇总：`write` P50 +2.62% / +1.89%（配对中位数 +2.26% / +1.99%）；`write-conclusion`
  P50 +4.29% / +4.96%（配对中位数 +4.45% / +4.06%，CPU 配对 +4.53% / +4.52%）。
- 候选脚本独立进程交替复跑（7 轮 × 每侧 3 预热 + 9 样本 × 100 条，共 63 样本/侧）：
  `write` 中位数 +2.14%、P50 +2.14%、P95 -2.07%、CPU 中位数 +2.29%、配对中位数 +2.50%；
  `write-conclusion` 中位数 +4.36%、P50 +4.36%、P95 +3.79%、CPU 中位数 +4.62%、配对中位数 +4.20%。
  写入成本稳定低于 5% 门槛，但结论写入接近门槛（索引维护对失败行也会执行一次部分谓词求值，对结论
  行额外插入索引项）。

### 6.2 启动成本

100k A/B 的 `openSharedExperience() + stats() + close()`：P50 1.829 → 1.841 ms（+0.61%），
P95 2.038 → 2.035 ms（-0.16%），配对中位数 +0.80%，CPU 中位数 1.862 → 1.868 ms；1k +0.82%、
10k -0.81%。候选脚本交替启动对比：1.969 → 2.045 ms（+3.91%，21 样本/侧）。普通打开已有索引库
不做任何 DDL 或扫描，启动成本变化在测量噪声/小幅以内。

### 6.3 存储与离线建索引成本

| 项 | 主库字节 | `knowledge_conclusions_recent`（dbstat） | 说明 |
| --- | ---: | ---: | --- |
| 新空库（候选 schema 2） | 28,672 | 4,096 | 创建即带索引，空表无扫描 |
| 100k noise（无结论） | 220,286,976 → 220,291,072 | 4,096 | 安装索引后仅增加 4,096 B |
| 100k、含 500 条结论 | 220,286,976（100k noise 无索引参考，不含这 500 条）→ 222,400,512 | 12,288 | 索引项 500 条约占 3 页；主库增量主要是新增知识行 |
| 10k、含 600 条结论 | 23,285,760 → 23,298,048 | 12,288 | 命中路径 31.1 → 4.93 ms（-84.1%） |

离线安装一次成本：100k 行 11 个夹具中位数 **383.4 ms**（范围 375.3–385.3 ms；候选脚本单独安装
378.5 ms / 387.0 ms）；1k 约 5.7 ms、10k 约 38.8 ms。安装是显式离线操作，会取得写锁并扫描
`knowledge` 一次；不写备份、不删除数据、不改 `user_version` 或表结构。

## 7. 候选分析与反证（保留）

`evolution-propose-conclusion-index-candidates.json` 仍在同一 100k 夹具上验证并保留反例：

| 变体 | 100k 查询中位数 ms | 相对 `instr` 3 谓词 | 查询计划 |
| --- | ---: | ---: | --- |
| `instr` 3 谓词（基线） | 274.57 | — | `SCAN knowledge USING INDEX knowledge_recent` |
| `instr` 常量字面量 + 2 参数 | 273.15 | -0.52% | 同上（无索引时） |
| `GLOB` 3 谓词 | 169.10 | **-38.41%** | 同上 |
| `LIKE`（`case_sensitive_like=ON` + `ESCAPE`） | 170.87 | **-37.77%** | 同上 |
| 单 `instr`（不可等价，仅下界） | 275.36 | +0.29% | 同上 |
| 单 `GLOB`（不可等价，仅下界） | 164.51 | -40.09% | 同上 |

- GLOB/LIKE 仍达不到 ≥50% 门槛，且语义不等价：合法结论 JSON 前带原始 NUL 时 `instr` 命中并按
  `E_EXPERIENCE_CORRUPT_RECORD` 拒绝损坏记录，GLOB/大小写敏感 LIKE 跳过该行给出完整空答案；
  默认 LIKE 还会折叠 ASCII 大小写。候选实现只接受对损坏记录同样拒绝的 `instr` 谓词。
- 部分索引安装后 100k 未命中查询 0.028 ms（计划改用 `knowledge_conclusions_recent`）；从第一个
  样本起逐样本与基线结果深比较相等；10k/600 条结论命中路径 31.1 → 4.93 ms（-84.1%，
  `considered=500, scoped=600, truncated=true` 不变，逐样本深比较相等）。
- 语义反例在真实生产 `findConclusions()` 上验证：无索引与有索引都应拒绝 NUL 损坏行（均返回
  `E_EXPERIENCE_CORRUPT_RECORD`）。

## 8. 门槛判定

| 门槛 | 实测 | 结论 |
| --- | --- | --- |
| 100k `query-miss` P50 降 ≥50% | 282.498 → 0.075 ms（-99.97%） | 通过 |
| 100k `propose` P50 减 ≥100 ms 且 P95 不退化 | `propose-miss` 298.060 → 15.428 ms（减 282.63 ms，-94.82%），P95 321.131 → 17.363 ms（-94.59%）；命中/窗口路径同量级改善 | 通过 |
| 1k/10k 查询无 >5% 稳定退化 | 全部查询路径显著改善（1k -21.8%～-97.7%，10k -82.6%～-99.8%） | 通过 |
| 已有命中路径无 >5% 稳定退化 | `recent-hit`/`deep-hit`/`different-strategy`/`full`/`over-window` 全部改善 | 通过 |
| 写入无 >5% 稳定退化 | 100k `write` +2.20% / `write-conclusion` +4.38%（配对中位数 +2.19%/+3.94%）；1k/10k 配对中位数 +2.26%/+4.45%、+1.99%/+4.06%；候选脚本 +2.50%/+4.20%；均 <5% | 通过 |
| 启动无 >5% 稳定退化 | 100k +0.61%（配对 +0.80%），1k +0.82%，10k -0.81%，候选脚本 +3.91% | 通过 |
| 正确性无差异 | 差分 114/114 相等；定向回归 119/119、全部 shared-experience 测试 99/99 | 通过 |
| 兼容性/不变量 | schema 1/2、旧 baseline 读写带索引库、冻结 v0.2.4 schema 1 opener、读不改 schema、离线安装幂等/拒绝未知/忙/不删数据均已验证 | 通过 |

## 9. 收益边界与剩余风险

- **历史库需要显式安装才收益**：已有长期库（schema 1 或 2）普通打开不会自动建索引，查询仍走原
  `knowledge_recent` 扫描（B0 控制与基线无差别）；操作者需运行一次
  `dsh-evolution-experience-migrate --install-conclusion-index`。新库自动带索引。不强制迁移、不启动
  全库重建、无后台扫描/定时器。
- **写入成本**：失败行写入也会评估一次部分谓词，结论写入还需维护索引项；结论写入成本约 +4%，
  接近 5% 门槛，长期或不同存储介质上可能变化；未测冷盘、低内存设备、并发写者或超过 100k 行。
- **安装成本/锁**：显式离线安装 100k 行约 0.38 s 全表扫描并持写锁；与其他入口并发时以
  `E_EXPERIENCE_MIGRATION_BUSY` 拒绝（可重试），需先退出入口或接受重试。`--dry-run` 只读。
- **存储**：空库/无结论 100k 库索引 4 KiB，每 500–600 条结论约 12 KiB（dbstat 整页分配）；主库增量
  主要来自新增知识行本身。
- **兼容与回退**：旧插件（`e021cc4` 及冻结 v0.2.4 schema 1 opener）可正常打开/读写带索引库，
  `user_version` 与表集合不变；不删除数据、不写备份，回退只用 `DROP INDEX knowledge_conclusions_recent`
  （SQLite 自动维护已有索引，旧代码写入后索引仍一致）。
- **测量边界**：Node 26 / darwin-arm64 / 热页缓存 / 合成均匀分布（每个 noise 独立 target）；RSS 是
  整进程高水位，未主张内存下降，两侧 RSS 基本持平。未测冷盘、并发写、>100k 行或真实用户数据分布。

## 10. 复现命令

```sh
# 1k / 10k 与 100k 主基准（A=基线未索引副本，B=候选索引副本，B0=候选未索引控制）
NODE_OPTIONS=--max-old-space-size=4096 node scripts/benchmarks/evolution-propose-conclusion-latency.mjs run \
  --scales 1000,10000 --rounds 7 --warmup 3 --samples 9 \
  --out docs/performance/evolution-propose-conclusion-index-1k-10k.json \
  --samples-out docs/performance/evolution-propose-conclusion-index-1k-10k.samples.jsonl
NODE_OPTIONS=--max-old-space-size=4096 node scripts/benchmarks/evolution-propose-conclusion-latency.mjs run \
  --scales 100000 --rounds 7 --warmup 3 --samples 9 \
  --out docs/performance/evolution-propose-conclusion-index-100k.json \
  --samples-out docs/performance/evolution-propose-conclusion-index-100k.samples.jsonl

# 完整差分（有/无索引、schema 1/2、畸形记录、窗口边界、propose 门禁、旧 baseline 读写索引库、写入等价）
NODE_OPTIONS=--max-old-space-size=4096 node scripts/benchmarks/evolution-propose-conclusion-latency.mjs differential \
  --out docs/performance/evolution-propose-conclusion-index-differential.json

# 候选分析/反证（SQL 改写、部分索引安装/查询/写入/启动/存储成本、语义反例）
NODE_OPTIONS=--max-old-space-size=4096 node scripts/benchmarks/evolution-propose-conclusion-candidates.mjs \
  --out docs/performance/evolution-propose-conclusion-index-candidates.json

# 定向回归与全部 shared-experience 测试
NODE_OPTIONS=--max-old-space-size=4096 node --test \
  test/shared-experience-conclusion.test.mjs test/experience-evolution-lifecycle.test.mjs \
  test/autonomous-continuity.test.mjs test/shared-experience-schema-v2.test.mjs
NODE_OPTIONS=--max-old-space-size=4096 node --test \
  test/shared-experience.test.mjs test/shared-experience*.test.mjs \
  test/review-fix-shared-experience-migration*.test.mjs \
  test/r13-shared-experience-equivalence.test.mjs
```

历史库安装索引（隔离环境示例）：

```sh
node scripts/migrate-experience-store.mjs --root <store-dir> --install-conclusion-index --dry-run --json
node scripts/migrate-experience-store.mjs --root <store-dir> --install-conclusion-index --json
```

基准脚本只清理自己创建的临时根（`--base-tree` 与调用方拥有的夹具路径从不删除），不访问正式
`DSH_HOME`、正式经验库或 `event-bridge.key`。
