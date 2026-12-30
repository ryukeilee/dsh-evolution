# dsh-evolution 主链路代码审查与修复（SPEC）

- 文档状态：设计契约（planning 阶段）。本文件只定义目标、范围、方案要点、分工与验收，不表示任何修复、测试或回归已经实现或执行。
- 仓库基线：`HEAD` = `15c5b46156242a3c92d76baea9c562c7f1afca4b`（`main`，基线简称 `15c5b46`）；目标分支 `t3/main-chain-review-fixes`，隔离 worktree（本机路径已脱敏）。
- 证据边界：以下问题来自 5 路只读 research 的静态阅读与临时脚本复核；本 SPEC 编写前只做了只读 `grep`/`sed` 复核 `file:line`，未运行测试、未运行真实宿主验收，未读取正式 `DSH_HOME`、`event-bridge.key`、正式经验库、会话或用户数据。行号均指向上述基线；后续行号漂移时以对应符号与语义定位为准。
- 目标读者：后续 test / builder / review / Lead。

## 1. 目标

用户原话：

> “那就对 dsh evolution 的主链路做个代码审查…查出问题就直接修复…我看看这个工作流满意不”。

对应到本任务的可交付目标：

1. 对当前 `main` 的**主链路**做有证据的代码审查并直接修复已确认缺陷：领域存储（脱敏与知识身份）→ 晋升/证据/统计/归档 → 共享经验与规划 → 诊断与统一审查，共 **4 簇 17 项**（`A1–A3`、`B1–B6`、`C1–C3`、`D1–D5`）。
2. 修复只针对可复现、可判定反例的缺陷；正常路径的持久化字节、API 形状、默认行为与既有已测语义保持兼容（有意改变的仅限缺陷反例本身）。
3. 不扩大为架构重构或新功能：不改变 schema、工具面、授权边界、晋升门禁、宿主兼容范围，不触碰正式用户数据。
4. 按团队流程完成 `test → builder（每簇独立 worktree，T/C 提交）→ Lead 集成 → 独立审核 → 全量验证 → push / PR / 合并` 的完整交付，用实际执行结果说明该工作流可用；外部写入与正式数据操作只在获得明确授权后由 Lead 执行。

预期结果：凭据不再从领域存储的 Error 路径落盘；共享引用（DAG）不再被误判为环而丢失或漂移知识身份；probe 的非无损值与统计区间不再制造假收益；晋升 journal 清理不再因崩溃留下永久拒绝目录；伪造 journal 不能借 `stageDir` 删除自身证据；canary 证据可从归档 Markdown 恢复；病态版本与结论排序/指标上限在写入与读取间一致；诊断与统一审查在 usage、迁移清单、host 状态和敏感/无界输出上保持一致且 fail-closed。

## 2. 范围与不做

### 2.1 范围（预期改动文件集合）

- 领域存储簇（A）：`lib/dockyard-domain/memory.js`、`lib/dockyard-domain/observation.js`、`lib/dockyard-domain/knowledge.js`。
- 晋升/证据/统计簇（B）：`lib/orchestrator.js`。
- 共享经验/规划簇（C）：`lib/shared-experience.js`、`lib/experience-recall.js`。
- 诊断/统一审查簇（D）：`lib/diagnostics.js`、`lib/self-evolution-review.js`。
- 对应既有测试文件（优先并入现有模块测试；只有跨模块、独立 fixture 等充分理由才新增测试文件）。
- 本 SPEC：`docs/spec/main-chain-review.md`。

实际交付不得出现上述之外无关模块的改动；若某个汇总/对照 fixture（如 `test/fixtures/diagnostics.mjs`）因测试一致性必须同步，须在提交说明中给出理由并保持只读语义。

### 2.2 不做

- 不改变共享经验库 schema（v1/v2、`user_version`、表结构、迁移器、离线索引安装）、事件/任务协议或知识六维身份定义本身；不新增/修改持久化字段格式（B6 仅补齐既有 `renderExperimentArchive` 已定义的 `## Canary` 段与解析；B4/B5 只在既有 journal 格式内收紧清理方式与边界；C1 仅对病态版本序列化消除不可解析截断，正常版本字节不变）。
- 不改变 12 个工具面与注册、参数、错误码语义、授权与显式 `confirmation`、Host-only 晋升、八项无条件门禁与条件门禁、自主观察者限制、advisory evaluator、信任根与 guard；不增加自动批准/自动晋升路径。
- 不改变宿主兼容范围、`peerDependencies`、CI 矩阵、官方 bundle/profile 接入方式；不新增宿主接口依赖、不 patch 官方源码、不复制实现到宿主 `node_modules`。
- 不触碰正式 `DSH_HOME`、`event-bridge.key`、正式经验库、正式发布记录、正式 session/日志/用户数据；不运行 `--repair`、导入、启停、升级、卸载等正式 profile 写操作；测试全部使用临时目录与合成凭据/数据。
- 不扩到 `lib/dockyard-domain/continuous/`、`governance/` 等未接线模块；不新增定时器、轮询、后台扫描、watcher、后台模型调用或跨调用缓存；不建第二套运行时/registry/planner/脱敏规则副本（A1 复用既有唯一脱敏边界）。
- 不做无关重构、格式化或依赖升级；不新增 npm 依赖；不删除、跳过或削弱现有测试；只更新那些因修复缺陷而必须同步的旧断言/对照 oracle，并在提交中说明原因。
- 不手工编辑 `release/`、`manifest.json`、`SHA256SUMS`；不执行 `npm run release:publish`、npm 发布、tag、GitHub Release；PR/合并等外部写入由 Lead 在明确授权与 TEAM 流程下完成。

## 3. 问题与方案要点（按四簇）

### 3.1 簇 A：领域存储脱敏与知识身份（A1–A3）

| ID | 基线位置 | 缺陷与反例 | 修复要点 |
| --- | --- | --- | --- |
| A1 | `lib/dockyard-domain/memory.js:136`（对照 `observation.js:43`） | `redact()` 的 `Error` 分支直接保留 `value.message` 原文；错误消息里带 `api_key=ak_...`、`sk-...`、Bearer 等凭据形态时会原样进入 `state.json` / 领域记录，违反不变量 8；`observation.js` 已对 Error 文本走脱敏 | 让 Error 的 `message` 经过既有唯一凭据文本边界（优先复用 `lib/error-boundary.js` 的纯函数 `redactCredentialShapes`，纯函数无 I/O、无循环依赖；不另建规则表），保持 `{ name, message, code }` 投影形状；短的非敏感消息逐字节不变，超长/命中凭据按既有 fail-closed 边界处理且不抛错。`observation.js` 现有文本脱敏不重构 |
| A2 | `lib/dockyard-domain/memory.js:130-138`、`lib/dockyard-domain/observation.js:34-45` | `redact()` 用同一个 `WeakSet` 只 `add` 不 `delete`；同一非循环共享对象（DAG）第二次出现被折叠为 `"[Circular]"`，导致合法数据丢失、字段缺失 | 改为“祖先栈”语义：进入对象递归时加入，离开（含异常路径用 `finally`）时移除；只有当前祖先链上的真正环返回 `"[Circular]"`，非循环共享引用按 JSON 语义在两处都完整展开。保留敏感键、`Date`、`Error`、数组过滤、`Object.fromEntries` 的 `__proto__` 自有属性语义 |
| A3 | `lib/dockyard-domain/knowledge.js:176-199`（`compactValue`） | 同样的祖先 `WeakSet` 只增不减；同一语义载荷“带共享引用”与“经过一次 JSON 往返（共享变两份）”得到的 `compactValue` / `knowledgeKey` 不同，违反不变量 12 的身份一致性 | 与 A2 同一祖先栈修复；无共享引用/无环输入的排序键、深度上限 4、易变键过滤、`__proto__` 自有键写法与输出逐字节不变；共享 DAG 与 JSON 往返前后得到相同 key |

验收反例与测试方向：

- A1：构造合成 `Error`（如 `api_key=ak_test_...`、`Authorization: Bearer ...`）写入 memory/领域记录，断言 `state.json` 与 DTO 不含原始凭据；非敏感短 Error 消息字节不变；`observation.js` 行为不变。
- A2：`{ left: shared, right: shared }`（`shared = { x: 1 }`）两处都保留 `{ x: 1 }`；真正自环/互环仍为 `"[Circular]"`；带 `__proto__` 自有键与普通对象快照不变。
- A3：上述共享载荷与 `JSON.parse(JSON.stringify(payload))` 的 `knowledgeKey` 相同；不含共享引用的既有固定产物/差分基线逐字节不变；`__proto__` 身份测试继续通过。

优先测试文件：`test/domain-input-observation-redaction.test.mjs`、`test/domain-storage/` 与 `test/dockyard-domain/` 下既有 memory/knowledge 身份与 `__proto__` 测试（如 `test/dockyard-domain/knowledge-proto-key-identity.test.js`、`knowledge-identity-equivalence.test.js`）、`test/failure-memory-integrity.test.mjs`、`test/memory-integrity-cold-archive.test.mjs`。

### 3.2 簇 B：晋升 / 证据 / 统计 / 归档（B1–B6）

#### B1：普通 probe 的非无损值路径

- 位置：`lib/orchestrator.js:4254-4295`（`probeResultRow`，尤其 `:4294`）。
- 缺陷：当 `step.expectedDigest` 不存在、`probeLosslessSnapshot(value)` 返回 `ok:false` 时，仍把原始 `value` 传给 `stableJson()`。`BigInt`/`symbol`/函数等会抛错并被外层记为普通 `PROBE_EXECUTION_FAILED` 真实失败（可把 baseline 读成失败、candidate 读成成功来伪造收益）；`Date` 经 `stableJson` 退化成 `"{}"`，使 control 的不同返回值摘要相同、错误通过一致性门。
- 修复要点：
  - 保留合法的**无值成功**路径：`value === undefined` 时仍返回 `isError:false, valueDigest:null`（与既有 `{ isError:false }` 语义一致）。
  - 对 `value !== undefined && !whole.ok`，不再对原始值调用 `stableJson`；统一返回 `{ isError: true, code: "PROBE_VALUE_NOT_LOSSLESS", valueDigest: null, outputBytes: null, outputUnmeasurable: true, transportSucceeded: true }`（与 `expectedDigest` 分支一致），不向外抛错。
  - `whole.ok` 的成功路径继续只用已捕获的快照计算 digest；既有无损 probe 的样本字段与 digest 字节不变。
- 测试：`test/review-fix-probe-result-lossless.test.mjs` 等补充无 `expectedDigest` 的 BigInt/Date/函数/宿主代理 getter 反例，断言得到上述样本而不是执行失败、Date control 不再共享摘要；同时保留无值成功与正常 JSON 值用例。

#### B2：小样本置信区间自由度

- 位置：`lib/orchestrator.js:4049`（表定义）、`:4073-4089`（`meanConfidenceInterval`，尤其 `:4082`）。
- 缺陷：`SMALL_SAMPLE_T95` 是 `df = 1..10` 的表（索引 `1..10`），但查询使用 `SMALL_SAMPLE_T95[values.length]`，实际把 n 当成 df，系统性偏窄（如 n=3 用 3.182 而非 4.303），可把不显著正 delta 判成 `workflowBenefit` / task benefit，违反证据权威。
- 修复要点：改为 `SMALL_SAMPLE_T95[values.length - 1] ?? 1.96`；`values.length === 1` 既有退化区间不变；n=2..11 对应 df=1..10；超界仍回退 1.96。不要改阈值、其它统计量或门禁结构。
- 测试：对同一组 delta 断言精确区间（如 `[1,2,3]` 使用 t=4.303，低端由正变非正）；构造旧实现会通过 `interval.low > 0` 而新实现不通过的边界样本，断言 workflow benefit 为 false 且给出统计不足理由；n=10/11 与 n=1 的边界；现有其它统计测试按新数学结果校准并说明原因。

#### B3：普通 probe 比较忽略 `outputUnmeasurable`

- 位置：`lib/orchestrator.js:4604-4652`（`probeSummary`）、`:4664-4820`（`compareProbeRuns`，`measurementInvalid` 约 `:4789`）。
- 缺陷：`probeSummary` 已汇总 `outputUnmeasurable`，`compareWorkflowProbeRuns` 已把它并入 invalid，但 `compareProbeRuns` 的 `measurementInvalid` 只看 `transportFailed || unmeasured`；普通 probe 带 `outputUnmeasurable` 样本仍可判 `benefit`（B1 修复后这类样本会变成该状态）。
- 修复要点：`measurementInvalid = transportFailed || unmeasured || before.outputUnmeasurable === true || after.outputUnmeasurable === true`；一旦 invalid，`benefit` 与 `repeatable` 为 false，`regression` 强制 false，并追加既有“not comparable”原因（不写永久负面学习）。不改正常比较的字段与收益分类，保留 workflow 比较器的既有行为与汇总标志。
- 测试：`test/review-fix-probe-result-lossless.test.mjs`、`test/benefit-provenance.test.mjs` / `test/experience-evolution-lifecycle.test.mjs` 增加普通 probe 任一侧含 `outputUnmeasurable:true` 的样本，断言 `measurementInvalid:true`、`benefit:false`、`regression:false`；无该标记的普通配对结果保持不变。

#### B4：晋升状态目录清理的崩溃窗口

- 位置：`lib/orchestrator.js:5858-5870`（`removePromotionStateDir`）、`:5990-5996`（`recoverInterruptedPromotion` 的 `committed-pending-cleanup`）、`:6268-6275`（prepare 失败清理 `removeIncompleteStateDir`）、`:10017`（live stable commit）。
- 缺陷：`committed-pending-cleanup` 与 live stable commit 分支直接 `fsp.rm(journal.stateDir, { recursive: true, force: true })`；`fsp.rm` 中途崩溃会留下没有 `journal.json` 的 promotion state 目录，下一次启动 `promotionStateKnown()` 永久拒绝；prepare 失败清理也直接递归删，存在同一崩溃窗口。
- 修复要点：
  - 上述两处删除改为复用 `removePromotionStateDir(journal.stateDir)`：先原子 `rename` 到同级 `<stateDir>.cleanup-<pid>-<uuid>`，使发布目录立即“不存在”，再清理迁移后的副本；清理副本失败只作为有界诊断（`safeErrorDto`）返回/记录，不再阻塞已提交或已回滚事务。
  - rename 自身失败时保留原 state 目录与 journal，不吞掉错误、不假称已清理，让下一次启动按既有分类恢复/重试；保留 `rollbackPromotionJournal` 现有调用行为。
  - prepare 失败清理（仅当本次创建且 `journal.json` 不存在）同样使用先 rename 再删的语义（可复用同一 helper 或抽出同语义小函数），删除前仍须确认没有 journal；若残留无法删除，仅保留 `.cleanup-*` 兄弟目录供诊断，不留下阻塞启动的 state 目录。
  - 不改变 journal 格式、phase 分类、terminal receipt 顺序、target claim 释放或 `promotionStateKnown()` 的拒绝规则。
- 测试：在 `test/orchestrator-durability-promotion-transaction.test.mjs`、`test/orchestrator-integrity-orphan-promotion-state.test.mjs`、`test/orchestrator-durability-stable-commit-evidence.test.mjs` 等既有崩溃/恢复测试中注入 rename/rm 失败或中断，覆盖：`committed-pending-cleanup` 崩溃后下次启动可完成清理；live stable commit 后删除中断不留下无 journal 的 state 目录、不阻止下次启动；prepare 失败清理中断同样不永久拒绝；rename 失败时 journal 仍在并可重试；残留 `.cleanup-*` 只作为诊断、不再被当作活动事务。

#### B5：`checkJournalBoundary` 对 `stageDir` 的宽松包含

- 位置：`lib/orchestrator.js:5535-5565`（`checkJournalBoundary`，`:5543`）；writer 在 `:6325` 始终写 `stageDir: path.join(stateDir, "stage")`。
- 缺陷：目前只要求 `pathWithin(journal.stageDir, paths.promotionStateDir)`，而 `pathWithin(root, root)` 为真，故 `stageDir === promotionStateDir` 被接受。坏/伪造 journal 会让 `rollbackPromotionJournal()` 先 `fsp.rm(journal.stageDir, { recursive: true })` 删掉整个 stateDir（含 journal/backups），随后 rename 失败（`ENOENT`），证据丢失。`pathWithin` 也接受 stateDir 内任意其它子目录作为 stageDir。
- 修复要点：在 `checkJournalBoundary` 中只接受本事务 writer 产生的 stage 目录：当 `journal.stageDir` 出现时必须是字符串，解析后严格等于 `path.resolve(paths.promotionStateDir, "stage")`，明确拒绝与 `promotionStateDir` 相等、其它子目录与逃逸路径；对逃逸/非字符串保留可判定的拒绝 reason（既有测试断言 `stageDir escapes` 的部分保持兼容，新增 reason 说明非本事务 stage 目录）。若兼容历史 journal 允许 `stageDir` 缺席，则缺席即不可删除任何 stage 目录，绝不把缺席解释成可删 stateDir。分类、doctor 与恢复继续共用这一个边界函数；不修改 journal 格式。
- 测试：更新/补充 `test/promotion-journal-boundary.test.mjs`、`test/promotion-journal-phase.test.mjs`、`test/diagnostics.test.mjs`（及 `test/fixtures/diagnostics.mjs` 若为 doctor 对照副本）：合法 `<stateDir>/stage` 通过；`stageDir === stateDir`、其它子目录、逃逸、非字符串均被拒绝；doctor 报 blocked/state-unknown 且不提供 repair；恢复拒绝且不删除 stateDir/journal/backups；既有坏 journal 分类保持拒绝。

#### B6：`archive()` 缺失 `## Canary` 且解析器不读取

- 位置：`lib/orchestrator.js:2152-2214`（`parseArchiveMdEvidence`）、`:2997-3075`（`renderExperimentArchive` 已有条件 `## Canary` 段）、`:11194-11275`（`archive()` 自建 Markdown 无 `## Canary` 段）。
- 缺陷：`archive()`（canary/stable 终止与重放路径的持久 Markdown 来源之一）缺少 `renderExperimentArchive` 已有的 `## Canary` 段；同时 `parseArchiveMdEvidence` 不解析 `## Canary`，`mergeEvidenceSources` 虽会接受 snapshot.canary 但无来源可读。结果 sidecar 缺失时 canary 证据无法从 `archive-md` 恢复，`archive()` 与正式 replay 渲染不一致。
- 修复要点：
  - 在 `archive()` 生成内容中加入与 `renderExperimentArchive` 相同条件（`isObject(canary) && Array.isArray(canary.observations) && canary.observations.length > 0`）和相同字节序列化的 `## Canary` JSON 段，位置与 renderer 一致（Runtime recovery 之后、Failure learning 之前）；canary 取与 sidecar/replay 相同的已投影来源；无 canary 观测时归档字节保持不变。
  - `parseArchiveMdEvidence` 用同一 `extractJsonBlock` 解析 `## Canary`（大小写/标题接受规则与其它段一致，保守：JSON 非法或形状不是对象/缺少 observations 数组时不伪造，视为缺失）；修正“仅有 canary 时返回 null”的空判断，返回 `canary` 字段交给现有 `mergeEvidenceSources` 优先级链恢复。
  - 不改变 `renderExperimentArchive` 既有输出格式，不迁移旧归档；旧无 Canary 归档继续可读。
- 测试：`test/orchestrator-durability-stable-commit-evidence.test.mjs`、`test/archive-md-parser.test.mjs`、`test/evidence-persistence.test.mjs` 等：含 canary 的归档含 `## Canary` 且可解析；删除 sidecar 后仅凭 archive-md 能恢复 canary 并被 replay 使用；同证据下 `archive()` 与 replay renderer 的 Canary 段一致；无 canary 归档逐字节不变；损坏 Canary JSON 不伪造证据。

### 3.3 簇 C：共享经验与规划（C1–C3）

#### C1：结论策略序列化超过维度上限

- 位置：`lib/shared-experience.js:105`（`CONCLUSION_STRATEGY_JSON_BOUND = 360`）、`:197-207`（`conclusionStrategyObject` 只缩短 `approach`）、`:951-959`（写入）、`:1039-1123`（读取/匹配）；`lib/dockyard-domain/knowledge.js:278`（对象维度 `boundedIdentityText(..., 360)`）。
- 缺陷：3 个版本各允许 64 字符；若大量使用 `\` 或 `"`，JSON 转义后仅版本就超过 360；循环把 `approach` 缩到空后仍超限，但函数返回完整对象，随后 `knowledge.js` 的 `dimension()` 把序列化截断并加 `#hash`，`strategy` 不再是合法 JSON。`recordConclusion` 提交成功，但 `findConclusions`/`discover`/`plan` 解析失败，结论永久不可见；同时写入/读取版本匹配无法保证。
- 修复要点：
  - `conclusionStrategyObject` 必须保证最终 `JSON.stringify(value).length <= CONCLUSION_STRATEGY_JSON_BOUND` 且 JSON 可解析；保持现有键集合与排序序列化（`approach / cordis / dsh / evolution / fingerprint / kind`）。
  - 正常版本/正常 approach（序列化 ≤360）的字节输出与当前完全一致。
  - 仅当完整版本仍导致超限时，使用确定性的、读写共用的版本规范化/有界化（例如对超长转义版本做有界缩短或带摘要后缀的规范形式），让写入记录的 `dsh/cordis/evolution` 与 `findConclusions` 用同一函数规范化后的调用方版本相等，从而 `sameApplicability:true`、匹配与去重仍然成立；`eventId` 的 `versionKey` 与 `verifiedApplicability` 使用同一规范版本，保证重放/幂等一致。
  - 不在 `knowledge.js` 放宽 360 维度或改为非 JSON 摘要；不猜测/迁移既有坏行。
- 测试：`test/shared-experience-conclusion.test.mjs` 等新增三个 64 字符含 `\`/`"` 版本的写入→`findConclusions` 匹配（`sameApplicability:true`）→`discover`/经验计划可解析；断言存储 `strategy` JSON 长度 ≤360 且可解析；普通三版本与 approach 的输出逐字节不变；重复写入同结论幂等。

#### C2：晚到旧实质结论被中性行丢弃

- 位置：`lib/shared-experience.js:578-590`（`record()` 的 `older` 分支），结合 `lib/dockyard-domain/knowledge.js:684-688,744`（`mergeKnowledgeEntry` 已按时间选择较新实质结论）。
- 缺陷：当较新的 `old` 是中性行（无 `substantiveDecision/substantiveAt`）而晚到的旧事件是 `adopted`/`no-benefit`/`regression` 时，`older` 分支以 `old` 为准：`old` 没有该字段就 `delete next.substantiveDecision/substantiveAt`，把唯一实质判决丢弃；判决结果依赖写入顺序。
- 修复要点：`older` 分支不得因为较新行是中性行就删除晚到旧行携带的实质判决。保留“最新有效实质判决”：
  - 在 `old` 与本次 `event`（含 legacy 推断）之间，按既有效果/时间比较选出时间更新且合法的实质判决；
  - `old` 已有更新的实质判决时保持 `old` 不被晚到旧事实覆盖；
  - `old` 没有实质判决而晚到事件有合法实质判决时保留该实质判决（中性行不抹掉它）；
  - 两者都无实质判决时保持字段缺席（旧行字节/形状兼容）；legacy 回退推断（`inferLegacySubstantiveConclusion`）继续生效。
  - 不改 ledger 事件身份、顺序/receipt 判定、其它中性字段覆盖规则。
- 测试：`test/shared-experience-conclusion.test.mjs` 等新增：先写 T2 中性再补写更早 T1 `adopted` → 行保持 `adopted` 及 T1 的 `substantiveAt`，`effectiveConclusionDecision`/发现仍为 adopted；反向顺序结果一致；中性写入不抹掉既有实质判决；更旧实质不能覆盖更新实质；legacy 无字段行行为不变。

#### C3：读侧指标投影上限低于写入上限

- 位置：`lib/experience-recall.js:409`（`MAX_PROJECTED_METRICS = 7`）、`:428-455`（`ownMetricEntries`/`projectedMetrics`）；`lib/shared-experience.js:100`（`CONCLUSION_METRICS_LIMIT = 8`）。
- 缺陷：结论写入最多接受 8 项指标，读取/发现投影固定截为 7 项，第 8 项在 `discover`/`recall` 静默丢失，与写入合同不一致。
- 修复要点：将读侧投影上限改为 8，与 `CONCLUSION_METRICS_LIMIT` 对齐（更新注释，说明 probe 2 项、task-coupled 最多 8 项）；保留按键名排序后取前 N 的确定性投影、`Object.fromEntries` 的 `__proto__` 自有键语义和字段形状；写入侧仍最多 8 项，不扩到 9。
- 测试：`test/experience-recall.test.mjs`、`test/shared-experience-conclusion.test.mjs` 等增加 8 指标结论经 `recordConclusion` → `discover`/`recall`/计划投影保留全部 8 项且键排序确定；7 项既有输出不变；第 9 项仍按写入上限被忽略/截断。

### 3.4 簇 D：诊断与统一审查（D1–D5）

#### D1：`usageZerosTrusted` 忽略 `recordsComplete`

- 位置：`lib/self-evolution-review.js:206-212`（`usageZerosTrusted`）、`:1154` 使用处；对照 `lib/capability-usage.js` 的 `classifyUsageProjection` 与 doctor `promotion.usage`。
- 缺陷：只检查 `coverage`、`complete !== false`、`stale !== true`，未检查 `recordsComplete !== false`。当 `complete:true` 但 `recordsComplete:false`（个别记录不可计数/投影不完整）时，零调用被当成“实测零”，产生 `retirementCandidates`；而 doctor 的 `promotion.usage` 将其判为 degraded/incomplete，两个只读面结论冲突。
- 修复要点：`usageZerosTrusted` 增加 `usage.recordsComplete !== false`；不可信时零调用保持 unknown，不进入 `retirementCandidates`，正数调用仍是事实并保留；`usageEvidence`/`signals` 与 doctor 对 incomplete 的分类和说明保持一致。不改变评估/退休授权门槛。
- 测试：`test/self-evolution-review.test.mjs`、`test/evolution-quality-production-signals.test.mjs` 等新增 `complete:true, recordsComplete:false` 的零调用投影 → 不产生 retirement 候选、usage 状态为 incomplete/unknown 且与 doctor `promotion.usage` 一致；`recordsComplete:true` 的既有行为不变。

#### D2：迁移清单的 `legacy-source` 条目缺失/非法 sha256 被静默跳过

- 位置：`lib/diagnostics.js:4145-4220`（`verifyMigrationManifest`，尤其 `:4206-4215`）；`:4245-4305`（`stagingCoveredByPublished`，调用 `verifyMigrationManifest`）。
- 缺陷：`legacy-source/` 条目的 `sha256` 缺失或非法时，`HEX64.test(...)` 为假，直接跳过不可变证据摘要校验；`verifiedPublish` 仍可为 true，doctor 报 ok/verified，违反 fail-closed；虽然 staging 检查还有二次校验，但顶层验证结论不可信，也不应提供 `migration-staging-cleanup` repair。
- 修复要点：对每个 `legacy-source/` 条目强制要求合法 `sha256`（64 位小写 hex，类型为字符串）；缺失/非法/类型错误记为 `problems`（可在证据中增加有界计数/目标列表，名称可增量扩展），使 `verifiedPublish:false`。保留现有 target 路径检查、regular file 检查、digest 比较、不可读列表与 `importId` 校验；`stagingCoveredByPublished` 因 `verifiedPublish=false` 及逐条目校验继续拒绝覆盖，不产生 cleanup repair。合法清单行为与报告字段不变。
- 测试：`test/diagnostics.test.mjs`、`test/diagnostics-archive-streaming.test.mjs`、`test/import-evolution-data.test.mjs` 等补充缺失 sha256、非 hex、非字符串、错误长度条目的反例：`problems` 非空、`verifiedPublish:false`、doctor 不报 ok/verified、无 `migration-staging-cleanup` repair；合法 manifest 结果不变。

#### D3：`statusFromSummary` 未消费 `hostUnavailable`

- 位置：`lib/self-evolution-review.js:1405-1417`（`statusFromSummary`）、`:1388-1394`（记录状态已计入 `summary.hostUnavailable`）。
- 缺陷：`summary.hostUnavailable` 存在但未参与顶层状态链；host-unavailable 记录与 active 行混合时顶层状态落为 `inactive`，与记录状态 `host-unavailable` 及 `restart-consumer` 动作不一致。
- 修复要点：在顶层状态判定中将 `summary.hostUnavailable > 0` 映射为 `restart-required`（与 `summary.restartRequired > 0` 同级，位于 `blocked / pending-revalidation / incompatible` 之后、`verify-host` 之前）；`orphanMounts` 的既有覆盖规则与更强阻塞优先级保持不变。使记录状态、动作与顶层状态一致。
- 测试：`test/self-evolution-review.test.mjs`（含现有 host fact 用例附近）增加 host-unavailable + active 记录组合：`summary.hostUnavailable === 1`、顶层状态为 `restart-required` 而不是 `inactive`、动作仍为 `restart-consumer`；纯 verify-host、blocked、pending-revalidation、incompatible 的既有优先级不变。

#### D4：`promotion.sharing` 证据回显无界且未脱敏的索引 id

- 位置：`lib/diagnostics.js:5032-5034`（把 `index.invalid` 组装进 `problems`）、`:5309`（`invalidRecords: index.invalid`）；对照 `lib/self-evolution-review.js:927-931,1013-1014`（已有有界投影）。
- 缺陷：doctor 的 `promotion.sharing` evidence 原样复制未校验索引中的 `index.invalid` 以及 `problems[].id`，字段长度与列表长度均无界且未脱敏；恶意/畸形发布索引可把超长或含凭据的 id 写入诊断报告。review 已对 id 使用 120 字符上限。
- 修复要点：在 doctor 侧对 `invalidRecords` 与 `problems` 中来自非法索引的条目做与 review 对齐的有界投影：每个 `id`、`reason` 等字符串统一经过既有唯一凭据脱敏入口（`redactCredentialShapes` 或项目内同一边界封装）后截断到 ≤120 字符（reason 也可沿用 80 字符既有上限），非字符串/特殊值投影为 `null` 或安全有界标量；列表本身按既有报告预算截断（不得超过 120 项，并与 review 的 `maxInvalidRecords: 10`/report 上限对齐；保留总数计数以免误报完整）。保持 `problems` 既有语义、blocking 判定和 summary/remediation 不变；合法索引输出形状兼容。
- 测试：`test/promoted-sharing-diagnostics.test.mjs`、`test/self-evolution-review.test.mjs` 等新增：畸形索引含超长 id、合成凭据形 id、超过上限的非法条目数量 → 序列化报告不含原始凭据、所有 id ≤120 字符、列表有界、blocking 与 summary 计数正确、doctor 与 review 对无效条数分类一致；现有长度 1 的非法记录用例继续通过。

#### D5：`state.event-bridge` 的 `unverifiable` 无界且回显原始 writer

- 位置：`lib/diagnostics.js:3616`（收集未验签信封的 `writer`）、`:3660`（evidence 中原样输出 `unverifiable`，其它列表已 `slice(0, 8)`）。
- 缺陷：`unverifiable` 数组未截断，且原样复制未通过 MAC 校验信封的 `writer`；伪造信封可携带 500+ 字符的敏感串/凭据进入 doctor 报告与序列化输出。其它 malformed/conflicts/untrustedWriters 已截断到 8。
- 修复要点：
  - 保留完整内部 `unverifiable` 列表用于 `problems` 计数与 repair 安全判定（`unverifiable.length === 0` 条件不变）。
  - evidence 输出改为有界投影：`unverifiable: unverifiable.slice(0, 8)`；每个条目只保留有界/安全字段：`line` 为有限整数，`sequence` 仅保留有限安全数值（其它投影为 `null`），`writer` 先经唯一凭据脱敏入口再截断到 ≤120 字符（非字符串为 `null`）；与其它列表的 8 项截断保持一致。
  - 不改变 MAC 验证、writer 信任判断、修复建议/`recoverable` 逻辑与 verified 路径证据字段。
- 测试：`test/event-bridge-key-diagnosis.test.mjs`、`test/diagnostics.test.mjs`、`test/diagnostics-streaming-bridge-scan.test.mjs` 等新增：超过 8 条未验签信封 → `evidence.unverifiable.length <= 8`，`problems` 仍报告真实总数，修复门槛不变；writer 为 500+ 字符合成凭据串 → 序列化报告不包含该原文、字段 ≤120；正常空/少量未验签信封与 verified 报告保持原字段语义；`diagnostics-streaming-bridge-scan.test.mjs` 的冻结 oracle 因该安全修复需同步为新的有界/脱敏预期，不得顺带放宽其它字段的比较。

## 4. 假设

- 上述 17 项在基线 `15c5b46` 上可稳定复现；待修复的都是缺陷反例，正常输入（无凭据错误消息、无 DAG 共享、普通版本/结果、无 canary 观测、合法清单、完整 usage 等）的既有输出与字节可通过现有测试或差分固定。
- `lib/error-boundary.js` 为纯函数无宿主依赖、无 I/O，可供 `dockyard-domain/memory.js` 复用而不形成循环依赖；共享脱敏入口不抛错并维持既有有界语义。
- `probeLosslessSnapshot` 已正确区分无损 JSON 快照与非无损值（BigInt/Date/函数/非有限数/带访问器对象等），`probeSummary` 已记录 `outputUnmeasurable`，只需让普通比较与普通 probe 行消费同一事实。
- `SMALL_SAMPLE_T95` 表的索引约定确为 `df=1..10`；任务样本量受既有上限约束（≤10 对，workflow 重复 5..10 内），超界使用既有 1.96 回退不改变边界约定。
- 晋升 writer 唯一持久化 `stageDir = <promotionStateDir>/stage`；现存合法 journal 与该形状一致；`removePromotionStateDir` 的先 rename 后删在状态目录同文件系统内成立，rename 失败时保留 journal 是期望的 fail-closed 行为。
- `renderExperimentArchive` 已有权威 `## Canary` 条件与序列化格式；`mergeEvidenceSources` 已能接收 `canary` 字段，`archive()` 与 `parseArchiveMdEvidence` 只缺同一段的写入/解析。
- C1 的版本规范化可在写入 `recordConclusion` 与读取 `findConclusions` 共用同一纯函数，保证同输入写入/查询相等；旧已存正常记录不变，旧坏行不猜测迁移。C2 的 `mergeKnowledgeEntry` 已按时间保留较新合法实质判决，只需修正 `older` 分支覆盖；C3 的读侧上限是唯一短板，写入侧 8 项限制与排序投影保持。
- `classifyUsageProjection` 已把 `recordsComplete:false`/不完整归类为不可信零值，review 只需补齐同一判定；迁移 manifest 合法样例均带 64 位 hex sha256；`host-unavailable` 的动作与记录状态已存在，仅顶层汇总缺失；现有诊断脱敏/截断工具可复用于 D4/D5。
- 所有测试均在临时目录/隔离 home 中运行，合成凭据、发布记录与归档不触碰正式数据；测试通过集成验证互相独立，不需要真实宿主验收（未改变宿主接口与组合行为）。
- 本任务外部写入（push、PR、合并）按 TEAM/AGENTS 流程由具备授权的 Lead 执行；planning/test/builder/review 只在本地提交与只读检查范围内活动。

## 5. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| A1 改动 memory Error 脱敏可能改变既有持久化错误文本字节或误删诊断信息 | 只对 `Error.message` 经过既有唯一脱敏边界；非敏感短消息保持原文；保留 `name`/`code` 与 Error 对象投影形状；补固定断言，并确认不新增第二套规则表 |
| A2/A3 祖先栈实现遗漏 `delete` 会重新引入误折叠，或改变无环/`__proto__` 输入字节 | 进入时 `add`、离开用 `finally` `delete`；真环仍 `[Circular]`；固定字节差分的无共享输入与既有 `__proto__` 身份测试全部保留；共享 DAG 展开符合 JSON 语义 |
| 共享 DAG 展开使极端共享结构的工作量接近 `JSON.stringify` 的展开规模 | 这是保持数据完整性的必然语义；测试使用有界合成结构，不新增非 JSON 折叠规则；依赖既有领域载荷大小约束，并在 review 确认无额外复杂度过界 |
| B1 改动使旧 probe 的 Date/非无损值从“成功摘要”变为不可测，可能影响既有证据回放测试 | 这是修复目标本身；保留无值成功与无损 JSON 的字节不变；仅对 `value !== undefined && !whole.ok` 返回 `PROBE_VALUE_NOT_LOSSLESS`/`outputUnmeasurable:true`；更新仅断言旧错误行为的测试并说明 |
| B2 更宽区间使边界收益变成统计不足 | 符合不变量 4/证据权威；只改 t 值索引，不改门禁字段；用精确数值断言与旧边界样本锁定；现有其它统计测试按数学正确值同步 |
| B3/B4/B5 涉及晋升恢复与证据判定的安全路径，回归风险高 | 保持分类器、phase、receipt、target claim 与 journal 格式不变；只换清理 helper/clamp 边界；按现有崩溃注入模式覆盖；doctor、恢复、canary 继续共用同一分类函数 |
| B4 清理残留 `.cleanup-*` 被误当活动事务或被 doctor 误报 | 残留目录是同级兄弟名，不再匹配 `promotionStateDir`；只在返回/诊断中给出有界 `safeErrorDto`；测试确认下次启动与 `promotionStateKnown` 正常；不吞 rename 失败 |
| B5 收紧 stageDir 误拒历史合法 journal | writer 一直写 `<stateDir>/stage`；核对所有写出路径与测试 fixture；对缺席 stageDir 保持不删除任何 stage 的兼容语义，只拒绝出现但不匹配本事务 writer 形状的值；doctor/恢复边界共用 |
| B6 归档新增段改变旧归档字节或解析伪造证据 | 仅当存在非空 canary observations 时输出，且与 renderer 同字节；无 canary 归档字节不变；解析器保守（非法/畸形视为缺失、不伪造），沿用 `archiveField` 防注入与既有投影边界 |
| C1 版本规范化改变病态版本的事件 id 或与旧读侧不一致 | 写入/读取/事件 id 共用同一确定性规范化；正常版本永不触发、字节不变；不迁移旧坏行；测试双向往返与幂等；review 检查 `sameApplicability` 与 parse 结果 |
| C2 修复晚到旧实质结论可能让旧事实覆盖更新判决 | 仅按有效时间选择更新的实质判决，中性写入不删除实质字段；保留“旧事实不改写更新实质”的既有断言；增加正反写入顺序一致性与 legacy 形状测试 |
| C3 仅把上限从 7 改 8，遗漏其它读/写路径的隐藏上限 | 对齐 `CONCLUSION_METRICS_LIMIT` 与 `MAX_PROJECTED_METRICS` 的单一事实；测试 8 指标经写入→发现→recall/plan 全链路；7 指标字节不变、9 指标仍被写入截断 |
| D1–D3 收紧判定改变已有只读报告状态/字段，可能打破依赖旧错误状态的测试 | 明确 fail-closed/一致性是修复目标；正常完整数据路径输出不变；只更新明确断言旧缺陷行为的测试并说明原因；doctor 与 review 交叉断言；不改变授权/门禁动作 |
| D4/D5 脱敏/截断改变报告证据字段形状或冻结 oracle | 保留真实计数、blocking 判定与 summary/remediation；仅对输出字段做统一脱敏与有界投影；同步冻结 oracle 时逐字段限定改动；补充无敏感/有敏感/超限反例，确保其它字段等价 |
| 四簇并行改动冲突或偏离范围 | 每簇独立 worktree 从基线开始，集群内提交 T/C；Lead 集成时只解决直接冲突；Review 按基线 diff 检查文件集合与不变量，发现越界即退回 |
| 分发文件未提交时 `pack:check` 失败，或误把未验证结论写入记录 | 按 AGENTS §5：先聚焦测试 → 本地提交 T/C 与集成 → 再全量测试与 `npm run pack:check`；文档只写已执行检查；不手工编辑 `release/`、不执行未授权外部写入 |

## 6. 工作清单

每个集群（A/B/C/D）使用**独立 worktree**（从基线 `15c5b46` 或 Lead 指定的同一集成基线创建），按 `test → builder` 顺序推进；test 与 builder 各自提交，最终由 Lead 集成 T/C 提交到 `t3/main-chain-review-fixes`。

- **Test（每簇先做）**：
  - 先读既有对应测试与 fixture，把新增回归并入既有测试文件（除非跨模块/独立 fixture 有明确理由），保留所有既有断言。
  - 写出簇内的可判定反例/等价比对测试，覆盖第 3 节每项的失败用例与正常路径保护；在未修复代码上运行确认反例按预期失败（已有现成复现可在提交说明引用），同时确认正常路径用例通过。
  - 提交 `T` 提交（建议 `test(<cluster>): ...`），不夹带生产代码修复。
  - 优先落点：
    - A：`test/domain-input-observation-redaction.test.mjs`、`test/failure-memory-integrity.test.mjs`、`test/memory-integrity-cold-archive.test.mjs`、`test/dockyard-domain/knowledge-*.test.js` 等。
    - B：`test/review-fix-probe-result-lossless.test.mjs`、`test/benefit-provenance.test.mjs`、`test/experience-evolution-lifecycle.test.mjs`、`test/orchestrator-durability-promotion-transaction.test.mjs`、`test/orchestrator-durability-stable-commit-evidence.test.mjs`、`test/orchestrator-integrity-orphan-promotion-state.test.mjs`、`test/promotion-journal-boundary.test.mjs`、`test/promotion-journal-phase.test.mjs`、`test/archive-md-parser.test.mjs`、`test/evidence-persistence.test.mjs`、`test/diagnostics.test.mjs` 等。
    - C：`test/shared-experience-conclusion.test.mjs`、`test/experience-recall.test.mjs`、`test/shared-experience.test.mjs`、相关经验规划测试等。
    - D：`test/self-evolution-review.test.mjs`、`test/evolution-quality-production-signals.test.mjs`、`test/promoted-sharing-diagnostics.test.mjs`、`test/diagnostics.test.mjs`、`test/diagnostics-streaming-bridge-scan.test.mjs`、`test/event-bridge-key-diagnosis.test.mjs`、`test/diagnostics-archive-streaming.test.mjs`、`test/import-evolution-data.test.mjs` 等。
- **Builder（每簇在对应 T 提交之后）**：
  - 只实现第 3 节该簇的最小修复；不改其它簇/无关模块；保留正常路径字节/行为。
  - 运行该簇全部聚焦测试（`node --max-old-space-size=4096 --test <files>`）并确认 T 反例与既有回归全通过；如必须更新旧 oracle/旧断言，逐条说明其对应缺陷。
  - 提交 `C` 提交（建议 `fix(<cluster>): ...`），与 T 提交分开可追溯。
- **Lead 集成**：
  - 核对四个集群 worktree 都只含预期文件与 T/C 提交；将 4 组 T/C 集成到 `t3/main-chain-review-fixes`，处理冲突时保持各簇语义与正常路径兼容，不夹带无关改动。
  - 集成后重跑跨簇聚焦测试（尤其 B 的 journal/doctor、D 的 doctor/review、C 的结论读写），再进入第 7 节验收。
- **Review**：
  - 独立审查者在最终 HEAD 上逐项对照本 SPEC 与基线 diff，检查不变量 2/3/4/8/12/17（以及安全/有界/脱敏）、范围、测试强度与 oracle 更新合理性；运行/复核关键聚焦测试与失败反例。
  - 发现问题退回对应 builder/test 修复并生成新提交；审核结论必须对应最终被审 HEAD，HEAD 变化即重新审核。
- **Lead 交付**：
  - 完成最终验收后，由 Lead 在授权与 TEAM 流程下 push 分支、创建并关联 PR、等待必需检查、合并；不创建 tag/Release、不发布 npm、不改 `release/`。若用户/流程要求保留工作树或仅提交，以 Lead 当次授权为准。

## 7. 可判定验收

### 7.1 四簇验收门（任务口径 A1–A4 对应四簇）

- **验收门 A（簇 A）**：
  - A1：含 `api_key=ak_...` / `sk-...` / Bearer 形态的合成 `Error` 消息经 memory 持久化后，`state.json`/DTO 不含原始凭据；非敏感短消息与 `observation.js` 既有行为不变；非 Error 投影形状不变。
  - A2：`memory.js` 与 `observation.js` 对共享非循环对象两处都完整输出；真环仍 `"[Circular]"`；`__proto__` 自有属性保留；无共享输入快照/差分逐字节不变。
  - A3：同一语义载荷的共享引用与 JSON 往返得到相同 `knowledgeKey`；无共享输入固定产物 pin 不变；`__proto__` 身份不变。
- **验收门 B（簇 B）**：
  - B1：普通 probe（无 `expectedDigest`）的 BigInt/Date/函数/非无损值样本不再抛错，返回 `PROBE_VALUE_NOT_LOSSLESS` + `outputUnmeasurable:true`；无值成功、正常 JSON 无损值与 `expectedDigest` 路径不变；Date control 不再共享摘要。
  - B2：`meanConfidenceInterval([1,2,3])` 等使用 `df=n-1` 的正确 t 值；旧实现刚过 `interval.low>0` 的边界案例改为不成立（不得判 benefit）；n=1、n=10/11 边界明确。
  - B3：普通 `compareProbeRuns` 任一侧存在 `outputUnmeasurable:true` 时 `measurementInvalid:true`、`benefit:false`、`regression:false`、`repeatable:false`；正常配对输出不变。
  - B4：`committed-pending-cleanup` 与 live stable commit 清理改为 rename 先行；中断/删除失败不留下无 journal 的 stateDir、不触发 `promotionStateKnown` 永久拒绝；prepare 失败清理同语义；rename 失败保留 journal 且不谎报清理；现有 rollback/receipt/canary 恢复测试通过。
  - B5：伪造 `stageDir === promotionStateDir`/其它子目录/逃逸被 `checkJournalBoundary` 拒绝，doctor 报 blocked/state-unknown 不提供 repair，恢复不删除 stateDir/journal/backups；合法 `<stateDir>/stage` 与既有 journal 测试通过。
  - B6：含 canary 的归档 Markdown 含 `## Canary`；`parseArchiveMdEvidence` 可读；删除 sidecar 后可从 archive-md 恢复经 replay/merge；无 canary 归档字节不变；同证据下 archive 与 renderer 的 Canary 段一致。
- **验收门 C（簇 C）**：
  - C1：三个各 64 字符且含大量 `\`/`"` 的版本：写入成功、存储 strategy JSON ≤360 且可解析、`findConclusions` 同版本匹配（`sameApplicability:true`）、`discover`/规划可见；普通版本序列化字节不变。
  - C2：先写 T2 中性再补更早 T1 `adopted` 时最终仍为 `adopted` 且保留 T1 `substantiveAt`；反向写入一致；中性写入不抹实质；更旧实质不能覆盖更新实质；legacy 行保持字段缺席形状。
  - C3：8 指标结论经 `recordConclusion` → `discover`/`recall`/规划投影保留 8 项；7 项输出不变；9 项仍按写入上限处理；`__proto__` 指标键仍是自有属性。
- **验收门 D（簇 D）**：
  - D1：`complete:true, recordsComplete:false` 零调用投影不产生 retirement 候选且零值视为 unknown/incomplete，与 doctor `promotion.usage` 一致；正数调用保留；`recordsComplete:true` 既有行为不变。
  - D2：`legacy-source/` 条目缺失/非法/非字符串 sha256 时 `verifyMigrationManifest` 记录 problem、`verifiedPublish:false`，doctor 不报 ok/verified 且不提供 `migration-staging-cleanup` repair；合法清单不变。
  - D3：host-unavailable 与 active 混合时 `summary.hostUnavailable===1` 且顶层状态为 `restart-required`（非 `inactive`），动作保持 `restart-consumer`；更强优先级状态不变。
  - D4：畸形索引含敏感/超长 id 与大量非法条目时，`promotion.sharing` evidence 与 `problems[].id` 全部脱敏且 ≤120 字符、列表有界、计数/blocking/summary 正确，与 review 分类一致；合法索引现有断言通过。
  - D5：超过 8 条未验签信封时 `evidence.unverifiable.length <= 8` 且 `problems` 仍报总数，writer 敏感长串不出现在任何报告序列化字节中且字段有界；repair 门槛与 verified 报告不变；冻结 oracle 按新安全预期更新且其余字段等价。

### 7.2 最终交付验收

1. **聚焦验证**：四簇全部新增/相关测试在集成后的最终提交上通过，含逐条反例；不跳过真实 Include 包测试。
2. **全量回归**：在已提交且分发文件无未提交改动的工作树上运行
   `NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required npm test`，全部通过；不以裸 `npm test` 或临时下载 Node 版本运行。
3. **分发包检查**：本地提交后运行 `npm run pack:check` 通过（开发语义；报告工作树与固定点关系），不手工编辑 `release/`；不执行 `release:publish`、`pack:check --release`（除非另行发布授权）。
4. **文件与不变量检查**：`git status` 干净；相对 `15c5b46` 的 diff 仅包含预期模块、对应测试与本 SPEC；无 schema/工具面/授权/门禁/宿主范围改动，无 `continuous/`/`governance/` 扩展、无新依赖、无正式数据/凭据。
5. **独立审核**：独立 reviewer 针对最终交付 HEAD 完成审查并留结论；无未解决的高严重度发现；任何修改后重新审核且审核 HEAD 与交付 HEAD 一致。
6. **PR 与合并**：分支已推送、PR 已创建并描述四簇修复、测试命令与实际结果（不含正式标识/凭据）；必需 CI 检查通过；按用户要求与 TEAM 流程完成合并（仅由 Lead 执行外部写入）。本 planning 交付不执行 push/PR/合并/发布/repair/正式数据操作。

## 8. 依赖

- 仓库依赖与 Include 兼容夹具（Lead 已确认当前环境已完成 `npm ci --ignore-scripts` 与三套 fixture 安装；若新 worktree 缺依赖则按 AGENTS §5 补装，不与正式环境混用）：
  - `npm ci --ignore-scripts`
  - `npm ci --prefix test/fixtures/include-compat/1.1.0 --ignore-scripts`
  - `npm ci --prefix test/fixtures/include-compat/1.2.0 --ignore-scripts`
  - `npm ci --prefix test/fixtures/include-compat/1.3.0 --ignore-scripts`
- Node 版本满足 `package.json#engines`（基线本机为 `v26.13.1`，兼容范围以 `package.json` 为准）；所有测试命令保留 `--max-old-space-size=4096` 堆上限。
- 全量回归环境变量：`NODE_OPTIONS=--max-old-space-size=4096 EVOLUTION_INCLUDE_FIXTURES=required`（未安装夹具时必须显式知道会 skip，交付验收要求 required）。
- 基线提交 `15c5b46156242a3c92d76baea9c562c7f1afca4b` 必须可用于创建四个独立 worktree；分支 `t3/main-chain-review-fixes` 作为 Lead 集成分支；集成后提交后才能正确运行 `pack:check` 与全量测试。
- 独立审核与集成依赖子代理/TEAM 流程可用；外部写入依赖用户/流程的明确授权。
- 不依赖网络、新 npm 包、真实宿主安装或正式数据；所有夹具用临时目录与合成凭据/数据。
