# R16 Web 回合样本 provenance

本文件把**已提交**的原始样本文件、其字节摘要、样本计数与测量时的环境事实绑在一起。它存在的原因：`docs/performance/**/*.json` 被仓库当生成产物忽略，环境块只存在于那些未入库的汇总 JSON 里，已提交的 `.jsonl` 自身因此无法自证环境。

- 本文件不是测量结果，不重算任何中位数。
- 下面的 `sha256` 是对**已提交字节**的计算值，不是重新生成后的值。重算命令见文末。
- 已提交的 15 个 `.jsonl` 在本次修订中**未被修改一个字节**。

## 日志匹配方法

测量时的逐轮进度只保存在 `/tmp` 的 runner 日志里，日志名与样本文件名**不可按命名推断**（例如 `full-run*.log` 与 `run2.log`/`run3.log` 命名重叠，且 `shape-*.log` 既有 8 轮次的旧运行也有 12 轮次的复跑）。因此匹配用**内容指纹**：

对每个样本文件的每个 boot，取 `(round|variant)` 上最后一条样本的 `turnWallMs / hostOnlyWallMs / cpuMs / rssAfterMiB`（四舍五入到整数），与该日志同一 `(round|variant)` 的进度行逐项比对。**要求该样本文件的所有 boot 键全部命中且每个字段都相等**才算匹配；否则标 `ambiguous`，不做猜测。

15 个文件全部是唯一匹配，第二候选最多 4 个命中（多数 1–3 个），分差极大。

## 结论表

| 已提交文件 | 样本行 | boot 键 | 匹配日志 | 命中 | 第二候选 |
| --- | --- | --- | --- | --- | --- |
| `r16-web-turn-baseline.jsonl` | 180 | 36 | `full-run3.log` | 36/36 | `shape-two-success.log` 3/24 |
| `r16-web-turn-run2.jsonl` | 180 | 36 | `run2.log` | 36/36 | `run3.log` 3/36 |
| `r16-web-turn-run3.jsonl` | 180 | 36 | `run3.log` | 36/36 | `full-run2.log` 3/36 |
| `r16-web-turn-shape-no-tools-run2.jsonl` | 180 | 36 | `shape-no-tools-2.log` | 36/36 | `shape12-no-tools.log` 3/36 |
| `r16-web-turn-shape-no-tools-run3.jsonl` | 180 | 36 | `shape-no-tools-3.log` | 36/36 | `shape-no-tools-2.log` 2/36 |
| `r16-web-turn-shape-no-tools.jsonl` | 180 | 36 | `shape12-no-tools.log` | 36/36 | `shape-no-tools-2.log` 3/36 |
| `r16-web-turn-shape-one-failure-run2.jsonl` | 180 | 36 | `shape-one-failure-2.log` | 36/36 | `shape-one-failure-3.log` 2/36 |
| `r16-web-turn-shape-one-failure-run3.jsonl` | 170 | 34 | `shape-one-failure-3.log` | 34/34 | `shape-one-failure-2.log` 2/34 |
| `r16-web-turn-shape-one-failure.jsonl` | 180 | 36 | `shape12-one-failure.log` | 36/36 | `shape-one-failure-3.log` 2/36 |
| `r16-web-turn-shape-one-success-run2.jsonl` | 180 | 36 | `shape-one-success-2.log` | 36/36 | `shape-one-failure-3.log` 2/36 |
| `r16-web-turn-shape-one-success-run3.jsonl` | 175 | 35 | `shape-one-success-3.log` | 35/35 | `shape-one-failure-3.log` 1/35 |
| `r16-web-turn-shape-one-success.jsonl` | 180 | 36 | `shape12-one-success.log` | 36/36 | `shape-one-failure-2.log` 1/36 |
| `r16-web-turn-shape-two-success-run2.jsonl` | 180 | 36 | `shape-two-success-2.log` | 36/36 | `run2.log` 3/36 |
| `r16-web-turn-shape-two-success-run3.jsonl` | 180 | 36 | `shape-two-success-3.log` | 36/36 | `shape-two-success.log` 4/24 |
| `r16-web-turn-shape-two-success.jsonl` | 180 | 36 | `shape12-two-success.log` | 36/36 | `shape-two-success-2.log` 3/36 |

表中两个样本数不足的文件（`shape-one-success-run3` 175 行 / 35 个 boot 键、`shape-one-failure-run3` 170 行 / 34 个 boot 键）正是当时报告失败的两次运行：1 个 boot 与 2 个 boot 在 6 次尝试内所有窗口都被机器负载污染，按设计以退出码 1 结束。缺失量与失败 boot 数完全对应（5 行/boot），而且**留下的样本全部通过同一清洁门禁**。这一点同时是匹配正确的独立旁证。

## 环境事实

测量时的环境（每个文件各自的 `envFacts` 来自其匹配日志的首行）：

- Node `v26.14.0`
- 宿主 `@deepseek-ai/dsh@0.2.2-rc.5`
- 插件 `dsh-evolution@0.2.25`
- 平台 `darwin-arm64`

**未记录（`unrecorded`）**：历史运行没有记录 Node 二进制所在的 Homebrew keg revision，也没有记录该二进制的 sha256。Homebrew 维护已把 keg 从 `26.14.0_1` 换成 `26.14.0_2`，因此**不能**用现在的事实回填历史：现在二进制与当时是否逐字节相同无法证明。

**不可混算**：任何在 `26.14.0_2` 环境里新做的检查或冒烟都与上表的历史计时数据不是同一环境，不得合并进同一组中位数或差值的计算，也不得据此重算历史结论。

**回合内请求数也不同**：上表样本是每回合 3 次模型请求；而今天的那次短功能冒烟**只观测到新会话首回合**，它是 **4 次**（基础 bundle 的 `session-title-first-prompt-llm` 为第一个 prompt 发的标题请求落在回合窗口内）。新环境的**后续 warm 回合未测量**，因此不对 warm 作任何推断。这份冒烟**不属于历史样本**，不进入任何中位数或差值计算，也不构成对历史证据的支持。

## 新运行的自证字段

`scripts/benchmarks/r16-web-turn.mjs` 现在：

- 在汇总 JSON 的 `provenance` 块写入 `node.version`、`node.execPath`、`node.binarySha256`、`host.version`、`bundle.version`，以及本次 `--jsonl` 与汇总文件各自的 `sha256`（汇总文件的自摘要按「把该字段置 null 后重新序列化」的可复现口径计算）；
- 让**每一行新样本**都带上 `node` / `host` / `bundle` 三个版本字段。

因此将来新增的原始样本无需本文件的日志侧证即可自证环境。上表 15 个历史文件产生于这些字段存在之前，它们的环境事实只能来自日志。

## 复校

只读，绝不重写样本；任一文件漂移或缺失即非零退出：

```sh
node --max-old-space-size=4096 scripts/benchmarks/r16-web-turn.mjs --verify-samples
```

## 机器可读清单

```json
{
  "schema": 1,
  "purpose": "Bind each committed raw sample file to the digest of its committed bytes and to the environment it was measured in.",
  "environment": {
    "node": {
      "version": "v26.14.0",
      "kegRevision": "unrecorded",
      "binarySha256": "unrecorded",
      "note": "The version string was logged by each run. The Homebrew keg revision and the binary digest were not recorded at measurement time and are deliberately not back-filled from the current keg."
    },
    "host": {
      "name": "@deepseek-ai/dsh",
      "version": "0.2.2-rc.5"
    },
    "bundle": {
      "name": "dsh-evolution",
      "version": "0.2.25"
    },
    "platform": "darwin-arm64",
    "measurementRunner": "scripts/benchmarks/r16-web-turn.mjs"
  },
  "currentEnvironment": {
    "note": "Recorded after the Homebrew maintenance. It describes the machine NOW and is not evidence about the historical samples above. A short functional smoke on this keg observed 4 model requests for the new-session first turn only (the base-bundle session-title-first-prompt-llm title request lands inside the turn window), against the historical 3; later warm turns were not measured on this keg, so nothing is inferred for them.",
    "node": {
      "version": "v26.14.0",
      "kegRevision": "26.14.0_2",
      "realPath": "/opt/homebrew/Cellar/node/26.14.0_2/bin/node",
      "binarySha256": "d43ee9b814f9cfa96b87fb42325cedeecd7f16d4e3883f823dcf3f4073241cc9"
    }
  },
  "artifacts": [
    {
      "path": "docs/performance/r16-web-turn-baseline.jsonl",
      "sha256": "585d8d417095a7b322fda4e76edca85df40f0dfb36f7f9de9af5ef4596af99d7",
      "samples": 180,
      "boots": 36,
      "shape": "full",
      "replicate": 1,
      "log": "full-run3.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape-two-success.log",
        "secondHits": "3/24"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:15:22.945Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-run2.jsonl",
      "sha256": "02cbaddbda29c4e8547a746c2c74fbb64a08e468fe3c1ba953fd848ae29fadcb",
      "samples": 180,
      "boots": 36,
      "shape": "full",
      "replicate": 2,
      "log": "run2.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "run3.log",
        "secondHits": "3/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:18:08.879Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-run3.jsonl",
      "sha256": "0b0c159e5352efe6189ce4a8401318450d0d1b00d42beaafb3be467c029142fd",
      "samples": 180,
      "boots": 36,
      "shape": "full",
      "replicate": 3,
      "log": "run3.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "full-run2.log",
        "secondHits": "3/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:20:51.349Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-no-tools-run2.jsonl",
      "sha256": "d8ccbc8c958de32ad5a89c0bf1836160c49536ee022cb10b01fc151c66c9a06b",
      "samples": 180,
      "boots": 36,
      "shape": "no-tools",
      "replicate": 2,
      "log": "shape-no-tools-2.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape12-no-tools.log",
        "secondHits": "3/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:34:51.855Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-no-tools-run3.jsonl",
      "sha256": "e93511d4df06cf75f3377186af3b6968fc7eaea3ce4189f7aa8e062172a281b8",
      "samples": 180,
      "boots": 36,
      "shape": "no-tools",
      "replicate": 3,
      "log": "shape-no-tools-3.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape-no-tools-2.log",
        "secondHits": "2/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:44:49.444Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-no-tools.jsonl",
      "sha256": "efe2f8f3b1e2d337823149747df9585ae1858c78ede20121d49865e9d2e3119f",
      "samples": 180,
      "boots": 36,
      "shape": "no-tools",
      "replicate": 1,
      "log": "shape12-no-tools.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape-no-tools-2.log",
        "secondHits": "3/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:24:03.753Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-one-failure-run2.jsonl",
      "sha256": "f76571d65266137c17e03d579830205951802ddf4a9f25797ee2d33a033184cb",
      "samples": 180,
      "boots": 36,
      "shape": "one-failure",
      "replicate": 2,
      "log": "shape-one-failure-2.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape-one-failure-3.log",
        "secondHits": "2/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:42:19.964Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-one-failure-run3.jsonl",
      "sha256": "2f8385b44a9e81b4f50c9e7143909a41cac2c8973fe270888e6297dfc7925116",
      "samples": 170,
      "boots": 34,
      "shape": "one-failure",
      "replicate": 3,
      "log": "shape-one-failure-3.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 34,
        "logHits": 34,
        "secondBest": "shape-one-failure-2.log",
        "secondHits": "2/34"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:52:18.813Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-one-failure.jsonl",
      "sha256": "4cccd37ea7a38ed414b1308a670a903b01d434c3618038c754c8fb7b37ecb61a",
      "samples": 180,
      "boots": 36,
      "shape": "one-failure",
      "replicate": 1,
      "log": "shape12-one-failure.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape-one-failure-3.log",
        "secondHits": "2/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:31:47.186Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-one-success-run2.jsonl",
      "sha256": "cce941a21da58fdb13a118395e04d0b3cac39febf7fb90c3ed3501fe4f746fe9",
      "samples": 180,
      "boots": 36,
      "shape": "one-success",
      "replicate": 2,
      "log": "shape-one-success-2.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape-one-failure-3.log",
        "secondHits": "2/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:37:18.226Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-one-success-run3.jsonl",
      "sha256": "249cbf88285795d7f3380e440025e255ca838613db5acc72dc3b8d346c2dab75",
      "samples": 175,
      "boots": 35,
      "shape": "one-success",
      "replicate": 3,
      "log": "shape-one-success-3.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 35,
        "logHits": 35,
        "secondBest": "shape-one-failure-3.log",
        "secondHits": "1/35"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:47:16.011Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-one-success.jsonl",
      "sha256": "5d06e6057eee389d3a81619a50ef90358800f5314dc60080192febf04f6d4d03",
      "samples": 180,
      "boots": 36,
      "shape": "one-success",
      "replicate": 1,
      "log": "shape12-one-success.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape-one-failure-2.log",
        "secondHits": "1/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:26:35.091Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-two-success-run2.jsonl",
      "sha256": "3e9d9d1d1d44f09ba2da742ae02b2bcb8b0ac3df7f48872ee40a46c5332a3f40",
      "samples": 180,
      "boots": 36,
      "shape": "two-success",
      "replicate": 2,
      "log": "shape-two-success-2.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "run2.log",
        "secondHits": "3/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:39:47.631Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-two-success-run3.jsonl",
      "sha256": "5231ec501c3b97e13b8275652d93fb9ba8ebf6c9707bbc817a7305768ae60770",
      "samples": 180,
      "boots": 36,
      "shape": "two-success",
      "replicate": 3,
      "log": "shape-two-success-3.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape-two-success.log",
        "secondHits": "4/24"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:49:46.220Z"
      }
    },
    {
      "path": "docs/performance/r16-web-turn-shape-two-success.jsonl",
      "sha256": "615644e35fdd5cc431935dfe496c611bb96d0aabf7fd28f86fa3a449e773e449",
      "samples": 180,
      "boots": 36,
      "shape": "two-success",
      "replicate": 1,
      "log": "shape12-two-success.log",
      "match": {
        "method": "boot fingerprint over (round|variant): turnWallMs,hostOnlyWallMs,cpuMs,rssAfterMiB",
        "logKeys": 36,
        "logHits": 36,
        "secondBest": "shape-two-success-2.log",
        "secondHits": "3/36"
      },
      "envFacts": {
        "node": "v26.14.0",
        "host": "0.2.2-rc.5",
        "bundle": "0.2.25",
        "startedAt": "2026-12-06T16:29:09.564Z"
      }
    }
  ]
}
```
